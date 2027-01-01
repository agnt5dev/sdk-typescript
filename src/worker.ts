import { runDeclaredStep } from './step.js';
import { decodeUserResponse } from './hitl-response.js';
import type { DeclaredStep } from './step.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { throwIfAborted } from './cancellation.js';
import { resolveGatewayUrl } from './gateway-url.js';
import type { WorkerOptions, Context, Logger, StepOptions } from './types.js';
import { callerFromMetadata } from './caller.js';
import type { Caller } from './caller.js';
import { progressReport } from './progress.js';
import type { ProgressOptions } from './progress.js';
import { FunctionRegistry } from './function.js';
import { WorkflowRegistry } from './workflow.js';
import type { TriggerSpec } from './workflow.js';
import { ToolRegistry } from './tool.js';
import { MCPServerRegistry, checkViewsBudget, validServerName } from './mcp-publish.js';
import { isZodSchema, toJsonSchemaDocument } from './schema-utils.js';
import {
  BUILTIN_DETERMINISTIC_SCORER_NAMES,
  BUILTIN_JUDGE_SCORER_NAMES,
  ScorerRegistry,
  isScorer,
} from './scorer.js';
import { Agent, AgentRegistry, Message } from './agent.js';
import type { AgentResult } from './agent.js';
import { ChatBot } from './chat.js';
import { defaultBotTokenSource } from './chat-credentials.js';
import { runWithContext, getCurrentContext } from './async-context.js';
import { emptyRuntimeContext, runtimeContextFromMetadata } from './runtime-context.js';
import type { RuntimeContext } from './runtime-context.js';
import {
  ActivationError,
  ActivationErrorCode,
  ConfigurationError,
  DurableSleepSuspensionError,
  StateLoadError,
  SuspensionRequestedError,
  WaitingForUserInputError,
  getErrorMessage,
} from './errors.js';
import type { HITLInputType, HITLOption } from './errors.js';
import { EventEmitter } from './event-emitter.js';
import {
  generateCid,
  citationsForPayload,
  runStarted, runCompleted, runFailed,
  functionStarted, functionCompleted, functionFailed,
  workflowStarted, workflowCompleted, workflowFailed, workflowPaused, approvalRequested,
  toolStarted, toolCompleted, toolFailed,
  outputDelta,
  logEvent,
  workflowStateChanged,
} from './events.js';
import type { AgentEvent } from './events.js';
import { loadNativeBindings, tryLoadNativeBindings } from '#native-loader';
import { autoEnable as autoEnableCapture } from './integrations/index.js';
import {
  ContextLogger,
  currentTraceCorrelation,
  isLogLevelEnabled,
  dispatchTraceParent,
  sendNativeLog,
} from './logging.js';
import { finishSpan, runInSpan, Span, withSpan } from './tracing.js';
import type { LogLevel } from './logging.js';
import {
  executePromptWorkerInput,
  isPromptExecutorComponent,
  PROMPT_EXECUTOR_COMPONENT_NAME,
  PROMPT_EXECUTOR_METADATA,
} from './prompt-executor.js';
import { recordWorkerMemory } from './worker-memory.js';
import {
  ActivationClient,
  jobUsesActivationWrites,
  activationDecisionError,
  activationId,
  ActivationDecision,
  currentActivation,
  nextActivationOrdinal,
  NativeActivationTransport,
  OrderedActivationTransport,
  refuseUnrecordedSteps,
  runWithActivation,
  stableStepKey,
  stepActivationRequest,
  timerActivationRequest,
} from './activation.js';
import { normalizeStepInput } from './step-input.js';
import { ACTIVATION_REPLAY_EVIDENCE_V1, StepStateRecovery, WORKFLOW_STATE_THROUGH } from './step-state.js';
import { SavedSteps } from './step-identity.js';
import type { ActivationExecution } from './activation.js';
import { installProcessErrorGuards } from './process-errors.js';
import { decodeCheckpointOutput, decodeCheckpointRecord, encodeCheckpointOutput, encodeCheckpointRecord } from './activation-output.js';
import { runInWorkflowStep, assertWorkflowWaitBoundary, assertWorkflowStreamsClosed } from './step-scope.js';
import { errorDetails } from './error-details.js';
import { startEventLoopLagProbe } from './event-loop-lag.js';
import { readRunTime, readRunTimeByName, runCountingReads, RunClock, steadyNowMs } from './run-clock.js';

// Dispatch metadata key set when the session negotiated this capability: the
// runtime serves earlier step results to resume, so a pause need not carry them.
const RESUME_STATE_BY_REFERENCE_V1 = 'resume_state_by_reference_v1';

const DURABLE_EVENT_METADATA_KEYS = [
  'traceparent',
  'tracestate',
  'experiment_id',
  'tenant_id',
  'project_id',
  'deployment_id',
  'attempt',
  'max_attempts',
  'component_name',
  'component_type',
  'dispatch_mode',
  'worker_id',
  'worker_session_id',
  'lease_id',
  'lease_attempt',
  'assignment_commit_offset',
  'run_authority',
  'lease_authority',
] as const;

/** How a run's attempt ended when it no longer owned the run. */
interface LostAuthority {
  event: 'run.cancelled' | 'run.superseded';
  reason: 'activation_cancelled' | 'stale_authority';
}

/**
 * Whether `error` is the runtime taking this attempt's run away.
 *
 * `run.cancelled` when it said the activation was cancelled. `run.superseded`
 * when it refused the attempt's authority (`STALE_AUTHORITY`): the run was
 * cancelled or another attempt took over its lease, and the refusal doesn't
 * say which, so it is not called a cancel. Causes and `AggregateError`s are
 * searched, because a step, `Promise.any` or the handler itself can wrap the
 * refusal in its own error.
 */
function lostAuthority(error: unknown): LostAuthority | undefined {
  let found: LostAuthority | undefined;
  const seen = new Set<object>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof ActivationError) {
      if (current.code === ActivationErrorCode.Cancelled) {
        return { event: 'run.cancelled', reason: 'activation_cancelled' };
      }
      if (current.code === ActivationErrorCode.StaleAuthority) {
        found = { event: 'run.superseded', reason: 'stale_authority' };
      }
    }
    if (current instanceof AggregateError) pending.push(...current.errors);
    pending.push((current as { cause?: unknown }).cause);
  }
  return found;
}

function durableEventMetadata(metadata: Record<string, string>): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of DURABLE_EVENT_METADATA_KEYS) {
    const value = metadata[key];
    if (value !== undefined) selected[key] = value;
  }
  return selected;
}

/**
 * Platform worker configuration
 */
export interface PlatformWorkerOptions extends WorkerOptions {
  /** Service name */
  serviceName: string;
  /** Service version */
  serviceVersion?: string;
  /** Service type */
  serviceType?: string;
  /** Platform coordinator endpoint */
  coordinatorEndpoint?: string;
  /** Tenant ID */
  tenantId?: string;
  /** Deployment ID */
  deploymentId?: string;
  /** Discover imported agents in addition to registerAgents (default: false). Other definitions are always discovered. */
  autoRegister?: boolean;
  /** Contain detached user-code errors and fail their run (default: true). */
  containProcessErrors?: boolean;
  /**
   * Worker assignment mode. Defaults to env `AGNT5_WORKER_MODE`, then `pull`.
   * Set to `pull` to use worker-side polling instead of push dispatch.
   */
  workerMode?: 'push' | 'pull';
  /**
   * @deprecated Pull workers always use long polling. Set `workerMode: 'pull'`.
   */
  parkedPolling?: boolean;
  /** Minimum parked poll slots to keep open for pull workers. */
  minSlots?: number;
  /** Maximum parked poll slots for pull workers. */
  maxSlots?: number;
  /** Lease duration for claimed jobs, in milliseconds. */
  claimTimeoutMs?: number;
  /**
   * @deprecated Use `workerMode: 'pull'` plus slot options.
   * Kept as a compatibility alias for long-poll pull workers.
   */
  enableJobQueue?: boolean;
  /** @deprecated Use `maxSlots` and/or `maxConcurrency`. */
  jobQueueConcurrency?: number;
  /** @deprecated Legacy batch PollJobs backoff option; long polling ignores this. */
  jobQueuePollIntervalMs?: number;
  /** @deprecated Legacy batch PollJobs backoff option; long polling ignores this. */
  jobQueueMaxPollIntervalMs?: number;
  /**
   * Max in-flight invocations this worker serves, as a hard cap. Sets the
   * local pool size and the coordinator's per-priority headroom denominator.
   * Left unset, the AGNT5_MAX_CONCURRENCY env var (then 100) is a base that
   * a pull worker may grow past, toward AGNT5_CONCURRENCY_CEILING, while its
   * event loop keeps up. Set it for CPU-bound work you must not oversubscribe.
   */
  maxConcurrency?: number;
}

type ComponentRegistration = {
  name: string;
  componentType: string;
  config: Record<string, string>;
  metadata: Record<string, string>;
  inputSchema?: string;
  outputSchema?: string;
  /** JSON document for components that carry one (MCP servers). */
  definition?: string;
};

const BUILTIN_COMPONENT_SOURCE = 'agnt5_builtin';

function serializedSchema(schema: unknown, io: 'input' | 'output' = 'input'): string | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  // A Zod schema registers as the JSON Schema it describes, not its internals.
  return JSON.stringify(isZodSchema(schema) ? toJsonSchemaDocument(schema, io) : schema);
}

function isSystemComponentRegistration(component: ComponentRegistration): boolean {
  return component.metadata.source === BUILTIN_COMPONENT_SOURCE;
}

function validateSleepDuration(durationMs: number): void {
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) {
    throw new Error('sleep durationMs must be a non-negative safe integer');
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a sleep's continuation holds later state than the dispatch's own
 * metadata. Only a signal wait saves state in metadata, and the dispatch names
 * the run's last one. A sleep that already holds that signal's answer came
 * after it. A question saves no state, so it doesn't matter here.
 */
function sleepHasNewerState(metadata: Record<string, string>, continuation: Record<string, unknown>): boolean {
  if (continuation.workflow_state === undefined) return false;
  if (metadata.workflow_state === undefined) return true;
  const { signal_name: signal, waiting_step: step } = metadata;
  const finished = continuation.completed_steps;
  return !!signal && isPlainRecord(finished) &&
    Object.prototype.hasOwnProperty.call(finished, signalCacheKey(signal, step || signal));
}

/** The name an answered signal wait is remembered by. */
const signalCacheKey = (signalName: string, waitingStep: string) => `signal:${signalName}:${waitingStep}`;

/** Whether a run failed on a state value that no other try could read either. */
function failedOnLostState(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    // A step's recorded StateLoadError comes back without the field, and every try gets the same record.
    if (current instanceof StateLoadError && current.retryable !== true) return true;
    if (current instanceof AggregateError) pending.push(...current.errors);
    pending.push((current as { cause?: unknown }).cause);
  }
  return false;
}

function workflowDispatchMetadata(metadata: Record<string, string>): Record<string, string> {
  const merged = { ...metadata };
  const encoded = merged.continuation_b64;
  if (!encoded) return merged;
  try {
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
    const bytes = Uint8Array.from(atob(padded), char => char.charCodeAt(0));
    const continuation = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    // A timer's dispatch still carries the step_events and completed_steps of
    // the run's last pause; the sleep's continuation holds everything recorded
    // before it, such as the answer to that pause and an earlier timer that
    // fired since. Answers and step results never change once recorded, so
    // load the continuation's first and the dispatch's on top.
    for (const key of ['step_events', 'completed_steps'] as const) {
      const saved = continuation[key];
      if (merged[key] === undefined || !isPlainRecord(saved)) continue;
      try {
        const sent = JSON.parse(merged[key]) as unknown;
        merged[key] = JSON.stringify(isPlainRecord(sent) ? { ...saved, ...sent } : saved);
      } catch {
        merged[key] = JSON.stringify(saved);
      }
    }
    if (merged[ACTIVATION_REPLAY_EVIDENCE_V1] === 'true' && sleepHasNewerState(metadata, continuation)) {
      // Both keys come from one place: the other pause's say nothing about this state.
      delete merged.workflow_state;
      delete merged[WORKFLOW_STATE_THROUGH];
      if (continuation[WORKFLOW_STATE_THROUGH] !== undefined) {
        merged[WORKFLOW_STATE_THROUGH] = JSON.stringify(continuation[WORKFLOW_STATE_THROUGH]);
      }
    }
    for (const key of ['completed_steps', 'step_events', 'workflow_state'] as const) {
      if (merged[key] === undefined && continuation[key] !== undefined) {
        merged[key] = JSON.stringify(continuation[key]);
      }
    }
    if (merged.workflow_correlation_id === undefined &&
        typeof continuation.workflow_correlation_id === 'string') {
      merged.workflow_correlation_id = continuation.workflow_correlation_id;
    }
  } catch {
    // The runtime-authored timer identity still gates resume; malformed
    // continuation data is ignored and cannot create completion authority.
  }
  return merged;
}

function optionNumberToEnv(name: string, value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  process.env[name] = String(value);
}

function configurePullWorkerEnvironment(options: PlatformWorkerOptions): void {
  const workerMode = options.workerMode ??
    (options.enableJobQueue || options.parkedPolling ? 'pull' : undefined) ??
    (process.env.AGNT5_WORKER_MODE || 'pull');
  const maxSlots = options.maxSlots ?? options.jobQueueConcurrency;

  if (workerMode === 'pull' && options.parkedPolling === false) {
    throw new Error('pull workers always use long polling');
  }

  if (options.tenantId) {
    process.env.AGNT5_PROJECT_ID = options.tenantId;
  }
  if (options.deploymentId) {
    process.env.AGNT5_DEPLOYMENT_ID = options.deploymentId;
  }
  if (workerMode) {
    process.env.AGNT5_WORKER_MODE = workerMode;
  }

  optionNumberToEnv('AGNT5_MIN_SLOTS', options.minSlots);
  optionNumberToEnv('AGNT5_MAX_SLOTS', maxSlots);
  optionNumberToEnv('AGNT5_CLAIM_TIMEOUT_MS', options.claimTimeoutMs);
}

// What a named pause finished by its worker records, where the versions before
// recorded null. They ignore it.
const NAMED_PAUSE_OUTPUT = { call: 0 };

/** Decoded, because the runtime may write the same JSON another way. */
function isNamedPauseOutput(output: Uint8Array | undefined): boolean {
  try {
    return JSON.parse(new TextDecoder().decode(output))?.call === NAMED_PAUSE_OUTPUT.call;
  } catch {
    return false;
  }
}

/**
 * The parent for events emitted in this async flow, by the run context it
 * belongs to. All runs share this one storage: Node before 24 keeps every
 * storage that was ever used and visits each of them for every promise, so a
 * storage per run made the worker slower with each run.
 *
 * It holds a parent per context, not just the latest, because a run can start
 * inside another run's flow, and the outer one can still emit from there.
 */
const correlationIds = new AsyncLocalStorage<ReadonlyMap<symbol, string>>();

/**
 * Simple context implementation
 */
class SimpleContext implements Context {
  private _emitter?: EventEmitter;
  private _nativeWorker?: any;
  private _activationClient?: ActivationClient;
  private _stepCounter = 0;
  private _stepCache = new Map<string, any>();
  // Cache keys whose results the runtime itself recorded: a step or timer
  // activation that completed or replayed. On a session that negotiated
  // resume_state_by_reference_v1 a pause leaves these out, because resume
  // replays them through BeginActivation instead of reading the pause.
  private _runtimeRecorded = new Set<string>();
  private _activationSequences = new Map<string, number>();
  private _namedPauses?: SavedSteps;
  // For each named pause, whether a version before saved it. Later calls wait
  // for the first one to find out.
  private _oldPauses = new Map<string, Promise<boolean>>();
  private _persistWorkflowState = false;
  private _stateDirty = false;
  private _stateWrites: Promise<void> = Promise.resolve();
  // Set only when the runtime returns what a finished step recorded.
  private _stepState?: StepStateRecovery;

  // HITL state — populated by Worker.processMessage on resume from message metadata.
  // _pauseIndex is the running counter incremented by each waitForUser call.
  // _userResponses is a sparse cache of {pauseIndex -> user response} populated
  // from the resume metadata so the workflow handler can replay past pauses.
  //
  // Multi-step replay works by persisting the full history of past responses
  // into the `step_events` field of the workflow.paused event metadata. On
  // every resume, loadReplayState hydrates _userResponses from step_events
  // (historical) + user_response/pause_index (current), so the workflow
  // re-execution can advance through all prior pauses before reaching a new
  // one. Mirrors sdk-python's WorkflowEntity._completed_steps persistence.
  private _pauseIndex = 0;
  private _userResponses = new Map<number, string | null>();

  // Populated by Worker.processMessage for workflow dispatches so waitForUser
  // can emit a properly-parented workflow.paused event. Unset for
  // function/tool/agent dispatches.
  private _workflowCid?: string;
  private _runCid?: string;

  // Correlation stack: top entry is the current parent for nested events.
  // Push when entering a wrapped fn/step, pop on exit. Used by emit() to
  // auto-fill parentCorrelationId on events whose helpers default to null
  // (e.g. agent.started/completed/failed emitted by Agent.stream()).
  private _correlationStack: string[] = [];
  // This context's key in correlationIds. A symbol, not the context itself, so
  // that the shared storage can't keep a finished context in memory.
  private readonly _correlationKey = Symbol('correlation');
  private _correlationScopes = new Map<string, { name: string; parentCorrelationId: string }>();

  // Per-workflow incrementing counter for generating step names like
  // `fetch_top_ids_0`, `summarize_3`. Matches sdk-python's WorkflowContext
  // step naming so journals look identical across languages.
  private _workflowStepCounter = 0;

  constructor(
    public readonly invocationId: string,
    public readonly runId: string,
    public readonly attempt: number,
    public readonly serviceName: string,
    public readonly runtime: RuntimeContext = emptyRuntimeContext(),
    private state: Map<string, any> = new Map(),
    public readonly metadata: Record<string, string> = {},
    private readonly runClock: RunClock = new RunClock(metadata),
  ) {}

  // AbortSignal for cooperative cancellation. Set by Worker.processMessage to
  // the per-invocation AbortController's signal; aborted when a
  // CancelExecution arrives. Handlers thread this into fetch/LLM calls.
  // Defaults to a never-aborted signal so it's always defined.
  private _signal: AbortSignal = new AbortController().signal;

  get signal(): AbortSignal {
    return this._signal;
  }

  get caller(): Caller | undefined {
    return callerFromMetadata(this.metadata);
  }

  get activation(): ActivationExecution | undefined {
    return currentActivation();
  }

  allocateActivationKey(kind: string, name: string): string {
    const namespace = `${kind}:${name}`;
    const nestedOrdinal = nextActivationOrdinal(namespace);
    if (nestedOrdinal !== undefined) return `${namespace}:${nestedOrdinal}`;
    const ordinal = this._activationSequences.get(namespace) ?? 0;
    this._activationSequences.set(namespace, ordinal + 1);
    return `${namespace}:${ordinal}`;
  }

  getActivationClient(): ActivationClient | undefined {
    return this._activationClient;
  }

  setSignal(signal: AbortSignal): void {
    this._signal = signal;
  }

  async yieldIfNeeded(_reason?: string): Promise<void> {
    // Persistent workers do not need cooperative workerless suspension.
  }

  async now(): Promise<Date> {
    refuseUnrecordedSteps(this.metadata);
    if (this._activationClient || !this._nativeWorker || this.metadata.durable_activation_v1 === 'true') {
      return readRunTime(this, this.runClock, this._activationClient);
    }
    // A runtime without durable activations keeps steps by key. Reads have keys
    // of their own, so they don't renumber the workflow's steps.
    throwIfAborted(this._signal);
    return readRunTimeByName(this.runClock, (key, read) => this.runCachedStep(key, 'now', read));
  }

  async sleep(durationMs: number, name?: string): Promise<void> {
    assertWorkflowWaitBoundary(this);
    validateSleepDuration(durationMs);
    if (durationMs === 0) {
      return;
    }
    refuseUnrecordedSteps(this.metadata);

    const unnamed = `sleep:sleep_${this._stepCounter}`;
    this._stepCounter += 1;
    const ended = this._stepState?.startWait();
    if (this.metadata.durable_suspension_v1 !== 'true') {
      await new Promise<void>(resolve => setTimeout(resolve, durationMs));
    } else if (name) {
      await this.namedSleep(`sleep:${name}`, name, durationMs);
    } else {
      await this.durableSleep(unnamed, durationMs);
    }
    // Not when it throws. A sleep that pauses the run goes on in the next dispatch.
    ended?.();
  }

  /**
   * Run one call of a named pause: the first one, the second, and so on.
   *
   * The versions before knew a pause by its name alone and skipped the later
   * ones. The first call keeps their key, so a run that moves between versions
   * doesn't start its pause again. When a version before saved it, the run may
   * have skipped the second one already, so the name keeps the old rule.
   */
  private async namedSleep(timerKey: string, name: string, durationMs: number): Promise<void> {
    const pauses = this._namedPauses ??= new SavedSteps(this._stepCache, '', message => this.logger.warn(message));
    const call = pauses.next(timerKey);
    if (call.number === 0) {
      let decide!: (old: boolean) => void;
      this._oldPauses.set(timerKey, new Promise<boolean>(resolve => { decide = resolve; }));
      try {
        await this.durableSleep(timerKey, durationMs, old => {
          if (!old && !pauses.hasNote(timerKey)) void pauses.noteFirst(call);
          decide(old);
        });
      } finally {
        // Too late to change an answer already given.
        decide(false);
      }
      return;
    }
    if (await this._oldPauses.get(timerKey)) {
      await pauses.noteOldAnswer(timerKey);
      return this.durableSleep(timerKey, durationMs);
    }
    return this.durableSleep(`sleep#${call.number}:${name}`, durationMs);
  }

  /**
   * Begin a timer in the runtime, then suspend, or wait here while steps run.
   * `decideOld` is told whether a version before saved this pause, as soon as
   * that is known.
   */
  private async durableSleep(timerKey: string, durationMs: number, decideOld?: (old: boolean) => void): Promise<void> {
    const noted = decideOld !== undefined && this._namedPauses!.hasNote(timerKey);
    if (!this._activationClient) {
      throw new ActivationError(
        ActivationErrorCode.DurabilityUnavailable,
        'runtime negotiated durable_suspension_v1 but no activation client is available',
      );
    }
    if (this._stepCache.has(timerKey)) {
      decideOld?.(!noted);
      return;
    }

    const request = await timerActivationRequest({
      metadata: this.metadata,
      invocationId: this.invocationId,
      runId: this.runId,
      componentName: this.metadata.component_name || this.serviceName,
      timerKey,
      delayMs: durationMs,
    });
    const expectedActivationId = await activationId(
      request.projectId,
      request.runId,
      request.parentActivationId,
      request.kind,
      request.stableKey,
    );
    if (this.metadata.timer_key === timerKey) {
      if (this.metadata.activation_id !== expectedActivationId) {
        throw new ActivationError(
          ActivationErrorCode.NonDeterministicReplay,
          'timer resume authority does not match the deterministic sleep activation',
          this.metadata.activation_id || '',
        );
      }
      decideOld?.(!noted);
      // A timer resumed by its own fire is never completed in the runtime:
      // its activation stays suspended, and a later begin answers WAIT, not
      // REPLAY. So its entry keeps riding later pauses.
      this._stepCache.set(timerKey, null);
      return;
    }

    const client = this._activationClient;
    const release = client.track(this.runId);
    try {
      const decision = await client.begin(request);
      // A timer that completed in process before a restart replays as finished.
      if (decision.kind === 'REPLAY') {
        decideOld?.(!noted && !isNamedPauseOutput(decision.replayOutput));
        this.recordRuntimeResult(timerKey, null);
        return;
      }
      if (decision.kind !== 'EXECUTE') throw activationDecisionError(decision);
      decideOld?.(false);

      // Suspending releases the lease other steps run under: they could never
      // finish, and the resumed run would wait on them forever. So the timer
      // runs here while they do, and only what is left then goes to the runtime.
      const remainingMs = await client.holdWhileInFlight(this.runId, 1, durationMs, this._signal);
      if (remainingMs === 0) {
        const output = JSON.stringify(decideOld ? NAMED_PAUSE_OUTPUT : null);
        await client.complete(request, decision, new TextEncoder().encode(output), { latencyMs: durationMs });
        this.recordRuntimeResult(timerKey, null);
        return;
      }

      const completedSteps = this.resumeCheckpointState();
      const workflowState = Object.fromEntries(this.state);
      // The timer resume carries only this continuation, so it must hold the
      // answers to earlier pauses too, or the run asks them again after the sleep.
      const continuation = new TextEncoder().encode(JSON.stringify({
        completed_steps: completedSteps,
        workflow_state: workflowState,
        ...(this._stepState ? { [WORKFLOW_STATE_THROUGH]: this._stepState.through() } : {}),
        workflow_correlation_id: this._workflowCid,
        ...(this._userResponses.size > 0 ? { step_events: this.answeredStepEvents() } : {}),
      }));
      throw new DurableSleepSuspensionError(
        decision.activationId,
        decision.attempt,
        decision.fenceToken!,
        timerKey,
        request.inputDigest,
        request.definitionDigest,
        continuation,
        remainingMs,
      );
    } finally {
      release();
    }
  }

  /** Answers given to earlier pauses, keyed by pause index, or undefined if none. */
  private answeredStepEvents(): Record<string, string | null> | undefined {
    if (this._userResponses.size === 0) return undefined;
    return Object.fromEntries(
      [...this._userResponses.entries()].map(([index, response]) => [String(index), response]),
    );
  }

  /** Cache a result the runtime recorded, so a by-reference pause can leave it out. */
  private recordRuntimeResult(key: string, value: unknown): void {
    this._stepCache.set(key, value);
    this._runtimeRecorded.add(key);
  }

  /**
   * The step results a pause or sleep continuation carries to resume, encoded
   * so a step that returned nothing keeps its entry. On a session that
   * negotiated resume_state_by_reference_v1 it leaves out what the runtime
   * recorded. Signal payloads still ride, since the runtime keeps no copy
   * of them yet.
   */
  private resumeCheckpointState(): Record<string, unknown> {
    const byReference = this.metadata[RESUME_STATE_BY_REFERENCE_V1] === 'true';
    const entries = [...this._stepCache.entries()]
      .filter(([key]) => !(byReference && this._runtimeRecorded.has(key)));
    return encodeCheckpointRecord(Object.fromEntries(entries));
  }

  /**
   * Seed HITL replay state from incoming message metadata.
   * Called by Worker.processMessage before invoking the workflow handler.
   *
   * Reads `user_response` and `pause_index` from resume metadata and caches
   * the response so the next waitForUser call at that index returns it.
   */
  loadReplayState(metadata: Record<string, string> | undefined): void {
    if (!metadata) return;

    if (metadata.signal_name && metadata.signal_payload !== undefined) {
      const cacheKey = signalCacheKey(metadata.signal_name, metadata.waiting_step || metadata.signal_name);
      let payload: unknown = metadata.signal_payload;
      try { payload = JSON.parse(metadata.signal_payload); } catch { /* string payload */ }
      this._stepCache.set(cacheKey, payload);
    }

    // First, rehydrate any historical responses from step_events. These are
    // accumulated by the emit path below and propagated through the gateway's
    // resume handler (which copies the latest workflow.paused metadata into
    // the next dispatch). Each entry is {pauseIndex -> decoded response}.
    const stepEventsStr = metadata.step_events;
    if (stepEventsStr) {
      try {
        const parsed = JSON.parse(stepEventsStr) as Record<string, string | null>;
        for (const [idxStr, value] of Object.entries(parsed)) {
          const idx = Number.parseInt(idxStr, 10);
          if (!Number.isNaN(idx)) {
            this._userResponses.set(idx, value);
          }
        }
      } catch {
        // Ignore corrupt step_events — fall back to the current pause only.
      }
    }

    // Rehydrate persistent ctx.step() cache from completed_steps metadata.
    // Any ctx.step() invocation persisted prior to the last pause is replayed
    // on resume without re-execution; step() emits workflow.step.completed
    // with cache_hit=true on each hit so the durability projection can prove
    // replay happened.
    const completedStepsStr = metadata.completed_steps;
    if (completedStepsStr) {
      try {
        const parsed = decodeCheckpointRecord(JSON.parse(completedStepsStr) as Record<string, any>);
        for (const [key, value] of Object.entries(parsed)) {
          this._stepCache.set(key, value);
        }
      } catch {
        // Best effort: ignore corrupt completed_steps
      }
    }

    const workflowStateStr = metadata.workflow_state;
    if (workflowStateStr) {
      let loaded = false;
      try {
        const parsed = JSON.parse(workflowStateStr) as Record<string, any>;
        for (const [key, value] of Object.entries(parsed)) {
          this.state.set(key, value);
        }
        loaded = true;
      } catch {
        // Best effort: ignore corrupt continuation state.
      }
      if (loaded) this._stepState?.load(workflowStateStr, metadata[WORKFLOW_STATE_THROUGH]);
    }

    // Then layer the current resume's user_response on top at its pause_index.
    const userResponse = metadata.user_response;
    if (userResponse === undefined) return;

    const pauseIndexStr = metadata.pause_index ?? '0';
    const pauseIndex = Number.parseInt(pauseIndexStr, 10);
    if (Number.isNaN(pauseIndex)) return;

    this._userResponses.set(pauseIndex, decodeUserResponse(userResponse, metadata.input_type));
  }

  setEmitter(emitter: EventEmitter): void {
    this._emitter = emitter;
  }

  setNativeWorker(worker: any): void {
    this._nativeWorker = worker;
  }

  setActivationClient(client: ActivationClient): void {
    this._activationClient = client;
  }

  /**
   * Store the workflow + run correlation IDs so waitForUser can emit
   * workflow.paused events with the correct parent/child linkage.
   * Called by Worker.processMessage before invoking a workflow handler.
   */
  setWorkflowCorrelation(workflowCid: string, runCid: string): void {
    this._workflowCid = workflowCid;
    this._runCid = runCid;
  }

  async emit(event: any): Promise<void> {
    if (!this._emitter) return;

    // Auto-fill parentCorrelationId from the correlation stack if the event
    // doesn't carry one. This matches sdk-python where the agent/lm event
    // emitters pick up the active step/function/iteration cid from context.
    if (event && (event.parentCorrelationId === null || event.parentCorrelationId === undefined)) {
      const top =
        correlationIds.getStore()?.get(this._correlationKey) ??
        this._correlationStack[this._correlationStack.length - 1];
      if (top) {
        event.parentCorrelationId = top;
      }
    }

    await this._emitter.emit(event);
  }

  /** See {@link Context.progress}. A no-op without an emitter (local/test mode). */
  progress(progress: number, options?: ProgressOptions): void {
    const report = progressReport(progress, options);
    const runCid = this._runCid ?? this.runId.slice(0, 8);
    const correlationId = this.getCurrentCorrelationId() ?? runCid;
    // A function called from a workflow sits under its step or activation,
    // as its function.started does; the dispatched component sits under the
    // run, as its lifecycle records do.
    const scope = this._correlationScopes.get(correlationId);
    this._emitter?.reportProgress(report, {
      name: scope?.name ?? (this.metadata.component_name || this.serviceName),
      correlationId,
      parentCorrelationId: scope?.parentCorrelationId ?? runCid,
    });
  }

  /** Where a nested function's events sit, for ctx.progress made inside it. */
  registerCorrelationScope(
    cid: string,
    scope: { name: string; parentCorrelationId: string },
  ): void {
    this._correlationScopes.set(cid, scope);
  }

  unregisterCorrelationScope(cid: string): void {
    this._correlationScopes.delete(cid);
  }

  /** Push a correlation id onto the stack (parent context for nested events). */
  pushCorrelation(cid: string): void {
    this._correlationStack.push(cid);
  }

  /** Pop the most recently pushed correlation id. */
  popCorrelation(): string | undefined {
    return this._correlationStack.pop();
  }

  /** Run one async branch with an isolated nested-event parent. */
  runWithCorrelation<T>(cid: string, fn: () => T | Promise<T>): T | Promise<T> {
    const ids = new Map(correlationIds.getStore()).set(this._correlationKey, cid);
    return correlationIds.run(ids, fn);
  }

  /** Top of the correlation stack — current parent for any newly emitted event. */
  getCurrentCorrelationId(): string | undefined {
    return (
      correlationIds.getStore()?.get(this._correlationKey) ??
      this._correlationStack[this._correlationStack.length - 1] ??
      this._workflowCid
    );
  }

  /** Workflow correlation id (set by Worker.processMessage for workflow dispatches). */
  getWorkflowCorrelationId(): string | undefined {
    return this._workflowCid;
  }

  /** Generate the next step name in the form `${handlerName}_${counter}`. */
  nextStepName(handlerName: string): string {
    return `${handlerName}_${this._workflowStepCounter++}`;
  }

  /**
   * Emit a `log.{level}` journal event so the Studio Logs panel is populated
   * (AGNT5-569). Mirrors the Python SDK's logging handler. Best-effort: logging
   * must never break execution, and is a no-op when no emitter is wired (local
   * / test mode).
   */
  private _emitLog(level: string, message: string, meta?: Record<string, any>): void {
    const emitter = this._emitter;
    if (!emitter) return;
    const cid = this.getCurrentCorrelationId() ?? this.runId.slice(0, 8);
    try {
      void emitter.emit(logEvent(level, this.serviceName, message, cid, null, meta));
    } catch {
      /* swallow — logging must not interfere with the run */
    }
  }

  get logger() {
    const runId = this.runId;
    // Correlation is resolved per call rather than per getter: a handler may
    // open a span after taking its logger, and the record should carry it.
    // Both ids used to go out hardcoded null, leaving every record
    // uncorrelated from its trace (AGNT5-1073).
    const emit = (level: LogLevel, message: string, meta?: Record<string, any>) => {
      const { traceId, spanId } = currentTraceCorrelation();
      // The bridge only accepts string attributes; sendNativeLog encodes the
      // rest and never lets a rejected record fail the run (AGNT5-1416). The
      // journal event keeps the caller's raw types.
      sendNativeLog(
        tryLoadNativeBindings()?.logFromTypescript,
        level,
        message,
        runId,
        traceId,
        spanId,
        meta,
      );
      this._emitLog(level, message, meta);
    };
    return {
      info: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('INFO')) return;
        console.log(`[INFO] ${message}`, meta || {});
        emit('INFO', message, meta);
      },
      error: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('ERROR')) return;
        console.error(`[ERROR] ${message}`, meta || {});
        emit('ERROR', message, meta);
      },
      warn: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('WARN')) return;
        console.warn(`[WARN] ${message}`, meta || {});
        emit('WARN', message, meta);
      },
      debug: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('DEBUG')) return;
        console.debug(`[DEBUG] ${message}`, meta || {});
        emit('DEBUG', message, meta);
      },
    };
  }

  /** Bring back what finished steps did to the state, before `loadReplayState`. */
  enableStepStateRecovery(): StepStateRecovery {
    this._stepState = new StepStateRecovery(
      this.state,
      change => {
        const done = this._stateWrites.then(change);
        this._stateWrites = done.catch(() => {});
        return done;
      },
      () => { this._stateDirty = true; },
      message => this.logger.warn(message),
    );
    return this._stepState;
  }

  async get<T>(key: string, defaultValue?: T): Promise<T | undefined> {
    this._stepState?.checkReadable(key);
    this._stepState?.noteRead(key);
    if (!this.state.has(key)) return defaultValue;
    return this.state.get(key);
  }

  async set<T>(key: string, value: T): Promise<void> {
    await this.changeState(key, value, 'set');
  }

  /**
   * After a step whose changed keys weren't recorded either, this answers
   * `false` for a key whose value may have been lost: nobody knows it existed.
   */
  async delete(key: string): Promise<boolean> {
    return this.changeState(key, null, 'delete');
  }

  enableWorkflowStatePersistence(): void {
    this._persistWorkflowState = true;
  }

  private changeState(key: string, value: unknown, operation: 'set' | 'delete'): Promise<boolean> {
    const moment = this._stepState?.moment();
    const change = this._stateWrites.then(async () => {
      if (this._persistWorkflowState) {
        if (!this._emitter) throw new Error('Workflow state requires a checkpoint emitter');
        await this._emitter.emit(workflowStateChanged(
          key, value, operation, this.metadata.component_name || 'workflow',
        ));
      }
      const existed = this.state.has(key) || (this._stepState?.isLost(key) ?? false);
      if (this._stepState && moment) {
        if (operation === 'delete') this._stepState.delete(key, moment);
        else this._stepState.set(key, value, moment);
      } else if (operation === 'delete') this.state.delete(key);
      else this.state.set(key, value);
      this._stateDirty = true;
      return existed;
    });
    // Ordering is per workflow. The caller still receives every write error.
    this._stateWrites = change.then(() => {}, () => {});
    if (moment) this._stepState?.noteWrite(moment, change);
    return change;
  }

  async persistWorkflowState(): Promise<void> {
    await this._stateWrites;
    if (!this._persistWorkflowState || !this._stateDirty) return;
    if (typeof this._nativeWorker?.persistWorkflowState !== 'function') {
      throw new Error('Workflow state persistence requires matching native SDK bindings');
    }
    await this._nativeWorker.persistWorkflowState({
      runId: this.runId,
      metadata: this.metadata,
      stateJson: JSON.stringify(Object.fromEntries(this.state)),
    });
    this._stateDirty = false;
  }

  /** @internal The position the next waitForUser call pauses at. */
  nextPauseIndex(): number {
    return this._pauseIndex;
  }

  /**
   * Pause the workflow and request user input (HITL).
   *
   * On first call: throws WaitingForUserInputError, which Worker.processMessage
   * catches and propagates as a `waiting_for_user_input` response to the
   * platform. On resume, the platform re-dispatches the workflow with the
   * user's response in metadata; loadReplayState seeds _userResponses, and
   * the next call at the matching pauseIndex returns the cached value.
   *
   * The resume cache restores the latest pause response.
   */
  async waitForUser(
    question: string,
    options?: {
      inputType?: HITLInputType;
      options?: HITLOption[];
      allowCustom?: boolean;
      skippable?: boolean;
      timeoutMs?: number;
    },
  ): Promise<string | null> {
    assertWorkflowWaitBoundary(this);
    const pauseIndex = this._pauseIndex++;

    // Resume path: response was injected from metadata before handler ran.
    if (this._userResponses.has(pauseIndex)) {
      return this._userResponses.get(pauseIndex)!;
    }

    this._stepState?.startWait();
    // First-time path: emit workflow.paused for push execution, then throw to
    // unwind the handler. Pull execution returns the pause through CompleteJob.
    //
    // The runtime's gateway tail treats `workflow.paused` as a terminal event
    // for /v1/workflows/:name/run and transitions the run to the `paused`
    // status via apply_paused. Without this emission, the /run endpoint hangs
    // until the sync deadline. Mirrors sdk-python's wait_for_input which
    // emits Paused via ctx.emit() before raising WaitingForUserInputException.
    // Pausing releases the run lease and a person may take days to answer, so
    // let other steps finish first: under a released lease they never can.
    await this._activationClient?.holdWhileInFlight(this.runId, 0, undefined, this._signal);

    const stepName = `wait_for_user_${pauseIndex}`;
    const metadata: Record<string, string> = {
      pause_reason: 'user_input_required',
      pause_index: String(pauseIndex),
      step_name: stepName,
      question,
    };
    if (options?.timeoutMs !== undefined) {
      validateSleepDuration(options.timeoutMs);
      metadata.wait_timeout_ms = String(options.timeoutMs);
    }
    if (options?.inputType) metadata.input_type = options.inputType;
    if (options?.allowCustom !== undefined) metadata.allow_custom = String(options.allowCustom);
    if (options?.skippable !== undefined) metadata.skippable = String(options.skippable);
    if (options?.options) metadata.options = JSON.stringify(options.options);

    // Persist history of completed pauses so subsequent resumes can replay
    // the full chain. CompleteJob carries this metadata onto workflow.paused,
    // and the gateway copies it onto the next dispatch.
    const stepEvents = this.answeredStepEvents();
    if (stepEvents) metadata.step_events = JSON.stringify(stepEvents);

    // Persist ctx.step() results across the pause boundary.
    const checkpointState = this.resumeCheckpointState();
    if (Object.keys(checkpointState).length > 0) {
      metadata.completed_steps = JSON.stringify(checkpointState);
    }

    // The approvals view and Studio read the question from approval.requested,
    // as Python and Go journal it. Push and pull runs both emit it.
    if (this._emitter && this._workflowCid) {
      await this._emitter.emit(approvalRequested(generateCid(), this._workflowCid, {
        stepName,
        question,
        inputType: options?.inputType,
        options: options?.options,
        allowCustom: options?.allowCustom,
        skippable: options?.skippable,
      }));
    }

    if (
      this.metadata.dispatch_mode !== 'pull' &&
      this._emitter &&
      this._workflowCid &&
      this._runCid
    ) {
      try {
        await this._emitter.emit(
          workflowPaused(this._workflowCid, this._runCid, {
            reason: 'user_input_required',
            pauseData: {
              question,
              input_type: options?.inputType,
              options: options?.options,
              pause_index: pauseIndex,
              step_name: stepName,
              allow_custom: options?.allowCustom,
              skippable: options?.skippable,
            },
            metadata,
          }),
        );
      } catch (emitErr) {
        // Best-effort: if the checkpoint write fails, we still want to throw
        // the pause exception so the handler unwinds. The /run endpoint will
        // time out rather than hang, and the caller gets a clear error.
        console.error('Failed to emit workflow.paused event:', emitErr);
      }
    }

    throw new WaitingForUserInputError({
      runId: this.runId,
      question,
      timeoutMs: options?.timeoutMs,
      inputType: options?.inputType,
      options: options?.options,
      pauseIndex,
      allowCustom: options?.allowCustom,
      skippable: options?.skippable,
      stepName,
      checkpointState,
      stepEvents,
    });
  }

  async waitForSignal<T = unknown>(signalName: string, name?: string, options?: { timeoutMs?: number }): Promise<T> {
    assertWorkflowWaitBoundary(this);
    if (!this._workflowCid) throw new ConfigurationError('ctx.waitForSignal requires a managed or workerless workflow');
    if (!signalName.trim()) throw new ConfigurationError('signalName must not be empty');
    const waitingStep = name || signalName;
    const key = signalCacheKey(signalName, waitingStep);
    if (this._stepCache.has(key)) return this._stepCache.get(key) as T;
    this._stepState?.startWait();
    // A signal may never come; let other steps finish before releasing their lease.
    await this._activationClient?.holdWhileInFlight(this.runId, 0, undefined, this._signal);
    const checkpointState = this.resumeCheckpointState();
    // Earlier answers ride along so the signal's resume doesn't ask them again.
    const stepEvents = this.answeredStepEvents();
    const metadata: Record<string, string> = {
      pause_reason: 'signal', signal_name: signalName, waiting_step: waitingStep,
      completed_steps: JSON.stringify(checkpointState),
      workflow_state: JSON.stringify(Object.fromEntries(this.state)),
      ...(this._stepState ? { [WORKFLOW_STATE_THROUGH]: JSON.stringify(this._stepState.through()) } : {}),
      ...(stepEvents ? { step_events: JSON.stringify(stepEvents) } : {}),
    };
    if (options?.timeoutMs !== undefined) {
      validateSleepDuration(options.timeoutMs);
      metadata.wait_timeout_ms = String(options.timeoutMs);
    }
    await this.persistWorkflowState();
    if (this.metadata.dispatch_mode !== 'pull' && this._emitter) {
      await this._emitter.emit(workflowPaused(this._workflowCid, this._runCid!, { reason: 'signal', pauseData: {}, metadata }));
    }
    throw new SuspensionRequestedError({ runId: this.runId, reason: 'signal', signalName, waitingStep, checkpointState, timeoutMs: options?.timeoutMs, stepEvents });
  }

  /** Run a step body inside a `workflow.step.<name>` span. Replays don't get one. */
  private runStepSpan<T>(stepName: string, fn: () => T | Promise<T>): Promise<T> {
    return withSpan(`workflow.step.${stepName}`, () => runInWorkflowStep(fn), {
      componentType: 'step',
      attributes: { run_id: this.runId, step_name: stepName },
    });
  }

  /**
   * Execute a durable step with checkpointing.
   *
   * Under `durable_activation_v1` the runtime journals the step boundary
   * itself from the activation RPCs (`workflow.step.started/completed/...`
   * keyed by the activation id), so the SDK emits no lifecycle checkpoint of
   * its own. The step body runs with the activation id as the ambient
   * correlation id so nested `function.*`, logs, and stream deltas parent to
   * that record.
   *
   * On the legacy path: runs fn(), caches result, emits checkpoints.
   * On replay: returns cached result without re-executing.
   */
  step<I, O>(declaration: DeclaredStep<I, O>, options: StepOptions<I> & { input: I }): Promise<O>;
  step<O>(declaration: DeclaredStep<void, O>, options?: StepOptions<void>): Promise<O>;
  step<T, I extends {} | null>(stepName: string, fn: (input: I) => T | Promise<T>, options: StepOptions<I> & { input: I }): Promise<T>;
  step<T>(stepName: string, fn: () => T | Promise<T>, options?: StepOptions): Promise<T>;
  async step<T, I = undefined>(
    stepName: string | DeclaredStep<I, T>,
    fn?: ((input: I) => T | Promise<T>) | StepOptions<I>,
    options?: StepOptions<I>,
  ): Promise<T> {
    refuseUnrecordedSteps(this.metadata);
    if (typeof stepName !== 'string') {
      const ordinal = nextActivationOrdinal('step') ?? this._stepCounter++;
      const { result, stableKey } = await runDeclaredStep(this, stepName, fn as StepOptions<I> | undefined, ordinal);
      this.recordRuntimeResult(stableKey, result);
      return result;
    }
    const ordinal = nextActivationOrdinal('step') ?? this._stepCounter++;
    const stepKey = stableStepKey(stepName, ordinal, options?.key);
    // The value the step hashes and its body receives, taken once, now.
    const input = normalizeStepInput(options?.input) as I;
    const body = () => (fn as (input: I) => T | Promise<T>)(input);

    if (this._activationClient) {
      const request = stepActivationRequest({
        metadata: this.metadata,
        invocationId: this.invocationId,
        runId: this.runId,
        componentName: this.metadata.component_name || this.serviceName,
        stepName,
        ordinal,
        explicitKey: options?.key,
        input,
      });
      const startMs = Date.now();
      let decision: ActivationDecision | undefined;
      const { result } = await this._activationClient.run<T>(request, () => {
        if (!decision) {
          throw new ActivationError(
            ActivationErrorCode.UnknownOutcome,
            'step activation executed without admitted authority',
          );
        }
        const admitted = decision;
        return runWithActivation(admitted, () =>
          this.runWithCorrelation(admitted.activationId, () => this.runStepSpan(stepName, body)));
      }, {
        runId: this.runId,
        encodeOutput: encodeCheckpointOutput,
        decodeOutput: value => decodeCheckpointOutput<T>(value),
        latencyMs: () => Date.now() - startMs,
        onAdmitted: admitted => { decision = admitted; },
      });
      this.recordRuntimeResult(stepKey, result);
      return result;
    }

    return this.runCachedStep(stepKey, stepName, body);
  }

  /** A step on a runtime without durable activations, kept by its key. */
  private async runCachedStep<T>(stepKey: string, stepName: string, body: () => T | Promise<T>): Promise<T> {
    // Cache hit: either same-run (local) or cross-dispatch (rehydrated from
    // workflow.paused metadata by loadReplayState). On a hit, emit a
    // workflow.step.completed event with cache_hit=true so downstream
    // projections and tests can prove the step was replayed rather than
    // re-executed. Mirrors sdk-python's durable task replay semantics.
    if (this._stepCache.has(stepKey)) {
      const cached = this._stepCache.get(stepKey);
      if (this._nativeWorker?.emitCheckpoint) {
        await this._nativeWorker.emitCheckpoint(
          this.runId,
          'workflow.step.completed',
          JSON.stringify({
            step_key: stepKey,
            step_name: stepName,
            output: cached,
            duration_ms: 0,
          }),
          this._stepCounter,
          {
            ...durableEventMetadata(this.metadata),
            cache_hit: 'true',
          },
          Date.now() * 1_000_000,
        );
      }
      return cached;
    }

    // Emit step.started checkpoint via NAPI if available
    const seqNum = this._stepCounter;
    const tsNs = Date.now() * 1_000_000;
    if (this._nativeWorker?.emitCheckpoint) {
      await this._nativeWorker.emitCheckpoint(
        this.runId,
        'workflow.step.started',
        JSON.stringify({ step_key: stepKey, step_name: stepName }),
        seqNum,
        durableEventMetadata(this.metadata),
        tsNs,
      );
    }

    // Execute the step
    const startMs = Date.now();
    const result = await this.runStepSpan(stepName, () => runCountingReads(stepKey, body));
    const durationMs = Date.now() - startMs;

    // Cache locally
    this._stepCache.set(stepKey, result);

    // Emit step.completed checkpoint
    if (this._nativeWorker?.emitCheckpoint) {
      await this._nativeWorker.emitCheckpoint(
        this.runId,
        'workflow.step.completed',
        JSON.stringify({
          step_key: stepKey,
          step_name: stepName,
          output: result,
          duration_ms: durationMs,
        }),
        seqNum + 1,
        durableEventMetadata(this.metadata),
        Date.now() * 1_000_000,
      );
    }

    return result;
  }

}

/**
 * Worker class for running AGNT5 functions with platform integration
 */
export class Worker {
  private readonly disposeProcessGuards?: () => void;
  private serviceName: string;
  private options: PlatformWorkerOptions;
  private nativeWorker: any;
  private isInitialized = false;

  constructor(serviceName: string, options: Partial<PlatformWorkerOptions> = {}) {
    if (options.containProcessErrors !== false) this.disposeProcessGuards = installProcessErrorGuards();
    this.serviceName = serviceName;
    this.options = {
      ...options,
      serviceName,
      runtime: 'standalone',
    } as PlatformWorkerOptions;
  }

  /**
   * Initialize the worker and load native bindings
   */
  private async initialize(): Promise<void> {
    if (this.isInitialized) return;

    const native = loadNativeBindings();

    // Initialize SDK. Telemetry init is idempotent (OnceCell) and quiet on the
    // happy path — only surface failures, and only in debug mode, so the
    // startup banner stays clean (see AGNT5-586).
    try {
      native.initialize(this.serviceName, this.options.serviceVersion || '0.1.0');
    } catch (error) {
      // Telemetry might already be initialized, that's okay.
      if (process.env.AGNT5_DEBUG) {
        console.warn('SDK telemetry initialization:', (error as Error).message);
      }
    }

    await autoEnableCapture();

    configurePullWorkerEnvironment(this.options);

    // Create native worker
    this.nativeWorker = new native.Worker({
      serviceName: this.serviceName,
      serviceVersion: this.options.serviceVersion,
      serviceType: this.options.serviceType || 'function',
      coordinatorEndpoint: this.options.coordinatorEndpoint ||
        process.env.AGNT5_COORDINATOR_ENDPOINT ||
        'http://localhost:34186',
      tenantId: this.options.tenantId ||
        process.env.AGNT5_PROJECT_ID,
      deploymentId: this.options.deploymentId ||
        process.env.AGNT5_DEPLOYMENT_ID,
      maxConcurrency: this.options.maxConcurrency,
      activationArtifactSha256: this.options.activationArtifactSha256 ||
        process.env.AGNT5_ACTIVATION_ARTIFACT_SHA256,
    });

    this.isInitialized = true;
  }

  /**
   * Get worker ID
   */
  get workerId(): string {
    if (!this.nativeWorker) {
      throw new Error('Worker not initialized. Call run() first.');
    }
    return this.nativeWorker.workerId;
  }

  /**
   * Get coordinator endpoint
   */
  get coordinatorEndpoint(): string {
    if (!this.nativeWorker) {
      throw new Error('Worker not initialized. Call run() first.');
    }
    return this.nativeWorker.coordinatorEndpoint;
  }

  /**
   * Get tenant ID
   */
  get tenantId(): string {
    if (!this.nativeWorker) {
      throw new Error('Worker not initialized. Call run() first.');
    }
    return this.nativeWorker.tenantId;
  }

  /**
   * Get deployment ID
   */
  get deploymentId(): string {
    if (!this.nativeWorker) {
      throw new Error('Worker not initialized. Call run() first.');
    }
    return this.nativeWorker.deploymentId;
  }

  /** Registered agents (keyed by name) for dispatch */
  private agents: Map<string, Agent> = new Map();

  /** Registered ChatBots (keyed by agent name) for webhook dispatch */
  private chatbots: Map<string, ChatBot> = new Map();

  /** In-flight invocations keyed by run_id, for cooperative cancellation. */
  private inflight: Map<string, AbortController> = new Map();

  /** The lease each in-flight invocation was handed out under. */
  private inflightLeases = new WeakMap<AbortController, string>();

  /** Invocations whose run was handed out again under a new lease. */
  private replaced = new WeakSet<AbortController>();

  /**
   * Register agents that can be dispatched by the worker.
   * Accepts both Agent and ChatBot instances. ChatBot instances
   * will have their wrapped agent registered for normal dispatch,
   * plus the ChatBot tracked for webhook routing.
   */
  registerAgents(agents: (Agent | ChatBot)[]): void {
    for (const item of agents) {
      if (item instanceof ChatBot) {
        this.chatbots.set(item.name, item);
        // Webhook dispatch resolves ChatBot instances by name.
        console.log(`Registered ChatBot for agent '${item.name}'`);
      } else {
        this.agents.set(item.name, item);
      }
    }
  }

  /**
   * Handle incoming execution requests from the platform.
   * This is a SYNC callback (returns void) — napi-rs ThreadsafeFunction cannot
   * properly handle async (Promise) return values. Instead, async processing
   * starts here and calls nativeWorker.resolveResponse() when done, which sends
   * the result back through a Rust oneshot channel.
   */
  private handleMessage(message: {
    invocationId: string;
    dispatchId?: string;
    componentName: string;
    componentType: string;
    inputJson: string;
    metadata: Record<string, string>;
  }): void {
    // Two attempts of a run have the same invocation ID and can be in flight
    // together, so each answer names the dispatch it is for. A native module
    // from an earlier version gives no dispatch ID.
    const dispatchId = message.dispatchId ?? message.invocationId;
    this.processMessage(message).then(
      (responseJson) => {
        this.nativeWorker.resolveResponse(dispatchId, responseJson);
      },
      (error) => {
        this.nativeWorker.resolveResponse(
          dispatchId,
          JSON.stringify({
            invocationId: message.invocationId,
            error: (error as Error).message || 'Unknown error',
          }),
        );
      },
    );
  }

  /**
   * Async message processing — dispatches to the appropriate component handler.
   * Wraps each dispatch with lifecycle events matching the Python SDK executor pattern:
   *   run.started → component.started → handler → component.completed/failed → run.completed/failed
   */
  private async processMessage(message: {
    invocationId: string;
    componentName: string;
    componentType: string;
    inputJson: string;
    metadata: Record<string, string>;
  }): Promise<string> {
    // The run's time was sent with the dispatch, so it counts from here.
    const arrivedMs = steadyNowMs();
    const runId = message.metadata?.run_id || message.invocationId;
    const runtime = runtimeContextFromMetadata(message.metadata);
    const isPullDispatch = message.metadata?.dispatch_mode === 'pull';
    const requiredAuthorityKeys = [
      'dispatch_mode',
      'worker_id',
      'worker_session_id',
      'lease_id',
      'lease_attempt',
    ];
    const missingAuthorityKeys = requiredAuthorityKeys.filter((key) => !message.metadata?.[key]);
    if (message.metadata?.durable_activation_v1 === 'true' && missingAuthorityKeys.length > 0) {
      console.error(
        `Durable dispatch is missing execution authority metadata: ${missingAuthorityKeys.join(', ')}`,
      );
    }

    // Per-invocation AbortController for cooperative cancellation. The cancel
    // handler aborts it when a CancelExecution arrives for this run; handlers
    // observe it via ctx.signal.
    const abortController = new AbortController();
    let detachedError: unknown;
    let active = true;
    let rejectDetached!: (error: unknown) => void;
    const detachedFailure = new Promise<never>((_resolve, reject) => { rejectDetached = reject; });
    detachedFailure.catch(() => {});
    // Set once the run's emitter exists: stops this attempt's events.
    let stopEvents = () => {};
    const executeUser = <T>(execute: () => T | Promise<T>): Promise<T> =>
      Promise.race([Promise.resolve().then(execute), detachedFailure]).catch((error: unknown) => {
        if (isPullDispatch && lostAuthority(error)) stopEvents();
        throw error;
      });
    // Node reports rejected promises after the current microtask queue and
    // detached timers on the next turn. Let those reports reach this run
    // before committing a successful or paused outcome.
    const checkExecutionOutcome = async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (detachedError !== undefined) throw detachedError;
      throwIfAborted(abortController.signal);
    };
    const onDetachedError = (error: unknown) => {
      if (!active) return false;
      if (detachedError !== undefined) return true;
      detachedError = error instanceof Error ? error : new Error(String(error));
      rejectDetached(detachedError);
      abortController.abort(detachedError);
      return true;
    };
    // The runtime hands a run out under a new lease only once the old one is
    // lost, so an attempt still running here under another lease is over. Stop
    // it, or it goes on working beside the one that replaces it. Dispatches
    // under one lease are parts of the same attempt.
    const leaseId = message.metadata?.lease_id;
    const earlier = this.inflight.get(runId);
    const earlierLeaseId = earlier && this.inflightLeases.get(earlier);
    if (earlier && leaseId && earlierLeaseId && earlierLeaseId !== leaseId) {
      this.replaced.add(earlier);
      earlier.abort();
    }
    this.inflight.set(runId, abortController);
    if (leaseId) this.inflightLeases.set(abortController, leaseId);

    // The run's root span, parented to the dispatch traceparent so the run,
    // its steps, tools and LM calls form one trace (AGNT5-1320). Project,
    // workspace and deployment ids come from the worker's telemetry identity.
    const runSpan = new Span(
      `${message.componentType}.${message.componentName}`,
      message.componentType,
      dispatchTraceParent(message.metadata) ?? undefined,
      {
        run_id: runId,
        'agnt5.invocation.id': message.invocationId,
        'agnt5.attempt': message.metadata?.attempt || '0',
      },
    );
    let runError: unknown;

    return Promise.resolve(runWithContext(
      {
        runId,
        sessionId: message.metadata?.session_id,
        userId: message.metadata?.user_id,
        correlationId: message.metadata?.correlation_id || message.invocationId,
        tenantId: message.metadata?.tenant_id,
        metadata: message.metadata,
        runtime,
        onDetachedError,
      },
      () => runInSpan(runSpan, async () => {
        // Create EventEmitter wired to NAPI worker for event emission
        // sdk-core stamps pull_completion_lifecycle_v1 only on non-streaming
        // pull assignments whose session negotiated the capability.
        const emitter = new EventEmitter(runId, durableEventMetadata(message.metadata || {}), {
          beforeTerminal: async event => {
            if (['run.completed', 'workflow.completed', 'workflow.paused'].includes(event.eventType)) await checkExecutionOutcome();
          },
          deferLifecycle:
            isPullDispatch && message.metadata?.pull_completion_lifecycle_v1 === 'true',
        });
        emitter.setWorker(this.nativeWorker);
        stopEvents = () => emitter.discard();
        // A cancelled run already has its terminal (the gateway wrote
        // run.cancelled): drop progress the moment the cancel arrives, before
        // any component failure the handler's unwinding emits could flush it.
        // An attempt that was replaced sends nothing at all: the run is the
        // new attempt's to report on.
        const onAbort = () => {
          if (this.replaced.has(abortController)) emitter.discard();
          else emitter.discardProgress();
        };
        if (abortController.signal.aborted) onAbort();
        else abortController.signal.addEventListener('abort', onAbort, { once: true });

        // Correlation IDs: run CID from run_id[:8], component CID random
        const runCid = runId.slice(0, 8);
        const parentCid = message.metadata?.parent_correlation_id || null;
        const attempt = parseInt(message.metadata?.attempt || '0', 10);
        const maxAttempts = parseInt(message.metadata?.max_attempts || '1', 10);

        // Hoisted so the catch below can log through the run's own logger.
        // ctx is scoped to the try, which is why the failure path used to fall
        // back to console.error — and console.* never reaches OTLP, so the
        // error never landed in the run's logs at all (AGNT5-1073).
        const dispatchedAtNs = BigInt(Date.now()) * 1_000_000n;
        let runLogger: Logger | undefined;

        try {
          if (isLogLevelEnabled('DEBUG')) {
            console.debug(`[DEBUG] Received ${message.componentType} execution: ${message.componentName}`);
          }

          // Parse input data
          const inputData = JSON.parse(message.inputJson);

          // Create context with emitter
          const contextMetadata: Record<string, string> = {
            ...workflowDispatchMetadata(message.metadata),
            component_type: message.componentType,
            component_name: message.metadata.component_name || message.componentName,
            activation_definition_version:
              message.metadata.activation_definition_version ||
              this.options.serviceVersion ||
              '0.1.0',
          };
          const ctx = new SimpleContext(
            message.invocationId,
            runId,
            attempt,
            this.serviceName,
            runtime,
            undefined,
            contextMetadata,
            new RunClock(contextMetadata, arrivedMs),
          );
          ctx.setEmitter(emitter);
          ctx.setSignal(abortController.signal);
          if (this.nativeWorker) {
            ctx.setNativeWorker(this.nativeWorker);
          }
          if (contextMetadata.durable_activation_v1 === 'true') {
            ctx.setActivationClient(
              new ActivationClient(new OrderedActivationTransport(
                new NativeActivationTransport(this.nativeWorker),
                () => emitter.flushLifecycle(),
              ), abortController.signal, {
                // Only a run the runtime assigned with nothing recorded skips
                // the begin; a retried or resumed run keeps the classic calls.
                stepWrites: jobUsesActivationWrites(contextMetadata),
                stepState: contextMetadata[ACTIVATION_REPLAY_EVIDENCE_V1] === 'true'
                  ? ctx.enableStepStateRecovery()
                  : undefined,
              }),
            );
          }

          // Expose the emitter + live correlation on the propagated context so
          // module-level loggers (getLogger / ContextLogger) emit log.* journal
          // events tied to this run — populates the Studio Logs panel (AGNT5-569).
          const propagated = getCurrentContext();
          if (propagated) {
            propagated.executionContext = ctx;
            propagated.emitter = emitter;
            propagated.getCorrelationId = () => ctx.getCurrentCorrelationId();
          }

          // Seed HITL replay state from incoming resume metadata (no-op on
          // fresh dispatches). Mirrors sdk-python's executors which read
          // user_response/pause_index from request.metadata on resume.
          ctx.loadReplayState(contextMetadata);

          runLogger = ctx.logger;
          ctx.logger.info(
            `run.started | ${message.componentType} ${message.componentName} | run_id=${runId}`,
          );
          recordWorkerMemory({
            phase: 'before',
            componentType: message.componentType,
            componentName: message.componentName,
          });

          // ── run.started ──
          await emitter.emit(runStarted(runCid, parentCid, {
            inputData,
            attempt,
            componentName: message.componentName,
          }));

          let result: any;
          const startTimeNs = BigInt(Date.now()) * 1_000_000n;

          switch (message.componentType) {
            case 'function': {
              const registeredFn = FunctionRegistry.get(message.componentName);
              const fn =
                registeredFn ??
                (isPromptExecutorComponent(message.componentName)
                  ? {
                      handler: async (_ctx: Context, input: any) =>
                        await executePromptWorkerInput(input),
                      options: {},
                    }
                  : undefined);
              if (!fn) {
                throw new Error(`Function not found: ${message.componentName}`);
              }

              const fnCid = generateCid();

              // ── function.started ──
              await emitter.emit(functionStarted(fnCid, runCid, {
                inputData,
                attempt,
                componentName: message.componentName,
              }));

              // Push function cid onto the correlation stack so any nested
              // agent/lm events emitted by the handler body inherit fnCid as
              // their parent (matches sdk-python's function→agent parenting).
              ctx.pushCorrelation(fnCid);
              try {
                result = await executeUser(() => fn.handler(ctx, inputData));
                if (result && typeof result[Symbol.asyncIterator] === 'function') {
                  let emitted = 0;
                  const iterator = (result as AsyncIterable<unknown>)[Symbol.asyncIterator]();
                  try {
                    while (true) {
                      const next = await executeUser(() => iterator.next());
                      if (next.done) break;
                      await emitter.emit(outputDelta(fnCid, runCid, String(next.value), emitted));
                      emitted += 1;
                    }
                  } finally {
                    // Cleanup must not delay a detached-error or cancellation response.
                    void iterator.return?.().catch(error => console.error('Stream cleanup failed', error));
                  }
                  result = { emitted };
                }
                const durationMs = Number((BigInt(Date.now()) * 1_000_000n - startTimeNs) / 1_000_000n);

                // ── function.completed ──
                await emitter.emit(functionCompleted(fnCid, runCid, {
                  outputData: result,
                  durationMs,
                  componentName: message.componentName,
                }));
              } catch (fnError) {
                const durationMs = Number((BigInt(Date.now()) * 1_000_000n - startTimeNs) / 1_000_000n);

                // ── function.failed ──
                await emitter.emit(functionFailed(fnCid, runCid, {
                  errorCode: 'FUNCTION_ERROR',
                  errorMessage: (fnError as Error).message,
                  durationMs,
                  componentName: message.componentName,
                }));
                throw fnError;
              } finally {
                ctx.popCorrelation();
              }
              break;
            }

            case 'workflow': {
              if (isPullDispatch) ctx.enableWorkflowStatePersistence();
              const wf = WorkflowRegistry.get(message.componentName);
              if (!wf) {
                throw new Error(`Workflow not found: ${message.componentName}`);
              }

              const wfCid = generateCid();

              // Expose workflow + run correlation IDs so ctx.waitForUser can
              // emit a properly-parented workflow.paused event.
              ctx.setWorkflowCorrelation(wfCid, runCid);

              // ── workflow.started ──
              await emitter.emit(workflowStarted(wfCid, runCid, {
                inputData,
                attempt,
                componentName: message.componentName,
              }));

              // Push workflow cid onto the correlation stack so direct fn()
              // calls and inline Agent.run inside the workflow handler emit
              // events parented to the workflow.
              ctx.pushCorrelation(wfCid);
              try {
                result = await executeUser(() => wf.handler(ctx, inputData));
                assertWorkflowStreamsClosed(ctx);
                await ctx.persistWorkflowState();
                const durationMs = Number((BigInt(Date.now()) * 1_000_000n - startTimeNs) / 1_000_000n);

                // ── workflow.completed ──
                await emitter.emit(workflowCompleted(wfCid, runCid, {
                  outputData: result,
                  durationMs,
                  componentName: message.componentName,
                }));
              } catch (wfError) {
                // HITL: waitForUser already emitted workflow.paused — don't
                // emit workflow.failed. Let the outer catch short-circuit
                // the run.failed emission and return a success response to
                // the coordinator (the run is in the paused status already).
                if (wfError instanceof WaitingForUserInputError ||
                    wfError instanceof DurableSleepSuspensionError ||
                    wfError instanceof SuspensionRequestedError) {
                  throw wfError;
                }

                const durationMs = Number((BigInt(Date.now()) * 1_000_000n - startTimeNs) / 1_000_000n);

                // ── workflow.failed ──
                await emitter.emit(workflowFailed(wfCid, runCid, {
                  errorCode: 'WORKFLOW_ERROR',
                  errorMessage: (wfError as Error).message,
                  durationMs,
                  componentName: message.componentName,
                }));
                throw wfError;
              } finally {
                ctx.popCorrelation();
              }
              break;
            }

            case 'agent': {
              // Inbound chat-provider event (ADR-009): route to the ChatBot
              // when the target is one AND the input is the unified inbound
              // event envelope (shape: `source` + `body`). A chatbot's agent
              // also serves direct calls, so we discriminate by shape.
              if (
                inputData.source !== undefined &&
                inputData.body !== undefined &&
                this.chatbots.has(message.componentName)
              ) {
                const chatbot = this.chatbots.get(message.componentName)!;
                const source = inputData.source as string;
                const headers = (inputData.headers || {}) as Record<string, string>;
                const body = Buffer.from(inputData.body || '', 'utf-8');
                // The envelope names the integration but carries no bot token,
                // since run input is stored with the run's history: a hosted
                // worker fetches it with its workload identity, and otherwise
                // the ChatBot's configured token is used. An older gateway's
                // `bot_token` is still honored.
                const botToken =
                  (inputData.bot_token as string | undefined) ||
                  (await defaultBotTokenSource().get(inputData.integration_id as string | undefined));

                console.log(`💬 Inbound chat event: source=${source}, bot=${message.componentName}`);

                const challengeResult = await executeUser(() => chatbot.handleWebhook(source, headers, body, botToken));
                result = challengeResult ?? {};
                break;
              }

              const agent = this.agents.get(message.componentName);
              if (!agent) {
                throw new Error(`Agent not found: ${message.componentName}`);
              }

              // Gateway chat dispatches include the durable prior messages.
              // Direct invocations retain the legacy entity-store fallback.
              const sessionId = inputData.session_id || message.metadata?.session_id || runId;
              const gatewayHistory = Array.isArray(inputData.messages)
                ? inputData.messages.map((entry: any) => ({
                    role: entry?.role || 'user',
                    content: entry?.content || '',
                  }))
                : null;
              const history = gatewayHistory
                ?? await this._loadSessionHistory(sessionId, message.componentName, message.metadata);

              // Consume the agent stream so internal events (agent.started,
              // iteration.started, tool_call.started, etc.) are forwarded to the platform.
              // Agents published as MCP tools take `{ input, session_id? }`
              // (AGENT_INPUT_SCHEMA), which the hosted MCP server forwards
              // unchanged, so a string `input` is the message too, even an
              // empty one (the schema allows it).
              const userMessage = inputData.prompt
                || inputData.message
                || (typeof inputData.input === 'string' ? inputData.input : JSON.stringify(inputData));
              let agentResult: AgentResult | undefined;

              const iterator = agent.stream(userMessage, ctx, history, { managedSpan: true })[Symbol.asyncIterator]();
              try {
                while (true) {
                  const next = await executeUser(() => iterator.next());
                  if (next.done) break;
                  const event = next.value;
                  if ('output' in event && 'toolCalls' in event && 'context' in event) {
                    agentResult = event as AgentResult;
                  } else {
                    // Forward AgentEvent to platform via emitter
                    await emitter.emit(event as AgentEvent);
                  }
                }
              } finally {
                // A pending user operation must not hold the failure response.
                void iterator.return?.().catch(error => console.error('Agent stream cleanup failed', error));
              }

              if (!agentResult) {
                throw new Error(`Agent '${message.componentName}' completed without producing a result`);
              }
              const assistantOutput = agentResult.output;
              // Citations use the journal spelling, as the Python worker does.
              // The key is left out when nothing was cited, so those outputs
              // stay byte-for-byte what they were.
              result = {
                output: assistantOutput,
                tool_calls: agentResult.toolCalls ?? [],
                ...(agentResult.citations?.length
                  ? { citations: citationsForPayload(agentResult.citations) }
                  : {}),
              };

              // Gateway chat persists the completed turn centrally. Keep the
              // legacy SDK save only for direct agent invocations.
              if (!inputData.session_history_managed) {
                const updatedMessages = [
                  ...history,
                  Message.user(userMessage),
                  Message.assistant(assistantOutput),
                ];
                await this._saveSessionHistory(sessionId, message.componentName, updatedMessages, message.metadata);
              }

              // Emit session.created so GET /v1/sessions/{id} works
              await emitter.emit({
                name: 'session.created',
                eventType: 'session.created',
                eventId: generateCid(),
                correlationId: generateCid(),
                parentCorrelationId: null,
                timestampNs: BigInt(Date.now()) * 1_000_000n,
                metadata: {
                  session_id: sessionId,
                  component_name: message.componentName,
                  session_type: 'agent',
                },
              } as unknown as AgentEvent);
              break;
            }

            case 'tool': {
              const tool = ToolRegistry.get(message.componentName);
              if (!tool) {
                throw new Error(`Tool not found: ${message.componentName}`);
              }

              const toolCid = generateCid();

              // ── tool.started ──
              await emitter.emit(toolStarted(toolCid, runCid, {
                inputData,
                attempt,
                componentName: message.componentName,
              }));

              try {
                // The run span is already `tool.<name>`; don't open a second one.
                result = await executeUser(() => tool.invoke(ctx, inputData, undefined, { span: false }));
                const durationMs = Number((BigInt(Date.now()) * 1_000_000n - startTimeNs) / 1_000_000n);

                // ── tool.completed ──
                await emitter.emit(toolCompleted(toolCid, runCid, {
                  outputData: result,
                  durationMs,
                  componentName: message.componentName,
                }));
              } catch (toolError) {
                const durationMs = Number((BigInt(Date.now()) * 1_000_000n - startTimeNs) / 1_000_000n);

                // ── tool.failed ──
                await emitter.emit(toolFailed(toolCid, runCid, {
                  errorCode: 'TOOL_ERROR',
                  errorMessage: (toolError as Error).message,
                  durationMs,
                  componentName: message.componentName,
                }));
                throw toolError;
              }
              break;
            }

            case 'scorer': {
              const scorerConfig = ScorerRegistry.get(message.componentName);
              if (!scorerConfig) {
                throw new Error(`Scorer not found: ${message.componentName}`);
              }

              const scorerRequest: import('./scorer.js').ScorerRequest = {
                output: inputData.output,
                expected: inputData.expected,
                input: inputData.input,
                trace: inputData.trace,
                config: inputData.config,
                peer_scores: inputData.peer_scores,
                trace_eval_context: inputData.trace_eval_context,
              };

              const scorerCtx: import('./scorer.js').ScorerContext = {
                runId,
                correlationId: runCid,
                attempt,
                log: (msg: string, extra?: Record<string, any>) => {
                  console.log(`[SCORER] ${msg}`, extra || {});
                },
              };

              const scorerResult = await executeUser(() => scorerConfig.handler(scorerCtx, scorerRequest));
              result = {
                score: scorerResult.score,
                passed: scorerResult.passed,
                explanation: scorerResult.explanation,
                label: scorerResult.label,
                metadata: scorerResult.metadata,
              };
              break;
            }

            default:
              throw new Error(`Unknown component type: ${message.componentType}`);
          }

          await checkExecutionOutcome();
          ctx.logger.info(
            `run.completed | ${message.componentType} ${message.componentName} | run_id=${runId}`,
          );

          // Pull terminals are fenced through CompleteJob by sdk-core. Push
          // execution retains the journal-authored terminal for compatibility.
          if (!isPullDispatch) {
            await emitter.emit(runCompleted(runCid, parentCid, {
              outputData: result,
              componentName: message.componentName,
            }));
          }

          return JSON.stringify({
            invocationId: message.invocationId,
            outputJson: JSON.stringify(result),
            eventType: 'run.completed',
          });
        } catch (error) {
          // A suspension can beat Node's detached-error notification too.
          try { await checkExecutionOutcome(); }
          catch (outcomeError) { error = outcomeError; }
          runError = error;
          const durationMs = Number(
            (BigInt(Date.now()) * 1_000_000n - dispatchedAtNs) / 1_000_000n,
          );
          const logger = runLogger ?? new ContextLogger(this.serviceName, { runId });
          const runLine = (event: string) =>
            `${event} | ${message.componentType} ${message.componentName} | ` +
            `run_id=${runId} duration_ms=${durationMs}`;
          // Cancellation already has a gateway terminal, even if the handler
          // was about to return a pause instead of observing the signal. The
          // signal is aborted again in the finally below, and abort() on an
          // aborted signal does nothing, so a repeated cancel is a no-op.
          if (abortController.signal.aborted && detachedError === undefined) {
            runError = undefined;
            runSpan.setAttribute('agnt5.cancelled', 'true');
            logger.info(`${runLine('run.cancelled')} reason=cancel_signal`);
            return JSON.stringify({
              invocationId: message.invocationId,
              outputJson: JSON.stringify({ _cancelled: true }),
              eventType: 'run.cancelled',
            });
          }
          if (error instanceof DurableSleepSuspensionError) {
            return JSON.stringify({
              invocationId: message.invocationId,
              eventType: 'workflow.paused',
              metadata: {
                component_name: message.componentName,
                component_type: message.componentType,
              },
              workerSuspension: {
                activationId: error.activationId,
                attempt: error.attempt,
                fenceToken: Array.from(error.fenceToken),
                timerKey: error.timerKey,
                readyAtMs: 0,
                inputDigest: Array.from(error.inputDigest),
                definitionDigest: Array.from(error.definitionDigest),
                continuation: Array.from(error.continuation),
                delayMs: error.delayMs,
              },
            });
          }

          if (error instanceof SuspensionRequestedError) {
            return JSON.stringify({
              invocationId: message.invocationId, eventType: 'workflow.paused',
              metadata: {
                pause_reason: error.reason, signal_name: error.signalName, waiting_step: error.waitingStep,
                completed_steps: JSON.stringify(error.checkpointState),
                ...(error.stepEvents ? { step_events: JSON.stringify(error.stepEvents) } : {}),
                ...(error.timeoutMs !== undefined ? { wait_timeout_ms: String(error.timeoutMs) } : {}),
              },
            });
          }

          // HITL: workflow.paused has already been journaled by waitForUser
          // and the run is in the `paused` status. Return a success response
          // (no `error` field) so the native layer emits a dispatch response
          // with success=true — this lets the coordinator drain the lease
          // and decrement worker load without writing any additional run
          // lifecycle events. Do NOT emit run.completed: the run is paused,
          // not completed.
          if (error instanceof WaitingForUserInputError) {
            return JSON.stringify({
              invocationId: message.invocationId,
              outputJson: JSON.stringify({
                _paused: true,
                question: error.question,
                pauseIndex: error.pauseIndex,
              }),
              eventType: 'workflow.paused',
              metadata: {
                pause_reason: 'user_input_required',
                pause_index: String(error.pauseIndex),
                ...(error.timeoutMs !== undefined ? { wait_timeout_ms: String(error.timeoutMs) } : {}),
                question: error.question,
                ...(error.stepName ? { step_name: error.stepName } : {}),
                ...(error.inputType ? { input_type: error.inputType } : {}),
                allow_custom: String(error.allowCustom),
                skippable: String(error.skippable),
                ...(error.options.length > 0 ? { options: JSON.stringify(error.options) } : {}),
                ...(error.stepEvents ? { step_events: JSON.stringify(error.stepEvents) } : {}),
                ...(Object.keys(error.checkpointState).length > 0
                  ? { completed_steps: JSON.stringify(error.checkpointState) }
                  : {}),
              },
            });
          }

          // The runtime took the run away from this attempt: its outcome is
          // settled elsewhere, so this is not a failure. A pull attempt answers
          // run.cancelled, which sdk-core takes as "release the run" and sends
          // no CompleteJob for; the lease fence would only refuse a failure,
          // and sdk-core retries a refused CompleteJob. A push attempt reports
          // as before, and the runtime fences it.
          const lost = lostAuthority(error);
          if (lost) {
            const line =
              `${runLine(lost.event)} reason=${lost.reason} ` +
              `error=${errorDetails(error).errorMessage}`;
            if (lost.event === 'run.superseded') logger.warn(line);
            else logger.info(line);
            if (isPullDispatch) {
              runError = undefined;
              runSpan.setAttribute('agnt5.attempt_ended', lost.reason);
              return JSON.stringify({
                invocationId: message.invocationId,
                outputJson: JSON.stringify({ _cancelled: true }),
                eventType: 'run.cancelled',
              });
            }
          } else {
            // Mirrors the run.completed line above. Must go through the run
            // logger rather than console.error, which is not bridged to OTLP,
            // and must sit outside the isPullDispatch guard so pull-mode
            // dispatches log their failures too. Falls back to a
            // run-scoped logger when the throw beat context creation (e.g. a
            // malformed inputJson), so those failures are attributable as well.
            logger.error(`${runLine('run.failed')} error=${(error as Error).message}`);
          }

          // The runtime's name for "don't try this run again", for every kind of worker.
          const metadata = message.metadata?.[ACTIVATION_REPLAY_EVIDENCE_V1] === 'true' && failedOnLostState(error)
            ? { workerless_retryable: 'false' }
            : undefined;

          if (!isPullDispatch) {
            try {
              await emitter.emit(runFailed(runCid, parentCid, {
                errorCode: 'EXECUTION_ERROR',
                ...errorDetails(error),
                attempt,
                maxAttempts,
                componentName: message.componentName,
                metadata,
              }));
            } catch (emitError) {
              console.error('Failed to emit run.failed event:', emitError);
            }
          }

          if (!lost) console.error(`❌ Execution failed:`, error);
          return JSON.stringify({
            invocationId: message.invocationId,
            error: errorDetails(error).errorMessage,
            errorCode: 'EXECUTION_ERROR',
            ...errorDetails(error),
            eventType: 'run.failed',
            ...(metadata ? { metadata } : {}),
          });
        } finally {
          // Pull dispatches return their terminal outcome through CompleteJob,
          // so they do not emit run.completed/run.failed through EventEmitter.
          // Flush any trailing component/session lifecycle batch first.
          try {
            try {
              await emitter.flush();
            } catch (flushError) {
              // A run whose events could not be delivered did not succeed,
              // even if it was otherwise suspending.
              runError = flushError;
              throw flushError;
            }
            recordWorkerMemory({
              phase: 'after',
              componentType: message.componentType,
              componentName: message.componentName,
            });
          } finally {
            // End the run span even when flushing fails, or it is never exported.
            finishSpan(runSpan, runError);
          }
        }
      }),
    )).finally(() => {
      abortController.abort();
      active = false;
      // A later attempt may have taken this one's place.
      if (this.inflight.get(runId) === abortController) this.inflight.delete(runId);
    });
  }

  /**
   * Load conversation history from entity storage (mirrors Python AgentContext).
   */
  private async _loadSessionHistory(
    sessionId: string,
    agentName: string,
    metadata?: Record<string, string>,
  ): Promise<Message[]> {
    const gatewayUrl = resolveGatewayUrl();
    const entityKey = `agent:${agentName}:${sessionId}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (metadata?.tenant_id) headers['X-Tenant-ID'] = metadata.tenant_id;
    if (metadata?.deployment_id) headers['X-Deployment-ID'] = metadata.deployment_id;

    // Only "not found" means an empty history. Any other failure raises: the
    // turn is saved over the whole stored history, so an empty one read from
    // an error would erase the conversation.
    const failed = (reason: string, cause?: unknown) => new StateLoadError(
      `Failed to load session history for AgentSession:${entityKey}: ${reason}`,
      { entityType: 'AgentSession', entityKey, scope: 'session', scopeId: sessionId, cause },
    );
    let resp: Response;
    try {
      resp = await fetch(`${gatewayUrl}/v1/entity/AgentSession/${entityKey}/get`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ scope: 'session', scope_id: sessionId }),
      });
    } catch (error) {
      throw failed(getErrorMessage(error), error);
    }
    if (resp.status === 404) return [];
    if (!resp.ok) throw failed(`gateway returned HTTP ${resp.status}`);
    let data: any;
    try {
      data = await resp.json();
    } catch (error) {
      throw failed(`response is not JSON: ${getErrorMessage(error)}`, error);
    }
    // The gateway answers 200 with a null state when the stored bytes aren't
    // JSON. That is a session it couldn't read, not an empty one.
    const state = data?.state;
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      throw failed('stored state is missing or unreadable');
    }
    const messages = state.messages ?? [];
    if (!Array.isArray(messages)) throw failed('stored messages are not a list');
    return messages.map((m: any) => ({ role: m?.role || 'user', content: m?.content || '' }));
  }

  /**
   * Save conversation history to entity storage (mirrors Python AgentContext).
   */
  private async _saveSessionHistory(
    sessionId: string,
    agentName: string,
    messages: Message[],
    metadata?: Record<string, string>,
  ): Promise<void> {
    const gatewayUrl = resolveGatewayUrl();
    const entityKey = `agent:${agentName}:${sessionId}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (metadata?.tenant_id) headers['X-Tenant-ID'] = metadata.tenant_id;
    if (metadata?.deployment_id) headers['X-Deployment-ID'] = metadata.deployment_id;

    const messagesData = messages.map((m) => ({
      role: m.role,
      content: m.content,
      timestamp: Date.now() / 1000,
    }));

    try {
      await fetch(`${gatewayUrl}/v1/entity/AgentSession/${entityKey}/set`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          input: {
            agent_name: agentName,
            session_id: sessionId,
            messages: messagesData,
            updated_at: Date.now() / 1000,
            turn_count: messagesData.length,
          },
          scope: 'session',
          scope_id: sessionId,
        }),
      });
    } catch {
      // Best-effort — don't fail the dispatch on save errors
    }
  }

  /**
   * Start the worker and connect to platform
   */
  async run(): Promise<void> {
    try {
    await this.initialize();

    console.log(`
🚀 AGNT5 Worker Starting
   Service: ${this.serviceName}
   Worker ID: ${this.workerId}
   Coordinator: ${this.coordinatorEndpoint}
   Tenant: ${this.tenantId}
   Deployment: ${this.deploymentId}
   Runtime: ${getRuntime()}
`);

    // Collect all registered components
    const components: Array<ComponentRegistration & { triggers?: TriggerSpec[] }> = [];

    // Functions
    for (const [name, fnConfig] of FunctionRegistry.getAll()) {
      const config: Record<string, string> = {};

      if (fnConfig.options.retries?.maxAttempts !== undefined) {
        config.max_attempts = String(fnConfig.options.retries.maxAttempts);
      }
      if (fnConfig.options.retries?.initialIntervalMs !== undefined) {
        config.initial_interval_ms = String(fnConfig.options.retries.initialIntervalMs);
      }
      if (fnConfig.options.retries?.maxIntervalMs !== undefined) {
        config.max_interval_ms = String(fnConfig.options.retries.maxIntervalMs);
      }
      if (fnConfig.options.backoff?.type) {
        config.backoff_type = fnConfig.options.backoff.type;
      }
      if (fnConfig.options.backoff?.multiplier !== undefined) {
        config.backoff_multiplier = String(fnConfig.options.backoff.multiplier);
      }
      if (fnConfig.options.timeout_ms !== undefined) {
        config.timeout_ms = String(fnConfig.options.timeout_ms);
      }

      components.push({
        name,
        componentType: 'function',
        config,
        metadata: {},
        inputSchema: serializedSchema(fnConfig.options.inputSchema),
        outputSchema: serializedSchema(fnConfig.options.outputSchema, 'output'),
      });
    }

    if (!FunctionRegistry.get(PROMPT_EXECUTOR_COMPONENT_NAME)) {
      components.push({
        name: PROMPT_EXECUTOR_COMPONENT_NAME,
        componentType: 'function',
        config: {},
        metadata: PROMPT_EXECUTOR_METADATA,
      });
    }

    // Workflows (auto-discover from registry)
    for (const [name, cfg] of WorkflowRegistry.all()) {
      const metadata: Record<string, string> = {};
      if (cfg.cron) metadata.cron = cfg.cron;
      components.push({
        name,
        componentType: 'workflow',
        config: {},
        metadata,
        inputSchema: serializedSchema(cfg.inputSchema),
        outputSchema: serializedSchema(cfg.outputSchema, 'output'),
        triggers: cfg.triggers,
      });
    }

    // Tools (auto-discover from registry)
    for (const [name, tool] of ToolRegistry.all()) {
      components.push({
        name,
        componentType: 'tool',
        config: {},
        metadata: {},
        inputSchema: serializedSchema(tool.inputSchema),
        outputSchema: serializedSchema(tool.outputSchema, 'output'),
      });
    }

    if (this.options.autoRegister) {
      for (const [name, agent] of AgentRegistry.all()) {
        if (!this.agents.has(name)) this.agents.set(name, agent);
      }
    }

    // MCP servers defined in code (AGNT5-1569) publish agents as tools; the
    // worker serves those agents without a registerAgents call.
    const mcpServers = Array.from(MCPServerRegistry.all().values()).filter(server => server.published);
    // Their views ride in this registration; past the budget it would be
    // refused whole, so say why here instead.
    checkViewsBudget(mcpServers);
    for (const server of mcpServers) {
      for (const tool of server.publishedToolList()) {
        if (tool.componentType === 'agent' && tool.target instanceof Agent && !this.agents.has(tool.componentName)) {
          this.agents.set(tool.componentName, tool.target);
        }
      }
    }

    // Agents (explicitly registered via registerAgents)
    for (const [name] of this.agents) {
      components.push({ name, componentType: 'agent', config: {}, metadata: {} });
    }

    // AGNT5-owned built-ins are routable worker capabilities, never user
    // components. Rust intercepts deterministic scorers before JS dispatch;
    // managed judge presets fall through to their SDK handlers.
    for (const name of [
      ...BUILTIN_DETERMINISTIC_SCORER_NAMES,
      ...BUILTIN_JUDGE_SCORER_NAMES,
    ]) {
      const cfg = ScorerRegistry.get(name);
      components.push({
        name,
        componentType: 'scorer',
        config: {},
        metadata: {
          source: BUILTIN_COMPONENT_SOURCE,
          ...(cfg?.scope ? { scope: cfg.scope } : {}),
          ...(cfg?.description ? { description: cfg.description } : {}),
        },
      });
    }

    // Custom scorers are ordinary user components.
    for (const [name, cfg] of ScorerRegistry.all()) {
      if (isScorer(cfg.handler)) {
        components.push({
          name,
          componentType: 'scorer',
          config: {},
          metadata: {
            scope: cfg.scope,
            description: cfg.description || '',
          },
        });
      }
    }

    // Each published MCP server registers as an "mcp" component whose
    // definition names the tools above. The platform validates it and
    // publishes the server whole or not at all.
    for (const server of mcpServers) {
      if (!validServerName(server.id)) {
        console.error(
          `MCP server ${JSON.stringify(server.id)} will be refused: its name is part of its URL, ` +
            "so use lowercase letters, digits, '-' and '_' (up to 63 characters)",
        );
      }
      components.push({
        name: server.id,
        componentType: 'mcp',
        config: {},
        metadata: {},
        definition: JSON.stringify(server.definition()),
      });
    }

    const visibleComponents = components.filter((component) => !isSystemComponentRegistration(component));
    const counts = {
      function: visibleComponents.filter(c => c.componentType === 'function').length,
      workflow: visibleComponents.filter(c => c.componentType === 'workflow').length,
      tool: visibleComponents.filter(c => c.componentType === 'tool').length,
      agent: visibleComponents.filter(c => c.componentType === 'agent').length,
      scorer: visibleComponents.filter(c => c.componentType === 'scorer').length,
      'mcp server': visibleComponents.filter(c => c.componentType === 'mcp').length,
    };
    const summary = Object.entries(counts).filter(([, n]) => n > 0).map(([t, n]) => `${n} ${t}(s)`).join(', ');
    console.log(`📦 Registered components: ${summary || 'none'}`);
    const dashboardUrl = process.env.AGNT5_DASHBOARD_URL?.trim();
    if (dashboardUrl) {
      console.log(`Dashboard: ${dashboardUrl}`);
    }

    await this.nativeWorker.setComponents(components);

    // Set message handler
    this.nativeWorker.setMessageHandler(this.handleMessage.bind(this));

    // Cooperative cancellation: Rust calls this with a run_id when a
    // CancelExecution arrives; abort the matching invocation's controller.
    this.nativeWorker.setCancelHandler((runId: string) => {
      this.inflight.get(runId)?.abort();
    });

    console.log('✓ Message handler configured');
    console.log('🔗 Connecting to platform...\n');

    // sdk-core grows the worker's slots past its base only while the event
    // loop keeps up, so tell it how late the loop runs.
    const stopLagProbe = startEventLoopLagProbe((lagMs) =>
      this.nativeWorker.reportRuntimeLag?.(lagMs),
    );

    // Run the worker (this will block until shutdown)
    try {
      await this.nativeWorker.run();
    } finally {
      stopLagProbe();
    }
    } finally {
      this.disposeProcessGuards?.();
    }
  }
}

/**
 * Detect current JavaScript runtime
 */
export function getRuntime(): 'node' | 'bun' | 'deno' | 'edge' | 'unknown' {
  // @ts-ignore
  if (typeof process !== 'undefined' && process.versions?.node) {
    // @ts-ignore
    if (typeof Bun !== 'undefined') return 'bun';
    // @ts-ignore
    if (typeof Deno !== 'undefined') return 'deno';
    return 'node';
  }
  // @ts-ignore
  if (typeof EdgeRuntime !== 'undefined') return 'edge';
  return 'unknown';
}

/**
 * Check platform connectivity
 */
export async function checkPlatformConnectivity(coordinatorUrl?: string): Promise<boolean> {
  try {
    const native = loadNativeBindings();
    const url = coordinatorUrl || process.env.AGNT5_COORDINATOR_ENDPOINT || 'http://localhost:34186';
    return await native.checkPlatformConnectivity(url);
  } catch (error) {
    console.error('Platform connectivity check failed:', error);
    return false;
  }
}

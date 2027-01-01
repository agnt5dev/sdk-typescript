import { AsyncLocalStorage } from 'node:async_hooks';

import { ActivationError, ActivationErrorCode, StateLoadError, ToolCannotPauseError } from './errors.js';
import { measureBusiness } from './core-metrics.js';
import { isControlFlow } from './control-flow.js';
import { failureRecord, recordedFailure } from './recorded-failure.js';
import { currentDisplayParentCorrelationId, runWithDisplayParent } from './display-parent-context.js';
import { normalizeStepInput } from './step-input.js';
import { STATE_CHANGES_EVIDENCE } from './step-state.js';
import type { StepStateRecovery, StepStateRun } from './step-state.js';

export const DURABLE_ACTIVATION_V1 = 'durable_activation_v1';
/**
 * The runtime records an ordinary step from one write sent after the step ran,
 * instead of a begin before it and a completion after. The worker stamps it on
 * the dispatch metadata as `"true"` when its session negotiated it.
 */
export const ACTIVATION_WRITES_V1 = 'activation_writes_v1';
/** Set to `classic` to record every step with the classic calls. */
export const ACTIVATION_WRITES_ENV = 'AGNT5_ACTIVATION_WRITES';
/** Assignment metadata the runtime sets when the run had nothing recorded. */
export const ACTIVATIONS_RECORDED = 'activations_recorded';
/**
 * How long a step runs before its start is written on its own, so a long step
 * shows as running while it runs.
 */
export const LATE_BEGIN_AFTER_MS = 1000;
const IDENTITY_DOMAIN = utf8('agnt5.activation.identity.v1\0');
const DEFINITION_DOMAIN = utf8('agnt5.activation.definition.v1\0');
const CHILD_DEFINITION_DOMAIN = utf8('agnt5.activation.child-definition.v1\0');
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
const U64_MAX = 2n ** 64n - 1n;
/** Upper bound for plaintext `input_data` rendered on a journal record. */
export const MAX_ACTIVATION_INPUT_DATA_BYTES = 64 * 1024;
const NATIVE_ACTIVATION_ERROR_PREFIX = 'AGNT5_ACTIVATION_ERROR:';

function nativeActivationError(error: unknown): ActivationError {
  if (error instanceof ActivationError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const marker = message.indexOf(NATIVE_ACTIVATION_ERROR_PREFIX);
  if (marker >= 0) {
    try {
      const detail = JSON.parse(
        message.slice(marker + NATIVE_ACTIVATION_ERROR_PREFIX.length),
      ) as {
        code?: string;
        message?: string;
        activationId?: string;
        attempt?: number;
      };
      const knownCodes = new Set<string>(Object.values(ActivationErrorCode));
      const code = knownCodes.has(detail.code || '')
        ? detail.code as (typeof ActivationErrorCode)[keyof typeof ActivationErrorCode]
        : ActivationErrorCode.UnknownOutcome;
      return new ActivationError(
        code,
        detail.message || message,
        detail.activationId || '',
        Number(detail.attempt || 0),
      );
    } catch {
      // Fall through to an unknown-outcome error with the original message.
    }
  }
  return new ActivationError(ActivationErrorCode.UnknownOutcome, message);
}

export class UInt64 {
  readonly value: bigint;

  constructor(value: bigint | number) {
    const converted = BigInt(value);
    if (converted < 0n || converted > U64_MAX) {
      throw new RangeError('UInt64 must be between 0 and 2^64 - 1');
    }
    this.value = converted;
    // Frozen, so a value shared with a step's input snapshot can't change
    // after it was hashed.
    Object.freeze(this);
  }
}

export class Float64 {
  readonly value: number;

  constructor(value: number) {
    if (!Number.isFinite(value)) {
      throw new RangeError('Float64 must be finite');
    }
    this.value = value;
    Object.freeze(this);
  }
}

export enum ActivationKind {
  Step = 1,
  Function = 2,
  Agent = Function,
  Model = 3,
  Tool = 4,
  Child = 5,
  Approval = 6,
  Timer = 7,
  Eval = 8,
}

export enum ActivationRecoveryPolicy {
  IdempotentRetry = 1,
  DurableSteps = 2,
  UnknownOutcome = 3,
  Compensate = 4,
  Fail = 5,
}

export enum ChildJoinPolicy {
  Required = 1,
  Detached = 2,
}

export interface ChildActivationLinkage {
  childKey: string;
  childRunId: string;
  childSessionId: string;
  childDefinitionDigest: Uint8Array;
  joinPolicy: ChildJoinPolicy;
}

export type ActivationDecisionKind =
  | 'EXECUTE'
  | 'REPLAY'
  | 'WAIT'
  | 'CONFLICT'
  | 'CANCELLED'
  | 'UNKNOWN_OUTCOME';

export interface BeginActivationRequest {
  projectId: string;
  runId: string;
  parentActivationId: string;
  kind: ActivationKind;
  stableKey: string;
  inputDigest: Uint8Array;
  definitionDigest: Uint8Array;
  recoveryPolicy: ActivationRecoveryPolicy;
  workerSessionId: string;
  runAuthority: Uint8Array;
  leaseAuthority: Uint8Array;
  child?: ChildActivationLinkage;
  /** Human-readable record name (step name, tool name, model id). */
  displayName: string;
  /** Optional plaintext JSON input rendered on the journal record. */
  inputData?: Uint8Array;
  /** Reader-only parent journal correlation; never part of activation identity. */
  displayParentCorrelationId?: string;
}

export interface ActivationDecision {
  kind: ActivationDecisionKind;
  activationId: string;
  attempt: number;
  acceptedJournalOffset: bigint;
  fenceToken?: Uint8Array;
  replayOutput?: Uint8Array;
  message?: string;
  /** On `UNKNOWN_OUTCOME`: the code the failure was recorded under, and its error as JSON. */
  errorCode?: string;
  errorData?: Uint8Array;
  /** On `REPLAY`, or a recorded failure: the evidence recorded with the outcome. */
  replayEvidence?: ActivationEvidence[];
}

export interface ActivationCompletionReceipt {
  activationId: string;
  attempt: number;
  acceptedJournalOffset: bigint;
  replayed?: boolean;
}

export interface ActivationFailureReceipt {
  activationId: string;
  attempt: number;
  acceptedJournalOffset: bigint;
  status: string;
  replayed?: boolean;
}

/**
 * One ordinary step recorded after it ran: its begin, the attempt it ran as,
 * when it started, and at most one outcome. With no outcome it records only
 * that the step started.
 */
export interface ActivationWrite {
  begin: BeginActivationRequest;
  attempt: number;
  startedAtMs: number;
  completed?: { output: Uint8Array; outputDigest: Uint8Array; latencyMs: number; evidence?: ActivationEvidence[] };
  failed?: {
    errorCode: string;
    errorData: Uint8Array;
    retryable: boolean;
    latencyMs: number;
    evidence?: ActivationEvidence[];
  };
}

/**
 * What became of a step write. sdk-core's queue resends a write the runtime
 * answers `RETRY` or `NOT_ATTEMPTED` itself, so neither reaches the caller.
 */
export type ActivationWriteOutcome =
  | 'WRITTEN'
  | 'REPLAYED'
  | 'DECIDED'
  | 'REFUSED'
  | 'UNSUPPORTED';

export interface ActivationWriteResult {
  outcome: ActivationWriteOutcome;
  activationId: string;
  attempt: number;
  acceptedJournalOffset: bigint;
  /** The step's status after the write, such as `COMPLETED` or `RETRY_READY`. */
  status: string;
  /** The attempt's fence, for a write with no outcome. */
  fenceToken?: Uint8Array;
  /** What a begin would answer, for `DECIDED`. */
  decision?: ActivationDecision;
  /** The activation error code, for `REFUSED`. */
  errorCode?: string;
  message?: string;
  /**
   * For `UNSUPPORTED`: an earlier send of this write got `RETRY`, no answer
   * or a timeout, so it may have been recorded. The step goes to the classic
   * calls either way, and the classic begin decides what its outcome is.
   */
  maybeWritten?: boolean;
}

export interface ActivationExecution {
  activationId: string;
  attempt: number;
  idempotencyKey: string;
}

export interface ActivationUsage {
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  latencyMs?: number;
  provider?: string;
  model?: string;
  cachedTokens?: number;
  webSearchRequests?: number;
}

export interface ActivationEvidence {
  evidenceType: string;
  payload: Uint8Array;
  sha256: Uint8Array;
}

const activationStorage = new AsyncLocalStorage<ActivationExecution & { sequences: Map<string, number> }>();
export function nextActivationOrdinal(namespace: string): number | undefined {
  const scope = activationStorage.getStore();
  if (!scope) return undefined;
  const ordinal = scope.sequences.get(namespace) ?? 0;
  scope.sequences.set(namespace, ordinal + 1);
  return ordinal;
}

export function currentActivation(): ActivationExecution | undefined {
  return activationStorage.getStore();
}

export function runWithActivation<T>(
  decision: ActivationDecision,
  execute: () => T | Promise<T>,
): T | Promise<T> {
  // The admitted activation now owns nested work. Do not leak the display
  // parent used to describe this activation into its children (e.g. tool LMs).
  return runWithDisplayParent(undefined, () => activationStorage.run({
    activationId: decision.activationId,
    attempt: decision.attempt,
    idempotencyKey: `agnt5:${decision.activationId}`,
    sequences: new Map(),
  }, execute));
}

export interface ActivationTransport {
  begin(request: BeginActivationRequest): Promise<ActivationDecision>;
  complete(request: {
    projectId: string;
    runId: string;
    activationId: string;
    attempt: number;
    fenceToken: Uint8Array;
    output: Uint8Array;
    outputDigest: Uint8Array;
    usage: ActivationUsage;
    evidence: ActivationEvidence[];
  }): Promise<ActivationCompletionReceipt>;
  fail(request: {
    projectId: string;
    runId: string;
    activationId: string;
    attempt: number;
    fenceToken: Uint8Array;
    errorCode: string;
    errorData: Uint8Array;
    retryable: boolean;
    externalOutcomeCertainty: 'UNKNOWN';
    evidence: ActivationEvidence[];
    latencyMs: number;
  }): Promise<ActivationFailureReceipt>;
  /** Record one ordinary step with a step write. Absent on older workers. */
  write?(write: ActivationWrite): Promise<ActivationWriteResult>;
  /** False once the runtime said it doesn't take step writes from this worker session. */
  writesAvailable?(workerSessionId: string): boolean;
}

/**
 * A transport that runs `beforeWrite` ahead of every activation write. The
 * worker uses it to write the emitter's batched lifecycle events first, so
 * they keep their order with the steps the runtime journals from these calls.
 */
export class OrderedActivationTransport implements ActivationTransport {
  readonly write?: (write: ActivationWrite) => Promise<ActivationWriteResult>;

  constructor(
    private readonly inner: ActivationTransport,
    private readonly beforeWrite: () => Promise<void>,
  ) {
    const innerWrite = inner.write?.bind(inner);
    if (innerWrite) {
      this.write = async write => {
        await this.beforeWrite();
        return innerWrite(write);
      };
    }
  }

  async begin(request: BeginActivationRequest): Promise<ActivationDecision> {
    await this.beforeWrite();
    return this.inner.begin(request);
  }

  async complete(request: Parameters<ActivationTransport['complete']>[0]): Promise<ActivationCompletionReceipt> {
    await this.beforeWrite();
    return this.inner.complete(request);
  }

  async fail(request: Parameters<ActivationTransport['fail']>[0]): Promise<ActivationFailureReceipt> {
    await this.beforeWrite();
    return this.inner.fail(request);
  }

  writesAvailable(workerSessionId: string): boolean {
    return this.inner.writesAvailable?.(workerSessionId) ?? Boolean(this.inner.write);
  }
}

export class NativeActivationTransport implements ActivationTransport {
  /** Present only when the native worker can send step writes. */
  readonly write?: (write: ActivationWrite) => Promise<ActivationWriteResult>;

  constructor(private readonly nativeWorker: any) {
    if (typeof nativeWorker?.writeActivation === 'function') {
      this.write = write => this.sendWrite(write);
    }
    for (const method of ['beginActivation', 'completeActivation', 'failActivation']) {
      if (typeof nativeWorker?.[method] !== 'function') {
        throw new ActivationError(
          ActivationErrorCode.DurabilityUnavailable,
          `runtime negotiated durable_activation_v1 but native worker method ${method} is unavailable`,
        );
      }
    }
  }

  async begin(request: BeginActivationRequest): Promise<ActivationDecision> {
    let response: any;
    try {
      response = await this.nativeWorker.beginActivation(request);
    } catch (error) {
      throw nativeActivationError(error);
    }
    return withReplayEvidence({
      kind: response.kind,
      activationId: response.activationId,
      attempt: Number(response.attempt),
      acceptedJournalOffset: BigInt(response.acceptedJournalOffset),
      fenceToken: optionalBytes(response.fenceToken),
      replayOutput: optionalBytes(response.replayOutput),
      message: response.message,
      errorCode: response.errorCode ?? undefined,
      errorData: optionalBytes(response.errorData),
    }, response);
  }

  async complete(request: Parameters<ActivationTransport['complete']>[0]) {
    let response: any;
    try {
      const { usage, evidence, ...identity } = request;
      response = await this.nativeWorker.completeActivation({
        ...identity,
        tokensIn: usage.tokensIn ?? 0,
        tokensOut: usage.tokensOut ?? 0,
        costUsd: usage.costUsd ?? 0,
        latencyMs: usage.latencyMs ?? 0,
        provider: usage.provider ?? '',
        model: usage.model ?? '',
        cachedTokens: usage.cachedTokens ?? 0,
        ...(usage.webSearchRequests ? { webSearchRequests: usage.webSearchRequests } : {}),
        evidence,
      });
    } catch (error) {
      throw nativeActivationError(error);
    }
    return {
      activationId: response.activationId,
      attempt: Number(response.attempt),
      acceptedJournalOffset: BigInt(response.acceptedJournalOffset),
      replayed: Boolean(response.replayed),
    };
  }

  /**
   * sdk-core's write queue turns writes off for a worker session once the
   * runtime says it doesn't take them, and warns once with what triggered it,
   * so this transport adds no warning of its own. A session that registers
   * again gets a new ID, so writes come back on when a new session negotiates
   * them.
   */
  writesAvailable(workerSessionId: string): boolean {
    if (!this.write) return false;
    return !(this.nativeWorker.activationWritesUnsupported?.(workerSessionId) ?? false);
  }

  private async sendWrite(write: ActivationWrite): Promise<ActivationWriteResult> {
    let response: any;
    try {
      response = await this.nativeWorker.writeActivation(write);
    } catch (error) {
      throw nativeActivationError(error);
    }
    const decision = response.decision;
    return {
      outcome: response.outcome,
      activationId: response.activationId,
      attempt: Number(response.attempt),
      acceptedJournalOffset: BigInt(response.acceptedJournalOffset),
      status: response.status,
      fenceToken: optionalBytes(response.fenceToken),
      decision: decision ? withReplayEvidence({
        kind: decision.kind,
        activationId: decision.activationId,
        attempt: Number(decision.attempt),
        acceptedJournalOffset: BigInt(decision.acceptedJournalOffset),
        fenceToken: optionalBytes(decision.fenceToken),
        replayOutput: optionalBytes(decision.replayOutput),
        message: decision.message,
        errorCode: decision.errorCode ?? undefined,
        errorData: optionalBytes(decision.errorData),
      }, decision) : undefined,
      errorCode: response.errorCode ?? undefined,
      message: response.message ?? undefined,
      maybeWritten: Boolean(response.maybeWritten),
    };
  }

  async fail(request: Parameters<ActivationTransport['fail']>[0]) {
    let response: any;
    try {
      response = await this.nativeWorker.failActivation(request);
    } catch (error) {
      throw nativeActivationError(error);
    }
    return {
      activationId: response.activationId,
      attempt: Number(response.attempt),
      acceptedJournalOffset: BigInt(response.acceptedJournalOffset),
      status: response.status,
      replayed: Boolean(response.replayed),
    };
  }
}

export interface StepActivationRequestOptions {
  metadata: Record<string, string>;
  invocationId: string;
  runId: string;
  componentName: string;
  stepName: string;
  ordinal: number;
  explicitKey?: string;
  input?: unknown;
}

export interface TimerActivationRequestOptions {
  metadata: Record<string, string>;
  invocationId: string;
  runId: string;
  componentName: string;
  timerKey: string;
  delayMs: number;
}

export async function stepActivationRequest(
  options: StepActivationRequestOptions,
): Promise<BeginActivationRequest> {
  const { metadata } = options;
  const projectId = metadata.project_id || metadata.tenant_id || '';
  const workerSessionId = metadata.worker_session_id || metadata.worker_id || '';
  const runAuthority = metadata.run_authority || options.invocationId;
  const leaseAuthority = metadata.lease_authority || metadata.lease_id || '';
  const definitionVersion = metadata.activation_definition_version || '';
  if (!projectId || !options.runId || !workerSessionId || !runAuthority ||
      !leaseAuthority || !options.componentName || !definitionVersion) {
    throw new ActivationError(
      ActivationErrorCode.DurabilityUnavailable,
      'durable activation requires project, run, worker-session, run, lease, and definition authority',
    );
  }
  const canonicalConfig = utf8(
    metadata.activation_definition_config || '["object",[]]',
  );
  const stableKey = stableStepKey(options.stepName, options.ordinal, options.explicitKey);
  const input = normalizeStepInput(options.input) ?? null;
  return {
    projectId,
    runId: options.runId,
    parentActivationId: currentActivation()?.activationId || metadata.parent_activation_id || '',
    kind: ActivationKind.Step,
    stableKey,
    inputDigest: await sha256(canonicalActivationValue(input)),
    definitionDigest: await activationDefinitionDigest(
      decodeSha256(metadata.activation_artifact_sha256 || ''),
      options.componentName,
      definitionVersion,
      canonicalConfig,
    ),
    recoveryPolicy: ActivationRecoveryPolicy.DurableSteps,
    workerSessionId,
    runAuthority: utf8(runAuthority),
    leaseAuthority: utf8(leaseAuthority),
    displayName: options.stepName,
    inputData: boundedInputData({
      step_name: options.stepName,
      step_key: stableKey,
      input,
    }),
  };
}

export async function timerActivationRequest(
  options: TimerActivationRequestOptions,
): Promise<BeginActivationRequest> {
  const { metadata } = options;
  const projectId = metadata.project_id || metadata.tenant_id || '';
  const workerSessionId = metadata.worker_session_id || metadata.worker_id || '';
  const runAuthority = metadata.run_authority || options.invocationId;
  const leaseAuthority = metadata.lease_authority || metadata.lease_id || '';
  const definitionVersion = metadata.activation_definition_version || '';
  if (!projectId || !options.runId || !workerSessionId || !runAuthority ||
      !leaseAuthority || !options.componentName || !definitionVersion) {
    throw new ActivationError(
      ActivationErrorCode.DurabilityUnavailable,
      'durable timer requires project, run, worker-session, run, lease, and definition authority',
    );
  }
  const canonicalConfig = utf8(
    metadata.activation_definition_config || '["object",[]]',
  );
  return {
    projectId,
    runId: options.runId,
    parentActivationId: currentActivation()?.activationId || metadata.parent_activation_id || '',
    kind: ActivationKind.Timer,
    stableKey: options.timerKey,
    inputDigest: await sha256(canonicalActivationValue({
      delay_ms: options.delayMs,
      timer_key: options.timerKey,
    })),
    definitionDigest: await activationDefinitionDigest(
      decodeSha256(metadata.activation_artifact_sha256 || ''),
      options.componentName,
      definitionVersion,
      canonicalConfig,
    ),
    recoveryPolicy: ActivationRecoveryPolicy.DurableSteps,
    workerSessionId,
    runAuthority: utf8(runAuthority),
    leaseAuthority: utf8(leaseAuthority),
    displayName: options.timerKey,
    inputData: boundedInputData({
      delay_ms: options.delayMs,
      timer_key: options.timerKey,
    }),
  };
}

/**
 * Encode a plaintext JSON rendering of an activation input for the journal
 * record, capped at 64 KiB. Oversized inputs are replaced by a truncation
 * marker so the record never carries an unbounded payload.
 */
export function boundedInputData(value: unknown): Uint8Array | undefined {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value, (_key, item) =>
      typeof item === 'bigint' ? item.toString() : item);
  } catch {
    return undefined;
  }
  if (encoded === undefined) return undefined;
  const bytes = utf8(encoded);
  if (bytes.byteLength <= MAX_ACTIVATION_INPUT_DATA_BYTES) return bytes;
  return utf8(JSON.stringify({ truncated: true, bytes: bytes.byteLength }));
}

export interface ActivationRunOptions<T> {
  encodeOutput(value: T): Uint8Array;
  decodeOutput(value: Uint8Array): T;
  latencyMs(): number;
  onAdmitted?(decision: ActivationDecision): void | Promise<void>;
  onCompleted?(
    decision: ActivationDecision,
    receipt: ActivationDecision | ActivationCompletionReceipt,
    result: T,
  ): void | Promise<void>;
  onFailed?(
    decision: ActivationDecision,
    receipt: ActivationFailureReceipt,
    error: unknown,
  ): void | Promise<void>;
  failureErrorCode?: string;
  /** Whether a failure may be retried: one answer for every error, or decided per error. */
  failureRetryable?: boolean | ((error: unknown) => boolean);
  maxAttempts?: number;
  shouldRetry?: (error: unknown) => boolean;
  retryDelay?(attempt: number): Promise<void>;
  failureExternalOutcomeCertainty?: 'UNKNOWN';
  completionUsage?(result: T): ActivationUsage;
  completionEvidence?(result: T): ActivationEvidence[] | Promise<ActivationEvidence[]>;
  failureEvidence?(error: unknown): ActivationEvidence[] | Promise<ActivationEvidence[]>;
  /** False when `execute` runs no code of the user's, which could change the workflow's state. */
  runsCode?: boolean;
  /** The run, when the request is a promise, so that a sleep that starts next waits for this call. */
  runId?: string;
}

/** Whether `AGNT5_ACTIVATION_WRITES=classic` turned step writes off. */
export function activationWritesDisabled(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.[ACTIVATION_WRITES_ENV]?.trim().toLowerCase() === 'classic';
}

/**
 * Whether a dispatch may record its steps with step writes: the session
 * negotiated `activation_writes_v1` with durable activations, the runtime
 * assigned the run with nothing recorded, and the kill switch is off. A run
 * that isn't fresh, such as a retry or a resume, keeps the classic calls,
 * because its steps may already be recorded.
 */
export function jobUsesActivationWrites(metadata: Record<string, string> | undefined): boolean {
  return !!metadata && !activationWritesDisabled() &&
    metadata[DURABLE_ACTIVATION_V1] === 'true' &&
    metadata[ACTIVATION_WRITES_V1] === 'true' &&
    metadata[ACTIVATIONS_RECORDED] === 'none';
}

/**
 * Whether the runtime takes a step write for this activation: an ordinary
 * step whose rerun is safe. Model calls, tools, children and functions keep
 * the classic calls.
 */
export function stepWriteEligible(request: BeginActivationRequest): boolean {
  return request.kind === ActivationKind.Step &&
    (request.recoveryPolicy === ActivationRecoveryPolicy.DurableSteps ||
      request.recoveryPolicy === ActivationRecoveryPolicy.IdempotentRetry) &&
    !request.child;
}

export interface ActivationClientOptions {
  /** Record this invocation's ordinary steps with step writes. */
  stepWrites?: boolean;
  /** How long a step runs before its start is written on its own. */
  lateBeginAfterMs?: number;
  /** Records what steps change in the workflow's state, and brings it back. */
  stepState?: StepStateRecovery;
}

type ActivationRunResult<T> = { result: T; receipt: ActivationDecision | ActivationCompletionReceipt };

/** What one run of a step's body produced. */
type StepRun<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** A body that ran before its step was admitted, and the attempt it ran as. */
type RanAttempt<T> = { run: StepRun<T>; attempt: number };

/**
 * How a written step's start was recorded before its outcome: by a late
 * begin write the runtime accepted, or, for a child run that needed its
 * parent active, by the classic begin.
 */
type StepStart =
  | { kind: 'written'; result: ActivationWriteResult }
  | { kind: 'classic'; decision: ActivationDecision };

function isRetryReady(status: string): boolean {
  return ['RETRY_READY', 'retry_ready'].includes(status);
}

/**
 * Whether a failed attempt is retried, and the `retryable` flag its failure
 * record carries. The classic calls and step writes decide it the same way.
 */
function failureRetryability<T>(
  options: ActivationRunOptions<T>,
  error: unknown,
  attempt: number,
): { retry: boolean; recorded: boolean } {
  // A tool that can't pause where it was called fails the same way on
  // every attempt, and a retry would run the model and the earlier tools
  // again to get there.
  const retryableOption = options.failureRetryable ?? false;
  const failureRetryable = (typeof retryableOption === 'function' ? retryableOption(error) : retryableOption)
    && !(error instanceof ToolCannotPauseError) && !isLostStateError(error);
  const retry = failureRetryable && (options.shouldRetry?.(error) ?? true) && attempt < (options.maxAttempts ?? 1);
  return { retry, recorded: options.maxAttempts === undefined ? failureRetryable : retry };
}

/** Reading a value that couldn't be brought back fails the same way every time. */
function isLostStateError(error: unknown): boolean {
  return error instanceof StateLoadError && !error.retryable;
}

/** The step's state changes as the evidence to send with its outcome. */
export async function stateEvidence(state: StepStateRun | undefined): Promise<ActivationEvidence[]> {
  const payload = state?.changes;
  return payload ? [{ evidenceType: STATE_CHANGES_EVIDENCE, payload, sha256: await sha256(payload) }] : [];
}

/** Which step it is that the state's changes belong to. */
export function identifyState(state: StepStateRun | undefined, request: BeginActivationRequest): void {
  state?.identify(`${request.parentActivationId}/${request.kind}/${request.stableKey}`, request.displayName);
}

/** Evidence for a step write, which has none of its own to send. */
async function writeEvidence(state: StepStateRun | undefined): Promise<{ evidence?: ActivationEvidence[] }> {
  const evidence = await stateEvidence(state);
  return evidence.length > 0 ? { evidence } : {};
}

/** The state changes recorded with the outcome `decision` reports. */
export function recordedState(decision: ActivationDecision): Uint8Array | undefined {
  return decision.replayEvidence?.find(item => item.evidenceType === STATE_CHANGES_EVIDENCE)?.payload;
}

/**
 * What to throw for a decision that neither runs the work nor has a result:
 * the work's own error when it already failed, so code that caught it the
 * first time catches it again.
 */
function refusedDecision<T>(decision: ActivationDecision, options: ActivationRunOptions<T>): unknown {
  const failed = recordedFailure(decision, options.failureErrorCode ?? 'STEP_FAILED');
  return failed ? failed.error : activationDecisionError(decision);
}

/** A REFUSED write raises the error the classic call would have. */
function activationWriteRefusal(result: ActivationWriteResult, activationId: string, attempt: number): ActivationError {
  const knownCodes = new Set<string>(Object.values(ActivationErrorCode));
  const code = knownCodes.has(result.errorCode || '')
    ? result.errorCode as ActivationErrorCode
    : ActivationErrorCode.UnknownOutcome;
  return new ActivationError(
    code,
    result.message || 'runtime refused the step write',
    result.activationId || activationId,
    result.attempt || attempt,
  );
}

/** A branch moving from one step to its next is briefly at zero in flight. */
const SUSPEND_QUIET_MS = 200;
/** Node treats a longer setTimeout as 1 ms, which would turn a long hold into a busy loop. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export class ActivationClient {
  private readonly inFlightByRun = new Map<string, number>();
  /** Calls whose request isn't ready. They aren't in flight yet, and only a sleep waits for them. */
  private readonly calledByRun = new Map<string, number>();
  private readonly settledWaiters = new Map<string, Set<() => void>>();
  /**
   * Set once this invocation no longer knows what its run has recorded, or
   * the runtime doesn't take step writes: every later step uses the classic
   * calls.
   */
  private stepWritesStopped: boolean;
  private readonly lateBeginAfterMs: number;
  private readonly stepState?: StepStateRecovery;
  /** The attempt a written step failed as and the runtime left retry-ready. */
  private readonly writeRetrying = new Map<string, number>();
  /**
   * The attempt this invocation last ran each written step as. Without a
   * begin, nothing else stops a second call with the same identity from
   * running the body again.
   */
  private readonly writeClaims = new Map<string, { attempt: number; running: boolean }>();
  /** Written steps still running whose start isn't recorded, by activation ID. */
  private readonly unstartedSteps = new Map<string, () => Promise<void>>();

  constructor(
    private readonly transport: ActivationTransport,
    private readonly invocationSignal?: AbortSignal,
    options: ActivationClientOptions = {},
  ) {
    this.stepWritesStopped = !options.stepWrites;
    this.lateBeginAfterMs = options.lateBeginAfterMs ?? LATE_BEGIN_AFTER_MS;
    this.stepState = options.stepState;
  }

  /**
   * Count one activation a suspension of this run must not strand. Suspending
   * releases the run lease, and a step running under a released lease can never
   * finish, so durable waits read this count before they give up the lease.
   * Returns the function that ends the count.
   */
  track(runId: string): () => void {
    return this.countIn(this.inFlightByRun, runId);
  }

  private countIn(byRun: Map<string, number>, runId: string): () => void {
    byRun.set(runId, (byRun.get(runId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (byRun.get(runId) ?? 0) - 1;
      if (remaining > 0) {
        byRun.set(runId, remaining);
      } else {
        byRun.delete(runId);
      }
      const waiters = this.settledWaiters.get(runId);
      this.settledWaiters.delete(runId);
      waiters?.forEach(wake => wake());
    };
  }

  inFlight(runId: string): number {
    return this.inFlightByRun.get(runId) ?? 0;
  }

  /**
   * A step the worker itself aborted because its invocation ended did not fail:
   * journaling that as a step failure would be a permanent outcome for work the
   * resumed run should simply run again.
   */
  private failsAsAbandoned(): boolean {
    return this.invocationSignal?.aborted ?? false;
  }

  private waitForSettled(runId: string, timeoutMs: number | undefined, signal?: AbortSignal): Promise<void> {
    return new Promise<void>(resolve => {
      const waiters = this.settledWaiters.get(runId) ?? new Set<() => void>();
      this.settledWaiters.set(runId, waiters);
      const finish = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        waiters.delete(finish);
        if (waiters.size === 0 && this.settledWaiters.get(runId) === waiters) {
          this.settledWaiters.delete(runId);
        }
        resolve();
      };
      const timer = timeoutMs === undefined ? undefined : setTimeout(finish, Math.min(timeoutMs, MAX_TIMEOUT_MS));
      waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  /**
   * Hold the run lease while activations beyond `own` are in flight. Returns the
   * milliseconds of `delayMs` left to suspend for: all of it if nothing was in
   * flight, and zero if the delay ran out here.
   *
   * A sleep has a delay, and also waits for a call made just before it. Without
   * a delay this is a question or a wait for a signal. That goes out at once
   * then, because a race may have it beside a step that never ends.
   */
  async holdWhileInFlight(
    runId: string,
    own: number,
    delayMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<number> {
    const deadline = delayMs === undefined ? undefined : Date.now() + delayMs;
    const remaining = () => (deadline === undefined ? undefined : Math.max(0, deadline - Date.now()));
    const isBusy = () => this.inFlight(runId) + (delayMs === undefined ? 0 : this.calledByRun.get(runId) ?? 0) > own;
    let waited = false;
    while (true) {
      signal?.throwIfAborted();
      const left = remaining();
      if (isBusy()) {
        if (left === 0) return 0;
        waited = true;
        await this.waitForSettled(runId, left, signal);
        continue;
      }
      if (!waited) return delayMs ?? 0;
      if (left === 0) return 0;
      waited = false;
      await new Promise(resolve => setTimeout(resolve, Math.min(SUSPEND_QUIET_MS, left ?? SUSPEND_QUIET_MS)));
      if (isBusy()) {
        waited = true;
        continue;
      }
      return remaining() ?? 0;
    }
  }

  async begin(request: BeginActivationRequest): Promise<ActivationDecision> {
    const expectedId = await activationId(
      request.projectId,
      request.runId,
      request.parentActivationId,
      request.kind,
      request.stableKey,
    );
    const decision = await this.transport.begin(request);
    if (decision.activationId !== expectedId) {
      throw new ActivationError(
        ActivationErrorCode.UnknownOutcome,
        `runtime returned activation ID ${JSON.stringify(decision.activationId)}, expected ${JSON.stringify(expectedId)}`,
        decision.activationId,
        decision.attempt,
      );
    }
    if (decision.kind === 'EXECUTE' &&
        (decision.attempt <= 0 || !decision.fenceToken?.length)) {
      throw new ActivationError(
        ActivationErrorCode.UnknownOutcome,
        'EXECUTE receipt is missing fenced authority',
        decision.activationId,
        decision.attempt,
      );
    }
    return decision;
  }

  async complete(
    request: BeginActivationRequest,
    decision: ActivationDecision,
    output: Uint8Array,
    usage: ActivationUsage,
    evidence: ActivationEvidence[] = [],
  ): Promise<ActivationCompletionReceipt> {
    const receipt = await this.transport.complete({
      projectId: request.projectId,
      runId: request.runId,
      activationId: decision.activationId,
      attempt: decision.attempt,
      fenceToken: decision.fenceToken!,
      output,
      outputDigest: await sha256(output),
      usage,
      evidence,
    });
    validateReceiptAuthority(decision, receipt, 'completion');
    return receipt;
  }

  async fail(
    request: BeginActivationRequest,
    decision: ActivationDecision,
    options: {
      errorCode: string;
      errorData: Uint8Array;
      retryable: boolean;
      externalOutcomeCertainty?: 'UNKNOWN';
      evidence?: ActivationEvidence[];
      latencyMs?: number;
    },
  ): Promise<ActivationFailureReceipt> {
    const receipt = await this.transport.fail({
      projectId: request.projectId,
      runId: request.runId,
      activationId: decision.activationId,
      attempt: decision.attempt,
      fenceToken: decision.fenceToken!,
      errorCode: options.errorCode,
      errorData: options.errorData,
      retryable: options.retryable,
      externalOutcomeCertainty: options.externalOutcomeCertainty ?? 'UNKNOWN',
      evidence: options.evidence ?? [],
      latencyMs: options.latencyMs ?? 0,
    });
    validateReceiptAuthority(decision, receipt, 'failure');
    return receipt;
  }

  async run<T>(
    called: BeginActivationRequest | Promise<BeginActivationRequest>,
    execute: () => T | Promise<T>,
    options: ActivationRunOptions<T>,
  ): Promise<ActivationRunResult<T>> {
    // Before anything is awaited, because this is open beside what the caller
    // starts next. So a caller whose request takes a while passes its promise.
    const state = this.stepState?.start({ runsCode: options.runsCode });
    let release = options.runId === undefined ? undefined : this.countIn(this.calledByRun, options.runId);
    try {
      const request = await called;
      release?.();
      release = this.track(request.runId);
      identifyState(state, request);
      if (request.child) {
        // A child needs its parent active. A written step that hasn't
        // recorded its start yet records it now, and the child waits for it.
        // Model calls and tools don't: they need no active parent.
        await this.unstartedSteps.get(request.parentActivationId)?.();
      }
      if (this.usesStepWrites(request)) {
        const written = await this.runWritten(request, execute, options, state);
        if (written) return written;
      }
      return await this.runAdmitted(request, execute, options, state);
    } finally {
      state?.end();
      release?.();
    }
  }

  /** For a call that doesn't go through `run`, in the tick it is made in. `limit` is as in `StepStateRecovery.start`. */
  startState(limit: number): StepStateRun | undefined {
    return this.stepState?.start({ limit });
  }

  private usesStepWrites(request: BeginActivationRequest): boolean {
    return !this.stepWritesStopped &&
      stepWriteEligible(request) &&
      typeof this.transport.write === 'function' &&
      (this.transport.writesAvailable?.(request.workerSessionId) ?? true);
  }

  /**
   * Run ordinary steps first and record each with one write. The runtime
   * assigned the run with nothing recorded and this worker holds its lease, so
   * a step this invocation hasn't written has no recorded state and needs no
   * begin. The runtime still decides every write against the journal; when
   * the step does have a recorded state, it writes nothing and answers what a
   * begin would have, and the step goes on with the classic calls. Returns
   * undefined when the step should begin with the classic call instead.
   */
  private async runWritten<T>(
    request: BeginActivationRequest,
    execute: () => T | Promise<T>,
    options: ActivationRunOptions<T>,
    state?: StepStateRun,
  ): Promise<ActivationRunResult<T> | undefined> {
    const id = await activationId(
      request.projectId,
      request.runId,
      request.parentActivationId,
      request.kind,
      request.stableKey,
    );
    while (true) {
      // A begin refuses a cancelled invocation before the body runs; a step
      // write has no begin, so the check is here.
      if (this.invocationSignal?.aborted) {
        throw new ActivationError(ActivationErrorCode.Cancelled, 'step invocation was cancelled', id);
      }
      const attempt = (this.writeRetrying.get(id) ?? 0) + 1;
      const claim = this.writeClaims.get(id);
      if (claim && claim.attempt >= attempt) {
        if (claim.running) {
          // The step is active under this worker, so a begin would answer
          // EXECUTE with the running attempt's fence and the body would run
          // twice. Refuse the second call as a contended one instead.
          throw new ActivationError(
            ActivationErrorCode.Contended,
            `activation is already executing in attempt ${claim.attempt}`,
            id,
            claim.attempt,
          );
        }
        // This invocation already ran the step: the classic begin replays
        // what was recorded.
        return undefined;
      }
      const owned = { attempt, running: true };
      this.writeClaims.set(id, owned);
      let written: ActivationRunResult<T> | 'retry';
      try {
        written = await this.writeAttempt(request, id, attempt, execute, options, state);
      } finally {
        owned.running = false;
      }
      if (written !== 'retry') return written;
      await options.retryDelay?.(attempt);
      if (!this.usesStepWrites(request)) return undefined;
    }
  }

  /** Run one attempt of a step's body, then record it with one write. */
  private async writeAttempt<T>(
    request: BeginActivationRequest,
    id: string,
    attempt: number,
    execute: () => T | Promise<T>,
    options: ActivationRunOptions<T>,
    state?: StepStateRun,
  ): Promise<ActivationRunResult<T> | 'retry'> {
    const admitted: ActivationDecision = {
      kind: 'EXECUTE',
      activationId: id,
      attempt,
      acceptedJournalOffset: 0n,
    };
    await options.onAdmitted?.(admitted);
    const startedAtMs = Date.now();
    const lateBegin = this.scheduleLateBegin(request, attempt, startedAtMs);
    this.unstartedSteps.set(id, lateBegin.beforeChild);
    let ran: StepRun<T>;
    try {
      ran = { ok: true, value: await measureBusiness(request.runId, () => state ? state.execute(execute) : execute()) };
    } catch (error) {
      ran = { ok: false, error };
    } finally {
      this.unstartedSteps.delete(id);
    }
    // The outcome goes after the late begin's answer, so the run's writes
    // stay in order, and a step whose start was recorded can be settled
    // under that start's fence.
    const start = await lateBegin.stop();
    if (!ran.ok && (isControlFlow(ran.error) || this.failsAsAbandoned())) throw ran.error;
    if (start?.kind === 'classic') {
      // A child run needed this step active and it was begun with the
      // classic call: settle it the same way.
      return this.runAdmitted(request, execute, options, state, { run: ran, attempt }, start.decision);
    }
    const lateStart = start?.result;

    const write: ActivationWrite = { begin: request, attempt, startedAtMs };
    let failure: unknown;
    let retry = false;
    if (ran.ok) {
      // A result that can't be encoded still closes the step, as the classic
      // path does, and isn't retried: a rerun returns the same kind of value.
      try {
        const output = options.encodeOutput(ran.value);
        write.completed = {
          output, outputDigest: await sha256(output), latencyMs: options.latencyMs(), ...await writeEvidence(state),
        };
      } catch (error) {
        failure = error;
      }
    } else {
      failure = ran.error;
    }
    if (!write.completed) {
      const retryability = ran.ok ? { retry: false, recorded: false } : failureRetryability(options, failure, attempt);
      retry = retryability.retry;
      write.failed = {
        errorCode: options.failureErrorCode ?? 'STEP_FAILED',
        errorData: failureRecord(failure),
        retryable: retryability.recorded,
        latencyMs: options.latencyMs(),
        ...await writeEvidence(state),
      };
    }

    const result = await this.transport.write!(write);
    switch (result.outcome) {
      case 'WRITTEN':
      case 'REPLAYED': {
        if ((result.activationId && result.activationId !== id) || result.attempt !== attempt) {
          throw new ActivationError(
            ActivationErrorCode.UnknownOutcome,
            'runtime returned an invalid step write receipt',
            result.activationId || id,
            result.attempt,
          );
        }
        const replayed = result.outcome === 'REPLAYED';
        if (write.failed) {
          await options.onFailed?.(admitted, {
            activationId: id,
            attempt,
            acceptedJournalOffset: result.acceptedJournalOffset,
            status: result.status,
            replayed,
          }, failure);
          if (isRetryReady(result.status)) state?.keepForRetry();
          if (retry && isRetryReady(result.status)) {
            this.writeRetrying.set(id, attempt);
            return 'retry';
          }
          throw failure;
        }
        const value = (ran as { ok: true; value: T }).value;
        const receipt: ActivationCompletionReceipt = {
          activationId: id,
          attempt,
          acceptedJournalOffset: result.acceptedJournalOffset,
          replayed,
        };
        await options.onCompleted?.(admitted, receipt, value);
        return { result: value, receipt };
      }
      case 'UNSUPPORTED': {
        // The runtime doesn't take step writes: record the step with the
        // classic calls. An earlier send may have landed (maybeWritten), so
        // the classic begin decides whether the body's outcome still stands.
        this.stepWritesStopped = true;
        // Skip the begin only when no send of the outcome can have landed. A
        // landed outcome settled the step with its own latency, and the
        // runtime replays a settled step only for a completion that matches
        // it exactly; a completion sent now recomputes the latency and gets a
        // payload conflict. The begin replays what was recorded instead.
        if (lateStart && !result.maybeWritten) {
          // The step is already active under this attempt, and a begin would
          // answer EXECUTE with the same fence: settle it under that fence.
          return this.runAdmitted(request, execute, options, state, { run: ran, attempt }, {
            kind: 'EXECUTE',
            activationId: id,
            attempt,
            acceptedJournalOffset: lateStart.acceptedJournalOffset,
            fenceToken: lateStart.fenceToken,
          });
        }
        return this.runAdmitted(request, execute, options, state, { run: ran, attempt });
      }
      case 'DECIDED': {
        // The step has a recorded state this invocation didn't know about,
        // so it no longer knows what the run has recorded.
        // sdk-core's write queue logs the DECIDED answer at info; this
        // client adds no line of its own.
        this.stepWritesStopped = true;
        const decision = result.decision;
        if (!decision) {
          throw new ActivationError(
            ActivationErrorCode.UnknownOutcome,
            'DECIDED step write is missing its decision',
            id,
            attempt,
          );
        }
        if (decision.activationId !== id) {
          throw new ActivationError(
            ActivationErrorCode.UnknownOutcome,
            `runtime returned activation ID ${JSON.stringify(decision.activationId)}, expected ${JSON.stringify(id)}`,
            decision.activationId,
            decision.attempt,
          );
        }
        // EXECUTE carries no fence: nothing is recorded for the attempt that
        // ran. Begin the step; the body's outcome stands only if the begin
        // admits the attempt that ran.
        if (decision.kind === 'EXECUTE') return this.runAdmitted(request, execute, options, state, { run: ran, attempt });
        if (decision.kind === 'REPLAY') return this.replay(decision, options, state);
        await state?.apply(recordedState(decision), decision.acceptedJournalOffset);
        throw refusedDecision(decision, options);
      }
      case 'REFUSED':
        throw activationWriteRefusal(result, id, attempt);
      default:
        throw new ActivationError(
          ActivationErrorCode.UnknownOutcome,
          `runtime returned an unexpected step write outcome ${JSON.stringify(result.outcome)}`,
          id,
          attempt,
        );
    }
  }

  /**
   * Write a step's start on its own once it has run for `lateBeginAfterMs`,
   * so a long step shows as running, and from then on a crash spends the
   * attempt as it does with a begin.
   *
   * `beforeChild` records the start at once, for a child run that needs its
   * parent active. If the runtime doesn't record it under this attempt, the
   * step is begun with the classic call instead, and if that begin fails too,
   * `beforeChild` rejects and the child never begins. `stop` cancels the timer
   * and says how the start was recorded, if it was.
   */
  private scheduleLateBegin(
    request: BeginActivationRequest,
    attempt: number,
    startedAtMs: number,
  ): { beforeChild(): Promise<void>; stop(): Promise<StepStart | undefined> } {
    let sent: Promise<ActivationWriteResult | undefined> | undefined;
    let classic: Promise<ActivationDecision | undefined> | undefined;
    const send = () => {
      clearTimeout(timer);
      sent ??= this.invocationSignal?.aborted
        ? Promise.resolve(undefined)
        : this.transport.write!({ begin: request, attempt, startedAtMs }).then(
          result => {
            // The step has a recorded state this invocation didn't know
            // about, or the runtime doesn't take writes: later steps use the
            // classic calls. The outcome write still goes and gets the same
            // answer, which settles this step.
            if (result.outcome === 'DECIDED' || result.outcome === 'UNSUPPORTED') {
              this.stepWritesStopped = true;
            }
            return result;
          },
          // A late begin that fails changes nothing: the outcome write still
          // goes, and settles the step either way.
          () => undefined,
        );
      return sent;
    };
    const started = (result: ActivationWriteResult | undefined) =>
      (result?.outcome === 'WRITTEN' || result?.outcome === 'REPLAYED') &&
      result.attempt === attempt && !!result.fenceToken?.length;
    const timer = setTimeout(send, this.lateBeginAfterMs);
    return {
      beforeChild: async () => {
        if (started(await send())) return;
        // The runtime didn't record the start under this attempt (DECIDED,
        // UNSUPPORTED, REFUSED or no answer), so the child would find its
        // parent inactive. Begin the step with the classic call. A begin that
        // doesn't admit it isn't kept: the child's own begin goes ahead and
        // the runtime decides it, and this step's outcome write later gets
        // the same decision. A begin that fails fails the child call, since
        // the runtime may not have the parent as active; the next child
        // begins the step again.
        classic ??= this.begin(request).then(
          decision => (decision.kind === 'EXECUTE' ? decision : undefined),
          error => {
            classic = undefined;
            throw error;
          },
        );
        await classic;
      },
      stop: async () => {
        clearTimeout(timer);
        // The child call already raised a begin that failed.
        const decision = await classic?.catch(() => undefined);
        if (decision) return { kind: 'classic', decision };
        const result = await sent;
        return result && started(result) ? { kind: 'written', result } : undefined;
      },
    };
  }

  /** Record a failed execution and tell the caller's onFailed hook. */
  private async failExecution<T>(
    request: BeginActivationRequest,
    decision: ActivationDecision,
    options: ActivationRunOptions<T>,
    error: unknown,
    retryable: boolean,
    state?: StepStateRun,
  ): Promise<ActivationFailureReceipt> {
    const receipt = await this.fail(request, decision, {
      errorCode: options.failureErrorCode ?? 'STEP_FAILED',
      errorData: failureRecord(error),
      retryable,
      externalOutcomeCertainty: options.failureExternalOutcomeCertainty ?? 'UNKNOWN',
      evidence: [...await options.failureEvidence?.(error) ?? [], ...await stateEvidence(state)],
      latencyMs: options.latencyMs(),
    });
    if (isRetryReady(receipt.status)) state?.keepForRetry();
    await options.onFailed?.(decision, receipt, error);
    return receipt;
  }

  /** A REPLAY decision: the recorded result, without running anything. */
  private async replay<T>(
    decision: ActivationDecision,
    options: ActivationRunOptions<T>,
    state?: StepStateRun,
  ): Promise<ActivationRunResult<T>> {
    if (!decision.replayOutput) {
      throw new ActivationError(
        ActivationErrorCode.UnknownOutcome,
        'REPLAY receipt is missing its canonical output',
        decision.activationId,
        decision.attempt,
      );
    }
    await options.onAdmitted?.(decision);
    const result = options.decodeOutput(decision.replayOutput);
    await state?.apply(recordedState(decision), decision.acceptedJournalOffset);
    await options.onCompleted?.(decision, decision, result);
    return { result, receipt: decision };
  }

  /**
   * Record a step with the classic calls: begin, run, then complete or fail.
   * `admitted` is an attempt already active under this worker, which needs
   * no begin.
   *
   * A body that already ran, before a step write turned out not to apply, is
   * passed in `ran`. Its outcome is recorded only when the runtime admits the
   * attempt it ran as; a recorded result is replayed. Any other attempt means
   * an earlier write of it may have landed, such as a failure left
   * retry-ready, so the body runs again as the admitted attempt, as an
   * ordinary retry would.
   */
  private async runAdmitted<T>(
    request: BeginActivationRequest,
    execute: () => T | Promise<T>,
    options: ActivationRunOptions<T>,
    state?: StepStateRun,
    ran?: RanAttempt<T>,
    admitted?: ActivationDecision,
  ): Promise<ActivationRunResult<T>> {
    while (true) {
    const decision = admitted ?? await this.begin(request);
    admitted = undefined;
    if (decision.kind === 'REPLAY') return this.replay(decision, options, state);
    if (decision.kind !== 'EXECUTE') {
      await state?.apply(recordedState(decision), decision.acceptedJournalOffset);
      throw refusedDecision(decision, options);
    }
    const prior = ran?.attempt === decision.attempt ? ran.run : undefined;
    ran = undefined;
    await options.onAdmitted?.(decision);

    let result: T;
    try {
      if (prior) {
        if (!prior.ok) throw prior.error;
        result = prior.value;
      } else {
        result = await measureBusiness(request.runId, () => state ? state.execute(execute) : execute());
      }
    } catch (error) {
      if (isControlFlow(error) || this.failsAsAbandoned()) throw error;
      const { retry, recorded } = failureRetryability(options, error, decision.attempt);
      const receipt = await this.failExecution(request, decision, options, error, recorded, state);
      if (retry && isRetryReady(receipt.status)) {
        await options.retryDelay?.(decision.attempt);
        continue;
      }
      throw error;
    }

    // A result that can't be encoded must still close the activation, or the
    // runtime waits on it and a caller may run the handler again. Running it
    // again returns the same kind of value, so the failure is not retryable.
    let output: Uint8Array;
    try {
      output = options.encodeOutput(result);
    } catch (error) {
      await this.failExecution(request, decision, options, error, false, state);
      throw error;
    }
    const receipt = await this.complete(
      request,
      decision,
      output,
      {
        ...options.completionUsage?.(result),
        latencyMs: options.latencyMs(),
      },
      [...await options.completionEvidence?.(result) ?? [], ...await stateEvidence(state)],
    );
    await options.onCompleted?.(decision, receipt, result);
    return { result, receipt };
    }
  }
}

export async function activationRequestFromContext(
  context: {
    invocationId: string;
    runId: string;
    serviceName: string;
    metadata?: Record<string, string>;
  },
  options: {
    kind: ActivationKind;
    stableKey: string;
    input: unknown;
    recoveryPolicy: ActivationRecoveryPolicy;
    definitionDigest?: Uint8Array;
    child?: ChildActivationLinkage;
    /** Record name; defaults to the stable key. */
    displayName?: string;
    /** Plaintext record input; defaults to `input`. */
    inputData?: unknown;
  },
): Promise<BeginActivationRequest> {
  const metadata = context.metadata || {};
  // As steps do: an undefined property (an optional field not set yet) is
  // dropped, as JSON would drop it, instead of failing the canonical encoding.
  const input = normalizeStepInput(options.input);
  const projectId = metadata.project_id || metadata.tenant_id || '';
  const workerSessionId = metadata.worker_session_id || metadata.worker_id || '';
  const runAuthority = metadata.run_authority || context.invocationId;
  const leaseAuthority = metadata.lease_authority || metadata.lease_id || '';
  const componentName = metadata.component_name || context.serviceName;
  const definitionVersion = metadata.activation_definition_version || '';
  if (!projectId || !context.runId || !workerSessionId || !runAuthority ||
      !leaseAuthority || !componentName || !definitionVersion) {
    throw new ActivationError(
      ActivationErrorCode.DurabilityUnavailable,
      'durable activation requires project, run, worker-session, run, lease, component, and definition authority',
    );
  }
  return {
    projectId,
    runId: context.runId,
    parentActivationId: currentActivation()?.activationId || metadata.parent_activation_id || '',
    kind: options.kind,
    stableKey: options.stableKey,
    inputDigest: await sha256(canonicalActivationValue(input)),
    definitionDigest: options.definitionDigest ?? await activationDefinitionDigest(
      decodeSha256(metadata.activation_artifact_sha256 || ''),
      componentName,
      definitionVersion,
      utf8(metadata.activation_definition_config || '["object",[]]'),
    ),
    recoveryPolicy: options.recoveryPolicy,
    workerSessionId,
    runAuthority: utf8(runAuthority),
    leaseAuthority: utf8(leaseAuthority),
    child: options.child,
    displayName: options.displayName ?? options.stableKey,
    displayParentCorrelationId: currentDisplayParentCorrelationId(),
    inputData: boundedInputData(
      options.inputData !== undefined ? options.inputData : input,
    ),
  };
}

export async function childActivationRequestFromContext(
  context: {
    invocationId: string;
    runId: string;
    serviceName: string;
    metadata?: Record<string, string>;
  },
  options: {
    childName: string;
    stableKey: string;
    input: unknown;
    joinPolicy?: ChildJoinPolicy;
    displayName?: string;
    inputData?: unknown;
  },
): Promise<BeginActivationRequest> {
  if (!options.childName.trim() || !options.stableKey.trim()) {
    throw new ActivationError(
      ActivationErrorCode.InvalidArgument,
      'childName and stableKey are required',
    );
  }
  const base = await activationRequestFromContext(context, {
    kind: ActivationKind.Child,
    stableKey: options.stableKey,
    input: options.input,
    recoveryPolicy: ActivationRecoveryPolicy.DurableSteps,
    displayName: options.displayName ?? options.childName,
    inputData: options.inputData,
  });
  const childDefinitionDigest = await sha256(concatBytes(
    CHILD_DEFINITION_DOMAIN,
    frame(base.definitionDigest),
    frame(utf8(options.childName)),
  ));
  const logicalId = await activationId(
    base.projectId,
    base.runId,
    base.parentActivationId,
    ActivationKind.Child,
    options.stableKey,
  );
  const suffix = logicalId.replace(/^actv1_/, '');
  const linkage: ChildActivationLinkage = {
    childKey: options.stableKey,
    childRunId: `child_${suffix}`,
    childSessionId: context.metadata?.session_id || `session_${suffix}`,
    childDefinitionDigest,
    joinPolicy: options.joinPolicy ?? ChildJoinPolicy.Required,
  };
  return { ...base, definitionDigest: childDefinitionDigest, child: linkage };
}

export function canonicalActivationValue(value: unknown): Uint8Array {
  return utf8(JSON.stringify(canonicalValue(value)));
}

export async function activationDefinitionDigest(
  artifactSha256: Uint8Array,
  componentName: string,
  definitionVersion: string,
  canonicalConfig: Uint8Array,
): Promise<Uint8Array> {
  if (artifactSha256.length !== 32) {
    throw new ActivationError(
      ActivationErrorCode.InvalidArgument,
      'activation artifact SHA-256 must contain exactly 32 bytes',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(canonicalConfig));
  } catch (error) {
    throw new ActivationError(
      ActivationErrorCode.InvalidArgument,
      'activation definition config is not valid canonical JSON',
    );
  }
  if (!bytesEqual(utf8(JSON.stringify(parsed)), canonicalConfig)) {
    throw new ActivationError(
      ActivationErrorCode.InvalidArgument,
      'activation definition config is not canonically encoded',
    );
  }
  return sha256(concatBytes(
    DEFINITION_DOMAIN,
    ...[
      artifactSha256,
      utf8(componentName),
      utf8(definitionVersion),
      utf8(DURABLE_ACTIVATION_V1),
      canonicalConfig,
    ].map(frame),
  ));
}

export async function activationId(
  projectId: string,
  runId: string,
  parentActivationId: string,
  kind: ActivationKind,
  stableKey: string,
): Promise<string> {
  const kindBytes = new Uint8Array(4);
  new DataView(kindBytes.buffer).setUint32(0, kind, false);
  const encoded = concatBytes(
    IDENTITY_DOMAIN,
    frame(utf8(projectId)),
    frame(utf8(runId)),
    frame(utf8(parentActivationId)),
    kindBytes,
    frame(utf8(stableKey)),
  );
  return `actv1_${base64Url(await sha256(encoded))}`;
}

/**
 * Throw when this worker's own settings keep it from recording steps. The
 * native layer names the cause in the dispatch. Without it, the runtime offers
 * no durable steps or there is no worker, and steps run unrecorded.
 */
export function refuseUnrecordedSteps(metadata: Record<string, string> | undefined): void {
  const cause = metadata?.durable_activation_unavailable;
  if (!cause) return;
  throw new ActivationError(
    ActivationErrorCode.DurabilityUnavailable,
    `this worker can't record steps or pauses, so a restart would run them again: ${cause}`,
  );
}

export function stableStepKey(stepName: string, ordinal: number, explicitKey?: string): string {
  if (!stepName) {
    throw new ActivationError(ActivationErrorCode.InvalidArgument, 'step name cannot be empty');
  }
  if (explicitKey !== undefined) {
    if (!explicitKey) {
      throw new ActivationError(
        ActivationErrorCode.InvalidArgument,
        'explicit step key cannot be empty',
      );
    }
    return `step:${stepName}:${explicitKey}`;
  }
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new ActivationError(
      ActivationErrorCode.InvalidArgument,
      'sequential step ordinal must be a non-negative safe integer',
    );
  }
  return `step:${stepName}:${ordinal}`;
}

export function decodeSha256(value: string): Uint8Array {
  if (!value) {
    throw new ActivationError(
      ActivationErrorCode.DurabilityUnavailable,
      'activation artifact SHA-256 is unavailable',
    );
  }
  let decoded: Uint8Array | undefined;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    decoded = Uint8Array.from(value.match(/../g)!, part => Number.parseInt(part, 16));
  } else {
    try {
      const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
      decoded = Uint8Array.from(atob(padded), char => char.charCodeAt(0));
    } catch {
      decoded = undefined;
    }
  }
  if (decoded?.length === 32) return decoded;
  throw new ActivationError(
    ActivationErrorCode.InvalidArgument,
    'activation artifact SHA-256 must encode exactly 32 bytes',
  );
}

export async function sha256(value: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new ActivationError(
      ActivationErrorCode.DurabilityUnavailable,
      'Web Crypto SHA-256 is unavailable in this JavaScript runtime',
    );
  }
  return new Uint8Array(await subtle.digest('SHA-256', value));
}

function canonicalValue(value: unknown): unknown[] {
  if (value === null) return ['null'];
  if (typeof value === 'boolean') return ['bool', value];
  if (value instanceof UInt64) return ['u64', value.value.toString()];
  if (value instanceof Float64) return canonicalFloat64(value.value);
  if (typeof value === 'bigint') {
    if (value < I64_MIN || value > I64_MAX) {
      throw invalidValue('canonical activation bigint exceeds signed 64-bit range');
    }
    return ['i64', value.toString()];
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw invalidValue('canonical activation values reject NaN and infinity');
    }
    if (Object.is(value, -0)) return canonicalFloat64(value);
    if (Number.isSafeInteger(value)) return ['i64', value.toString()];
    return canonicalFloat64(value);
  }
  if (typeof value === 'string') {
    validateUnicode(value);
    return ['string', value];
  }
  if (value instanceof Uint8Array) return ['bytes', base64Url(value)];
  if (Array.isArray(value)) return ['array', value.map(canonicalValue)];
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw invalidValue(`unsupported canonical activation value type ${prototype?.constructor?.name ?? 'object'}`);
    }
    const record = value as Record<string, unknown>;
    return ['object', Object.keys(record).sort().map(key => {
      validateUnicode(key);
      return [key, canonicalValue(record[key])];
    })];
  }
  throw invalidValue(`unsupported canonical activation value type ${typeof value}`);
}

export function activationDecisionError(decision: ActivationDecision): ActivationError {
  const codes: Record<Exclude<ActivationDecisionKind, 'EXECUTE' | 'REPLAY'>, ActivationErrorCode> = {
    WAIT: ActivationErrorCode.Contended,
    CONFLICT: ActivationErrorCode.NonDeterministicReplay,
    CANCELLED: ActivationErrorCode.Cancelled,
    UNKNOWN_OUTCOME: ActivationErrorCode.UnknownOutcome,
  };
  const messages: Record<Exclude<ActivationDecisionKind, 'EXECUTE' | 'REPLAY'>, string> = {
    WAIT: 'activation is already executing',
    CONFLICT: 'stable step key was reused with different input or definition',
    CANCELLED: 'activation was cancelled',
    UNKNOWN_OUTCOME: 'activation has an unknown external outcome',
  };
  const kind = decision.kind as Exclude<ActivationDecisionKind, 'EXECUTE' | 'REPLAY'>;
  return new ActivationError(
    codes[kind] ?? ActivationErrorCode.UnknownOutcome,
    decision.message || messages[kind] || 'runtime returned an invalid decision',
    decision.activationId,
    decision.attempt,
  );
}

function validateReceiptAuthority(
  decision: ActivationDecision,
  receipt: ActivationCompletionReceipt | ActivationFailureReceipt,
  receiptKind: string,
): void {
  if (receipt.activationId !== decision.activationId || receipt.attempt !== decision.attempt) {
    throw new ActivationError(
      ActivationErrorCode.UnknownOutcome,
      `runtime returned a ${receiptKind} receipt for different activation authority`,
      decision.activationId,
      decision.attempt,
    );
  }
}

function invalidValue(message: string): ActivationError {
  return new ActivationError(ActivationErrorCode.InvalidArgument, message);
}

function canonicalFloat64(value: number): unknown[] {
  const bits = new Uint8Array(8);
  const view = new DataView(bits.buffer);
  view.setFloat64(0, value === 0 ? 0 : value, false);
  return ['f64', [...bits].map(byte => byte.toString(16).padStart(2, '0')).join('')];
}

function validateUnicode(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isFinite(next) || next < 0xdc00 || next > 0xdfff) {
        throw invalidValue('canonical activation strings must contain valid UTF-8');
      }
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw invalidValue('canonical activation strings must contain valid UTF-8');
    }
  }
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function frame(value: Uint8Array): Uint8Array {
  const length = new Uint8Array(8);
  new DataView(length.buffer).setBigUint64(0, BigInt(value.length), false);
  return concatBytes(length, value);
}

function concatBytes(...values: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(values.reduce((length, value) => length + value.length, 0));
  let offset = 0;
  for (const value of values) {
    output.set(value, offset);
    offset += value.length;
  }
  return output;
}

function base64Url(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * `decision` with the evidence recorded beside its outcome. Hidden from logs
 * and `inspect`, because it can hold what a workflow keeps in its state.
 */
function withReplayEvidence(decision: ActivationDecision, response: any): ActivationDecision {
  const items: any[] = response.replayEvidence ?? [];
  if (items.length === 0) return decision;
  const replayEvidence: ActivationEvidence[] = items.map(item => ({
    evidenceType: String(item.evidenceType),
    payload: optionalBytes(item.payload) ?? new Uint8Array(),
    sha256: optionalBytes(item.sha256) ?? new Uint8Array(),
  }));
  return Object.defineProperty(decision, 'replayEvidence', { value: replayEvidence, enumerable: false });
}

function optionalBytes(value: unknown): Uint8Array | undefined {
  if (value === undefined || value === null) return undefined;
  return value instanceof Uint8Array ? value : Uint8Array.from(value as ArrayLike<number>);
}

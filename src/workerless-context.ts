import { decodeUserResponse } from './hitl-response.js';
import type { DeclaredStep } from './step.js';
import { ActivationError, ActivationErrorCode } from './errors.js';
import { SuspensionRequestedError, WaitingForUserInputError } from './errors.js';
import { approvalRequested, generateCid } from './events.js';
import { Questions } from './questions.js';
import { runInWorkflowStep, assertWorkflowWaitBoundary, assertWorkflowStreamsClosed } from './step-scope.js';
import type { HITLInputType, HITLOption } from './errors.js';
import { emptyRuntimeContext } from './runtime-context.js';
import type { RuntimeContext } from './runtime-context.js';
import type { Context, Logger, StepOptions } from './types.js';
import { normalizeStepInput } from './step-input.js';
import { callerFromMetadata } from './caller.js';
import type { Caller } from './caller.js';
import { progressReport } from './progress.js';
import type { ProgressOptions } from './progress.js';
import { throwIfAborted } from './cancellation.js';
import { isControlFlow } from './control-flow.js';
import { isReadInStep, readRunTimeByName, runCountingReads, RunClock } from './run-clock.js';
import { callLabel, runInsideStep, READ_IN_STEP, SavedSteps } from './step-identity.js';
import type { StepCall } from './step-identity.js';

export interface WorkerlessContextOptions {
  checkpoints?: Record<string, unknown>;
  runtime?: RuntimeContext;
  workerlessDeadlineMs?: number;
  workerlessYieldBeforeMs?: number;
  metadata?: Record<string, string>;
  /** @internal The steady clock when the invocation arrived. */
  arrivedMs?: number;
}

export interface WorkerlessEmittedEvent {
  event_type: string;
  data: unknown;
  metadata?: Record<string, string>;
  timestamp_ns?: number;
  correlation_id?: string;
  parent_event_id?: string;
  step_key?: string;
  data_type?: string;
}

export class WorkerlessContext implements Context {
  private readonly state = new Map<string, unknown>();
  private readonly checkpoints = new Map<string, unknown>();
  private readonly steps: SavedSteps;
  private readonly initialStepCheckpointKeys = new Set<string>();
  private readonly visitedStepCheckpointKeys = new Set<string>();
  // Times that a version before read inside a step and saved under the step's bare name.
  private readonly oldReads = new Set<string>();
  private readonly warnedStepCheckpointKeys = new Set<string>();
  private readonly emittedEvents: WorkerlessEmittedEvent[] = [];
  private readonly workerlessDeadlineMs?: number;
  private readonly workerlessYieldBeforeMs: number;
  private readonly questions = new Questions();
  private readonly signalResponses = new Map<string, unknown>();
  private stepCounter = 0;
  private readonly activationSequences = new Map<string, number>();
  private readonly abortController = new AbortController();
  private readonly runClock: RunClock;
  readonly metadata?: Record<string, string>;
  readonly runtime: RuntimeContext;
  readonly signal: AbortSignal = this.abortController.signal;

  constructor(
    public readonly invocationId: string,
    public readonly runId: string,
    public readonly attempt: number,
    public readonly serviceName: string,
    options: WorkerlessContextOptions = {},
  ) {
    this.runtime = options.runtime ?? emptyRuntimeContext();
    this.metadata = options.metadata ? { ...options.metadata } : undefined;
    this.runClock = new RunClock(this.metadata, options.arrivedMs);
    this.workerlessDeadlineMs = options.workerlessDeadlineMs;
    this.workerlessYieldBeforeMs = options.workerlessYieldBeforeMs ?? 1000;
    for (const [key, value] of Object.entries(options.checkpoints || {})) {
      this.checkpoints.set(key, value);
    }
    for (const key of this.checkpoints.keys()) {
      const name = key.slice('step:'.length);
      if (key.startsWith('step:') && !name.startsWith(READ_IN_STEP) && isReadInStep(name)
        && !this.checkpoints.has(`step:${READ_IN_STEP}${name}`)) this.oldReads.add(name);
    }
    // Only keys that start with "step:" are part of the returned checkpoint.
    this.steps = new SavedSteps(this.checkpoints, 'step:', message => this.logger.warn(message));
    for (const key of this.steps.resultKeys()) this.initialStepCheckpointKeys.add(key);
    this.loadReplayState(options.metadata);
  }

  get caller(): Caller | undefined {
    return callerFromMetadata(this.metadata);
  }

  nextStepName(handlerName: string): string {
    return `${handlerName}_${this.stepCounter++}`;
  }

  allocateActivationKey(kind: string, name: string): string {
    const namespace = `${kind}:${name}`;
    const ordinal = this.activationSequences.get(namespace) ?? 0;
    this.activationSequences.set(namespace, ordinal + 1);
    return `${namespace}:${ordinal}`;
  }

  async get<T>(key: string, defaultValue?: T): Promise<T | undefined> {
    const value = this.state.get(key);
    return value !== undefined ? value as T : defaultValue;
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.state.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.state.delete(key);
  }

  step<I, O>(declaration: DeclaredStep<I, O>, options: StepOptions<I> & { input: I }): Promise<O>;
  step<O>(declaration: DeclaredStep<void, O>, options?: StepOptions<void>): Promise<O>;
  step<T, I extends {} | null>(
    stepName: string,
    fn: (input: I) => T | Promise<T>,
    options: StepOptions<I> & { input: I },
  ): Promise<T>;
  step<T>(stepName: string, fn: () => T | Promise<T>, options?: StepOptions): Promise<T>;
  step<T, I = undefined>(
    stepName: string | DeclaredStep<I, T>,
    fn?: ((input: I) => T | Promise<T>) | StepOptions<I>,
    options?: StepOptions<I>,
  ): Promise<T> {
    return this.questions.during(() => this.callStep(stepName, fn, options));
  }

  /** @internal A model call of an agent, which a question beside it must know of. */
  openCall(): () => void {
    return this.questions.openCall();
  }

  private async callStep<T, I>(
    stepName: string | DeclaredStep<I, T>,
    fn?: ((input: I) => T | Promise<T>) | StepOptions<I>,
    options?: StepOptions<I>,
  ): Promise<T> {
    if (typeof stepName !== 'string') {
      throw new ActivationError(ActivationErrorCode.DurabilityUnavailable,
        'declared steps require runtime durable activation support');
    }
    // The value the step hashes and its body receives, taken once, now.
    const input = normalizeStepInput(options?.input) as I;
    return this.runStep(stepName, this.steps.next(stepName, options?.key), () => (fn as (input: I) => T | Promise<T>)(input));
  }

  private async runStep<T>(stepName: string, call: StepCall, body: () => T | Promise<T>): Promise<T> {
    const saved = await this.steps.result(call);
    if ('runAs' in saved) call = saved.runAs;
    const keys = this.steps.keys(call);
    for (const key of keys) this.visitedStepCheckpointKeys.add(key);
    // A step that returned undefined has a checkpoint too.
    if ('key' in saved) {
      this.visitedStepCheckpointKeys.add(saved.key);
      return saved.value as T;
    }
    this.warnIfPotentialUnsafeStepChange(stepName, keys[0]);

    let result: T;
    try {
      result = await runInWorkflowStep(() =>
        runInsideStep(this.steps.calls, call, () => runCountingReads(callLabel(call), body, call.name)));
    } catch (error) {
      if (!isControlFlow(error)) await this.steps.fail(call, error);
      throw error;
    }
    await this.steps.record(call, result);
    return result;
  }

  async yieldIfNeeded(reason = 'budget'): Promise<void> {
    if (!this.workerlessDeadlineMs) {
      return;
    }
    if (Date.now() + this.workerlessYieldBeforeMs < this.workerlessDeadlineMs) {
      return;
    }
    assertWorkflowWaitBoundary(this);
    throw new SuspensionRequestedError({
      runId: this.runId,
      reason,
      checkpointState: this.checkpointSnapshot(),
      deadlineMs: this.workerlessDeadlineMs,
      stepEvents: this.stepEventsSnapshot(),
    });
  }

  async now(): Promise<Date> {
    throwIfAborted(this.signal);
    return readRunTimeByName(this.runClock, async (name, read, oldName) => {
      // The name says which read this is, so it isn't counted as a step.
      const checkpointKey = `step:${oldName === undefined ? name : this.readInStep(name, oldName)}`;
      this.visitedStepCheckpointKeys.add(checkpointKey);
      if (!this.checkpoints.has(checkpointKey)) {
        this.warnIfPotentialUnsafeStepChange(name, checkpointKey);
        this.checkpoints.set(checkpointKey, read());
      }
      return this.checkpoints.get(checkpointKey) as string;
    });
  }

  /** The name a read inside a step is saved under. */
  private readInStep(name: string, oldName: string): string {
    if (this.oldReads.has(oldName)) return oldName;
    this.steps.reached(name.slice(0, name.lastIndexOf('/')));
    const ours = `${READ_IN_STEP}${name}`;
    if (name !== oldName) return ours;
    // The versions before find it here too. The note says it isn't theirs.
    this.checkpoints.set(`step:${ours}`, true);
    return name;
  }

  sleep(durationMs: number, name?: string): Promise<void> {
    return this.questions.during(() => this.callSleep(durationMs, name));
  }

  private async callSleep(durationMs: number, name?: string): Promise<void> {
    assertWorkflowWaitBoundary(this);
    validateSleepDuration(durationMs);
    if (durationMs === 0) {
      return;
    }

    const call = this.steps.next(name || `sleep_${durationMs}ms`);
    const timerKey = this.steps.isOld(call.name) ? call.name : callLabel(call);
    const startedAtMs = await this.runStep(call.name, call, () => Date.now());
    if (!Number.isSafeInteger(startedAtMs)) {
      throw new Error(`sleep checkpoint '${timerKey}' must be a safe integer timestamp`);
    }
    const readyAtMs = (startedAtMs as number) + durationMs;
    if (Date.now() >= readyAtMs) {
      return;
    }

    throw new SuspensionRequestedError({
      runId: this.runId,
      reason: 'timer',
      checkpointState: this.checkpointSnapshot(),
      readyAtMs,
      timerKey,
      stepEvents: this.stepEventsSnapshot(),
    });
  }

  /** @internal The position the next waitForUser call pauses at. */
  nextPauseIndex(): number {
    return this.questions.nextPlace;
  }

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
    if (options?.timeoutMs !== undefined) validateWaitTimeout(options.timeoutMs);
    const outcome = await this.questions.ask({ text: question, inputType: options?.inputType, options: options?.options }, {
      signal: this.signal,
      deadlineMs: this.workerlessDeadlineMs && this.workerlessDeadlineMs - this.workerlessYieldBeforeMs,
    });
    if (outcome.answered) return outcome.answer;
    const pauseIndex = outcome.number;

    const stepName = `wait_for_user_${pauseIndex}`;
    // Returned with the suspension and journaled by the runtime, so the
    // approvals view and Studio see the question as they do for Python.
    await this.emit(approvalRequested(generateCid(), '', {
      stepName,
      question,
      inputType: options?.inputType,
      options: options?.options,
      allowCustom: options?.allowCustom,
      skippable: options?.skippable,
    }));
    throw new WaitingForUserInputError({
      runId: this.runId,
      question,
      timeoutMs: options?.timeoutMs,
      inputType: options?.inputType,
      options: options?.options,
      pauseIndex,
      allowCustom: options?.allowCustom,
      skippable: options?.skippable,
      checkpointState: this.checkpointSnapshot(),
      stepName,
      stepEvents: this.questions.saved(),
    });
  }

  waitForSignal<T = unknown>(signalName: string, name?: string, options?: { timeoutMs?: number }): Promise<T> {
    return this.questions.during(() => this.awaitSignal<T>(signalName, name, options));
  }

  private async awaitSignal<T>(signalName: string, name?: string, options?: { timeoutMs?: number }): Promise<T> {
    assertWorkflowWaitBoundary(this);
    if (options?.timeoutMs !== undefined) validateWaitTimeout(options.timeoutMs);
    const waitingStep = name || signalName;
    const responseKey = `${signalName}:${waitingStep}`;
    const checkpointKey = `step:signal:${responseKey}`;
    this.visitedStepCheckpointKeys.add(checkpointKey);
    if (this.checkpoints.has(checkpointKey)) return this.checkpoints.get(checkpointKey) as T;
    if (this.signalResponses.has(responseKey)) {
      return this.signalResponses.get(responseKey) as T;
    }

    throw new SuspensionRequestedError({
      runId: this.runId,
      reason: 'signal',
      checkpointState: this.checkpointSnapshot(),
      signalName,
      waitingStep,
      timeoutMs: options?.timeoutMs,
      stepEvents: this.stepEventsSnapshot(),
    });
  }

  checkpointSnapshot(): Record<string, unknown> {
    return Object.fromEntries(this.checkpoints.entries());
  }

  setCheckpoint(key: string, value: unknown): void {
    this.checkpoints.set(key, value);
  }

  eventsSnapshot(): WorkerlessEmittedEvent[] {
    return this.emittedEvents.map((event) => ({
      ...event,
      metadata: event.metadata ? { ...event.metadata } : undefined,
    }));
  }

  private loadReplayState(metadata?: Record<string, string>): void {
    if (!metadata) {
      return;
    }

    const stepEventsStr = metadata.step_events;
    if (stepEventsStr) {
      try {
        this.questions.load(JSON.parse(stepEventsStr) as Record<string, unknown>);
      } catch {
        // Ignore corrupt replay metadata; the current response below may still apply.
      }
    }

    const userResponse = metadata.user_response;
    if (userResponse !== undefined) {
      const pauseIndex = Number.parseInt(metadata.pause_index ?? '0', 10);
      if (!Number.isNaN(pauseIndex)) {
        this.questions.answers.set(pauseIndex, decodeUserResponse(userResponse, metadata.input_type));
      }
    }

    const signalName = metadata.signal_name;
    const signalPayload = metadata.signal_payload;
    if (signalName && signalPayload !== undefined) {
      const waitingStep = metadata.waiting_step || signalName;
      const value = decodeSignalPayload(signalPayload);
      this.signalResponses.set(`${signalName}:${waitingStep}`, value);
      this.checkpoints.set(`step:signal:${signalName}:${waitingStep}`, value);
    }
  }

  private stepEventsSnapshot(): Record<string, string | null> | undefined {
    return this.questions.answers.size > 0 ? this.questions.saved() : undefined;
  }

  get logger(): Logger {
    return {
      info: (message: string, meta?: Record<string, unknown>) => console.log(`[INFO] ${message}`, meta || ''),
      error: (message: string, meta?: Record<string, unknown>) => console.error(`[ERROR] ${message}`, meta || ''),
      warn: (message: string, meta?: Record<string, unknown>) => console.warn(`[WARN] ${message}`, meta || ''),
      debug: (message: string, meta?: Record<string, unknown>) => console.debug(`[DEBUG] ${message}`, meta || ''),
    };
  }

  async emit(event: unknown): Promise<void> {
    this.emittedEvents.push(normalizeWorkerlessEvent(event));
  }

  /**
   * Checked, then dropped: a workerless invocation returns its events with
   * its result, too late for anyone watching it run.
   */
  progress(progress: number, options?: ProgressOptions): void {
    progressReport(progress, options);
  }

  close(): void {
    // Release unfinished function iterators and cancel any run-owned I/O.
    this.abortController.abort();
  }

  private warnIfPotentialUnsafeStepChange(stepName: string, checkpointKey: string): void {
    if (this.initialStepCheckpointKeys.size === 0 || this.warnedStepCheckpointKeys.has(checkpointKey)) {
      return;
    }
    const unusedCheckpointKeys = Array.from(this.initialStepCheckpointKeys)
      .filter((key) => !this.visitedStepCheckpointKeys.has(key));
    if (unusedCheckpointKeys.length === 0) {
      return;
    }
    this.warnedStepCheckpointKeys.add(checkpointKey);
    this.logger.warn(
      'workerless step has no replay checkpoint while previous step checkpoints remain unused; changing ctx.step names can re-execute durable work',
      {
        step_name: stepName,
        checkpoint_key: checkpointKey,
        unused_checkpoint_count: unusedCheckpointKeys.length,
        unused_checkpoint_keys: unusedCheckpointKeys.slice(0, 5),
      },
    );
  }
}

function validateSleepDuration(durationMs: number): void {
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) {
    throw new Error('sleep durationMs must be a non-negative safe integer');
  }
}

function decodeSignalPayload(signalPayload: string): unknown {
  try {
    return JSON.parse(signalPayload);
  } catch {
    return signalPayload;
  }
}

function normalizeWorkerlessEvent(event: unknown): WorkerlessEmittedEvent {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('workerless emitted events must be objects');
  }
  const source = event as Record<string, unknown>;
  const eventType = stringField(source, 'event_type') ?? stringField(source, 'eventType');
  if (!eventType) {
    throw new Error('workerless emitted events must include event_type or eventType');
  }

  const data = Object.prototype.hasOwnProperty.call(source, 'data')
    ? jsonSafe(source.data)
    : snakeCaseObject(source);
  const metadata = stringMetadata(source.metadata);
  const normalized: WorkerlessEmittedEvent = {
    event_type: eventType,
    data,
    data_type: stringField(source, 'data_type') ?? stringField(source, 'dataType') ?? 'json',
  };
  if (metadata && Object.keys(metadata).length > 0) {
    normalized.metadata = metadata;
  }
  const timestampNs = numericField(source, 'timestamp_ns') ?? numericField(source, 'timestampNs');
  if (timestampNs !== undefined) {
    normalized.timestamp_ns = timestampNs;
  }
  const correlationId = stringField(source, 'correlation_id') ?? stringField(source, 'correlationId');
  if (correlationId) {
    normalized.correlation_id = correlationId;
  }
  const parentEventId = stringField(source, 'parent_event_id') ?? stringField(source, 'parentEventId');
  if (parentEventId) {
    normalized.parent_event_id = parentEventId;
  }
  const stepKey = stringField(source, 'step_key') ?? stringField(source, 'stepKey');
  if (stepKey) {
    normalized.step_key = stepKey;
  }
  return normalized;
}

function stringField(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function numericField(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  if (typeof value === 'bigint') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return value;
}

function stringMetadata(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const metadata: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') {
      metadata[key] = entry;
    }
  }
  return metadata;
}

function snakeCaseObject(source: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    output[toSnakeCase(key)] = jsonSafe(value);
  }
  return output;
}

function toSnakeCase(key: string): string {
  return key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
}

function jsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(jsonSafe);
  }
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      output[key] = jsonSafe(entry);
    }
    return output;
  }
  return value;
}

function validateWaitTimeout(ms: number): void {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError('timeoutMs must be a non-negative safe integer');
}

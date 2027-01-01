import { runDeclaredStep } from './step.js';
import type { DeclaredStep } from './step.js';
import { Questions } from './questions.js';
import { assertWorkflowWaitBoundary, runInWorkflowStep } from './step-scope.js';
import type { Context, Logger, StepOptions } from './types.js';
import type { EventEmitter } from './event-emitter.js';
import { emptyRuntimeContext } from './runtime-context.js';
import type { RuntimeContext } from './runtime-context.js';
import {
  ActivationError,
  ActivationErrorCode,
  ConfigurationError,
  SuspensionRequestedError,
  WaitingForUserInputError,
} from './errors.js';
import type { HITLInputType, HITLOption } from './errors.js';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { currentTraceCorrelation, isLogLevelEnabled, sendNativeLog } from './logging.js';
import type { LogLevel } from './logging.js';
import { getLoadedNativeBindings } from '#native-loader';
import {
  ActivationClient,
  currentActivation,
  nextActivationOrdinal,
  runCall,
  runWithActivation,
  stepActivationRequest,
} from './activation.js';
import { normalizeStepInput } from './step-input.js';
import { decodeCheckpointOutput, decodeCheckpointValue, encodeCheckpointOutput, encodeCheckpointValue } from './activation-output.js';
import type { ActivationDecision, ActivationExecution } from './activation.js';
import { callerFromMetadata } from './caller.js';
import type { Caller } from './caller.js';
import { progressReport } from './progress.js';
import type { ProgressOptions } from './progress.js';
import { abortable, throwIfAborted } from './cancellation.js';
import { isControlFlow } from './control-flow.js';
import { callLabel, nextStepCall, runInsideStep, SavedSteps } from './step-identity.js';
import type { StepCall } from './step-identity.js';
import { callsBefore, describeCalls, noteCall, sameCalls } from './branch.js';
import type { Before, Call } from './branch.js';
import { readRunTime, RunClock, runNestedCountingReads } from './run-clock.js';

function getNativeLogFn() {
  const native = getLoadedNativeBindings();
  return typeof native?.logFromTypescript === 'function'
    ? native.logFromTypescript
    : null;
}

/**
 * Storage backend interface
 */
interface StorageBackend {
  get(key: string): Promise<any | undefined>;
  set(key: string, value: any): Promise<void>;
  delete(key: string): Promise<boolean>;
  /** Whether a checkpoint exists, which a stored undefined result also counts as. */
  hasCheckpoint(key: string): Promise<boolean>;
  getCheckpoint(key: string): Promise<any | undefined>;
  setCheckpoint(key: string, value: any): Promise<void>;
  /** The checkpoints whose keys start with "step:". */
  stepCheckpoints(): Promise<Array<[string, any]>>;
}

/**
 * SQLite storage backend for durable state
 */
export class SQLiteStorage implements StorageBackend {
  private db: any;

  /** @internal `database` stands in for better-sqlite3 in tests. */
  constructor(dbPath: string, database?: any) {
    if (database) {
      this.db = database;
    } else {
      // Ensure directory exists
      const dir = join(dbPath, '..');
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }

      // Initialize SQLite database
      const Database = loadBetterSqlite3();
      this.db = new Database(dbPath);
    }

    // Create tables
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  async get(key: string): Promise<any | undefined> {
    const row = this.db.prepare('SELECT value FROM state WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return undefined;
    return JSON.parse(row.value);
  }

  async set(key: string, value: any): Promise<void> {
    const json = JSON.stringify(value);
    this.db.prepare(`
      INSERT INTO state (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `).run(key, json, Date.now());
  }

  async delete(key: string): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM state WHERE key = ?').run(key);
    return result.changes > 0;
  }

  async hasCheckpoint(key: string): Promise<boolean> {
    return this.db.prepare('SELECT 1 FROM checkpoints WHERE key = ?').get(key) !== undefined;
  }

  async getCheckpoint(key: string): Promise<any | undefined> {
    const row = this.db.prepare('SELECT value FROM checkpoints WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return undefined;
    return decodeCheckpointValue(JSON.parse(row.value));
  }

  async setCheckpoint(key: string, value: any): Promise<void> {
    // JSON has no undefined; the encoding keeps a step that returned nothing.
    const json = JSON.stringify(encodeCheckpointValue(value));
    this.db.prepare(`
      INSERT INTO checkpoints (key, value, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value
    `).run(key, json, Date.now());
  }

  async stepCheckpoints(): Promise<Array<[string, any]>> {
    const rows = this.db.prepare(`SELECT key, value FROM checkpoints WHERE key GLOB 'step:*'`).all() as Array<{ key: string; value: string }>;
    return rows.map(row => [row.key, decodeCheckpointValue(JSON.parse(row.value))]);
  }

  close(): void {
    this.db.close();
  }
}

function loadBetterSqlite3(): new (dbPath: string) => any {
  try {
    const require = createRequire(import.meta.url);
    const loaded = require('better-sqlite3');
    return (loaded.default ?? loaded) as new (dbPath: string) => any;
  } catch (err) {
    throw new ConfigurationError(
      `SQLite storage requires the optional "better-sqlite3" dependency. ` +
      `Install it or set AGNT5_STORAGE=memory. ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function validateSleepDuration(durationMs: number): void {
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) {
    throw new Error('sleep durationMs must be a non-negative safe integer');
  }
}

/**
 * In-memory storage backend for testing
 */
class MemoryStorage implements StorageBackend {
  private state = new Map<string, any>();
  private checkpoints = new Map<string, any>();

  constructor(checkpoints?: Record<string, any>) {
    for (const [key, value] of Object.entries(checkpoints || {})) {
      this.checkpoints.set(key, value);
    }
  }

  async get(key: string): Promise<any | undefined> {
    return this.state.get(key);
  }

  async set(key: string, value: any): Promise<void> {
    this.state.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.state.delete(key);
  }

  async hasCheckpoint(key: string): Promise<boolean> {
    return this.checkpoints.has(key);
  }

  async getCheckpoint(key: string): Promise<any | undefined> {
    return this.checkpoints.get(key);
  }

  async setCheckpoint(key: string, value: any): Promise<void> {
    this.checkpoints.set(key, value);
  }

  async stepCheckpoints(): Promise<Array<[string, any]>> {
    return [...this.checkpoints].filter(([key]) => key.startsWith('step:'));
  }
}

/**
 * Context implementation with durable storage
 */
export class ContextImpl implements Context {
  private storage: StorageBackend;
  private readonly _questions = new Questions();
  private readonly _agentRuns = new Map<string, number>();
  private _paused = false;
  private _questionsLoaded = false;
  private _emitter?: EventEmitter;
  private _checkpointSnapshot = new Map<string, any>();
  private _stepCalls = new Map<string, number>();
  private _savedSteps?: Promise<SavedSteps>;
  private _workerlessDeadlineMs?: number;
  private _workerlessYieldBeforeMs: number;
  private _activationClient?: ActivationClient;
  private _activationStepCounter = 0;
  private _activationSequences = new Map<string, number>();
  private _runClock: RunClock;
  /** Caller cancellation, or a never-aborted signal for standalone contexts. */
  readonly signal: AbortSignal;
  /** @internal Whether no later attempt gets what this context saves. */
  readonly runsOnce: boolean;

  constructor(
    public readonly invocationId: string,
    public readonly runId: string,
    public readonly attempt: number,
    public readonly serviceName: string,
    options?: {
      storage?: 'memory' | 'sqlite';
      dbPath?: string;
      runtime?: RuntimeContext;
      metadata?: Record<string, string>;
      checkpoints?: Record<string, any>;
      workerlessDeadlineMs?: number;
      workerlessYieldBeforeMs?: number;
      activationClient?: ActivationClient;
      signal?: AbortSignal;
      /** @internal */
      runsOnce?: boolean;
    }
  ) {
    this.signal = options?.signal ?? new AbortController().signal;
    this.runtime = options?.runtime ?? emptyRuntimeContext();
    this.metadata = options?.metadata;
    this._runClock = new RunClock(this.metadata);
    this._checkpointSnapshot = new Map(Object.entries(options?.checkpoints || {}));
    this._workerlessDeadlineMs = options?.workerlessDeadlineMs;
    this._workerlessYieldBeforeMs = options?.workerlessYieldBeforeMs ?? 1000;
    this._activationClient = options?.activationClient;
    const storageType = options?.storage || (process.env.AGNT5_STORAGE === 'sqlite' ? 'sqlite' : 'memory');

    if (storageType === 'sqlite') {
      const dbPath = options?.dbPath || process.env.AGNT5_DB_PATH || join(process.cwd(), '.agnt5', 'state.db');
      this.storage = new SQLiteStorage(dbPath);
      // The file outlives the run, and the next one finds its steps by name.
      this.runsOnce = false;
    } else {
      this.runsOnce = options?.runsOnce ?? false;
      this.storage = new MemoryStorage(options?.checkpoints);
    }
  }

  readonly runtime: RuntimeContext;
  readonly metadata?: Record<string, string>;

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

  setActivationClient(client: ActivationClient): void {
    this._activationClient = client;
  }

  async get<T>(key: string, defaultValue?: T): Promise<T | undefined> {
    const value = await this.storage.get(key);
    return value !== undefined ? value : defaultValue;
  }

  async set<T>(key: string, value: T): Promise<void> {
    await this.storage.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return await this.storage.delete(key);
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
    // Both before anything is awaited, while the branch that calls is known.
    const before = callsBefore(this._questions);
    const noted = noteCall(this._questions, { label: '' });
    return this._questions.during(() => this.callStep(stepName, fn, options, before, noted));
  }

  /** @internal An agent's run, which the steps after it are known by. */
  noteAgent(name: string): void {
    const number = this._agentRuns.get(name) ?? 0;
    this._agentRuns.set(name, number + 1);
    noteCall(this._questions, { label: JSON.stringify(['agent', name, number]) });
  }

  /** @internal A model call of an agent, which a question beside it must know of. */
  openCall(): () => void {
    return this._questions.openCall();
  }

  private async callStep<T, I>(
    stepName: string | DeclaredStep<I, T>,
    fn: ((input: I) => T | Promise<T>) | StepOptions<I> | undefined,
    options: StepOptions<I> | undefined,
    before: Call[],
    noted: Call,
  ): Promise<T> {
    if (typeof stepName !== 'string') {
      const ordinal = nextActivationOrdinal('step') ?? this._activationStepCounter++;
      const { result, stableKey } = await runDeclaredStep(this, stepName, fn as StepOptions<I> | undefined, ordinal);
      await this.storage.setCheckpoint(stableKey, result);
      this._checkpointSnapshot.set(stableKey, result);
      return result;
    }
    const ordinal = nextActivationOrdinal('step') ?? this._activationStepCounter++;
    // The value the step hashes and its body receives, taken once, now.
    const input = normalizeStepInput(options?.input) as I;
    const body = () => (fn as (input: I) => T | Promise<T>)(input);
    if (this._activationClient) {
      const request = await stepActivationRequest({
        metadata: this.metadata || {},
        invocationId: this.invocationId,
        runId: this.runId,
        componentName: this.metadata?.component_name || this.serviceName,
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
        return runWithActivation(admitted, () => runInWorkflowStep(() => runCall(admitted, body)));
      }, {
        encodeOutput: encodeCheckpointOutput,
        decodeOutput: value => decodeCheckpointOutput<T>(value),
        latencyMs: () => Date.now() - startMs,
        onAdmitted: admitted => { decision = admitted; },
        usesRunCall: true,
      });
      await this.storage.setCheckpoint(request.stableKey, result);
      this._checkpointSnapshot.set(request.stableKey, result);
      return result;
    }
    // Numbered before anything is awaited, so steps started together keep the
    // order they were called in.
    const next = nextStepCall(this._stepCalls, stepName, options?.key);
    noted.label = callLabel(next);
    const steps = await (this._savedSteps ??= this.loadSavedSteps());
    const saved = await steps.result(next);
    if ('key' in saved) {
      await this.checkWhoAsked(next, before);
      return saved.value as T;
    }
    const call = saved.runAs;
    const note = { asked: false, beside: false };

    let result: T;
    try {
      result = await runInsideStep(this._stepCalls, call, () =>
        runNestedCountingReads(`step:${callLabel(call)}`,
          () => this._questions.insideStep(callLabel(call), async () => runInWorkflowStep(body), note), `step:${call.name}`));
    } catch (error) {
      if (!isControlFlow(error)) await steps.fail(call, error);
      throw error;
    }
    try {
      if (note.asked) await this.storage.setCheckpoint(this.askedKey(call), { beside: note.beside, ...await describeCalls(before) });
      await steps.record(call, result);
    } catch (error) {
      // JSON can't hold the result, or the storage failed. The workflow sees
      // this error, so a resumed run has to see it too.
      await steps.fail(call, error).catch(() => {});
      throw error;
    }
    return result;
  }

  private askedKey(call: StepCall): string {
    return `asked_step:${callLabel(call)}`;
  }

  /**
   * A finished step that asked beside another branch goes only to a call that
   * comes after the same calls as the one that asked. One after another, steps
   * keep their order, and an earlier one may be skipped by now.
   */
  private async checkWhoAsked(call: StepCall, before: Call[]): Promise<void> {
    const saved = await this.storage.getCheckpoint(this.askedKey(call)) as Before & { beside: boolean } | undefined;
    // None when the step asked nothing, or was saved by an earlier version.
    if (!saved) return;
    this._questions.askedBefore(saved.beside);
    if (!saved.beside || sameCalls(saved, await describeCalls(before))) return;
    throw new ActivationError(
      ActivationErrorCode.NonDeterministicReplay,
      `step '${call.name}' asked a question, and now comes after other steps or questions than it did then, so the run ` +
      "can't tell whose answer its result holds. Give each such step a `key` or a name of its own.",
    );
  }

  private async loadSavedSteps(): Promise<SavedSteps> {
    const values = new Map(await this.storage.stepCheckpoints());
    return new SavedSteps(values, 'step:', message => this.logger.warn(message), async (key, value) => {
      await this.storage.setCheckpoint(key, value);
      this._checkpointSnapshot.set(key, value);
    }, this._stepCalls);
  }

  async yieldIfNeeded(reason = 'budget'): Promise<void> {
    if (!this._workerlessDeadlineMs) {
      return;
    }
    if (Date.now() + this._workerlessYieldBeforeMs < this._workerlessDeadlineMs) {
      return;
    }
    assertWorkflowWaitBoundary(this);
    throw new SuspensionRequestedError({
      runId: this.runId,
      reason,
      checkpointState: this.checkpointSnapshot(),
      deadlineMs: this._workerlessDeadlineMs,
    });
  }

  /**
   * Recorded only through activations. This context's own storage can be a
   * file that outlives the run, where a recorded time would be read by the next.
   */
  async now(): Promise<Date> {
    return readRunTime(this, this._runClock, this._activationClient);
  }

  /** `signal` is for an agent, whose run can end before this context's does. */
  sleep(durationMs: number, _name?: string, signal: AbortSignal = this.signal): Promise<void> {
    return this._questions.during(() => this.callSleep(durationMs, signal));
  }

  private async callSleep(durationMs: number, signal: AbortSignal): Promise<void> {
    if (this._activationClient || currentActivation()) assertWorkflowWaitBoundary(this);
    validateSleepDuration(durationMs);
    throwIfAborted(signal);
    if (durationMs === 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await abortable(() => new Promise<void>(resolve => { timer = setTimeout(resolve, durationMs); }), signal);
    } finally { clearTimeout(timer); }
  }

  /** @internal The position the next waitForUser call pauses at. */
  nextPauseIndex(): number {
    return this._questions.nextPlace;
  }

  checkpointSnapshot(): Record<string, any> {
    return Object.fromEntries(this._checkpointSnapshot.entries());
  }

  get logger(): Logger {
    const runId = this.runId;
    const logFn = getNativeLogFn();
    // Correlation is resolved per call rather than per getter: a handler may
    // open a span after taking its logger, and the record should carry it.
    // Both ids used to go out hardcoded null, leaving every record
    // uncorrelated from its trace (AGNT5-1073).
    const emit = (level: LogLevel, message: string, meta?: Record<string, any>) => {
      const { traceId, spanId } = currentTraceCorrelation();
      sendNativeLog(logFn, level, message, runId, traceId, spanId, meta);
    };
    return {
      info: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('INFO')) return;
        console.log(`[INFO] ${message}`, meta || '');
        emit('INFO', message, meta);
      },
      error: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('ERROR')) return;
        console.error(`[ERROR] ${message}`, meta || '');
        emit('ERROR', message, meta);
      },
      warn: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('WARN')) return;
        console.warn(`[WARN] ${message}`, meta || '');
        emit('WARN', message, meta);
      },
      debug: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('DEBUG')) return;
        console.debug(`[DEBUG] ${message}`, meta || '');
        emit('DEBUG', message, meta);
      },
    };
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
    if (this._activationClient || currentActivation()) assertWorkflowWaitBoundary(this);
    if (options?.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 0)) {
      throw new RangeError('timeoutMs must be a non-negative safe integer');
    }
    const call = noteCall(this._questions, {});
    // Check for a saved response (resume path)
    const outcome = await this._questions.ask({ text: question, inputType: options?.inputType, options: options?.options }, {
      running: () => this._activationClient?.inFlight(this.runId) ?? 0,
      // After a pause, an answer is for the attempt that goes on with the run.
      refresh: place => (this._paused ? Promise.resolve() : this.loadAnswers(place)),
      call,
      signal: this.signal,
    });
    if (outcome.answered) return outcome.answer;
    const pauseIndex = outcome.number;
    const stepName = `wait_for_user_${pauseIndex}`;
    // A branch can still be at work after another one paused the run. Once an
    // answer came, what it asks must not replace what the next attempt saves.
    const goesOn = this._paused && await this.answeredSince();
    this._paused = true;
    if (!goesOn) await this.storage.setCheckpoint(this.questionsKey, this._questions.saved());

    // First call — throw to pause execution
    throw new WaitingForUserInputError({
      runId: this.runId,
      question,
      inputType: options?.inputType,
      options: options?.options,
      pauseIndex,
      allowCustom: options?.allowCustom,
      skippable: options?.skippable,
      stepName,
      // The runtime fails the run with WAIT_TIMEOUT when nobody answers in time.
      timeoutMs: options?.timeoutMs,
    });
  }

  /** Where this run keeps what it asked. The answers have keys of their own. */
  private get questionsKey(): string {
    return `user_questions:${this.runId}`;
  }

  /** Whether an answer came that this attempt doesn't have. */
  private async answeredSince(): Promise<boolean> {
    for (const number of this._questions.numbers()) {
      if (!this._questions.answers.has(number)
        && await this.storage.getCheckpoint(`user_response:${this.runId}:${number}`) !== undefined) return true;
    }
    return false;
  }

  private async loadAnswers(place: number): Promise<void> {
    if (!this._questionsLoaded) {
      const saved = await this.storage.getCheckpoint(this.questionsKey);
      if (saved) this._questions.load(saved);
      this._questionsLoaded = true;
    }
    for (const number of new Set([place, ...this._questions.numbers()])) {
      const answer = await this.storage.getCheckpoint(`user_response:${this.runId}:${number}`);
      if (answer !== undefined) this._questions.answers.set(number, answer);
    }
  }

  /**
   * Store a user response for HITL resume (called by platform on user reply).
   */
  async setUserResponse(pauseIndex: number, response: string | null): Promise<void> {
    const responseKey = `user_response:${this.runId}:${pauseIndex}`;
    await this.storage.setCheckpoint(responseKey, response);
  }

  async waitForSignal<T = unknown>(_signalName: string, _name?: string, _options?: { timeoutMs?: number }): Promise<T> {
    throw new ConfigurationError('ctx.waitForSignal requires a managed or workerless workflow');
  }

  /**
   * Set the EventEmitter for platform event emission.
   */
  setEmitter(emitter: EventEmitter): void {
    this._emitter = emitter;
  }

  /**
   * Emit an event to the platform. No-op if no emitter is set (local/test mode).
   */
  async emit(event: any): Promise<void> {
    if (this._emitter) {
      await this._emitter.emit(event);
    }
  }

  /** See {@link Context.progress}. A no-op without an emitter (local/test mode). */
  progress(progress: number, options?: ProgressOptions): void {
    const report = progressReport(progress, options);
    this._emitter?.reportProgress(report, {
      name: this.metadata?.component_name || this.serviceName,
      correlationId: this.metadata?.correlation_id || this.runId.slice(0, 8),
      parentCorrelationId: null,
    });
  }

  /**
   * Close the storage backend (important for SQLite)
   */
  close(): void {
    if (this.storage instanceof SQLiteStorage) {
      this.storage.close();
    }
  }
}


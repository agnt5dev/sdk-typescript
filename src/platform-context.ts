import type { DeclaredStep } from './step.js';
import { ActivationError, ActivationErrorCode } from './errors.js';
/**
 * Platform-backed Context implementation using native State and Span bindings.
 */

import type { Context, Logger, StepOptions } from './types.js';
import { normalizeStepInput } from './step-input.js';
import { StateError, CheckpointError, ConfigurationError } from './errors.js';
import type { HITLInputType, HITLOption } from './errors.js';
import { loadNativeBindings, tryLoadNativeBindings } from '#native-loader';
import { emptyRuntimeContext } from './runtime-context.js';
import type { RuntimeContext } from './runtime-context.js';
import { isLogLevelEnabled, sendNativeLog } from './logging.js';
import { progressReport } from './progress.js';
import type { ProgressOptions } from './progress.js';
import { readRunTimeByName, runCountingReads, RunClock } from './run-clock.js';

function validateSleepDuration(durationMs: number): void {
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) {
    throw new Error('sleep durationMs must be a non-negative safe integer');
  }
}

/**
 * Platform-backed context with durable state and distributed tracing
 */
export class PlatformContext implements Context {
  private stateManager: any; // StateManager from native bindings
  private span: any; // Span from native bindings
  private checkpointCounter = 0;
  private readonly runClock = new RunClock();
  /** Cancellation signal (never aborted on this adapter path). */
  readonly signal: AbortSignal = new AbortController().signal;
  readonly runtime: RuntimeContext = emptyRuntimeContext();

  constructor(
    public readonly invocationId: string,
    public readonly runId: string,
    public readonly attempt: number,
    public readonly serviceName: string,
    spanName?: string
  ) {
    const native = loadNativeBindings();
    this.stateManager = new native.StateManager();
    this.span = native.Span.create(spanName || `${serviceName}.${invocationId}`);

    // Set initial span attributes
    this.span.setAttribute('invocation.id', invocationId);
    this.span.setAttribute('run.id', runId);
    this.span.setAttribute('service.name', serviceName);
    this.span.setAttribute('attempt', String(attempt));
  }

  /**
   * Get value from state (async)
   */
  async get<T>(key: string, defaultValue?: T): Promise<T | undefined> {
    try {
      const buffer = await this.stateManager.get(key);
      if (!buffer) {
        return defaultValue;
      }
      const json = buffer.toString('utf-8');
      return JSON.parse(json) as T;
    } catch (error) {
      throw new StateError(
        `Failed to get state key '${key}': ${(error as Error).message}`,
        'get',
        key
      );
    }
  }

  /**
   * Set value in state (async)
   */
  async set<T>(key: string, value: T): Promise<void> {
    try {
      const json = JSON.stringify(value);
      const buffer = Buffer.from(json, 'utf-8');
      await this.stateManager.set(key, buffer);

      // Record in span
      this.span.addEvent('state.set', { key });
    } catch (error) {
      this.span.recordError(`State set failed: ${(error as Error).message}`);
      throw new StateError(
        `Failed to set state key '${key}': ${(error as Error).message}`,
        'set',
        key
      );
    }
  }

  /**
   * Delete value from state (async)
   */
  async delete(key: string): Promise<boolean> {
    try {
      const deleted = await this.stateManager.delete(key);

      // Record in span
      this.span.addEvent('state.delete', { key, deleted: String(deleted) });

      return deleted;
    } catch (error) {
      this.span.recordError(`State delete failed: ${(error as Error).message}`);
      throw new StateError(
        `Failed to delete state key '${key}': ${(error as Error).message}`,
        'delete',
        key
      );
    }
  }

  /**
   * Execute a step with checkpointing
   */
  step<I, O>(declaration: DeclaredStep<I, O>, options: StepOptions<I> & { input: I }): Promise<O>;
  step<O>(declaration: DeclaredStep<void, O>, options?: StepOptions<void>): Promise<O>;
  step<T, I extends {} | null>(
    stepName: string,
    fn: (input: I) => T | Promise<T>,
    options: StepOptions<I> & { input: I },
  ): Promise<T>;
  step<T>(stepName: string, fn: () => T | Promise<T>, options?: StepOptions): Promise<T>;
  async step<T, I = undefined>(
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
    const checkpointKey = options?.key
      ? `checkpoint:${stepName}:${options.key}`
      : `checkpoint:${stepName}`;

    try {
      // Check if step already executed (checkpoint exists)
      const existingCheckpoint = await this.stateManager.get(checkpointKey);
      if (existingCheckpoint) {
        this.span.addEvent('step.restored', { step: stepName });
        const json = existingCheckpoint.toString('utf-8');
        return JSON.parse(json) as T;
      }

      // Start step span
      this.span.addEvent('step.started', { step: stepName });

      // Execute step
      const path = options?.key ? `${stepName}:${options.key}` : stepName;
      const result = await runCountingReads(path, () => (fn as (input: I) => T | Promise<T>)(input));

      // Checkpoint result
      const json = JSON.stringify(result);
      const buffer = Buffer.from(json, 'utf-8');
      await this.stateManager.set(checkpointKey, buffer);

      this.checkpointCounter++;
      this.span.addEvent('step.completed', {
        step: stepName,
        sequence: String(this.checkpointCounter),
      });

      return result;
    } catch (error) {
      this.span.recordError(`Step '${stepName}' failed: ${(error as Error).message}`);
      throw new CheckpointError(
        `Failed to execute step '${stepName}': ${(error as Error).message}`,
        stepName,
        this.checkpointCounter
      );
    }
  }

  async yieldIfNeeded(_reason?: string): Promise<void> {
    // Persistent workers are not bounded by an outbound serverless request budget.
  }

  async now(): Promise<Date> {
    return readRunTimeByName(this.runClock, (name, read) => this.step(name, read));
  }

  async sleep(durationMs: number, _name?: string): Promise<void> {
    validateSleepDuration(durationMs);
    if (durationMs === 0) {
      return;
    }
    await new Promise<void>(resolve => setTimeout(resolve, durationMs));
  }

  async waitForUser(
    _question: string,
    _options?: {
      inputType?: HITLInputType;
      options?: HITLOption[];
      allowCustom?: boolean;
      skippable?: boolean;
    },
  ): Promise<string | null> {
    throw new ConfigurationError('ctx.waitForUser is not supported in PlatformContext');
  }

  async waitForSignal<T = unknown>(_signalName: string, _name?: string, _options?: { timeoutMs?: number }): Promise<T> {
    throw new ConfigurationError('ctx.waitForSignal requires a managed or workerless workflow');
  }

  /**
   * Get logger with span integration
   */
  get logger(): Logger {
    const runId = this.runId;
    const native = tryLoadNativeBindings();
    return {
      info: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('INFO')) return;
        console.log(`[INFO] ${message}`, meta || '');
        this.span.addEvent('log.info', { message, ...meta });
        sendNativeLog(native?.logFromTypescript, 'INFO', message, runId, null, null, meta);
      },
      error: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('ERROR')) return;
        console.error(`[ERROR] ${message}`, meta || '');
        this.span.addEvent('log.error', { message, ...meta });
        this.span.recordError(message);
        sendNativeLog(native?.logFromTypescript, 'ERROR', message, runId, null, null, meta);
      },
      warn: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('WARN')) return;
        console.warn(`[WARN] ${message}`, meta || '');
        this.span.addEvent('log.warn', { message, ...meta });
        sendNativeLog(native?.logFromTypescript, 'WARN', message, runId, null, null, meta);
      },
      debug: (message: string, meta?: Record<string, any>) => {
        if (!isLogLevelEnabled('DEBUG')) return;
        console.debug(`[DEBUG] ${message}`, meta || '');
        this.span.addEvent('log.debug', { message, ...meta });
        sendNativeLog(native?.logFromTypescript, 'DEBUG', message, runId, null, null, meta);
      },
    };
  }

  /**
   * Get the underlying span for advanced use cases
   */
  getSpan(): any {
    return this.span;
  }

  /**
   * Get the underlying state manager for advanced use cases
   */
  getStateManager(): any {
    return this.stateManager;
  }

  /**
   * Emit an event to the platform. No-op in PlatformContext (events are handled by the worker).
   */
  async emit(event: any): Promise<void> {
    // PlatformContext doesn't emit events directly — the worker's EventEmitter handles this.
  }

  /** Checked, then dropped: this adapter has no event path of its own. */
  progress(progress: number, options?: ProgressOptions): void {
    progressReport(progress, options);
  }

  /**
   * End the span (call this when context is no longer needed)
   */
  endSpan(): void {
    if (this.span && !this.span.isEnded()) {
      this.span.end();
    }
  }
}

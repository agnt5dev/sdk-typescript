import type { DeclaredStep } from './step.js';
import type { RuntimeContext } from './runtime-context.js';
import type { Sandbox } from './sandbox.js';
import type { HITLInputType, HITLOption } from './errors.js';
import type { WorkerlessFlowControlPolicy } from './flow-control.js';
import type { ActivationExecution } from './activation.js';
import type { Caller } from './caller.js';
import type { ProgressOptions } from './progress.js';

export type RecoveryPolicy =
  | 'idempotent_retry'
  | 'durable_steps'
  | 'unknown_outcome'
  | 'compensate'
  | 'fail';

/**
 * Retry policy configuration for functions
 */
export interface RetryPolicy {
  /** Maximum number of retry attempts */
  maxAttempts?: number;
  /** Initial delay before first retry in milliseconds */
  initialIntervalMs?: number;
  /** Maximum delay between retries in milliseconds */
  maxIntervalMs?: number;
}

/**
 * Backoff strategy for retries
 */
export interface BackoffPolicy {
  /** Type of backoff strategy */
  type: 'constant' | 'linear' | 'exponential';
  /** Multiplier for exponential/linear backoff */
  multiplier?: number;
}

/**
 * Configuration options for function definitions
 */
export interface FunctionOptions {
  /** Optional custom name for the function */
  name?: string;
  /** What the function does. Used as the description of an MCP tool that publishes it. */
  description?: string;
  /** JSON Schema for the function input. TypeScript types are erased at runtime. */
  inputSchema?: JSONSchema;
  /** JSON Schema for the function output. TypeScript types are erased at runtime. */
  outputSchema?: JSONSchema;
  /** Retry policy configuration */
  retries?: RetryPolicy;
  /** Backoff strategy for retries */
  backoff?: BackoffPolicy;
  /** Timeout in milliseconds for function execution */
  timeout_ms?: number;
  /** Declarative workerless flow-control policy emitted in the manifest. */
  flowControl?: WorkerlessFlowControlPolicy;
  /** Manifest-shaped alias accepted for generated code and config imports. */
  flow_control?: WorkerlessFlowControlPolicy;
  /** Legacy/static scheduling priority emitted as top-level manifest metadata. */
  priority?: number;
  /** Legacy/static active concurrency limit emitted as top-level manifest metadata. */
  maxConcurrency?: number;
}

/**
 * Function handler type
 * @template TInput - Input parameter types
 * @template TOutput - Return type
 */
export type FunctionHandler<TInput = any, TOutput = any> = (
  ctx: Context,
  ...args: TInput[]
) => Promise<TOutput> | TOutput;

export interface StepOptions<I = unknown> {
  /**
   * The step's input, passed to the step body. On the durable runtime it is
   * hashed into the step's identity check: a replay whose input differs from
   * the recorded one fails with `NON_DETERMINISTIC_REPLAY` instead of
   * returning the recorded output. Derive it from the workflow input or
   * earlier step outputs, never from `Date.now()` or random values.
   *
   * The step takes a copy when it's called, with `undefined` properties
   * dropped, and both hashes it and passes it to the body. Pass plain data:
   * dates as strings (`toISOString()`), `null` rather than `undefined`, no
   * `undefined` array items. A `Date`,
   * `Map`, `Set`, function or other class instance is rejected. The input is
   * also shown on the step's journal record, so keep secrets out of it.
   */
  input?: I;
  /** Stable identity required for reordered, repeated, or concurrent work. */
  key?: string;
}

/**
 * Execution context provided to all AGNT5 components
 *
 * BREAKING CHANGE: State methods are now async to support durable storage
 */
export interface Context {
  // Metadata
  /** Unique invocation identifier */
  readonly invocationId: string;
  /** Workflow/run identifier */
  readonly runId: string;
  /** Current retry attempt number (0-indexed) */
  readonly attempt: number;
  /** Service name */
  readonly serviceName: string;
  /** Runtime-provided execution options for this invocation */
  readonly runtime: RuntimeContext;
  /** Runtime dispatch metadata for this invocation. */
  readonly metadata?: Record<string, string>;
  /**
   * Who called this run through a hosted MCP server, or `undefined` when the
   * run wasn't started by an MCP tool call.
   */
  readonly caller?: Caller;
  /** Sandbox workspace attached by Agent when configured. */
  /**
   * Sandbox workspace attached by Agent when configured.
   *
   * Typed `unknown` until now, which made the documented
   * `ctx.sandbox.readFile(...)` in /docs/build/sandboxes a compile error
   * (TS2339) inside a custom tool — the one place the docs tell you to reach
   * for it. Every other declaration of this concept already says `Sandbox`:
   * `agent.ts`, `sandbox-tools.ts` and `skills.ts`.
   */
  readonly sandbox?: Sandbox;
  /**
   * Cancellation signal for this invocation. Aborted when the run is
   * cancelled (a CancelExecution arrives). Thread it into fetch/LLM SDK
   * calls (`fetch(url, { signal: ctx.signal })`) so in-flight work stops.
   */
  readonly signal: AbortSignal;
  /** Current durable unit while model/tool/child user code is executing. */
  readonly activation?: ActivationExecution;

  // State management (async for durable storage)
  /** Get value from state (async) */
  get<T>(key: string, defaultValue?: T): Promise<T | undefined>;
  /** Set value in state (async) */
  set<T>(key: string, value: T): Promise<void>;
  /** Delete key from state (async) */
  delete(key: string): Promise<boolean>;

  // Checkpointing
  /**
   * Execute and checkpoint a step that takes an input. `fn` receives
   * `options.input`, which is required when `fn` declares it:
   * `ctx.step('charge', ({ orderId }) => charge(orderId), { input: { orderId } })`.
   * The input can't be `undefined`: it would hash the same as `null` while
   * the body saw a different value, so pass `value ?? null`.
   */
  /** Execute a declared step with one durable admission and completion. */
  step<I, O>(declaration: DeclaredStep<I, O>, options: StepOptions<I> & { input: I }): Promise<O>;
  step<O>(declaration: DeclaredStep<void, O>, options?: StepOptions<void>): Promise<O>;
  // Listed first: a step body's parameter types come from the first overload.
  step<T, I extends {} | null>(
    stepName: string,
    fn: (input: I) => T | Promise<T>,
    options: StepOptions<I> & { input: I },
  ): Promise<T>;
  /**
   * Execute and checkpoint a step. Each call is a step of its own, also when
   * its name repeats. Calls of one name are told apart by their order, or by
   * `options.key`.
   */
  step<T>(stepName: string, fn: () => T | Promise<T>, options?: StepOptions): Promise<T>;
  /** Suspend when the runtime budget is close to expiring. */
  yieldIfNeeded(reason?: string): Promise<void>;
  /** Sleep until a future time, using durable suspension when supported. */
  sleep(durationMs: number, name?: string): Promise<void>;
  /**
   * The run's current time, to the millisecond. The read is recorded like a
   * step, so a retry or a replay of the run returns the same time instead of a
   * new one. `Date.now()` reads the machine's clock and isn't recorded.
   *
   * ```ts
   * const openedAt = await ctx.now();
   * ```
   *
   * Within a run it never returns a time earlier than one it returned before.
   * Like an unnamed step, a read is known by its position in the run: call
   * this before starting parallel branches, not inside them. In code run
   * without a worker, such as a unit test, it is the machine's time and isn't
   * recorded.
   */
  now(): Promise<Date>;
  /** Pause workflow execution until a user response is supplied. */
  waitForUser(
    question: string,
    options?: {
      inputType?: HITLInputType;
      options?: HITLOption[];
      allowCustom?: boolean;
      skippable?: boolean;
      /** Runtime deadline for this wait; expiration fails the workflow. */
      timeoutMs?: number;
    },
  ): Promise<string | null>;
  /**
   * Pause workflow execution until an external signal is supplied. Deliver it
   * from an application with `client.signal(runId, signalName, payload)`.
   */
  waitForSignal<T = unknown>(signalName: string, name?: string, options?: { timeoutMs?: number }): Promise<T>;

  // Logging
  /** Structured logger */
  readonly logger: Logger;

  // Event emission
  /** Emit an event to the platform (no-op when running locally without a worker) */
  emit(event: any): Promise<void>;

  /**
   * Report how far this run has got: `progress`, out of `options.total` when
   * you know it (a positive number), and `options.message` saying what is
   * happening now.
   *
   * ```ts
   * for (const [i, doc] of docs.entries()) {
   *   await embed(doc);
   *   ctx.progress(i + 1, { total: docs.length, message: `Embedded ${doc.name}` });
   * }
   * ```
   *
   * Studio and `get_run` show the latest report, the AGNT5 run card draws a
   * bar when `total` is known, and an MCP client that asked for progress on
   * the tool call hears each report as `notifications/progress`.
   *
   * Call it as often as you like: it never blocks, and each run writes at
   * most one report a second, always the latest; the latest is always
   * written before the run finishes. Progress never goes backwards, as MCP
   * requires: a report below the last one is dropped, and one with the same
   * figure is sent only when its message or total changed. The SDK applies
   * that within one execution; across executions of the same run (a retry, a
   * resumed workflow) the MCP edge and `get_run` ignore a report below the
   * run's last figure. Reports never feed back into the run, so replaying a
   * workflow can't change what it does. Locally, without a worker, a report
   * goes nowhere.
   *
   * Throws `TypeError` for a `progress` or `total` that isn't a number or a
   * `message` that isn't a string, and `RangeError` for a value that isn't
   * finite or a `total` that isn't positive.
   */
  progress(progress: number, options?: ProgressOptions): void;
}

/**
 * Structured logger interface
 */
export interface Logger {
  /** Log informational message */
  info(message: string, meta?: Record<string, any>): void;
  /** Log error message */
  error(message: string, meta?: Record<string, any>): void;
  /** Log warning message */
  warn(message: string, meta?: Record<string, any>): void;
  /** Log debug message */
  debug(message: string, meta?: Record<string, any>): void;
}

/**
 * Worker configuration options
 */
export interface WorkerOptions {
  /** Runtime mode */
  runtime?: 'standalone' | 'managed';
  /**
   * Immutable deployed artifact SHA-256 used in durable activation identity.
   * Managed runtimes normally inject this; local E2E workers may set it.
   */
  activationArtifactSha256?: string;
}

/**
 * JSON Schema type definitions
 */
export interface JSONSchema {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'null';
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: string[];
  items?: JSONSchema;
  enum?: any[];
  const?: any;
  anyOf?: JSONSchema[];
  allOf?: JSONSchema[];
  oneOf?: JSONSchema[];
  [key: string]: any;
}

/**
 * Tool handler function type
 */
export type ToolHandler<TInput = any, TOutput = any> = (
  ctx: Context,
  ...args: any[]
) => Promise<TOutput> | TOutput;

/**
 * Tool definition schema for agents
 */
export interface ToolSchema {
  name: string;
  description: string;
  input_schema: JSONSchema;
  requires_confirmation?: boolean;
}

/**
 * Tool configuration options
 */
export interface ToolOptions {
  /** Custom tool name (defaults to function name) */
  name?: string;
  /** Tool description for agents */
  description?: string;
  /** Manually specified input schema */
  inputSchema?: JSONSchema;
  /** Automatically extract schema from function signature */
  autoSchema?: boolean;
  /** Require confirmation before execution */
  confirmation?: boolean;
  /** Interrupted-work policy; ordinary effectful tools default to unknown_outcome. */
  recoveryPolicy?: RecoveryPolicy;
  /** Disable activation wrapping for suspension-native built-ins. */
  durable?: boolean;
}

/**
 * Entity method handler type
 */
export type EntityMethod<TInput = any, TOutput = any> = (
  ctx: Context,
  ...args: any[]
) => Promise<TOutput> | TOutput;

/**
 * Workflow handler type
 */
export type WorkflowHandler<TInput = any, TOutput = any> = (
  ctx: Context,
  input: TInput
) => Promise<TOutput> | TOutput;

/**
 * AGNT5 Error Classes
 *
 * Comprehensive error hierarchy for the AGNT5 SDK.
 * Mirrors the Python SDK error structure for consistency.
 */

/**
 * Options every AGNT5 error accepts: the standard `cause`, as in
 * `ErrorOptions`, spelled out here because the SDK compiles against ES2021.
 */
export interface AGNT5ErrorOptions {
  cause?: unknown;
}

/**
 * Base class for all AGNT5 errors
 */
export class AGNT5Error extends Error {
  constructor(message: string, options?: AGNT5ErrorOptions) {
    super(message);
    this.name = 'AGNT5Error';
    // Set by hand, as ES2022's Error constructor would, so `cause` works on
    // the ES2021 target this package compiles for.
    if (options && 'cause' in options) {
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
    Error.captureStackTrace?.(this, this.constructor);
  }
}

/**
 * Configuration errors (invalid SDK configuration)
 */
export class ConfigurationError extends AGNT5Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

/**
 * A tool that pauses the run for a person was called where the run can't
 * pause: inside a workflow step, inside a delegated agent, or outside any
 * workflow. Thrown by `confirmation: true` tools, `AskUserTool` and
 * `RequestApprovalTool`.
 *
 * It has its own class so an agent can tell it from a tool's ordinary errors.
 * Those go back to the model; this one fails the run, because the model would
 * otherwise carry on as if the person had been asked. `name` stays
 * `ConfigurationError` so code that matches on the name keeps working.
 */
export class ToolCannotPauseError extends ConfigurationError {
  public readonly code = 'TOOL_CANNOT_PAUSE';
  public readonly toolName: string;

  constructor(toolName: string, message: string) {
    super(message);
    this.toolName = toolName;
  }
}

/**
 * Execution errors (runtime errors during component execution)
 */
export class ExecutionError extends AGNT5Error {
  public readonly componentName?: string;
  public readonly componentType?: string;

  constructor(message: string, componentName?: string, componentType?: string) {
    super(message);
    this.name = 'ExecutionError';
    this.componentName = componentName;
    this.componentType = componentType;
  }
}

/**
 * Retry errors (max retry attempts exceeded)
 */
export class RetryError extends AGNT5Error {
  public readonly attempts: number;
  public readonly lastError?: Error;

  constructor(message: string, attempts: number, lastError?: Error) {
    super(message);
    this.name = 'RetryError';
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

/**
 * State operation errors (failed to get/set/delete state)
 */
export class StateError extends AGNT5Error {
  public readonly key?: string;
  public readonly operation?: 'get' | 'set' | 'delete' | 'clear';

  constructor(message: string, operation?: 'get' | 'set' | 'delete' | 'clear', key?: string) {
    super(message);
    this.name = 'StateError';
    this.operation = operation;
    this.key = key;
  }
}

/**
 * Stored state could not be read.
 *
 * Thrown instead of returning an empty value, so the caller never writes an
 * empty value over state it failed to read. The stored state is unchanged and
 * the read is safe to retry. Mirrors the Python SDK's `StateLoadError`.
 *
 * `ctx.get` throws it with `retryable: false` for a key whose value a step set
 * and another worker couldn't bring back, because it was too large to record or
 * JSON can't hold it. The run then isn't tried again: every try would read the
 * same. Setting or deleting the key clears the error.
 */
export class StateLoadError extends StateError {
  public readonly retryable: boolean;
  public readonly entityType: string;
  public readonly entityKey: string;
  public readonly scope: string;
  public readonly scopeId: string;

  constructor(
    message: string,
    options: { entityType?: string; entityKey?: string; scope?: string; scopeId?: string; cause?: unknown; retryable?: boolean } = {},
  ) {
    super(message, 'get', options.entityKey);
    this.retryable = options.retryable ?? true;
    this.name = 'StateLoadError';
    this.entityType = options.entityType ?? '';
    this.entityKey = options.entityKey ?? '';
    this.scope = options.scope ?? '';
    this.scopeId = options.scopeId ?? '';
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

/**
 * Checkpoint errors (failed to create or restore checkpoint)
 */
export class CheckpointError extends AGNT5Error {
  public readonly stepName?: string;
  public readonly sequenceNumber?: number;

  constructor(message: string, stepName?: string, sequenceNumber?: number) {
    super(message);
    this.name = 'CheckpointError';
    this.stepName = stepName;
    this.sequenceNumber = sequenceNumber;
  }
}

export const ActivationErrorCode = {
  DurabilityUnavailable: 'DURABILITY_UNAVAILABLE',
  NonDeterministicReplay: 'NON_DETERMINISTIC_REPLAY',
  StaleAuthority: 'STALE_AUTHORITY',
  Cancelled: 'CANCELLED',
  Contended: 'CONTENDED',
  UnknownOutcome: 'UNKNOWN_OUTCOME',
  PayloadConflict: 'PAYLOAD_CONFLICT',
  IllegalTransition: 'ILLEGAL_TRANSITION',
  InvalidArgument: 'INVALID_ARGUMENT',
  ReferenceRequired: 'REFERENCE_REQUIRED',
  StateVersionConflict: 'STATE_VERSION_CONFLICT',
  RequiredChildUnresolved: 'REQUIRED_CHILD_UNRESOLVED',
} as const;

export type ActivationErrorCode =
  (typeof ActivationErrorCode)[keyof typeof ActivationErrorCode];

/** A correctness failure at the durable-activation boundary. */
export class ActivationError extends AGNT5Error {
  constructor(
    public readonly code: ActivationErrorCode,
    message: string,
    public readonly activationId = '',
    public readonly attempt = 0,
  ) {
    const identity = activationId ? ` activation=${activationId} attempt=${attempt}` : '';
    super(`durable activation ${code}${identity}: ${message}`);
    this.name = 'ActivationError';
  }
}

/**
 * Run errors (component invocation failed)
 */
export class RunError extends AGNT5Error {
  public readonly runId?: string;
  public readonly traceId?: string;
  public readonly status?: string;

  constructor(message: string, runId?: string, status?: string, traceId?: string) {
    super(message);
    this.name = 'RunError';
    this.runId = runId;
    this.status = status;
    this.traceId = traceId;
  }
}

/** HITL input types */
export type HITLInputType = 'text' | 'approval' | 'select' | 'multiselect';

/** HITL option for select/multiselect/approval */
export interface HITLOption {
  id: string;
  label: string;
}

/**
 * Human-in-the-loop exception (waiting for user input).
 *
 * Thrown by ctx.waitForUser() to pause a workflow and request user interaction.
 * The platform catches this, saves checkpoint state, and resumes when the user responds.
 */
export class WaitingForUserInputError extends AGNT5Error {
  public readonly runId: string;
  public readonly question: string;
  public readonly inputType: HITLInputType;
  public readonly options: HITLOption[];
  public readonly pauseIndex: number;
  public readonly allowCustom: boolean;
  public readonly skippable: boolean;
  public readonly timeoutMs?: number;
  public readonly checkpointState: Record<string, any>;
  public readonly stepName: string | undefined;
  public readonly stepEvents?: Record<string, string | null>;

  /** @deprecated Use `question` instead */
  get prompt(): string { return this.question; }
  /** @deprecated Use `options` instead */
  get choices(): string[] { return this.options.map(o => o.label); }

  constructor(opts: {
    runId: string;
    question: string;
    inputType?: HITLInputType;
    options?: HITLOption[];
    pauseIndex?: number;
    allowCustom?: boolean;
    skippable?: boolean;
    timeoutMs?: number;
    checkpointState?: Record<string, any>;
    stepName?: string;
    stepEvents?: Record<string, string | null>;
  }) {
    super(`Waiting for user input: ${opts.question}`);
    this.name = 'WaitingForUserInputError';
    this.runId = opts.runId;
    this.question = opts.question;
    this.inputType = opts.inputType || 'text';
    this.options = opts.options || [];
    this.pauseIndex = opts.pauseIndex ?? 0;
    this.allowCustom = opts.allowCustom ?? false;
    this.skippable = opts.skippable ?? false;
    this.timeoutMs = opts.timeoutMs;
    this.checkpointState = opts.checkpointState || {};
    this.stepName = opts.stepName;
    this.stepEvents = opts.stepEvents;
  }
}

/** Internal nonterminal signal converted into a typed worker suspension. */
export class DurableSleepSuspensionError extends AGNT5Error {
  constructor(
    public readonly activationId: string,
    public readonly attempt: number,
    public readonly fenceToken: Uint8Array,
    public readonly timerKey: string,
    public readonly inputDigest: Uint8Array,
    public readonly definitionDigest: Uint8Array,
    public readonly continuation: Uint8Array,
    public readonly delayMs: number,
  ) {
    super(`Durable sleep suspended: ${timerKey}`);
    this.name = 'DurableSleepSuspensionError';
  }
}

/**
 * Durable execution suspension requested by the runtime budget or another
 * resumable boundary.
 */
export class SuspensionRequestedError extends AGNT5Error {
  public readonly runId: string;
  public readonly reason: string;
  public readonly timeoutMs?: number;
  public readonly checkpointState: Record<string, any>;
  public readonly deadlineMs?: number;
  public readonly readyAtMs?: number;
  public readonly timerKey?: string;
  public readonly signalName?: string;
  public readonly waitingStep?: string;
  /** Answers already given to earlier pauses, by pause index, so a resume keeps them. */
  public readonly stepEvents?: Record<string, string | null>;

  constructor(opts: {
    runId: string;
    reason: string;
    timeoutMs?: number;
    checkpointState?: Record<string, any>;
    deadlineMs?: number;
    readyAtMs?: number;
    timerKey?: string;
    signalName?: string;
    waitingStep?: string;
    stepEvents?: Record<string, string | null>;
  }) {
    super(`Execution suspended: ${opts.reason}`);
    this.name = 'SuspensionRequestedError';
    this.runId = opts.runId;
    this.reason = opts.reason;
    this.timeoutMs = opts.timeoutMs;
    this.checkpointState = opts.checkpointState || {};
    this.deadlineMs = opts.deadlineMs;
    this.readyAtMs = opts.readyAtMs;
    this.timerKey = opts.timerKey;
    this.signalName = opts.signalName;
    this.waitingStep = opts.waitingStep;
    this.stepEvents = opts.stepEvents;
  }
}

/**
 * Connection errors (failed to connect to platform)
 */
export class ConnectionError extends AGNT5Error {
  public readonly endpoint?: string;
  public readonly statusCode?: number;

  constructor(message: string, endpoint?: string, statusCode?: number) {
    super(message);
    this.name = 'ConnectionError';
    this.endpoint = endpoint;
    this.statusCode = statusCode;
  }
}

/**
 * Timeout errors (operation exceeded time limit)
 */
export class TimeoutError extends AGNT5Error {
  public readonly timeoutMs: number;
  public readonly operation?: string;

  constructor(message: string, timeoutMs: number, operation?: string) {
    super(message);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
    this.operation = operation;
  }
}

/**
 * Validation errors (invalid input/output data)
 */
export class ValidationError extends AGNT5Error {
  public readonly field?: string;
  public readonly value?: any;
  public readonly expected?: string;

  constructor(message: string, field?: string, value?: any, expected?: string) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
    this.value = value;
    this.expected = expected;
  }
}

/**
 * Authorization errors (insufficient permissions)
 */
export class AuthorizationError extends AGNT5Error {
  public readonly resource?: string;
  public readonly action?: string;

  constructor(message: string, resource?: string, action?: string) {
    super(message);
    this.name = 'AuthorizationError';
    this.resource = resource;
    this.action = action;
  }
}

/**
 * A refused call on `client.principal(userId)` (preview), such as
 * `scope_required` for an API key without the `accounts` scope.
 */
export class CredentialBrokerError extends AGNT5Error {
  /** What went wrong, as a stable name. */
  public readonly code: string;
  /** Whether the same request can succeed later, with no risk of doing its work twice. */
  public readonly retryable: boolean;

  constructor(message: string, options: AGNT5ErrorOptions & { code: string; retryable?: boolean }) {
    super(message, options);
    this.name = 'CredentialBrokerError';
    this.code = options.code;
    this.retryable = options.retryable ?? false;
  }
}

/** The person has no connected account with this id (preview). Not retryable. */
export class ConnectedAccountNotFoundError extends CredentialBrokerError {
  /** The id that names no account. */
  public readonly connectedAccountId: string;

  constructor(message: string, options: AGNT5ErrorOptions & { connectedAccountId: string }) {
    super(message, { ...options, code: 'connected_account_not_found' });
    this.name = 'ConnectedAccountNotFoundError';
    this.connectedAccountId = options.connectedAccountId;
  }
}

/** A connect link can't be made (preview). Not retryable. */
export class ConnectLinkError extends CredentialBrokerError {
  /**
   * `provider_not_supported` for a provider AGNT5 doesn't have, or one your
   * users can't connect; `no_oauth_app` where the project has no OAuth app for
   * the provider; or `return_to_not_allowed` for an address that isn't on one
   * of the environment's allowed redirect hosts. A newer runtime can answer
   * other reasons.
   */
  public readonly reason: 'no_oauth_app' | 'return_to_not_allowed' | 'provider_not_supported' | (string & {});

  constructor(message: string, options: AGNT5ErrorOptions & { reason: ConnectLinkError['reason'] }) {
    super(message, { ...options, code: 'CONNECT_LINK_REFUSED' });
    this.name = 'ConnectLinkError';
    this.reason = options.reason;
  }
}

/**
 * Type guard to check if an error is an AGNT5Error
 */
export function isAGNT5Error(error: unknown): error is AGNT5Error {
  return error instanceof AGNT5Error;
}

/**
 * Type guard to check if an error is a WaitingForUserInputError
 */
export function isWaitingForUserInput(error: unknown): error is WaitingForUserInputError {
  return error instanceof WaitingForUserInputError;
}

/**
 * Type guard to check if an error is a durable suspension request.
 */
export function isSuspensionRequested(error: unknown): error is SuspensionRequestedError {
  return error instanceof SuspensionRequestedError;
}

/**
 * Helper to extract error message from unknown error
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return 'Unknown error';
}

/** An action failed and one or more compensations also failed. */
export class SagaCompensationError extends AggregateError {
  readonly cause: unknown;
  readonly compensationErrors: readonly unknown[];
  constructor(original: unknown, compensationErrors: unknown[]) {
    super([original, ...compensationErrors], `Saga compensation failed after: ${getErrorMessage(original)}`);
    this.name = 'SagaCompensationError';
    this.cause = original;
    this.compensationErrors = compensationErrors;
  }
}

/**
 * Helper to create error from HTTP response
 */
export function createErrorFromResponse(
  status: number,
  message: string,
  runId?: string,
  endpoint?: string
): AGNT5Error {
  switch (status) {
    case 400:
      return new ValidationError(message);
    case 401:
    case 403:
      return new AuthorizationError(message);
    case 404:
      return new RunError(message, runId, 'not_found');
    case 408:
    case 504:
      return new TimeoutError(message, 30000);
    case 429:
      return new RetryError(message, 0);
    case 500:
    case 502:
    case 503:
      return new ConnectionError(message, endpoint, status);
    default:
      return new ExecutionError(message);
  }
}

/** The agent used its reasoning budget without producing a final answer. */
export class MaxIterationsExceededError extends ExecutionError {
  constructor(public readonly agentName: string, public readonly maxIterations: number) {
    super(`Agent '${agentName}' exceeded ${maxIterations} iterations`, agentName, 'agent');
    this.name = 'MaxIterationsExceededError';
  }
}

/** Delegation exceeded the shared depth limit for the root agent run. */
export class HandoffDepthExceededError extends ExecutionError {
  constructor(public readonly maxHandoffDepth: number) {
    super(`Agent handoff depth exceeded ${maxHandoffDepth}`);
    this.name = 'HandoffDepthExceededError';
  }
}

/**
 * A file part's media type or data can't be read: the media type is missing
 * or malformed, or the data isn't valid base64. Raised by `generate` and
 * `stream` before any provider call, and never retryable, since the same
 * request fails the same way every time.
 */
export class InvalidDataContentError extends AGNT5Error {
  readonly code = 'invalid_data_content' as const;
  readonly retryable = false;
  /** The data that couldn't be read, when the SDK has it. */
  readonly content: unknown;

  constructor(message: string, options?: AGNT5ErrorOptions & { content?: unknown }) {
    super(message, options);
    this.name = 'InvalidDataContentError';
    this.content = options?.content;
  }
}

/**
 * The provider, model or message role can't take what the request holds,
 * such as an image on a text-only model, a file in a system message, or any
 * file on a provider without file support. Raised before any provider call,
 * so a file is never dropped silently. Not retryable.
 */
export class UnsupportedFunctionalityError extends AGNT5Error {
  readonly code = 'unsupported_functionality' as const;
  readonly retryable = false;
  /** What isn't supported, such as `audio/wav input` or `file parts in system messages`. */
  readonly functionality: string;
  /** The provider that refused it. */
  readonly provider: string;
  /** The model, when the model is the reason; unset when the provider or message role is. */
  readonly model?: string;
  /** The tool whose output held the file, when a tool's output is the reason. */
  readonly toolName?: string;

  constructor(
    details: { functionality: string; provider: string; model?: string; toolName?: string },
    options?: AGNT5ErrorOptions,
  ) {
    const target = details.model ? `${details.model} on ${details.provider}` : details.provider;
    super(`Unsupported functionality: ${details.functionality} is not supported by ${target}`, options);
    this.name = 'UnsupportedFunctionalityError';
    this.functionality = details.functionality;
    this.provider = details.provider;
    if (details.model !== undefined) this.model = details.model;
    if (details.toolName !== undefined) this.toolName = details.toolName;
  }
}

/** Which of AGNT5's file size limits a request went over. */
export type FileSizeLimit = 'per-file' | 'per-call';

/**
 * A file part over 20 MiB, or the file parts of one model call over 50 MiB
 * together. Raised before any provider call. Not retryable.
 */
export class FileTooLargeError extends AGNT5Error {
  readonly code = 'file_too_large' as const;
  readonly retryable = false;
  readonly limit: FileSizeLimit;
  readonly limitBytes: number;
  readonly sizeBytes: number;

  constructor(
    details: { limit: FileSizeLimit; limitBytes: number; sizeBytes: number },
    options?: AGNT5ErrorOptions,
  ) {
    super(
      `File too large: ${details.sizeBytes} bytes is over the ${details.limit} limit of ${details.limitBytes} bytes`,
      options,
    );
    this.name = 'FileTooLargeError';
    this.limit = details.limit;
    this.limitBytes = details.limitBytes;
    this.sizeBytes = details.sizeBytes;
  }
}

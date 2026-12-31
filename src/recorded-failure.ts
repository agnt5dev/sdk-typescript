import * as sdkErrors from './errors.js';
import type { ActivationDecision } from './activation.js';

const BUILT_IN_ERRORS: Record<string, { prototype: Error }> = {
  Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError, AggregateError,
};

function sdkErrorClass(type: string): { prototype: Error } | undefined {
  const found = Object.prototype.hasOwnProperty.call(sdkErrors, type)
    ? (sdkErrors as Record<string, unknown>)[type]
    : undefined;
  return typeof found === 'function' && found.prototype instanceof Error ? found as unknown as { prototype: Error } : undefined;
}

/** The class of that name, when it is JavaScript's own or the SDK's. */
export function knownErrorClass(type: string): { prototype: Error } | undefined {
  if (type === 'DOMException') return DOMException;
  return Object.prototype.hasOwnProperty.call(BUILT_IN_ERRORS, type) ? BUILT_IN_ERRORS[type] : sdkErrorClass(type);
}

function namedErrorClass(name: string): new (message: string) => Error {
  const named = class extends Error {};
  Object.defineProperty(named, 'name', { value: name });
  return named;
}

/**
 * What a call that failed with `error` records, for `recordedFailure` to read.
 *
 * `name` is saved only when it isn't the class name, such as a step timeout's
 * `TimeoutError` or the `Error` of a class that never sets one. An error's
 * text starts with it, and an agent's model reads that text.
 */
export function failureRecord(error: unknown): Uint8Array {
  if (!(error instanceof Error)) return new TextEncoder().encode(JSON.stringify({ message: String(error), type: typeof error }));
  const { message, name, constructor: { name: type } } = error;
  const saved = typeof name === 'string' && name && name !== type ? { name } : {};
  return new TextEncoder().encode(JSON.stringify({ message, type, ...saved }));
}

/**
 * What the work itself threw when it failed earlier, if that is what
 * `decision` reports, in a box because work can throw any value.
 *
 * Only a failure recorded under `errorCode` counts. Any other code, such as a
 * worker lost mid-call, means nobody saw the work fail, so its outcome stays
 * unknown.
 */
export function recordedFailure(decision: ActivationDecision, errorCode: string): { error: unknown } | undefined {
  if (decision.kind !== 'UNKNOWN_OUTCOME' || decision.errorCode !== errorCode || !decision.errorData) return undefined;
  let data: { message?: unknown; type?: unknown; name?: unknown } | null;
  try {
    data = JSON.parse(new TextDecoder().decode(decision.errorData));
  } catch {
    // The outcome stays unknown, as it was before errors were read back.
    return undefined;
  }
  if (typeof data?.message !== 'string') return undefined;
  const { message } = data;
  const type = typeof data.type === 'string' ? data.type : '';
  if (type === 'string') return { error: message };

  const builtIn = Object.prototype.hasOwnProperty.call(BUILT_IN_ERRORS, type) ? BUILT_IN_ERRORS[type] : undefined;
  const known = builtIn ?? sdkErrorClass(type);
  // A user's own class is only known by its name. The stand-in has that name,
  // so the type is recorded unchanged if this error fails the work around it.
  const error = known || !type ? new Error(message) : new (namedErrorClass(type))(message);
  // `instanceof` works again for these classes. Their constructors don't run,
  // because their arguments aren't recorded: a field one would have set is
  // missing instead of wrong.
  if (known) Object.setPrototypeOf(error, known.prototype);
  // The one SDK class with a fixed code, and with its parent's name.
  const cannotPause = type === 'ToolCannotPauseError';
  // Records from before names were saved have only the class name.
  const saved = typeof data.name === 'string' && data.name ? data.name : undefined;
  const name = saved ?? (cannotPause ? 'ConfigurationError' : builtIn ? undefined : type);
  if (name) {
    Object.defineProperty(error, 'name', {
      value: name,
      configurable: true, enumerable: false, writable: true,
    });
  }
  if (error instanceof AggregateError) error.errors = [];
  return { error: Object.assign(error, { code: cannotPause ? 'TOOL_CANNOT_PAUSE' : errorCode }) };
}

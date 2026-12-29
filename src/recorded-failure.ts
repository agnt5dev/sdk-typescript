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
  let data: { message?: unknown; type?: unknown } | null;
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

  const error = new Error(message);
  const builtIn = Object.prototype.hasOwnProperty.call(BUILT_IN_ERRORS, type) ? BUILT_IN_ERRORS[type] : undefined;
  const sdkClass = builtIn ? undefined : sdkErrorClass(type);
  const known = builtIn ?? sdkClass;
  // `instanceof` works again for these classes. Their constructors don't run,
  // because their arguments aren't recorded: a field one would have set is
  // missing instead of wrong. A user's own class is only known by its name.
  if (known) Object.setPrototypeOf(error, known.prototype);
  if (!builtIn && type) {
    Object.defineProperty(error, 'name', {
      // The one SDK class that keeps its parent's name.
      value: type === 'ToolCannotPauseError' ? 'ConfigurationError' : type,
      configurable: true, enumerable: false, writable: true,
    });
  }
  if (error instanceof AggregateError) error.errors = [];
  return { error: Object.assign(error, { code: errorCode }) };
}

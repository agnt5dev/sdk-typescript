import { ActivationError, ActivationErrorCode } from './errors.js';

type ActivationOutput<T> = { version: 1; kind: 'undefined' } | { version: 1; kind: 'value'; value: T };

/** Wrap every output so an undefined sentinel cannot collide with user data. */
export function encodeActivationOutput<T>(value: T): Uint8Array {
  const output: ActivationOutput<T> = value === undefined
    ? { version: 1, kind: 'undefined' }
    : { version: 1, kind: 'value', value };
  return new TextEncoder().encode(JSON.stringify(output));
}

export function decodeActivationOutput<T>(bytes: Uint8Array): T {
  const output = JSON.parse(new TextDecoder().decode(bytes)) as ActivationOutput<T>;
  if (output?.version === 1 && output.kind === 'undefined') return undefined as T;
  if (output?.version === 1 && output.kind === 'value' && Object.prototype.hasOwnProperty.call(output, 'value')) return output.value;
  throw new ActivationError(ActivationErrorCode.NonDeterministicReplay, 'activation output is missing its value envelope');
}

/**
 * Step and tool results get their own marker, not the function envelope
 * above. Earlier releases stored these results as plain JSON with no
 * envelope, so a stored step result may itself be an object shaped like
 * `{"version":1,"kind":"undefined"}`, and it must replay as that object.
 * The markers below are keyed by `$agnt5`, a name reserved for the SDK that
 * no earlier release wrote, so a record without it reads exactly as stored.
 * An earlier record reads differently only if the step itself returned an
 * object of exactly one of these two shapes.
 */
type CheckpointEnvelope = { $agnt5: 'undefined' } | { $agnt5: 'value'; value: unknown };

/** Whether a decoded JSON value has exactly the shape of a checkpoint marker. */
function isCheckpointEnvelope(value: unknown): value is CheckpointEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(',');
  return (record.$agnt5 === 'undefined' && keys === '$agnt5') ||
    (record.$agnt5 === 'value' && keys === '$agnt5,value');
}

/**
 * The JSON form of a step or tool result. A value is stored as itself, so the
 * journal shows it as it is. `undefined`, which JSON cannot hold, becomes
 * `{"$agnt5":"undefined"}`, and a value that happens to look like a marker is
 * wrapped as `{"$agnt5":"value","value":...}` so it cannot be read back as one.
 */
export function encodeCheckpointValue(value: unknown): unknown {
  if (value === undefined) return { $agnt5: 'undefined' };
  // Decide on the JSON form, which is what replay reads: an undefined field
  // or a toJSON method can make an object look like a marker only once
  // serialised. Only objects can, so other values skip the round trip.
  if (value !== null && typeof value === 'object') {
    const json = JSON.stringify(value);
    if (json !== undefined && isCheckpointEnvelope(JSON.parse(json))) return { $agnt5: 'value', value };
  }
  return value;
}

export function decodeCheckpointValue<T>(value: unknown): T {
  if (!isCheckpointEnvelope(value)) return value as T;
  return (value.$agnt5 === 'undefined' ? undefined : value.value) as T;
}

/** Encode a step or tool result for an activation; fails on a value JSON cannot hold. */
export function encodeCheckpointOutput(value: unknown): Uint8Array {
  const encoded = JSON.stringify(encodeCheckpointValue(value));
  if (encoded === undefined) {
    throw new ActivationError(ActivationErrorCode.InvalidArgument, 'activation output is not JSON serializable');
  }
  return new TextEncoder().encode(encoded);
}

export function decodeCheckpointOutput<T>(bytes: Uint8Array): T {
  return decodeCheckpointValue<T>(JSON.parse(new TextDecoder().decode(bytes)));
}

/** Encode each value of a step-result map for a JSON payload. */
export function encodeCheckpointRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, encodeCheckpointValue(value)]));
}

export function decodeCheckpointRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, decodeCheckpointValue(value)]));
}

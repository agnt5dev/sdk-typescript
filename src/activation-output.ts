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

/** Whether a decoded JSON value has exactly the shape of an output envelope. */
function isOutputEnvelope(value: unknown): value is ActivationOutput<unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return false;
  const keys = Object.keys(record).sort().join(',');
  return (record.kind === 'undefined' && keys === 'kind,version') ||
    (record.kind === 'value' && keys === 'kind,value,version');
}

/**
 * The JSON form of a step or tool result. A value is stored as itself, so
 * results recorded before this encoding still replay and the journal shows
 * them as they are. `undefined`, which JSON cannot hold, becomes the marker
 * function and child-workflow outputs use, and a value that happens to look
 * like a marker is wrapped so it cannot be read back as one.
 */
export function encodeCheckpointValue(value: unknown): unknown {
  if (value === undefined) return { version: 1, kind: 'undefined' };
  // Decide on the JSON form, which is what replay reads: an undefined field
  // or a toJSON method can make an object look like a marker only once
  // serialised. Only objects can, so other values skip the round trip.
  if (value !== null && typeof value === 'object') {
    const json = JSON.stringify(value);
    if (json !== undefined && isOutputEnvelope(JSON.parse(json))) return { version: 1, kind: 'value', value };
  }
  return value;
}

export function decodeCheckpointValue<T>(value: unknown): T {
  if (!isOutputEnvelope(value)) return value as T;
  return (value.kind === 'undefined' ? undefined : value.value) as T;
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

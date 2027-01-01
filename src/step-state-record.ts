/**
 * What a finished step's record, and a pause's `workflow_state`, say about the
 * state. The JSON here is shared with the Python SDK. Both must write and read
 * the same shapes.
 */
import { createHash } from 'node:crypto';

import { StateLoadError } from './errors.js';
import { copyOf, isEditInPlace, isObject, KEPT_AS_A_WHOLE, toJson } from './held-objects.js';
import type { Edited } from './held-objects.js';

/** The type of the evidence that holds a step's state changes. */
export const STATE_CHANGES_EVIDENCE = 'workflow_state_changes_v1';
/** Saved beside a pause's `workflow_state`. */
export const WORKFLOW_STATE_THROUGH = 'workflow_state_through';
/** The runtime refuses a step's outcome with more evidence than this. */
export const MAX_STATE_CHANGES_BYTES = 64 * 1024;

/**
 * `edited` says which lists and objects of the value before the step kept, so
 * code that holds them on another worker holds the ones in the state. The value
 * itself is one of them when the step only edited it in place. `sha256` is of
 * the value that the step left, when it was too large to record.
 */
export type RecordedChange = { key: string; at: number } &
  ({ value: unknown; edited?: Edited } | { deleted: true } | { too_large: true; edited?: Edited; sha256?: string });

export interface KeyChanges { cleared_at: number | null; changes: RecordedChange[] }

/**
 * `workflow_state_changes_v1`. The second is for a step whose keys didn't fit
 * either, and the last for one whose changes another worker can't make again.
 */
export type RecordedChanges = KeyChanges | { all_too_large_at: number } | { not_recorded: true; at: number };

/**
 * What a saved `workflow_state` can't say itself.
 *
 * `at` is the newest change it can include. `not_recorded_at` is the same, as
 * it was when the last pause saved changes that no record has. `lost` are the
 * keys whose values were already lost. After a step whose keys weren't recorded
 * either, that is every key but those in `not_lost`.
 */
export interface StateThrough {
  at?: number;
  not_recorded_at?: number;
  lost?: string[];
  all_lost?: true;
  not_lost?: string[];
}

export type Effect = { kind: 'value'; value: unknown } | { kind: 'deleted' } | { kind: 'lost' };

/** A saved `workflow_state` with its `workflow_state_through`. */
export class SavedState {
  private parsed?: Record<string, unknown>;

  constructor(
    private readonly json: string,
    readonly through: StateThrough,
  ) {}

  /** Its own copy, because the workflow may edit the values it started from in place. */
  private get values(): Record<string, unknown> {
    return this.parsed ??= JSON.parse(this.json) as Record<string, unknown>;
  }

  /** The newest change it includes. An older SDK doesn't say, so every change counts as later. */
  get at(): number {
    return this.through.at ?? 0;
  }

  keys(): string[] {
    return [...new Set([...Object.keys(this.values), ...this.through.lost ?? [], ...this.through.not_lost ?? []])];
  }

  /** A key as it was saved, copied for each use. */
  read(key: string): Effect {
    if (Object.prototype.hasOwnProperty.call(this.values, key)) {
      return { kind: 'value', value: copyOf(this.values[key]) };
    }
    const lost = this.through.all_lost ? !this.through.not_lost?.includes(key) : this.through.lost?.includes(key);
    return { kind: lost ? 'lost' : 'deleted' };
  }

  get allLost(): boolean {
    return this.through.all_lost === true;
  }
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

const isA = (value: object, type: string) => Object.prototype.toString.call(value) === `[object ${type}]`;

const LOST_IN_JSON = ['Error', 'Set', 'Map', 'WeakSet', 'WeakMap', 'WeakRef', 'Promise', 'RegExp', 'ArrayBuffer', 'SharedArrayBuffer'];

/** Whether JSON turns it into `{}`, `null` or an object of numbers, without a word. */
function isLostInJson(value: object): boolean {
  // Nearly all are these two, and the checks after them take longer.
  if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) return false;
  return value instanceof Error || ArrayBuffer.isView(value) || LOST_IN_JSON.some(type => isA(value, type))
    || (isA(value, 'Date') && Number.isNaN(Number(value)));
}

/**
 * A value as JSON for a record, or undefined when JSON would lose a part of it
 * without a word: `{}` for a `Set`, `null` for `NaN`, nothing for a function.
 *
 * `undefined` in a list still becomes `null`, as it does when a pause saves the
 * state.
 */
export function recordedJson(value: unknown): string | undefined {
  let lossy = false;
  const json = toJson(value, function (this: Record<string, unknown>, key, each: unknown) {
    // As it is in the value, before its own `toJSON`.
    const own = this[key];
    lossy ||= typeof each === 'function' || typeof each === 'symbol'
      || (typeof each === 'number' && !Number.isFinite(each)) || (isObject(own) && isLostInJson(own));
    return each;
  });
  return lossy ? undefined : json;
}

/** Tells whether a saved value is the one a step left. Its JSON is the same after a pause has saved and read it. */
export function digestOf(json: string): string {
  return createHash('sha256').update(json).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return isObject(value) && !Array.isArray(value);
}

const isTime = (value: unknown): value is number => Number.isInteger(value);
const isListOf = (value: unknown, is: (item: unknown) => boolean) => Array.isArray(value) && value.every(is);
const isText = (value: unknown) => typeof value === 'string';
const isPath = (value: unknown) => isListOf(value, key => isText(key) || Number.isInteger(key));
const isEdited = (value: unknown) => isListOf(value, each => each === null
  || (Array.isArray(each) && each.length === 2 && isPath(each[0]) && (each[1] === null || isPath(each[1]))));

/** Going on without what this says would be the silent loss it prevents, so a broken one throws. */
export function parseThrough(text: string | undefined): StateThrough {
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's message quotes what it read, which can be a key of the state.
    throw new StateLoadError(`The dispatch's ${WORKFLOW_STATE_THROUGH} can't be read`);
  }
  const { at = 0, not_recorded_at = 0, lost = [], all_lost = false, not_lost = [] } = isRecord(parsed) ? parsed : { at: null };
  if (!isTime(at) || !isTime(not_recorded_at) || !isListOf(lost, isText) || typeof all_lost !== 'boolean' || !isListOf(not_lost, isText)) {
    throw new StateLoadError(`The dispatch's ${WORKFLOW_STATE_THROUGH} has an unexpected shape`);
  }
  return parsed as StateThrough;
}

/** What a finished step recorded. Every try reads the same record, so a broken one isn't retried. */
export function parseChanges(payload: Uint8Array): RecordedChanges {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    // The parser's message quotes what it read, which can be a value of the state.
    throw new StateLoadError('The state changes recorded with a finished step can\'t be read', { retryable: false });
  }
  const valid = isRecord(parsed) && ('not_recorded' in parsed ? parsed.not_recorded === true && isTime(parsed.at)
    : 'all_too_large_at' in parsed ? isTime(parsed.all_too_large_at)
    : (parsed.cleared_at == null || isTime(parsed.cleared_at)) && isListOf(parsed.changes, change =>
        isRecord(change) && isText(change.key) && isTime(change.at)
          && (change.deleted === true || change.too_large === true || 'value' in change)
          && (change.edited === undefined || isEdited(change.edited))));
  if (!valid) {
    throw new StateLoadError('The state changes recorded with a finished step have an unexpected shape', { retryable: false });
  }
  return parsed as RecordedChanges;
}

const TOO_LARGE = '"too_large":true';

/** A change that a step records: what the key holds since, and when it last changed. */
export type MadeChange = { at: number; effect: Effect };

/**
 * A step's changes as its evidence, at most `limit` bytes. The largest values
 * are left out first. When the keys alone don't fit, only the time is recorded.
 * `edited` says what the step kept of each value.
 * `isWhole` is whether every value that the state still has is there.
 */
export function encodeChanges(
  clearedAt: number | null,
  changes: Array<[string, MadeChange]>,
  edited: (key: string, value: object) => Edited,
  limit: number,
): { payload: string; isWhole: boolean } {
  const entries = changes.map(([key, { at, effect }]) => {
    // A pause's JSON drops a key set to `undefined`, so it comes back as deleted here too.
    const gone = effect.kind === 'deleted' || (effect.kind === 'value' && effect.value === undefined);
    const value = effect.kind === 'value' ? effect.value : undefined;
    const json = gone || effect.kind === 'lost' ? undefined : recordedJson(value);
    const kept = json !== undefined && isObject(value) ? edited(key, value) : [];
    // The first says the most, and each one after it takes less room.
    let bodies = [gone ? '"deleted":true' : TOO_LARGE];
    if (json !== undefined) {
      const asJson = (each: Edited) => `"edited":${JSON.stringify(each)}`;
      const short = isEditInPlace(kept) ? `,${asJson(KEPT_AS_A_WHOLE)}` : '';
      bodies = [`"value":${json}`, `${TOO_LARGE},"sha256":"${digestOf(json)}"`]
        .flatMap(body => [...(kept.length > 0 ? [`${body},${asJson(kept)}`] : []), `${body}${short}`]);
      bodies.push(TOO_LARGE);
    }
    return {
      at, isLost: effect.kind === 'lost',
      start: `{"key":${JSON.stringify(key)},"at":${at},`, body: bodies[0]!, shorter: bodies.slice(1),
    };
  }).sort((left, right) => left.at - right.at);

  const start = `{"cleared_at":${clearedAt},"changes":[`;
  let bytes = utf8Length(start) + 2 + Math.max(0, entries.length - 1);
  for (const entry of entries) bytes += utf8Length(entry.start) + utf8Length(entry.body) + 1;
  while (bytes > limit && entries.some(entry => entry.shorter.length > 0)) {
    const largest = entries.map(entry => ({ entry, size: utf8Length(entry.body) })).sort((left, right) => right.size - left.size);
    for (const { entry, size } of largest) {
      const body = entry.shorter.shift();
      if (body === undefined || utf8Length(body) >= size) continue;
      bytes -= size - utf8Length(body);
      entry.body = body;
      if (bytes <= limit) break;
    }
  }
  if (bytes > limit) {
    const at = entries.reduce((latest, entry) => Math.max(latest, entry.at), clearedAt ?? 0);
    return { payload: JSON.stringify({ all_too_large_at: at }), isWhole: false };
  }
  const payload = `${start}${entries.map(entry => `${entry.start}${entry.body}}`).join(',')}]}`;
  return { payload, isWhole: !entries.some(entry => entry.body.startsWith(TOO_LARGE) && !entry.isLost) };
}

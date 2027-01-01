/**
 * Brings back what a finished step did to a workflow's state.
 *
 * Another worker that takes over a run skips the run's finished steps, so what
 * those steps did to the state has to come from their records. While a step
 * runs, this module notes the keys it changes. The worker sends the changes
 * with the step's outcome, and makes them again when the runtime returns them
 * for a step it skips.
 *
 * The JSON here is shared with the Python SDK. Both must write and read the
 * same shapes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import { StateLoadError } from './errors.js';
import { copyOf, editInPlace, HeldObjects, isContainer, isEditInPlace, isObject, KEPT_AS_A_WHOLE, sameKind, toJson } from './held-objects.js';
import type { Edited } from './held-objects.js';

/**
 * Dispatch metadata, `"true"` when the runtime returns a step's evidence and
 * keeps it out of run events. Without it nothing is recorded or applied.
 */
export const ACTIVATION_REPLAY_EVIDENCE_V1 = 'activation_replay_evidence_v1';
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
type RecordedChange = { key: string; at: number } &
  ({ value: unknown; edited?: Edited } | { deleted: true } | { too_large: true; edited?: Edited; sha256?: string });

/** `workflow_state_changes_v1`. */
type RecordedChanges =
  | { cleared_at: number | null; changes: RecordedChange[] }
  | { all_too_large_at: number };

/**
 * What a saved `workflow_state` can't say itself.
 *
 * `at` is the newest change it includes, and only keeps the clock moving
 * forward. `too_large` names each change without a value that it includes.
 * `lost` are the keys whose values were already lost. After a step whose keys
 * weren't recorded either, that is every key but those in `not_lost`. `late`
 * has the keys that work of a finished step changed after its record was
 * written, and when. `late_unless_set` has the ones that got another value
 * since, and those with edits that steps or the workflow made while steps ran
 * beside each other. The workflow makes its own changes again when it sets such
 * a key again, so the saved value doesn't count then.
 */
export interface StateThrough {
  at?: number;
  lost?: string[];
  all_lost?: true;
  not_lost?: string[];
  too_large?: number[];
  late?: Record<string, number>;
  late_unless_set?: Record<string, number>;
}

type Effect = { kind: 'value'; value: unknown } | { kind: 'deleted' } | { kind: 'lost' };
/**
 * `order` says when it was made here, or brought back.
 *
 * `moved` is there when `at` is later than the one in the record of `by`. The
 * record of the step `inside` will hold the later one. The steps in that step
 * still go by the recorded one, `from`, as their own records do.
 */
type Change = Effect & { at: number; by: StepScope; order: number; moved?: { from: number; inside: StepScope } };

/** What one step, over all its tries, has done to the state so far. */
class StepScope {
  readonly changes = new Map<string, Change>();
  /** Lists and objects the step got or set, as they were at its last change, to find edits in place. */
  readonly seen = new Map<string, HeldObjects>();
  /** The same before its first change, to say which ones it kept. */
  readonly first = new Map<string, HeldObjects>();
  /** What code outside the step could hold when its try began, as it was then. */
  heldBefore = new Map<string, HeldObjects>();
  /** The same as it was at the last change since. */
  heldSince = new Map<string, HeldObjects>();
  /** In one of its tries, another step ran beside it: one of the two was called before the other ended. */
  overlapped = false;
  /** Keys that the step gave another value or deleted, so more than an edit in place. */
  readonly given = new Set<string>();
  readonly writes = new Set<Promise<unknown>>();
  /** The last clear, which is a change to every key. */
  cleared?: Change;
  allLostAt: number | null = null;
  open = true;
  /** Its changes are written out, so their `at` can't move any more. */
  written = false;
  /** Its code runs again on another worker, so it counts as code of the step around it, or of the workflow. */
  passedOn = false;

  /** `identity` is the same on every worker. */
  constructor(readonly identity: string, readonly parent?: StepScope) {}

  /** This step and the steps it runs inside, as long as they run. */
  running(): StepScope[] {
    const scopes: StepScope[] = [];
    for (let scope: StepScope | undefined = this; scope; scope = scope.parent) if (scope.open) scopes.push(scope);
    return scopes;
  }

  /** The state was cleared, and the record says so. So what the step sets next isn't made of what it found before. */
  startOver(key: string): void {
    this.first.delete(key);
    this.given.delete(key);
  }

  /** Drop what only a running step needs, such as copies of large values. */
  forget(): void {
    for (const each of [this.changes, this.seen, this.first, this.given, this.heldBefore, this.heldSince]) each.clear();
  }

  /** Its record can't get what its code changes now. That starts before the runtime has answered, and the step ends. */
  get isRecorded(): boolean {
    return !this.open || this.written;
  }

  /** The innermost step that has yet to write this step's changes in its record: this one, or one around it. */
  get unwritten(): StepScope | undefined {
    for (let scope: StepScope | undefined = this; scope; scope = scope.parent) if (!scope.isRecorded) return scope;
    return undefined;
  }

  isInside(outer: StepScope): boolean {
    for (let scope: StepScope | undefined = this; scope; scope = scope.parent) if (scope === outer) return true;
    return false;
  }

  private get path(): string[] {
    return [...this.parent?.path ?? [], this.identity];
  }

  /**
   * How this step compares with one beside it: below zero, or above it. Every
   * worker and both SDKs must find the same, so it goes by the outermost steps
   * that differ. Zero for the same step, or for one inside the other.
   */
  compare(other: StepScope): number {
    const theirs = other.path;
    for (const [index, name] of this.path.entries()) {
      if (index < theirs.length && name !== theirs[index]) return Buffer.compare(Buffer.from(name), Buffer.from(theirs[index]!));
    }
    return 0;
  }
}

/** A saved `workflow_state` with its `workflow_state_through`. */
class SavedState {
  private parsed?: Record<string, unknown>;

  constructor(
    private readonly json: string,
    private readonly through: StateThrough,
  ) {}

  /** Its own copy, because the workflow may edit the values it started from in place. */
  private get values(): Record<string, unknown> {
    return this.parsed ??= JSON.parse(this.json) as Record<string, unknown>;
  }

  /** The newest change it includes. */
  get at(): number {
    return this.through.at ?? 0;
  }

  /** Whether the saved state includes the change without a value made at `at`. */
  includes(at: number): boolean {
    return this.through.too_large?.includes(at) ?? false;
  }

  /** The changes this state has that no finished step's record has. */
  get late(): Map<string, Late> {
    const { late = {}, late_unless_set: unlessSet = {} } = this.through;
    return new Map<string, Late>([
      ...Object.entries(late).map(([key, at]) => [key, { at, unlessSet: false }] as const),
      ...Object.entries(unlessSet).map(([key, at]) => [key, { at, unlessSet: true }] as const),
    ]);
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
function recordedJson(value: unknown): string | undefined {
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
function digestOf(json: string): string {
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
function parseThrough(text: string | undefined): StateThrough {
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's message quotes what it read, which can be a key of the state.
    throw new StateLoadError(`The dispatch's ${WORKFLOW_STATE_THROUGH} can't be read`);
  }
  const {
    at = 0, lost = [], all_lost = false, not_lost = [], too_large = [], late = {}, late_unless_set = {},
  } = isRecord(parsed) ? parsed : { at: null };
  if (!isTime(at) || !isListOf(lost, isText) || typeof all_lost !== 'boolean' || !isListOf(not_lost, isText)
      || !isListOf(too_large, isTime)
      || ![late, late_unless_set].every(each => isRecord(each) && isListOf(Object.values(each), isTime))) {
    throw new StateLoadError(`The dispatch's ${WORKFLOW_STATE_THROUGH} has an unexpected shape`);
  }
  return parsed as StateThrough;
}

/** What a finished step recorded. Every try reads the same record, so a broken one isn't retried. */
function parseChanges(payload: Uint8Array): RecordedChanges {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    // The parser's message quotes what it read, which can be a value of the state.
    throw new StateLoadError('The state changes recorded with a finished step can\'t be read', { retryable: false });
  }
  const valid = isRecord(parsed) && ('all_too_large_at' in parsed
    ? isTime(parsed.all_too_large_at)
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

/**
 * A step's changes as its evidence, at most `limit` bytes. The largest values
 * are left out first. When the keys alone don't fit, only the time is recorded.
 * `edited` says what the step kept of each value.
 */
function encodeChanges(
  clearedAt: number | null,
  changes: Array<[string, Change]>,
  edited: (key: string, value: object) => Edited,
  limit: number,
): { payload: string; tooLarge: number[] } {
  const entries = changes.map(([key, change]) => {
    // A pause's JSON drops a key set to `undefined`, so it comes back as deleted here too.
    const gone = change.kind === 'deleted' || (change.kind === 'value' && change.value === undefined);
    const json = change.kind === 'value' && !gone ? recordedJson(change.value) : undefined;
    // The first says the most, and each one after it takes less room.
    let bodies = [gone ? '"deleted":true' : TOO_LARGE];
    if (json !== undefined) {
      const value = (change as { value: unknown }).value;
      const kept = isObject(value) ? edited(key, value) : [];
      const asJson = (each: Edited) => `"edited":${JSON.stringify(each)}`;
      const short = isEditInPlace(kept) ? `,${asJson(KEPT_AS_A_WHOLE)}` : '';
      bodies = [`"value":${json}`, `${TOO_LARGE},"sha256":"${digestOf(json)}"`]
        .flatMap(body => [...(kept.length > 0 ? [`${body},${asJson(kept)}`] : []), `${body}${short}`]);
      bodies.push(TOO_LARGE);
    }
    return { at: change.at, wasLost: change.kind === 'lost', start: `{"key":${JSON.stringify(key)},"at":${change.at},`, body: bodies[0]!, shorter: bodies.slice(1) };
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
    return { payload: JSON.stringify({ all_too_large_at: at }), tooLarge: [at] };
  }
  return {
    payload: `${start}${entries.map(entry => `${entry.start}${entry.body}}`).join(',')}]}`,
    tooLarge: entries.filter(entry => entry.body.startsWith(TOO_LARGE) && !entry.wasLost).map(entry => entry.at),
  };
}

const currentStep = new AsyncLocalStorage<{ owner: StepStateRecovery; scope: StepScope }>();

/** One recorded call that may change the state, from its begin to its outcome. */
export interface StepStateRun {
  /** The worker is about to ask the runtime what became of the step. */
  asking(): void;
  /**
   * Run the step's body, noting what it changes.
   *
   * `runsAgain` says, after a body that didn't throw, that its code runs again
   * on every worker that skips the call, as a stream's callback does. Then what
   * that code changes, and any work it started, isn't the call's own. It counts
   * as code of the step around the call, or of the workflow.
   */
  execute<T>(body: () => T | Promise<T>, runsAgain?: () => boolean): Promise<T>;
  /** Run a callback of the body, which native code called without the body's async context. */
  within(callback: () => void): void;
  /** What the last `execute` changed, as evidence, or undefined for nothing. */
  readonly changes: Uint8Array | undefined;
  /** Make the changes the runtime returned for a step this worker skips. */
  apply(changes: Uint8Array | undefined): Promise<void>;
  /** The try failed and may be made again, so keep its changes for the next one. */
  keepForRetry(): void;
  /** The call ended. */
  end(): void;
}

/** A change that no record has, only the saved state. `unlessSet`: it doesn't count once code sets the key again. */
type Late = { at: number; unlessSet: boolean };

/** A change that a key's value holds: `at` and `by` are those of a record that has it. */
type Held = { change: Change; at: number; by: StepScope };

/**
 * Records and brings back the state changes of one dispatch's steps.
 *
 * A step that ran beside another records no change from one list or object to
 * another, in place or not. Its record would hold the whole value, so it would
 * also have, or later undo, what the workflow and other steps do to it.
 *
 * Known limits, for code side by side that uses one list or object:
 * - What such steps make of it is lost on the next worker, as it is without this
 *   class, unless a pause saved the state and the workflow doesn't set the key
 *   again.
 * - A step that is tried again gives the key a new value, one or more steps
 *   edit that one side by side, and the first step then reaches an inner step
 *   that finished before. The inner step's value replaces theirs, on this
 *   worker too.
 * - The workflow edits the value while a single step runs. The step's record has
 *   that edit, and the workflow makes it again on the next worker, so it can be
 *   there twice.
 * - Code writes to an object after a step beside it gave the key another one. It
 *   depends on their times whether that is in the state, as on one worker.
 *
 * Known limit, for steps one after another: one sets a copy of a list, the next
 * sets the old list again, and the workflow then edits that. On the next worker
 * the old list isn't the one in the state, so that edit is lost.
 *
 * Known limits, for work that a finished step left running:
 * - An edit of an object that it got before the step ended isn't noticed.
 * - It changes a list, the workflow then edits the same list, and the run
 *   pauses. When the workflow sets the list again on the next worker, the saved
 *   one replaces it, and the workflow's own edit comes twice.
 * - The saved one goes into the list that code holds, but a list or object
 *   inside it that code holds isn't in the state any more.
 *
 * Known limit, for an object that can't be edited without running its code, or
 * at all: one with an accessor, a read-only key or no room for new keys. It is
 * replaced, so code that holds it doesn't see what a skipped step did.
 */
export class StepStateRecovery {
  /** The newest `at` seen in the run. */
  private latest = 0;
  private order = 0;
  /** The change each key's value comes from, for the keys a step changed. */
  private readonly lastChanges = new Map<string, Change>();
  /** The last change to every key, such as a clear. It counts for the keys without one above. */
  private lastOfAll?: Change;
  /** When each key last got another value here, or none. An edit in place isn't that: whoever holds the value has the edit. */
  private readonly replacedAt = new Map<string, number>();
  /** The changes that each key's value holds, since it last got another one. */
  private readonly held = new Map<string, Held[]>();
  /** Keys that code gave another value or deleted here, and not only finished steps' records. */
  private readonly givenByCode = new Set<string>();
  /** Keys whose value has changes that no step's record has. */
  private readonly late = new Map<string, Late>();
  /** What such work got, to find its edits in place. */
  private readonly lateReads = new Map<string, { scope: StepScope; seen: HeldObjects }>();
  /** Keys that code has got or set here, so it can hold their lists and objects. */
  private readonly handedOut = new Set<string>();
  /** What a key's value looked like last. A step that changes nothing doesn't need a new one. */
  private readonly lastLooks = new Map<string, HeldObjects>();
  /** The steps that were called and haven't ended. One that waits for its next try isn't among them. */
  private readonly underway = new Set<StepScope>();
  /** What code could hold when the first of them began, as it was at the last change noted since. */
  private heldSince = new Map<string, HeldObjects>();
  /** Two of them have been side by side since then. */
  private overlapped = false;
  /** Keys whose last change by a step since then isn't in its record. */
  private readonly unrecorded = new Set<string>();
  /** Keys that still hold the very value a pause saved. Code can have edited it in place. */
  private readonly asSaved = new Set<string>();
  private readonly savedValues = new Map<string, unknown>();
  /** The lists and objects in a pause's value, for a key that got another value since. Code can have made that of them. */
  private readonly savedParts = new Map<string, HeldObjects>();
  /** Keys whose value lacks a finished step's change, so places in it aren't those that the next record means. */
  private readonly behind = new Set<string>();
  private readonly lost = new Set<string>();
  /** Every key without a value is unreadable, except the ones deleted since. */
  private allLost = false;
  private readonly deletedSince = new Set<string>();
  /** Each change without a value that the state now includes. */
  private readonly tooLarge = new Set<number>();
  /** The ones recorded on this worker, and when. The state still holds their values. */
  private readonly recordedHere = new Map<number, number>();
  private hasWarnedOfBroken = false;
  private readonly failedTries = new Map<string, StepScope>();
  private saved?: SavedState;

  /**
   * `state` is the workflow's own map. `inOrder` runs a change after the ones
   * already waiting to be written, `changed` is told about changes that came
   * back, and `warn` about ones that couldn't be recorded whole.
   */
  constructor(
    private readonly state: Map<string, unknown>,
    private readonly inOrder: (change: () => void) => Promise<void>,
    private readonly changed: () => void,
    private readonly warn: (message: string) => void = () => {},
  ) {}

  /** Start from a pause's saved state, given as its JSON. `state` already holds the values. */
  load(json: string, through: string | undefined): void {
    const saved = parseThrough(through);
    this.saved = new SavedState(json, saved);
    for (const [key, value] of this.state) {
      this.asSaved.add(key);
      this.savedValues.set(key, value);
    }
    this.observe(saved.at);
    for (const at of saved.too_large ?? []) this.tooLarge.add(at);
    for (const key of saved.lost ?? []) if (!this.state.has(key)) this.lost.add(key);
    if (saved.all_lost) {
      this.allLost = true;
      for (const key of saved.not_lost ?? []) this.deletedSince.add(key);
    }
    for (const [key, late] of this.saved.late) this.late.set(key, late);
  }

  /** What to save beside the `workflow_state` a pause saves now. */
  through(): StateThrough {
    for (const key of this.lateReads.keys()) this.noteLateEdit(key);
    // JSON drops these from the saved state without a trace.
    const dropped = [...this.lastChanges.keys()]
      .filter(key => ['function', 'symbol'].includes(typeof this.state.get(key)));
    const lost = [...this.lost, ...dropped].sort();
    const undefinedKeys = [...this.state.keys()].filter(key => this.state.get(key) === undefined);
    const notLost = [...this.deletedSince, ...undefinedKeys].sort();
    const lateOnes = (unlessSet: boolean) => {
      const keys = [...this.late.keys()].filter(key => this.late.get(key)!.unlessSet === unlessSet).sort();
      return keys.length > 0 ? Object.fromEntries(keys.map(key => [key, this.late.get(key)!.at])) : undefined;
    };
    const [late, lateUnlessSet] = [lateOnes(false), lateOnes(true)];
    return {
      ...(this.latest > 0 ? { at: this.latest } : {}),
      ...(this.allLost
        ? { all_lost: true, ...(notLost.length > 0 ? { not_lost: notLost } : {}) }
        : {}),
      ...(lost.length > 0 ? { lost } : {}),
      ...(this.tooLarge.size > 0 ? { too_large: [...this.tooLarge].sort((left, right) => left - right) } : {}),
      ...(late ? { late } : {}),
      ...(lateUnlessSet ? { late_unless_set: lateUnlessSet } : {}),
    };
  }

  /** Throw when the key had a value that couldn't be brought back. */
  checkReadable(key: string): void {
    if (this.state.has(key) || !(this.lost.has(key) || (this.allLost && !this.deletedSince.has(key)))) return;
    throw new StateLoadError(
      `The value of ${JSON.stringify(key)} was lost when the run moved to another worker: a step had set it to `
        + 'something too large to record, or that JSON can\'t hold. Set or delete the key to go on without it.',
      { entityKey: key, retryable: false },
    );
  }

  /** Whether the key is known to have had a value that is now lost. */
  isLost(key: string): boolean {
    return this.lost.has(key) && !this.state.has(key);
  }

  /** The step whose code is running, to pass to `noteWrite`, `set` and `delete`. It can have ended, and left work running. */
  currentScope(): StepScope | undefined {
    const current = currentStep.getStore();
    let scope = current?.owner === this ? current.scope : undefined;
    while (scope?.passedOn) scope = scope.parent;
    return scope;
  }

  /** Remember what a list or object looked like when the step got it. */
  noteRead(key: string): void {
    this.noteLateEdit(key);
    this.lateReads.delete(key);
    const value = this.state.get(key);
    if (!isObject(value)) return;
    this.handedOut.add(key);
    const scope = this.currentScope();
    if (!scope) return;
    let now: HeldObjects | undefined;
    const held = () => now ??= this.lookAt(key, value);
    if (scope.isRecorded) this.lateReads.set(key, { scope, seen: held() });
    for (const each of scope.running()) {
      this.noteFirst(key, value, [each], held);
      if (each.seen.get(key)?.value === value) continue;
      // The step can have edited what it took from outside before it got the key.
      const before = each.heldSince.get(key);
      each.seen.set(key, before?.value === value ? before : held());
    }
  }

  /** Remember which lists and objects the value has, for the steps that see it for the first time and didn't make it. */
  private noteFirst(key: string, value: unknown, scopes: StepScope[], held?: () => HeldObjects): void {
    let now: HeldObjects | undefined;
    for (const scope of scopes) {
      if (scope.given.has(key) || scope.first.get(key)?.value === value) continue;
      if (!isObject(value)) {
        scope.first.delete(key);
        continue;
      }
      const before = scope.heldBefore.get(key);
      scope.first.set(key, before?.value === value ? before : now ??= held?.() ?? this.lookAt(key, value));
    }
  }

  /** Note an edit in place by work that a finished step left running. It is the work's when it was the last to get the value. */
  private noteLateEdit(key: string): void {
    const read = this.lateReads.get(key);
    if (!read || this.state.get(key) !== read.seen.value || !read.seen.hasChanged()) return;
    read.seen = this.lookAt(key, read.seen.value);
    const { at } = this.noteChange(key, { kind: 'value', value: read.seen.value }, this.nextAt(), read.scope);
    this.late.set(key, { at, unlessSet: false });
  }

  /**
   * A step can edit a list that it took from outside, without getting the key
   * itself. So this is what the state has that code can hold.
   */
  private whatIsHeld(): Map<string, HeldObjects> {
    const held = new Map<string, HeldObjects>();
    for (const key of this.handedOut) {
      const value = this.state.get(key);
      if (isObject(value)) held.set(key, this.lookAt(key, value));
    }
    return held;
  }

  /**
   * A step is called. It counts from here, and not from when its code runs: with
   * `results.push(await ctx.step(...))` for several, the code of the last one
   * can start when another one has ended, and still run during that push.
   */
  private begin(scope: StepScope): void {
    if (this.underway.size === 0) {
      this.heldSince = this.whatIsHeld();
      this.overlapped = false;
      this.unrecorded.clear();
    }
    // Side by side are those that are neither around the other nor inside it.
    const beside = [...this.underway].filter(each => !scope.isInside(each) && !each.isInside(scope));
    scope.overlapped ||= beside.length > 0;
    for (const each of beside) each.overlapped = true;
    this.overlapped ||= scope.overlapped;
    this.underway.add(scope);
  }

  /** Note what the step edited without getting the key. Beside another step the edit may be the workflow's. */
  private noteHeldEdits(scope: StepScope): void {
    if (scope.overlapped) return;
    for (const [key, seen] of [...scope.heldSince]) {
      if (this.state.get(key) !== seen.value || !seen.hasChanged()) continue;
      for (const each of scope.running()) {
        const first = each.heldBefore.get(key);
        if (first && !each.given.has(key) && each.first.get(key)?.value !== first.value) each.first.set(key, first);
      }
      this.noteChange(key, { kind: 'value', value: seen.value }, this.nextAt(), scope);
    }
  }

  /** When the last of the steps side by side ends, a pause has to say which values have changes that no record has. */
  private finish(scope: StepScope): void {
    this.underway.delete(scope);
    if (this.underway.size > 0 || !this.overlapped) return;
    // The workflow can have made another value of it since. That counts too, if it isn't set again on the next worker.
    const keys = new Set(this.unrecorded);
    for (const [key, seen] of this.heldSince) if (this.state.get(key) === seen.value && seen.hasChanged()) keys.add(key);
    for (const key of keys) this.late.set(key, { at: this.nextAt(), unlessSet: true });
  }

  private warnOfBroken(): void {
    if (this.hasWarnedOfBroken) return;
    this.hasWarnedOfBroken = true;
    this.warn('A value of the workflow\'s state can\'t be compared, because code in it threw, such as a getter. What a '
      + 'step changes in it in place isn\'t recorded. Call ctx.set after such a change.');
  }

  /** What the key's value has in it now. */
  private lookAt(key: string, value: object): HeldObjects {
    let look = this.lastLooks.get(key);
    if (look?.value !== value || look.hasChanged()) {
      look = new HeldObjects(value, () => this.warnOfBroken());
      this.lastLooks.set(key, look);
    }
    return look;
  }

  /** A step's record waits for the changes it started. */
  noteWrite(scope: StepScope | undefined, write: Promise<unknown>): void {
    for (const each of scope?.running() ?? []) {
      each.writes.add(write);
      const done = () => { each.writes.delete(write); };
      write.then(done, done);
    }
  }

  set(key: string, value: unknown, scope: StepScope | undefined): void {
    this.change(key, { kind: 'value', value }, scope);
  }

  delete(key: string, scope: StepScope | undefined): void {
    this.change(key, { kind: 'deleted' }, scope);
  }

  /** A change that code makes now. */
  private change(key: string, effect: Effect, scope: StepScope | undefined): void {
    this.noteLateEdit(key);
    // Setting the very object that the key holds is an edit in place, as far as others who hold it can tell.
    const inPlace = effect.kind === 'value' && isObject(effect.value) && this.state.get(key) === effect.value;
    if (effect.kind === 'value' && isObject(effect.value)) this.handedOut.add(key);
    this.noteFirst(key, this.state.get(key), scope?.running() ?? []);
    if (!inPlace) {
      this.make(key, effect);
      this.givenByCode.add(key);
      for (const each of scope?.running() ?? []) each.given.add(key);
    }
    if (!scope) return;
    const change = this.noteChange(key, effect, this.nextAt(), scope);
    if (scope.isRecorded) this.late.set(key, { at: change.at, unlessSet: false });
  }

  /** Delete every key. `ctx` can't do this yet, but a record can, and so can a step in the shared cases. */
  clear(scope: StepScope | undefined): void {
    for (const key of [...this.state.keys(), ...this.lost]) {
      this.noteLateEdit(key);
      this.make(key, { kind: 'deleted' });
      this.givenByCode.add(key);
    }
    this.allLost = false;
    this.deletedSince.clear();
    if (!scope?.running().length) return;
    const clear: Change = { kind: 'deleted', at: this.nextAt(), by: scope, order: ++this.order };
    for (const each of scope.running()) {
      each.changes.clear();
      each.cleared = clear;
      for (const key of [...each.first.keys(), ...each.given]) each.startOver(key);
    }
    this.lastChanges.clear();
    this.lastOfAll = clear;
  }

  /**
   * Begin a recorded call. `identity` is the same for every try of it, and on
   * every worker. `limit` is how many bytes its other evidence leaves for the
   * changes.
   */
  start(identity: string, limit = MAX_STATE_CHANGES_BYTES): StepStateRun {
    const scope = this.failedTries.get(identity) ?? new StepScope(identity, this.currentScope());
    this.failedTries.delete(identity);
    scope.open = true;
    this.begin(scope);
    let askedAt = this.order;
    let changes: Uint8Array | undefined;
    let retryable = false;
    return {
      asking: () => { askedAt = this.order; },
      execute: async (body, runsAgain) => {
        scope.written = false;
        retryable = false;
        scope.heldBefore = this.whatIsHeld();
        scope.heldSince = new Map(scope.heldBefore);
        let passesOn = false;
        try {
          const result = await currentStep.run({ owner: this, scope }, async () => body());
          passesOn = runsAgain?.() ?? false;
          return result;
        } finally {
          while (scope.writes.size > 0) await Promise.allSettled([...scope.writes]);
          if (passesOn) scope.passedOn = true;
          else {
            this.noteHeldEdits(scope);
            changes = this.record(scope, limit);
          }
          scope.written = true;
        }
      },
      within: callback => currentStep.run({ owner: this, scope }, callback),
      get changes() { return changes; },
      apply: async recorded => {
        if (!recorded) return;
        const parsed = parseChanges(recorded);
        // Its record is there already, so only the steps around it can hold a later `at`.
        scope.written = true;
        await this.inOrder(() => this.apply(parsed, scope, askedAt));
      },
      keepForRetry: () => { retryable = true; },
      end: () => {
        scope.open = false;
        this.finish(scope);
        if (retryable) this.failedTries.set(identity, scope);
        else scope.forget();
      },
    };
  }

  private observe(at: number | undefined): void {
    if (typeof at === 'number' && at > this.latest) this.latest = at;
  }

  private nextAt(): number {
    this.latest = Math.max(Date.now() * 1000, this.latest + 1);
    return this.latest;
  }

  /** Change what a key holds now. */
  private make(key: string, effect: Effect): void {
    const before = this.state.get(key);
    if (isObject(before) && before === this.savedValues.get(key)) this.savedParts.set(key, this.lookAt(key, before));
    this.replacedAt.set(key, ++this.order);
    this.held.delete(key);
    this.asSaved.delete(key);
    this.behind.delete(key);
    // The new value can be made of the one with the changes that no record has.
    const late = this.late.get(key);
    if (late) this.late.set(key, { ...late, unlessSet: true });
    if (effect.kind === 'value') this.state.set(key, effect.value);
    else this.state.delete(key);
    this.lastLooks.delete(key);
    if (effect.kind === 'lost') this.lost.add(key);
    else this.lost.delete(key);
    if (effect.kind === 'deleted' && this.allLost) this.deletedSince.add(key);
    else this.deletedSince.delete(key);
  }

  /** Note a change that code made in a step, for it and the steps it runs inside. */
  private noteChange(key: string, effect: Effect, at: number, scope: StepScope): Change {
    const change: Change = { ...effect, at, by: scope, order: ++this.order };
    this.noteFor(scope.running(), key, change);
    this.lastChanges.set(key, change);
    this.hold(key, { change, at, by: scope });
    return change;
  }

  /** These steps record the change, and look for edits in place made after it. */
  private noteFor(scopes: StepScope[], key: string, change: Change): void {
    const seen = change.kind === 'value' && isObject(change.value) ? this.lookAt(key, change.value) : undefined;
    for (const scope of scopes) {
      scope.changes.set(key, change);
      if (seen) scope.seen.set(key, seen);
    }
    if (!seen || seen.value !== this.state.get(key)) return;
    for (const held of [this.heldSince, ...[...this.underway].map(each => each.heldSince)]) held.set(key, seen);
  }

  private hold(key: string, held: Held): void {
    const all = this.held.get(key);
    if (all) all.push(held);
    else this.held.set(key, [held]);
  }

  /**
   * Whether the key's value holds the change that `step` recorded at `at`: the
   * step ran here, or its record was applied here, and the key has the same
   * value since. Applying it again would undo what was done to the value since,
   * and cut off whoever holds it.
   */
  private holds(key: string, at: number, step: StepScope): boolean {
    // A step beside it or around it can have the same `at`, by another worker's clock.
    return this.held.get(key)?.some(each => each.at === at && each.by.identity === step.identity) ?? false;
  }

  /**
   * Whether code made the key's value from the one that a pause saved, as when
   * it fills in what is missing: `{ items: [], ...await ctx.get('doc') }`. That
   * one had the changes made before the pause already.
   */
  private hasFromSaved(key: string, at: number): boolean {
    return at <= (this.saved?.at ?? 0) && this.givenByCode.has(key) && (this.savedParts.get(key)?.hasPartOf(this.state.get(key)) ?? false);
  }

  /** What the step has changed so far, as evidence. */
  private record(scope: StepScope, limit: number): Uint8Array | undefined {
    for (const [key, seen] of [...scope.seen]) {
      const { value } = seen;
      // An edit to a list the key no longer holds doesn't change the state.
      if (this.state.get(key) !== value || !seen.hasChanged()) continue;
      this.noteChange(key, { kind: 'value', value }, this.nextAt(), scope);
    }
    for (const [key, change] of scope.changes) {
      // It got a later `at` when a finished step inside this one was reached.
      const held = this.held.get(key);
      if (held?.some(each => each.change === change) && !this.holds(key, change.at, scope)) this.hold(key, { change, at: change.at, by: scope });
    }
    if (scope.allLostAt !== null) {
      const at = [...scope.changes.values()].reduce(
        (latest, change) => Math.max(latest, change.at), Math.max(scope.allLostAt, scope.cleared?.at ?? 0));
      this.tooLarge.add(at);
      this.recordedHere.set(at, this.order);
      return new TextEncoder().encode(JSON.stringify({ all_too_large_at: at }));
    }
    // Beside another step, such a value can have the workflow's edits, which it makes again on the next worker.
    const recorded = [...scope.changes].filter(([key, change]) => {
      const leftOut = scope.overlapped && this.isUpdate(scope, key, change);
      // A step beside it can have changed the key since, and says itself whether it recorded that.
      if (this.lastChanges.get(key) === change) this.unrecorded[leftOut ? 'add' : 'delete'](key);
      return !leftOut;
    });
    if (recorded.length === 0 && !scope.cleared) return undefined;
    const { payload, tooLarge } = encodeChanges(scope.cleared?.at ?? null, recorded,
      (key, value) => scope.first.get(key)?.keptIn(value, scope.given.has(key)) ?? [], limit);
    for (const at of tooLarge) {
      this.tooLarge.add(at);
      this.recordedHere.set(at, this.order);
    }
    if (tooLarge.length > 0) {
      this.warn('A step changed the workflow\'s state in a way that can\'t be recorded with it: its changes are over '
        + '64 KiB, or a value isn\'t JSON, such as a Set. If another worker goes on with the run, and no pause has saved '
        + 'the state, reading such a value throws StateLoadError.');
    }
    return new TextEncoder().encode(payload);
  }

  /** Whether the step edited the key's value in place, or found a list or object there and left another one. */
  private isUpdate(scope: StepScope, key: string, change: Change): boolean {
    if (change.kind !== 'value') return false;
    return !scope.given.has(key) || (isContainer(scope.first.get(key)?.value) && isContainer(change.value));
  }

  /** Whether `key` still has the value it had when a step recorded here, at `at`, that any key may have changed. */
  private hasValueOfAll(key: string, at: number): boolean {
    const recorded = this.recordedHere.get(at);
    return recorded !== undefined && (this.replacedAt.get(key) ?? 0) <= recorded;
  }

  /**
   * Whether a skipped step's change, made at `at`, replaces `last`.
   *
   * A step this one runs in made its change before it got here, so the
   * recorded one follows it. Any other step ran beside this one, and the later
   * `at` wins. A value that a running step set after `askedAt`, while this
   * worker waited for the runtime's answer, stays. Two workers can make changes
   * with the same `at`, and then the steps' identities decide.
   *
   * A step beside this one, in the same outer step, is compared by the `at` in
   * its own record. When the outer step runs again, the first of two finished
   * steps may have moved past the second, and must not win for it.
   */
  private replaces(last: Change | undefined, at: number, step: StepScope, askedAt: number): boolean {
    if (!last) return true;
    // This step ran here too, before the runtime said what it had recorded.
    if (last.by.isInside(step)) return true;
    if (last.order > askedAt && !last.by.isRecorded) {
      if (last.at <= at) this.moveLater(last);
      return false;
    }
    const lastAt = last.moved && step.isInside(last.moved.inside) ? last.moved.from : last.at;
    return step.isInside(last.by) || at > lastAt || (at === lastAt && step.compare(last.by) >= 0);
  }

  /** What `key` holds now comes from this change, if a step made it. */
  private lastChangeOf(key: string): Change | undefined {
    return this.lastChanges.get(key) ?? this.lastOfAll;
  }

  /**
   * Give a change that stays a later `at` than any recorded one, because the
   * other worker's clock was ahead. The workers after this one go by the
   * records alone, and would choose the other change.
   *
   * What followed it moves too, in the same order, or a clear would end up
   * after the values that were set after it. A change that another one has
   * replaced doesn't move, or it would win on those workers.
   *
   * Known limit: a change can only move while a step that records it still
   * runs. If a running step clears the state, a second step beside it then
   * sets a key and finishes, and the clear moves here, the next worker deletes
   * that key. That takes two workers whose clocks disagree.
   */
  private moveLater(change: Change): void {
    const current = new Set(this.lastChanges.values());
    if (this.lastOfAll) current.add(this.lastOfAll);
    const later = [...current]
      .filter(each => each.order >= change.order)
      .sort((left, right) => left.order - right.order);
    for (const each of later) this.move(each);
  }

  /** Give a change an `at` after every other one, if a step has yet to record it. */
  private move(change: Change): void {
    const inside = change.by.unwritten;
    if (!inside) return;
    if (inside !== change.by && change.moved?.inside !== inside) change.moved = { from: change.at, inside };
    change.at = this.nextAt();
  }

  /** Make a skipped step's changes. The steps it runs inside record them too. */
  private apply(recorded: RecordedChanges, step: StepScope, askedAt: number): void {
    const outer = step.parent?.running() ?? [];
    if ('all_too_large_at' in recorded) {
      this.applyAllTooLarge(recorded.all_too_large_at, step, askedAt, outer);
      return;
    }
    const { cleared_at: clearedAt, changes } = recorded;
    // First all of them, so a value that stays gets an `at` after every one.
    for (const { at } of changes) this.observe(at);
    const here = new Set(changes.filter(({ key, at }) => this.holds(key, at, step) || this.hasFromSaved(key, at)).map(({ key }) => key));
    if (typeof clearedAt === 'number') {
      this.observe(clearedAt);
      const clear: Change = { kind: 'deleted', at: clearedAt, by: step, order: ++this.order };
      const isLast = this.replaces(this.lastOfAll, clearedAt, step, askedAt);
      for (const key of this.savedParts.keys()) if (this.hasFromSaved(key, clearedAt)) here.add(key);
      const { replaced } = this.replaceAll(clear, step, askedAt, outer, [], here);
      for (const key of replaced) {
        this.make(key, { kind: 'deleted' });
        for (const scope of outer) scope.startOver(key);
      }
      this.takeLateOnes(replaced, clearedAt, step, outer);
      if (isLast) {
        this.allLost = false;
        this.deletedSince.clear();
      }
      this.changed();
    }
    for (const change of changes) {
      const { key, at } = change;
      if (here.has(key)) continue;
      const last = this.lastChangeOf(key);
      const replaces = this.replaces(last, at, step, askedAt);
      const scopes = outer.filter(scope => this.replaces(scope.changes.get(key) ?? scope.cleared, at, step, askedAt));
      const late = this.savedLate.get(key);
      if (replaces && late && late.at > at) {
        this.takeLate(key, late, at, step, scopes, 'edited' in change && isEditInPlace(change.edited));
        continue;
      }
      if (!replaces) {
        for (const scope of scopes) scope.given.add(key);
        this.noteFor(scopes, key, { ...this.effectOf(change), at, by: step, order: ++this.order });
        continue;
      }
      const effect = this.bring(change, scopes);
      const made: Change = { ...effect, at, by: step, order: ++this.order };
      this.hold(key, { change: made, at, by: step });
      // It follows a newer change of the step around it, so it needs a newer `at`
      // there. A step beside that one can have made a change in between.
      if (last && at < last.at) this.move(made);
      this.noteFor(scopes, key, made);
      this.lastChanges.set(key, made);
      this.changed();
    }
  }

  /**
   * Give a key what a skipped step's change makes of it. Whoever holds a list or
   * object that the step kept gets what the step did to it too.
   */
  private bring(change: RecordedChange, scopes: StepScope[]): Effect {
    const { key } = change;
    const now = this.state.get(key);
    this.noteFirst(key, now, scopes);
    if (this.isOwnValue(change, now)) {
      this.warn('A finished step changed a value of the workflow\'s state that JSON can\'t hold, such as a Map, so it '
        + 'couldn\'t be recorded. The workflow set the key again, and goes on with its value without that change.');
      this.behind.add(key);
      return { kind: 'value', value: now };
    }
    const effect = this.effectOf(change);
    if (effect.kind === 'value') {
      // The saved value has the step's change already, and the workflow holds
      // what is in it. The places that the record names are from before the step.
      const recorded = effect.value;
      const isThere = this.asSaved.has(key) && change.at <= this.saved!.at && 'edited' in change;
      if (isThere) effect.value = now;
      else if ('sha256' in change) effect.value = this.bringTooLarge(change, now, effect.value);
      else if ('edited' in change && change.edited) effect.value = this.edit(change, now, effect.value, change.edited);
      if (effect.value === recorded) effect.value = this.withDates(now, recorded);
      // Whoever holds the value holds the edit.
      if (effect.value === now && this.state.has(key)) return effect;
    }
    this.make(key, effect);
    for (const scope of scopes) scope.given.add(key);
    return effect;
  }

  /**
   * Whether the key has a value that JSON can't hold, which code that ran again
   * gave it, and the step couldn't record its change of it either. Without the
   * recovery the workflow goes on with its value, and with it too.
   */
  private isOwnValue(change: RecordedChange, now: unknown): boolean {
    return 'too_large' in change && !change.sha256 && this.givenByCode.has(change.key)
      && now !== undefined && recordedJson(now) === undefined;
  }

  /** A recorded value, with a date where the held one has a date. */
  private withDates(held: unknown, value: unknown): unknown {
    return isObject(held) ? this.unlessBroken(() => editInPlace(held, value, [null]), value) : value;
  }

  /** Code in a held value, such as a getter, can throw. */
  private unlessBroken(edit: () => unknown, otherwise: unknown): unknown {
    try {
      return edit();
    } catch {
      this.warnOfBroken();
      return otherwise;
    }
  }

  /** The value as it was after the step, from the held one, unless that is the same already. */
  private edit(change: RecordedChange, now: unknown, value: unknown, edited: Edited): unknown {
    if (toJson(now) !== toJson(value)) return this.editNow(change, now, value, edited);
    this.behind.delete(change.key);
    return now;
  }

  /** The same without that check. A change made after the step isn't in the value any more. */
  private editNow({ key, at }: { key: string; at: number }, now: unknown, value: unknown, edited: Edited): unknown {
    if (!isObject(now) || !isObject(value)) return value;
    this.asSaved.delete(key);
    // Of the held ones only the value itself is sure to be the one that the record means.
    if (this.behind.delete(key)) edited = [...edited.filter(each => each?.[0].length === 0), null];
    this.held.set(key, (this.held.get(key) ?? []).filter(each => each.at <= at));
    return this.unlessBroken(() => editInPlace(now, value, edited), value);
  }

  /**
   * A value that was too large to record. `saved` is the one that the last pause
   * saved, and that can have later edits too.
   *
   * Known limit: the workflow sets the key again and changes it after the step,
   * as it did before the pause, and no later step's record has the same value
   * as the saved state. Then this step's change is missing.
   */
  private bringTooLarge(change: RecordedChange, now: unknown, saved: unknown): unknown {
    const { edited = [], sha256 } = change as { edited?: Edited; sha256?: string };
    const isEdit = isEditInPlace(edited);
    if (isObject(saved) ? !sameKind(now, saved) : typeof now !== typeof saved) return saved;
    const json = toJson(saved)!;
    if (toJson(now) === json) return now;
    if (sha256 === digestOf(json)) return this.edit(change, now, saved, edited);
    // Nothing else changes it again, so the saved value is the one to go on with.
    if (!this.givenByCode.has(change.key)) return isEdit ? this.editNow(change, now, saved, KEPT_AS_A_WHOLE) : saved;
    this.warn('A finished step changed a value of the workflow\'s state, and it was too large to record. The workflow '
      + 'set the key again, so its value goes on without that step\'s change until a later step brings it back.');
    this.behind.add(change.key);
    return now;
  }

  /** What a recorded change makes of its key, as a value of its own. */
  private effectOf(change: RecordedChange): Effect {
    if ('deleted' in change) return { kind: 'deleted' };
    if ('value' in change) return { kind: 'value', value: change.value };
    // Known limit: a finished inner step set a value that was too large, the
    // step around it is tried again and sets the same key, and the run pauses
    // before it reaches the inner step again. The saved state then has the outer
    // step's value under that `at`, so the key ends with it, without an error.
    return this.saved?.includes(change.at) ? this.saved.read(change.key) : { kind: 'lost' };
  }

  /**
   * Take a key from the saved state, which has a change that no record has. It
   * was made after the change at `at` that a skipped step recorded, and no worker
   * makes it again. When the skipped step only edited the value in place, code
   * can still hold that and edit it next, so it stays the one in the state.
   *
   * Known limit: code that holds a list or object inside that value has one that
   * isn't in the state any more.
   */
  private takeLate(key: string, late: Late, at: number, step: StepScope, scopes: StepScope[], inPlace = false): void {
    const last = this.lastChangeOf(key);
    const saved = this.saved!.read(key);
    const now = this.state.get(key);
    const isSame = this.asSaved.has(key)
      || (saved.kind === 'value' && sameKind(now, saved.value) && toJson(now) === toJson(saved.value));
    const effect: Effect = isSame ? { kind: 'value', value: now } : saved;
    this.noteFirst(key, now, scopes);
    if (!isSame && inPlace && saved.kind === 'value' && sameKind(now, saved.value)) {
      saved.value = this.editNow({ key, at: late.at }, now, saved.value, KEPT_AS_A_WHOLE);
    } else if (!isSame && saved.kind === 'value') saved.value = this.withDates(now, saved.value);
    const stays = effect.kind === 'value' && effect.value === now;
    if (!stays) this.make(key, effect);
    const made: Change = { ...effect, at: late.at, by: step, order: ++this.order };
    for (const each of [at, late.at]) this.hold(key, { change: made, at: each, by: step });
    if (last && late.at < last.at) this.move(made);
    if (!stays) for (const scope of scopes) scope.given.add(key);
    this.noteFor(scopes, key, made);
    this.lastChanges.set(key, made);
    this.late.set(key, { ...late, at: made.at });
    this.changed();
  }

  /** The same for a change to every key, made at `at`. */
  private takeLateOnes(replaced: string[], at: number, step: StepScope, outer: StepScope[]): void {
    for (const [key, late] of this.savedLate) {
      if (late.at > at && replaced.includes(key)) this.takeLate(key, late, at, step, outer);
    }
  }

  /** The changes in the saved state that no record has, and that no code makes again. */
  private get savedLate(): Map<string, Late> {
    return new Map([...this.saved?.late ?? []].filter(([key, { unlessSet }]) => !unlessSet || !this.givenByCode.has(key)));
  }

  /**
   * Note a skipped step's change to every key. Returns the keys it replaces,
   * and the ones it doesn't.
   *
   * It keeps its `at`: with a later one it would also replace what steps beside
   * it set in between. Only the keys that a newer change of the step around it
   * had get a change of their own, with a later `at`. When that newer change is
   * one to every key as well, this one takes its place.
   */
  private replaceAll(
    all: Change, step: StepScope, askedAt: number, outer: StepScope[], others: string[] = [], stay = new Set<string>(),
  ): { replaced: string[]; kept: string[] } {
    const replaced: string[] = [];
    const kept: string[] = [];
    const own = new Map<string, Change>();
    for (const key of new Set([...this.state.keys(), ...this.lost, ...this.lastChanges.keys(), ...others])) {
      if (stay.has(key)) continue;
      const last = this.lastChanges.get(key);
      const wins = this.replaces(last ?? this.lastOfAll, all.at, step, askedAt);
      (wins ? replaced : kept).push(key);
      if (!wins || !last) continue;
      this.lastChanges.delete(key);
      if (last.at > all.at) {
        const change = { ...all };
        this.move(change);
        own.set(key, change);
      }
    }
    const places = new Map<Change, Change>();
    const place = (last: Change | undefined): Change => {
      const inside = step.unwritten;
      if (!last || last.at <= all.at) return all;
      if (!inside) return last;
      if (!places.has(last)) places.set(last, { ...all, at: last.at, moved: { from: all.at, inside } });
      return places.get(last)!;
    };
    if (this.replaces(this.lastOfAll, all.at, step, askedAt)) this.lastOfAll = place(this.lastOfAll);
    for (const scope of outer) {
      for (const [key, last] of scope.changes) {
        if (!stay.has(key) && this.replaces(last, all.at, step, askedAt)) scope.changes.delete(key);
      }
      if (all.kind === 'lost') scope.allLostAt = Math.max(scope.allLostAt ?? 0, all.at);
      else if (this.replaces(scope.cleared, all.at, step, askedAt)) scope.cleared = place(scope.cleared);
    }
    for (const [key, change] of own) {
      this.lastChanges.set(key, change);
      for (const scope of outer) scope.changes.set(key, change);
    }
    return { replaced, kept };
  }

  /** The step's changes didn't fit, and neither did their keys: any key may have changed. */
  private applyAllTooLarge(at: number, step: StepScope, askedAt: number, outer: StepScope[]): void {
    this.observe(at);
    if (this.recordedHere.has(at)) {
      this.applyAllRecordedHere(at, step, askedAt, outer);
      this.changed();
      return;
    }
    const saved = this.saved?.includes(at) ? this.saved : undefined;
    const isLast = this.replaces(this.lastOfAll, at, step, askedAt);
    const { replaced, kept } = this.replaceAll(
      { kind: 'lost', at, by: step, order: ++this.order }, step, askedAt, outer, saved?.keys(),
      new Set([...this.savedParts.keys()].filter(key => this.hasFromSaved(key, at))));
    if (isLast) {
      this.allLost = !saved || saved.allLost;
      this.deletedSince.clear();
      if (this.allLost) {
        for (const key of kept) if (!this.state.has(key) && !this.lost.has(key)) this.deletedSince.add(key);
      }
    }
    for (const key of replaced) {
      if (saved) this.make(key, saved.read(key));
      else {
        this.make(key, { kind: 'lost' });
        // `allLost` covers it, and nothing says that it had a value.
        if (isLast) this.lost.delete(key);
      }
    }
    this.takeLateOnes(replaced, at, step, outer);
    this.changed();
  }

  /**
   * The step ran on this worker, so the state has what it changed, and nothing
   * else changed with it. Only what something changed since can't be known.
   */
  private applyAllRecordedHere(at: number, step: StepScope, askedAt: number, outer: StepScope[]): void {
    for (const scope of outer) scope.allLostAt = Math.max(scope.allLostAt ?? 0, at);
    for (const key of [...this.replacedAt.keys()]) {
      if (this.hasValueOfAll(key, at)) continue;
      const last = this.lastChangeOf(key);
      if (!this.replaces(last, at, step, askedAt)) continue;
      this.make(key, { kind: 'lost' });
      const change: Change = { kind: 'lost', at, by: step, order: ++this.order };
      if (last && at < last.at) this.move(change);
      this.lastChanges.set(key, change);
      for (const scope of outer) scope.changes.set(key, change);
    }
  }
}

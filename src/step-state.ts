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

import { StateLoadError } from './errors.js';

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

type RecordedChange = { key: string; at: number } &
  ({ value: unknown } | { deleted: true } | { too_large: true });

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
 * weren't recorded either, that is every key but those in `not_lost`.
 */
export interface StateThrough {
  at?: number;
  lost?: string[];
  all_lost?: true;
  not_lost?: string[];
  too_large?: number[];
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
  /** Lists and objects the step got or set, as they were, to find edits in place. */
  readonly seen = new Map<string, { value: object; json: string | undefined }>();
  readonly writes = new Set<Promise<unknown>>();
  /** The last clear, which is a change to every key. */
  cleared?: Change;
  allLostAt: number | null = null;
  open = true;
  /** Its changes are written out, so their `at` can't move any more. */
  written = false;
  /** Its recorded changes are coming back, so the ones its code makes meanwhile don't count. */
  repeats = false;

  constructor(readonly parent?: StepScope) {}

  /** This step and the steps it runs inside, as long as they run. */
  running(): StepScope[] {
    const scopes: StepScope[] = [];
    for (let scope: StepScope | undefined = this; scope; scope = scope.parent) if (scope.open) scopes.push(scope);
    return scopes;
  }

  /** Drop what only a running step needs, such as copies of large values. */
  forget(): void {
    for (const map of [this.changes, this.seen]) map.clear();
  }

  /** The innermost step that has yet to write this step's changes in its record: this one, or one around it. */
  get unwritten(): StepScope | undefined {
    for (let scope: StepScope | undefined = this; scope; scope = scope.parent) if (scope.open && !scope.written) return scope;
    return undefined;
  }

  isInside(outer: StepScope): boolean {
    for (let scope: StepScope | undefined = this; scope; scope = scope.parent) if (scope === outer) return true;
    return false;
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

  /** Whether the saved state includes the change without a value made at `at`. */
  includes(at: number): boolean {
    return this.through.too_large?.includes(at) ?? false;
  }

  keys(): string[] {
    return [...new Set([...Object.keys(this.values), ...this.through.lost ?? [], ...this.through.not_lost ?? []])];
  }

  /** A key as it was saved, copied for each use. */
  read(key: string): Effect {
    if (Object.prototype.hasOwnProperty.call(this.values, key)) {
      return { kind: 'value', value: JSON.parse(JSON.stringify(this.values[key])) };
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

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

const isA = (value: object, type: string) => Object.prototype.toString.call(value) === `[object ${type}]`;

/**
 * A value as JSON for a record, or undefined when JSON would lose a part of it
 * without a word: `{}` for a `Set`, `null` for `NaN`, nothing for a function.
 */
function recordedJson(value: unknown): string | undefined {
  let lossy = false;
  const json = toJson(value, (_key, each: unknown) => {
    lossy ||= typeof each === 'function' || typeof each === 'symbol'
      || (typeof each === 'number' && !Number.isFinite(each))
      || (isObject(each) && (each instanceof Error || isA(each, 'Error') || isA(each, 'Set') || isA(each, 'Map')));
    return each;
  });
  return lossy ? undefined : json;
}

/** A value as a pause's JSON holds it, or undefined when JSON can't hold it. */
function toJson(value: unknown, replacer?: (key: string, value: unknown) => unknown): string | undefined {
  try {
    return JSON.stringify(value, replacer);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return isObject(value) && !Array.isArray(value);
}

const isTime = (value: unknown): value is number => Number.isInteger(value);
const isListOf = (value: unknown, is: (item: unknown) => boolean) => Array.isArray(value) && value.every(is);
const isText = (value: unknown) => typeof value === 'string';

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
  const { at = 0, lost = [], all_lost = false, not_lost = [], too_large = [] } = isRecord(parsed) ? parsed : { at: null };
  if (!isTime(at) || !isListOf(lost, isText) || typeof all_lost !== 'boolean' || !isListOf(not_lost, isText)
      || !isListOf(too_large, isTime)) {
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
          && (change.deleted === true || change.too_large === true || 'value' in change)));
  if (!valid) {
    throw new StateLoadError('The state changes recorded with a finished step have an unexpected shape', { retryable: false });
  }
  return parsed as RecordedChanges;
}

const TOO_LARGE = '"too_large":true';

/**
 * A step's changes as its evidence, at most `limit` bytes. The largest values
 * are left out first. When the keys alone don't fit, only the time is recorded.
 */
function encodeChanges(
  clearedAt: number | null,
  changes: Array<[string, Change]>,
  limit: number,
): { payload: string; tooLarge: number[] } {
  const entries = changes.map(([key, change]) => {
    // A pause's JSON drops a key set to `undefined`, so it comes back as deleted here too.
    const gone = change.kind === 'deleted' || (change.kind === 'value' && change.value === undefined);
    const json = change.kind === 'value' && !gone ? recordedJson(change.value) : undefined;
    const body = gone ? '"deleted":true' : json === undefined ? TOO_LARGE : `"value":${json}`;
    return { at: change.at, wasLost: change.kind === 'lost', start: `{"key":${JSON.stringify(key)},"at":${change.at},`, body, bytes: utf8Length(body) };
  }).sort((left, right) => left.at - right.at);

  const start = `{"cleared_at":${clearedAt},"changes":[`;
  let bytes = utf8Length(start) + 2 + Math.max(0, entries.length - 1);
  for (const entry of entries) bytes += utf8Length(entry.start) + entry.bytes + 1;
  for (const entry of [...entries].sort((left, right) => right.bytes - left.bytes)) {
    if (bytes <= limit || entry.bytes <= TOO_LARGE.length) break;
    bytes -= entry.bytes - TOO_LARGE.length;
    entry.body = TOO_LARGE;
  }
  if (bytes > limit) {
    const at = entries.reduce((latest, entry) => Math.max(latest, entry.at), clearedAt ?? 0);
    return { payload: JSON.stringify({ all_too_large_at: at }), tooLarge: [at] };
  }
  return {
    payload: `${start}${entries.map(entry => `${entry.start}${entry.body}}`).join(',')}]}`,
    tooLarge: entries.filter(entry => entry.body === TOO_LARGE && !entry.wasLost).map(entry => entry.at),
  };
}

const currentStep = new AsyncLocalStorage<{ owner: StepStateRecovery; scope: StepScope }>();

/** One recorded call that may change the state, from its begin to its outcome. */
export interface StepStateRun {
  /** The worker is about to ask the runtime what became of the step. */
  asking(): void;
  /** Run the step's body, noting what it changes. */
  execute<T>(body: () => T | Promise<T>): Promise<T>;
  /** Run a callback of the body, which native code called without the body's async context. */
  within(callback: () => void): void;
  /** Run a callback again before `apply`, for all it does but change the state. */
  repeat(callback: () => void): void;
  /** What the last `execute` changed, as evidence, or undefined for nothing. */
  readonly changes: Uint8Array | undefined;
  /** Make the changes the runtime returned for a step this worker skips. */
  apply(changes: Uint8Array | undefined): Promise<void>;
  /** The try failed and may be made again, so keep its changes for the next one. */
  keepForRetry(): void;
  /** The call ended. */
  end(): void;
}

/** Records and brings back the state changes of one dispatch's steps. */
export class StepStateRecovery {
  /** The newest `at` seen in the run. */
  private latest = 0;
  private order = 0;
  /** The change each key's value comes from, for the keys a step changed. */
  private readonly lastChanges = new Map<string, Change>();
  /** The last change to every key, such as a clear. It counts for the keys without one above. */
  private lastOfAll?: Change;
  /** When each key last changed here, in or outside a step. */
  private readonly touched = new Map<string, number>();
  private readonly lost = new Set<string>();
  /** Every key without a value is unreadable, except the ones deleted since. */
  private allLost = false;
  private readonly deletedSince = new Set<string>();
  /** Each change without a value that the state now includes. */
  private readonly tooLarge = new Set<number>();
  /** The ones recorded on this worker, and when. The state still holds their values. */
  private readonly recordedHere = new Map<number, number>();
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
    this.observe(saved.at);
    for (const at of saved.too_large ?? []) this.tooLarge.add(at);
    for (const key of saved.lost ?? []) if (!this.state.has(key)) this.lost.add(key);
    if (saved.all_lost) {
      this.allLost = true;
      for (const key of saved.not_lost ?? []) this.deletedSince.add(key);
    }
  }

  /** What to save beside the `workflow_state` a pause saves now. */
  through(): StateThrough {
    // JSON drops these from the saved state without a trace.
    const dropped = [...this.lastChanges.keys()]
      .filter(key => ['function', 'symbol'].includes(typeof this.state.get(key)));
    const lost = [...this.lost, ...dropped].sort();
    const undefinedKeys = [...this.state.keys()].filter(key => this.state.get(key) === undefined);
    const notLost = [...this.deletedSince, ...undefinedKeys].sort();
    return {
      ...(this.latest > 0 ? { at: this.latest } : {}),
      ...(this.allLost
        ? { all_lost: true, ...(notLost.length > 0 ? { not_lost: notLost } : {}) }
        : {}),
      ...(lost.length > 0 ? { lost } : {}),
      ...(this.tooLarge.size > 0 ? { too_large: [...this.tooLarge].sort((left, right) => left - right) } : {}),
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

  /** The step whose body is running, to pass to `noteWrite`, `set` and `delete`. */
  currentScope(): StepScope | undefined {
    const current = currentStep.getStore();
    return current?.owner === this ? current.scope : undefined;
  }

  /**
   * The value for the code that asked for it. A callback that runs again gets a
   * copy, so an edit in place doesn't count either: another step may have set
   * the value since.
   */
  read(key: string): unknown {
    const value = this.state.get(key);
    if (!isObject(value) || !this.currentScope()?.repeats) return value;
    try {
      return structuredClone(value);
    } catch {
      // It holds a function, for one. No record has such a value, so it isn't from another step's record.
      return value;
    }
  }

  /** Remember what a list or object looked like when the step got it. */
  noteRead(key: string): void {
    const value = this.state.get(key);
    if (!isObject(value)) return;
    const scopes = this.currentScope()?.running().filter(scope => scope.seen.get(key)?.value !== value);
    if (!scopes?.length) return;
    const json = toJson(value);
    for (const scope of scopes) scope.seen.set(key, { value, json });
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
    if (scope?.repeats) return;
    this.make(key, { kind: 'value', value });
    if (!scope?.running().length) return;
    this.noteChange(key, { kind: 'value', value }, this.nextAt(), scope);
  }

  delete(key: string, scope: StepScope | undefined): void {
    if (scope?.repeats) return;
    this.make(key, { kind: 'deleted' });
    if (!scope?.running().length) return;
    this.noteChange(key, { kind: 'deleted' }, this.nextAt(), scope);
  }

  /** Delete every key. `ctx` can't do this yet, but a record can, and so can a step in the shared cases. */
  clear(scope: StepScope | undefined): void {
    for (const key of [...this.state.keys(), ...this.lost]) this.make(key, { kind: 'deleted' });
    this.allLost = false;
    this.deletedSince.clear();
    if (!scope?.running().length) return;
    const clear: Change = { kind: 'deleted', at: this.nextAt(), by: scope, order: ++this.order };
    for (const each of scope.running()) {
      each.changes.clear();
      each.cleared = clear;
    }
    this.lastChanges.clear();
    this.lastOfAll = clear;
  }

  /**
   * Begin a recorded call. `identity` is the same for every try of it, and
   * `limit` is how many bytes its other evidence leaves for the changes.
   */
  start(identity: string, limit = MAX_STATE_CHANGES_BYTES): StepStateRun {
    const scope = this.failedTries.get(identity) ?? new StepScope(this.currentScope());
    this.failedTries.delete(identity);
    scope.open = true;
    let askedAt = this.order;
    let changes: Uint8Array | undefined;
    let retryable = false;
    return {
      asking: () => { askedAt = this.order; },
      execute: async body => {
        scope.written = false;
        retryable = false;
        try {
          return await currentStep.run({ owner: this, scope }, async () => body());
        } finally {
          while (scope.writes.size > 0) await Promise.allSettled([...scope.writes]);
          changes = this.record(scope, limit);
          scope.written = true;
        }
      },
      within: callback => currentStep.run({ owner: this, scope }, callback),
      repeat: callback => {
        scope.repeats = true;
        currentStep.run({ owner: this, scope }, callback);
      },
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
    this.touched.set(key, ++this.order);
    if (effect.kind === 'value') this.state.set(key, effect.value);
    else this.state.delete(key);
    if (effect.kind === 'lost') this.lost.add(key);
    else this.lost.delete(key);
    if (effect.kind === 'deleted' && this.allLost) this.deletedSince.add(key);
    else this.deletedSince.delete(key);
  }

  /** Note a change a running step made, for it and the steps it runs inside. */
  private noteChange(key: string, effect: Effect, at: number, scope: StepScope): void {
    const json = effect.kind === 'value' && isObject(effect.value) ? { value: effect.value, json: toJson(effect.value) } : undefined;
    const change = { ...effect, at, by: scope, order: this.touched.get(key) ?? this.order };
    for (const each of scope.running()) {
      each.changes.set(key, change);
      if (json) each.seen.set(key, json);
    }
    this.lastChanges.set(key, change);
  }

  /** What the step has changed so far, as evidence. */
  private record(scope: StepScope, limit: number): Uint8Array | undefined {
    for (const [key, { value, json }] of [...scope.seen]) {
      // An edit to a list the key no longer holds doesn't change the state.
      if (this.state.get(key) !== value || toJson(value) === json) continue;
      this.touched.set(key, ++this.order);
      this.noteChange(key, { kind: 'value', value }, this.nextAt(), scope);
    }
    if (scope.allLostAt !== null) {
      const at = [...scope.changes.values()].reduce(
        (latest, change) => Math.max(latest, change.at), Math.max(scope.allLostAt, scope.cleared?.at ?? 0));
      this.noteTooLarge(at);
      return new TextEncoder().encode(JSON.stringify({ all_too_large_at: at }));
    }
    if (scope.changes.size === 0 && !scope.cleared) return undefined;
    const { payload, tooLarge } = encodeChanges(scope.cleared?.at ?? null, [...scope.changes], limit);
    for (const at of tooLarge) this.noteTooLarge(at);
    if (tooLarge.length > 0) {
      this.warn('A step changed the workflow\'s state in a way that can\'t be recorded with it: its changes are over '
        + '64 KiB, or a value isn\'t JSON, such as a Set. If another worker goes on with the run, and no pause has saved '
        + 'the state, reading such a value throws StateLoadError.');
    }
    return new TextEncoder().encode(payload);
  }

  /** Note a change recorded without its value, which the state has from here on. */
  private noteTooLarge(at: number): void {
    this.tooLarge.add(at);
    this.recordedHere.set(at, this.order);
  }

  /** Whether `key` still holds the value that was recorded here as too large at `at`. */
  private holdsValueOf(key: string, at: number): boolean {
    const recorded = this.recordedHere.get(at);
    return recorded !== undefined && (this.touched.get(key) ?? 0) <= recorded;
  }

  /**
   * Whether a skipped step's change, made at `at`, replaces `last`.
   *
   * A step this one runs in made its change before it got here, so the
   * recorded one follows it. Any other step ran beside this one, and the later
   * `at` wins. A value that a running step set after `askedAt`, while this
   * worker waited for the runtime's answer, stays.
   *
   * A step beside this one, in the same outer step, is compared by the `at` in
   * its own record. When the outer step runs again, the first of two finished
   * steps may have moved past the second, and must not win for it.
   */
  private replaces(last: Change | undefined, at: number, step: StepScope, askedAt: number): boolean {
    if (!last) return true;
    // This step ran here too, before the runtime said what it had recorded.
    if (last.by.isInside(step)) return true;
    if (last.order > askedAt && last.by.open && !last.by.written) {
      if (last.at <= at) this.moveLater(last);
      return false;
    }
    return step.isInside(last.by) || at >= (last.moved && step.isInside(last.moved.inside) ? last.moved.from : last.at);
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
    if (typeof clearedAt === 'number') {
      this.observe(clearedAt);
      const clear: Change = { kind: 'deleted', at: clearedAt, by: step, order: ++this.order };
      const isLast = this.replaces(this.lastOfAll, clearedAt, step, askedAt);
      for (const key of this.replaceAll(clear, step, askedAt, outer).replaced) this.make(key, { kind: 'deleted' });
      if (isLast) {
        this.allLost = false;
        this.deletedSince.clear();
      }
      this.changed();
    }
    for (const change of changes) {
      const { key, at } = change;
      const last = this.lastChangeOf(key);
      const replaces = this.replaces(last, at, step, askedAt);
      const scopes = outer.filter(scope => this.replaces(scope.changes.get(key) ?? scope.cleared, at, step, askedAt));
      const effect = this.effectOf(change);
      if (replaces) this.make(key, effect);
      const made: Change = { ...effect, at, by: step, order: this.touched.get(key) ?? this.order };
      // It follows a newer change of the step around it, so it needs a newer `at`
      // there. A step beside that one can have made a change in between.
      if (replaces && last && at < last.at) this.move(made);
      for (const scope of scopes) {
        scope.changes.set(key, made);
        if (made.kind === 'value' && isObject(made.value)) {
          scope.seen.set(key, { value: made.value, json: toJson(made.value) });
        }
      }
      if (!replaces) continue;
      this.lastChanges.set(key, made);
      this.changed();
    }
  }

  /**
   * What a recorded change makes of its key.
   *
   * Known limit: a finished inner step set a value that was too large, the step
   * around it is tried again and sets the same key, and the run pauses before
   * it reaches the inner step again. The saved state then has the outer step's
   * value under that `at`, so the key ends with it, without an error.
   */
  private effectOf(change: RecordedChange): Effect {
    if ('deleted' in change) return { kind: 'deleted' };
    if ('value' in change) return { kind: 'value', value: change.value };
    const { key, at } = change;
    if (this.holdsValueOf(key, at) && this.state.has(key)) return { kind: 'value', value: this.state.get(key) };
    return this.saved?.includes(at) ? this.saved.read(key) : { kind: 'lost' };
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
    all: Change, step: StepScope, askedAt: number, outer: StepScope[], others: string[] = [],
  ): { replaced: string[]; kept: string[] } {
    const replaced: string[] = [];
    const kept: string[] = [];
    const own = new Map<string, Change>();
    for (const key of new Set([...this.state.keys(), ...this.lost, ...this.lastChanges.keys(), ...others])) {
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
        if (this.replaces(last, all.at, step, askedAt)) scope.changes.delete(key);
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
      { kind: 'lost', at, by: step, order: ++this.order }, step, askedAt, outer, saved?.keys());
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
    this.changed();
  }

  /**
   * The step ran on this worker, so the state has what it changed, and nothing
   * else changed with it. Only what something changed since can't be known.
   */
  private applyAllRecordedHere(at: number, step: StepScope, askedAt: number, outer: StepScope[]): void {
    for (const scope of outer) scope.allLostAt = Math.max(scope.allLostAt ?? 0, at);
    for (const key of [...this.touched.keys()]) {
      if (this.holdsValueOf(key, at)) continue;
      const last = this.lastChangeOf(key);
      if (!this.replaces(last, at, step, askedAt)) continue;
      this.make(key, { kind: 'lost' });
      const change: Change = { kind: 'lost', at, by: step, order: this.touched.get(key) ?? this.order };
      if (last && at < last.at) this.move(change);
      this.lastChanges.set(key, change);
      for (const scope of outer) scope.changes.set(key, change);
    }
  }
}

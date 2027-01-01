/**
 * Brings back what a finished step did to a workflow's state.
 *
 * Another worker that takes over a run skips the run's finished steps, so what
 * those steps did to the state has to come from their records. While a step
 * runs, this module notes the keys it changes. The worker sends the changes
 * with the step's outcome, and makes them again when the runtime returns them
 * for a step it skips.
 *
 * That is only right for a step that ran alone. Beside another step, or beside
 * workflow code that changes the same key, a record would also have what the
 * others did, or undo it. Such a step records only that it changed something.
 * The worker that reaches it takes back what earlier records made of the state
 * and goes on as it would without them.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { StateLoadError } from './errors.js';
import { editInPlace, HeldObjects, isEditInPlace, isObject, onlyItself, toJson } from './held-objects.js';
import type { Edited, Undo } from './held-objects.js';
import {
  encodeChanges, MAX_STATE_CHANGES_BYTES, parseChanges, parseThrough, recordedJson, SavedState,
} from './step-state-record.js';
import type { Effect, KeyChanges, RecordedChange, RecordedChanges, StateThrough } from './step-state-record.js';

export { MAX_STATE_CHANGES_BYTES, STATE_CHANGES_EVIDENCE, WORKFLOW_STATE_THROUGH } from './step-state-record.js';
export type { StateThrough } from './step-state-record.js';

/**
 * Dispatch metadata, `"true"` when the runtime returns a step's evidence and
 * keeps it out of run events. Without it nothing is recorded or applied.
 */
export const ACTIVATION_REPLAY_EVIDENCE_V1 = 'activation_replay_evidence_v1';

/** A recorded call of the run, over all its tries, or a wait. */
class StepScope {
  /** The same on every worker, once it is known. */
  identity = '';
  name = '';
  /** When it last changed each key, with what the steps inside it did. */
  readonly changes = new Map<string, number>();
  /** When it last cleared the state, which is a change to every key. */
  cleared?: number;
  /** When a step inside it changed keys that nobody knows. */
  allLostAt?: number;
  /** The lists and objects in a key's value when the step first saw it. Null when it had none from before the step. */
  readonly first = new Map<string, HeldObjects | null>();
  /** When its own code last changed each key, without what the steps inside it did. As `Change.order`. */
  readonly own = new Map<string, number>();
  ownClear = 0;
  readonly writes = new Set<Promise<unknown>>();
  /** From the call until the caller gets the result. */
  isOpen = true;
  /** Its code runs, and what that changes can still go in its record. */
  isRunning = false;
  /** It didn't run alone: see `disturb`. */
  isDisturbed = false;
  /** When it was called, as `Change.order`. */
  calledAt = 0;
  /** Keys that the code around it changed after the call, while its own code didn't run. */
  readonly changedAround = new Set<string>();
  isClearedAround = false;
  /** Its code runs again on another worker, so it counts as code of the step around it, or of the workflow. */
  passedOn = false;
  /** Of the steps whose results its code got in this try, when the last one ended. */
  results = NOTHING;
  triedAt = 0;

  /** `inherited` is the same for the code that called it, at the call. */
  constructor(readonly parent: StepScope | undefined, readonly inherited: number) {}

  isInside(outer: StepScope): boolean {
    for (let scope: StepScope | undefined = this; scope; scope = scope.parent) if (scope === outer) return true;
    return false;
  }

  /** This step and the ones around it, as far as their code runs. */
  get running(): StepScope[] {
    const scopes: StepScope[] = [];
    for (let scope: StepScope | undefined = this; scope; scope = scope.parent) if (scope.isRunning) scopes.push(scope);
    return scopes;
  }

  get hasChanged(): boolean {
    return this.changes.size > 0 || this.cleared !== undefined || this.allLostAt !== undefined;
  }

  /** Whether the code around it changed a key that it changes too. */
  get isChangedAround(): boolean {
    if (this.isClearedAround) return this.hasChanged;
    if (this.changedAround.size === 0) return false;
    return this.cleared !== undefined || this.allLostAt !== undefined || [...this.changedAround].some(key => this.changes.has(key));
  }

  /** Remember what the key's value had in it when the step saw it for the first time. */
  noteFirst(key: string, look: HeldObjects | undefined): void {
    // After a clear, nothing that the step finds is from before it.
    if (!this.first.has(key) && this.cleared === undefined) this.first.set(key, look ?? null);
  }

  /** It is called again after a try that failed. */
  goOnFrom(failed: StepScope): void {
    for (const [key, at] of failed.changes) this.changes.set(key, at);
    for (const [key, look] of failed.first) this.first.set(key, look);
    this.cleared = failed.cleared;
    this.allLostAt = failed.allLostAt;
    this.isDisturbed ||= failed.isDisturbed;
  }

  /** Drop what only a running step needs, such as copies of large values. */
  forget(): void {
    this.changes.clear();
    this.own.clear();
    this.first.clear();
  }
}

/** When a step ended is its outcome's place in the journal. This is for none. */
const NOTHING = -1;
/** The steps that ran on this worker ended after all the ones that others ran. Their places start here. */
const ENDED_HERE = 2 ** 50;
/** For a step that others ran and that the runtime gave no place. It can have ended after any other. */
const PERHAPS_LAST = Infinity;

/** Which code changes the state, and when it said so. */
export interface Moment { scope?: StepScope; order: number; results: number }

/**
 * The last change to a key. `order` says when it was made here, or brought back.
 *
 * `by` are the steps whose code can have made it, or none for the workflow's.
 * It is not `live` when it came from a record. `results` is as in `StepScope`.
 *
 * `moved` is there when `at` is later than the one in the record. The record of
 * the step `inside` will hold the later one. The steps in that step still go by
 * the recorded one, `from`, as their own records do.
 */
interface Change {
  at: number;
  order: number;
  by: StepScope[];
  live: boolean;
  results: number;
  moved?: { from: number; inside: StepScope };
}

/** A finished step that the run reached: when it was called here, and when it ended, if that is known. */
interface Reached { step: StepScope; calledAt: number; endedAt: number | undefined }

/** What a key had before a record changed it, and whether code got the key since. */
type Before = { effect: Effect; undo?: Undo; isTaken?: boolean };

const currentStep = new AsyncLocalStorage<{ owner: StepStateRecovery; scope: StepScope }>();

/** One recorded call, from the call itself until its caller gets the result. */
export interface StepStateRun {
  /** Say which step it is, as soon as that is known. `identity` is the same for every try of it, and on every worker. */
  identify(identity: string, name: string): void;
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
  /** What the last `execute` changed, as evidence, or undefined for nothing. Ask only to send it. */
  readonly changes: Uint8Array | undefined;
  /**
   * The runtime said that the step is finished. Make the changes it returned.
   * `endedAt` is the place of its outcome in the journal, or 0 if that isn't known.
   */
  apply(changes: Uint8Array | undefined, endedAt: bigint): Promise<void>;
  /** The try failed and may be made again, so keep its changes for the next one. */
  keepForRetry(): void;
  /** Its caller gets the result now. */
  end(): void;
}

/**
 * Records and brings back the state changes of one dispatch's steps.
 *
 * Known limits:
 * - Workflow code adds to a list after a recorded edit of it, and a step is then
 *   reached that didn't run alone. The list keeps the recorded edit.
 * - Workflow code edits a list while the one step that uses it runs, or while
 *   any step runs, when unrecorded work such as a request comes before the
 *   edit. Nothing tells who made the edit. So it can be there twice on the
 *   next worker, or the step's change can be missing, also after a pause or
 *   when a step around it is tried again.
 * - After a pause, code between two skipped steps reads the saved state. What
 *   it adds to the state without a check is there twice. When it sets a key
 *   again first, a skipped step's change can be missing.
 * - After a pause that saved the state, code can hold an item that it took out
 *   of a value before the steps, and edit it. The edit is missing when earlier
 *   steps or code had changed what the last step then edited, because nothing
 *   tells which item it is now. Items that look the same can't be told apart.
 * - Steps are found again by name and number. A flag in the state that makes the
 *   workflow leave out a step changes the numbers after it, and a finished step
 *   without a `key` runs again. After a question such a flag used to be lost.
 * - An edit by work that a finished step left running, of an object that it got
 *   before the step ended, isn't noticed.
 * - A step replaces a list with a copy, fails, and edits the old list when it is
 *   tried again. That edit can be missing.
 * - A step only moves items that look the same, such as two equal rows. Nothing
 *   tells whether the value has that change already, so they stay where they are.
 * - An object that can't be edited without running its code, or at all, is
 *   replaced. Code that holds it doesn't see what a skipped step did.
 * - Two workers whose clocks differ by more than the time between two changes
 *   can order them wrongly.
 */
export class StepStateRecovery {
  /** The newest `at` seen in the run. */
  private latest = 0;
  private order = 0;
  /** The steps and waits that are open. */
  private readonly underway = new Set<StepScope>();
  /** Of the steps whose results workflow code got, when the last one ended. */
  private results = NOTHING;
  private readonly failedTries = new Map<string, StepScope>();

  private readonly last = new Map<string, Change>();
  /** The last change to every key, such as a clear. It counts for the keys without one above. */
  private lastOfAll?: Change;
  /**
   * The records whose change each key's value has: nothing set, deleted or
   * cleared the key since. `changedAt` is the change's own time, and the record
   * has one time for all keys when they didn't fit.
   */
  private readonly has = new Map<string, Array<{ identity: string; at: number; changedAt: number }>>();

  /** Keys that code has got or set here, so it can hold their lists and objects, and the value it got or set last. */
  private readonly handedOut = new Map<string, unknown>();
  /** What those keys' values looked like last, to find edits in place. */
  private readonly looks = new Map<string, HeldObjects>();
  /** Keys that work of a finished step was the last to get. An edit is that work's then. */
  private readonly leftoverReads = new Map<string, StepScope>();

  /**
   * The steps with changes that no record has, until a pause saves the state.
   * Each later step would record a value that has those changes too, so none
   * does, except a step around all of these. With when it made the last one.
   */
  private readonly unrecorded = new Map<StepScope, number>();
  /** When steps on this worker last changed a key without a record of it, and when every key. */
  private readonly unrecordedKeys = new Map<string, number>();
  private allUnrecordedAt = 0;
  /** What each key had before the records brought back since the last pause changed it. */
  private readonly before = new Map<string, Before>();
  private allLostBefore?: { allLost: boolean; deletedSince: Set<string> };
  /** When the run reached a step that recorded only that it changed something. No record from before that counts. */
  private tookBackAt?: number;
  /** When the steps that ran on this worker ended, as places after all the others. */
  private readonly endedHere = new Map<string, number>();
  /** The steps whose changes this worker recorded, and when. */
  private readonly recordedHere = new Map<string, number>();
  /** When the state here first got the changes of each of those, and of the ones that came from records. */
  private readonly gotAt = new Map<string, number>();
  /** The steps that this worker reached or recorded as ones with changes that no record has. */
  private readonly notRecorded = new Set<string>();

  private saved?: SavedState;
  /** Keys that code got or changed here. */
  private readonly usedByCode = new Set<string>();
  /** Of those, the ones that code set, deleted or cleared before it got them. So it didn't make the value from the saved one. */
  private readonly setUnseen = new Set<string>();
  /** Keys that code gave a value here, and not only finished steps' records. */
  private readonly givenByCode = new Set<string>();
  /** Keys whose value lacks a finished step's change, so places in it aren't those that the next record means. */
  private readonly behind = new Set<string>();
  /** Keys to which a step from before the last pause gave a new value, and the run didn't. So the next step edited another one. */
  private readonly replacedBefore = new Set<string>();
  private readonly lost = new Set<string>();
  /** Every key without a value is unreadable, except the ones deleted since. */
  private allLost = false;
  private deletedSince = new Set<string>();

  private hasWarnedOfBroken = false;
  private hasWarnedOfUnrecorded = false;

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
    if (!saved) {
      // It can have a step's change that the run only reaches after its next pause. That pause's mark must count it.
      this.observe(Date.now() * 1000);
      return;
    }
    this.observe(saved.at ?? 0);
    for (const key of saved.lost ?? []) if (!this.state.has(key)) this.lost.add(key);
    if (saved.all_lost) {
      this.allLost = true;
      for (const key of saved.not_lost ?? []) this.deletedSince.add(key);
    }
  }

  /** What to save beside the `workflow_state` a pause saves now. */
  through(): StateThrough {
    this.look(this.currentScope());
    // JSON drops these from the saved state without a trace. The workflow sets its own again.
    const dropped = [...this.last].filter(([key, { live, by }]) => !(live && by.length === 0)
      && ['function', 'symbol'].includes(typeof this.state.get(key))).map(([key]) => key);
    const lost = [...this.lost, ...dropped].sort();
    const undefinedKeys = [...this.state.keys()].filter(key => this.state.get(key) === undefined);
    const notLost = [...this.deletedSince, ...undefinedKeys].sort();
    const last = Object.fromEntries(this.lastByRecord());
    return {
      ...(this.latest > 0 ? { at: this.latest } : {}),
      ...(Object.keys(last).length > 0 ? { last } : {}),
      ...(this.allLost
        ? { all_lost: true, ...(notLost.length > 0 ? { not_lost: notLost } : {}) }
        : {}),
      ...(lost.length > 0 ? { lost } : {}),
    };
  }

  /** The keys that a recorded step was the last to change, with the `at` of its record. */
  private lastByRecord(): Map<string, number> {
    const last = new Map(Object.entries(this.saved?.last ?? {}).filter(([key]) => !this.last.has(key)));
    for (const [key, { at, by, moved }] of this.last) {
      if (by.length === 0) continue;
      const records = this.has.get(key) ?? [];
      const record = records.filter(each => each.changedAt === at).at(-1) ?? records.find(each => each.changedAt === moved?.from);
      if (record) last.set(key, record.at);
    }
    return last;
  }

  /** Throw when the key had a value that couldn't be brought back. */
  checkReadable(key: string): void {
    if (this.state.has(key) || !this.isUnreadable(key)) return;
    throw new StateLoadError(
      `The value of ${JSON.stringify(key)} was lost when the run moved to another worker: a step had set it to `
        + 'something too large to record, or that JSON can\'t hold. Set or delete the key to go on without it.',
      { entityKey: key, retryable: false },
    );
  }

  private isUnreadable(key: string): boolean {
    return this.lost.has(key) || (this.allLost && !this.deletedSince.has(key));
  }

  /** Whether the key is known to have had a value that is now lost. */
  isLost(key: string): boolean {
    return this.lost.has(key) && !this.state.has(key);
  }

  /** The step whose code is running. It can have ended, and left work running. */
  private currentScope(): StepScope | undefined {
    const current = currentStep.getStore();
    let scope = current?.owner === this ? current.scope : undefined;
    while (scope?.passedOn) scope = scope.parent;
    return scope;
  }

  /** To take when code calls `ctx.set` or the like, for a change that is made later, when its turn comes. */
  moment(): Moment {
    const scope = this.currentScope();
    return { scope, order: ++this.order, results: this.resultsOf(scope) };
  }

  private resultsOf(scope: StepScope | undefined): number {
    return scope ? Math.max(scope.results, scope.inherited) : this.results;
  }

  /** Code gets a key, and can edit the list or object it has from now on. */
  noteRead(key: string): void {
    this.usedByCode.add(key);
    const value = this.state.get(key);
    if (!isObject(value)) return;
    const scope = this.currentScope();
    this.lookAtKey(key, scope);
    const look = this.handOut(key, value);
    const before = this.before.get(key);
    if (before) before.isTaken = true;
    for (const each of scope?.running ?? []) each.noteFirst(key, look);
    if (scope && !scope.isRunning) this.leftoverReads.set(key, scope);
    else this.leftoverReads.delete(key);
  }

  private handOut(key: string, value: object): HeldObjects {
    this.handedOut.set(key, value);
    return this.lookOf(key, value);
  }

  /** What the key's value had in it when that was last looked at, or has now. */
  private lookOf(key: string, value: object): HeldObjects {
    const known = this.looks.get(key);
    if (known?.value === value) return known;
    return this.lookAgain(key, value);
  }

  private lookAgain(key: string, value: object): HeldObjects {
    const look = new HeldObjects(value, () => this.warnOfBroken());
    this.looks.set(key, look);
    return look;
  }

  private warnOfBroken(): void {
    if (this.hasWarnedOfBroken) return;
    this.hasWarnedOfBroken = true;
    this.warn('A value of the workflow\'s state can\'t be compared, because code in it threw, such as a getter. What a '
      + 'step changes in it in place isn\'t recorded. Call ctx.set after such a change.');
  }

  /**
   * Find what code edited in place since this was last asked. A step can edit a
   * list that it took from outside, without getting the key itself, so this goes
   * through all that code can hold. `scope` is the code that ran until now.
   */
  private look(scope: StepScope | undefined): void {
    for (const key of this.handedOut.keys()) this.lookAtKey(key, scope);
  }

  private lookAtKey(key: string, scope: StepScope | undefined): void {
    const look = this.looks.get(key);
    if (!look || this.state.get(key) !== look.value || !look.hasChanged()) return;
    this.lookAgain(key, look.value);
    const leftover = this.leftoverReads.get(key);
    this.leftoverReads.delete(key);
    // Nothing tells which code made the edit, so it counts for every step whose code runs.
    const running = [...this.underway].filter(each => each.isRunning && !each.passedOn);
    const at = this.atOf(running[0] ?? leftover);
    for (const each of running) {
      each.noteFirst(key, look);
      each.changes.set(key, at);
    }
    const order = ++this.order;
    if (running.length === 0 && leftover) {
      leftover.own.set(key, order);
      this.noteLeftover(leftover, key, at);
    }
    // While a step inside another runs, the edit is in the inner one's record.
    for (const each of running) if (!running.some(inner => inner !== each && inner.isInside(each))) each.own.set(key, order);
    this.noteAround(key, running.length > 0 ? undefined : leftover ?? scope, order);
    const by = running.length > 0 ? running : leftover ? [leftover] : scope ? [scope] : [];
    this.noteLive(key, at, by, { order, results: this.resultsOf(scope) });
  }

  /** Code on this worker changed the key. What records made of it before is that code's concern now. */
  private noteLive(key: string, at: number, by: StepScope[], { order, results }: Moment): void {
    this.last.set(key, { at, order, by, live: true, results });
    this.before.delete(key);
  }

  /** A step's record waits for the changes it started. */
  noteWrite({ scope }: Moment, write: Promise<unknown>): void {
    for (const each of scope?.running ?? []) {
      each.writes.add(write);
      const done = () => { each.writes.delete(write); };
      write.then(done, done);
    }
  }

  set(key: string, value: unknown, moment: Moment): void {
    this.change(key, { kind: 'value', value }, moment);
  }

  delete(key: string, moment: Moment): void {
    this.change(key, { kind: 'deleted' }, moment);
  }

  /** A change that code makes now. */
  private change(key: string, effect: Effect, moment: Moment): void {
    const { scope } = moment;
    const now = this.state.get(key);
    const value = effect.kind === 'value' ? effect.value : undefined;
    // Setting the very object that the key holds is an edit in place, as far as others who hold it can tell.
    const inPlace = isObject(value) && now === value;
    if (inPlace) this.lookAtKey(key, scope);
    this.disturb([key], scope);
    this.noteAround(key, scope, moment.order);
    for (const each of scope?.running ?? []) each.noteFirst(key, isObject(now) ? this.lookOf(key, now) : undefined);
    if (!inPlace) this.make(key, effect);
    this.noteGiven(key);
    if (isObject(value)) {
      this.lookAgain(key, value);
      this.handOut(key, value);
    }
    this.leftoverReads.delete(key);
    const at = this.atOf(scope);
    for (const each of scope?.running ?? []) each.changes.set(key, at);
    this.noteLive(key, at, scope ? [scope] : [], moment);
    scope?.own.set(key, ++this.order);
    if (scope && !scope.isRunning) this.noteLeftover(scope, key, at);
  }

  private noteGiven(key: string): void {
    if (!this.usedByCode.has(key)) this.setUnseen.add(key);
    this.usedByCode.add(key);
    this.givenByCode.add(key);
  }

  /** Work that a step left running changed the state. A step that is tried again can still record that. */
  private noteLeftover(scope: StepScope, key: string | undefined, at: number): void {
    this.unrecorded.set(scope, ++this.order);
    this.noteUnrecorded(scope);
    for (let each: StepScope | undefined = scope; each; each = each.parent) if (each.isOpen && key !== undefined) each.changes.set(key, at);
  }

  /**
   * No record has what the step's own code changed, or work that it left
   * running. Steps inside it have their own records, but once it is finished
   * they aren't reached again, so then their changes count too.
   */
  private noteUnrecorded({ own, ownClear, changes, cleared }: StepScope, isFinished = false): void {
    this.allUnrecordedAt = Math.max(this.allUnrecordedAt, isFinished && cleared !== undefined ? this.lastOfAll!.order : ownClear);
    const orders = isFinished ? [...changes.keys()].map(key => [key, this.lastChangeOf(key)?.order ?? 0] as const) : own;
    for (const [key, order] of orders) this.unrecordedKeys.set(key, Math.max(this.unrecordedKeys.get(key) ?? 0, order));
  }

  /**
   * Workflow code, or code of a step around it, changes keys that a running step
   * can have changed too. The step's record can't say that this came after it,
   * so the step didn't run alone.
   */
  private disturb(keys: Iterable<string>, scope: StepScope | undefined): void {
    const inside = [...this.underway].filter(each => each !== scope && (!scope || each.isInside(scope)));
    if (inside.length === 0) return;
    for (const key of keys) {
      // Its edits in place are changes too.
      this.lookAtKey(key, scope);
      for (const step of inside) {
        if (step.changes.has(key) || step.cleared !== undefined) step.isDisturbed = true;
        else step.first.delete(key);
      }
    }
  }

  /**
   * The code around a step changed a key, or all of them, between the call and
   * the step's own code. A worker that skips the step sees that change come after
   * the call, and leaves the key alone. So the step's record couldn't bring back
   * its change. What code set before the call counts as before it, even when its
   * turn to be written comes later.
   */
  private noteAround(key: string | undefined, scope: StepScope | undefined, order: number): void {
    for (const each of this.underway) {
      if (each.isRunning || order < each.calledAt || scope?.isInside(each) || (scope && !each.isInside(scope))) continue;
      if (key === undefined) each.isClearedAround = true;
      else each.changedAround.add(key);
    }
  }

  /** Delete every key. `ctx` can't do this yet, but a record can, and so can a step in the shared cases. */
  clear(moment: Moment): void {
    const { scope } = moment;
    const keys = new Set([...this.state.keys(), ...this.lost, ...this.last.keys()]);
    this.disturb(keys, scope);
    this.noteAround(undefined, scope, moment.order);
    for (const key of keys) {
      this.make(key, { kind: 'deleted' });
      this.noteGiven(key);
    }
    this.allLost = false;
    this.deletedSince.clear();
    this.before.clear();
    this.allLostBefore = undefined;
    const at = this.atOf(scope);
    const made = { at, order: moment.order, by: scope ? [scope] : [], live: true, results: moment.results };
    this.lastOfAll = made;
    for (const key of keys) this.last.set(key, { ...made });
    for (const each of scope?.running ?? []) {
      each.changes.clear();
      each.first.clear();
      each.cleared = at;
    }
    if (scope) scope.ownClear = ++this.order;
    if (scope && !scope.isRunning) this.noteLeftover(scope, undefined, at);
  }

  /**
   * A call of the run that the runtime records begins. Ask for this in the same
   * tick, so that what is open beside it is known. `limit` is how many bytes the
   * step's other evidence leaves for the changes. Without `runsCode` the call
   * runs no code of the user's, such as one that asks a model. What changes
   * while it is open is never its own then.
   */
  start({ limit = MAX_STATE_CHANGES_BYTES, runsCode = true } = {}): StepStateRun {
    const scope = this.open();
    const calledAt = scope.calledAt = ++this.order;
    let changes: Uint8Array | undefined;
    let endedAt: number | undefined;
    let [retryable, isSent] = [false, false];
    let recordedAt: number | undefined;
    return {
      identify: (identity, name) => {
        Object.assign(scope, { identity, name });
        const failed = this.failedTries.get(identity);
        if (!failed) return;
        this.failedTries.delete(identity);
        scope.goOnFrom(failed);
        if (this.unrecorded.delete(failed)) this.unrecorded.set(scope, ++this.order);
        // Between the two calls the key can have got another change.
        scope.isDisturbed ||= [...failed.changes.keys()].some(key => !this.lastChangeOf(key)?.by.some(by => by.isInside(failed)));
      },
      execute: async (body, runsAgain) => {
        if (!runsCode) return body();
        [retryable, isSent, recordedAt] = [false, false, undefined];
        this.look(scope.parent);
        for (const key of this.handedOut.keys()) {
          const value = this.state.get(key);
          if (isObject(value)) scope.noteFirst(key, this.lookOf(key, value));
        }
        this.dropRecord(scope);
        scope.isRunning = true;
        scope.results = NOTHING;
        scope.triedAt = ++this.order;
        try {
          const result = await currentStep.run({ owner: this, scope }, async () => body());
          scope.passedOn = runsAgain?.() ?? false;
          return result;
        } finally {
          while (scope.writes.size > 0) await Promise.allSettled([...scope.writes]);
          this.look(scope.passedOn ? scope.parent : scope);
          scope.isRunning = false;
          changes = scope.passedOn ? undefined : this.record(scope, limit);
          if (!this.notRecorded.has(scope.identity)) recordedAt = ++this.order;
        }
      },
      within: callback => currentStep.run({ owner: this, scope }, callback),
      get changes() {
        isSent = true;
        return changes;
      },
      apply: async (recorded, place) => {
        const known = this.endedHere.get(scope.identity) ?? (place > 0n ? Number(place) : undefined);
        endedAt = known ?? PERHAPS_LAST;
        if (!recorded) return;
        const parsed = parseChanges(recorded);
        await this.inOrder(() => this.apply(parsed, { step: scope, calledAt, endedAt: known }));
      },
      keepForRetry: () => {
        retryable = true;
        this.dropRecord(scope);
        this.noteUnrecorded(scope);
      },
      end: () => {
        this.look(scope.parent);
        scope.isOpen = false;
        this.underway.delete(scope);
        if (endedAt === undefined) {
          endedAt = ENDED_HERE + ++this.order;
          this.endedHere.set(scope.identity, endedAt);
        }
        if (scope.parent) scope.parent.results = Math.max(scope.parent.results, endedAt);
        else this.results = Math.max(this.results, endedAt);
        if (scope.triedAt > 0 && !scope.passedOn && scope.hasChanged && (retryable || !isSent)) {
          this.unrecorded.set(scope, ++this.order);
          this.noteUnrecorded(scope);
          this.dropRecord(scope);
        }
        else if (recordedAt !== undefined && !retryable) {
          for (const [each, at] of this.unrecorded) if (each.isInside(scope) && at < recordedAt) this.unrecorded.delete(each);
        }
        if (retryable) this.failedTries.set(scope.identity, scope);
        else {
          if (this.notRecorded.has(scope.identity)) this.noteUnrecorded(scope, true);
          scope.forget();
        }
      },
    };
  }

  /**
   * A question, a sleep or a wait for a signal begins. Returns what ends it. One
   * that pauses the run never ends here.
   */
  startWait(): () => void {
    const scope = this.open();
    return () => { this.underway.delete(scope); };
  }

  private open(): StepScope {
    const parent = this.currentScope();
    this.look(parent);
    const scope = new StepScope(parent, this.resultsOf(parent));
    // Side by side are those that are neither around the other nor inside it.
    for (const each of this.underway) {
      if (scope.isInside(each)) continue;
      each.isDisturbed = true;
      scope.isDisturbed = true;
    }
    this.underway.add(scope);
    return scope;
  }

  private observe(at: number): void {
    if (at > this.latest) this.latest = at;
  }

  /** A change that the workflow's own code makes is in no record, so it needs no time of its own. */
  private atOf(by: StepScope | undefined): number {
    return by ? this.nextAt() : this.latest;
  }

  private nextAt(): number {
    this.latest = Math.max(Date.now() * 1000, this.latest + 1);
    return this.latest;
  }

  /** Change what a key holds now. */
  private make(key: string, effect: Effect): void {
    for (const each of [this.has, this.behind, this.replacedBefore, this.looks]) each.delete(key);
    if (effect.kind === 'value') this.state.set(key, effect.value);
    else this.state.delete(key);
    if (effect.kind === 'lost') this.lost.add(key);
    else this.lost.delete(key);
    if (effect.kind === 'deleted' && this.allLost) this.deletedSince.add(key);
    else this.deletedSince.delete(key);
    // Code can hold what is in the value, when it is a copy.
    if (effect.kind === 'value' && isObject(effect.value) && this.handedOut.has(key)) this.lookAgain(key, effect.value);
  }

  private nowIn(key: string): Effect {
    return this.state.has(key) ? { kind: 'value', value: this.state.get(key) } : { kind: this.isUnreadable(key) ? 'lost' : 'deleted' };
  }

  /** What the step has changed so far, as evidence. */
  private record(scope: StepScope, limit: number): Uint8Array | undefined {
    if (!scope.hasChanged) return undefined;
    scope.isDisturbed ||= scope.isChangedAround;
    const encode = (record: RecordedChanges) => new TextEncoder().encode(JSON.stringify(record));
    if (scope.isDisturbed || [...this.unrecorded.keys()].some(each => !each.isInside(scope))) {
      this.unrecorded.set(scope, ++this.order);
      this.noteUnrecorded(scope);
      this.notRecorded.add(scope.identity);
      this.warnOfUnrecorded(scope);
      return encode({ not_recorded: true, at: this.nextAt() });
    }
    this.recordedHere.set(scope.identity, ++this.order);
    this.gotAt.set(scope.identity, this.order);
    // Nothing else changed these keys since, so they hold what the step left.
    const holdAll = (recordedAt?: number) => {
      for (const [key, { at }] of this.last) {
        if (scope.changes.has(key) || at === scope.cleared || at === scope.allLostAt) this.hold(key, scope, recordedAt ?? at, at);
      }
    };
    if (scope.allLostAt !== undefined) {
      const at = Math.max(scope.allLostAt, scope.cleared ?? 0, ...scope.changes.values());
      holdAll(at);
      return encode({ all_too_large_at: at });
    }
    const { payload, isWhole, allTooLargeAt } = encodeChanges(
      scope.cleared ?? null, [...scope.changes].map(([key, at]) => [key, { at, effect: this.nowIn(key) }]),
      (key, value) => {
        const first = scope.first.get(key);
        const edited = first?.keptIn(value) ?? [];
        return { edited, before: first?.digestOf(edited) };
      }, limit);
    holdAll(allTooLargeAt);
    if (!isWhole) {
      this.warn('A step changed the workflow\'s state in a way that can\'t be recorded with it: its changes are over '
        + '64 KiB, or a value isn\'t JSON, such as a Set. If another worker goes on with the run, and no pause has saved '
        + 'the state, reading such a value throws StateLoadError.');
    }
    return new TextEncoder().encode(payload);
  }

  private warnOfUnrecorded({ name }: StepScope): void {
    if (this.hasWarnedOfUnrecorded) return;
    this.hasWarnedOfUnrecorded = true;
    this.warn(`The workflow's state changed while the step ${JSON.stringify(name)} ran beside other work, such as another `
      + 'step, a question or workflow code. This change, and the earlier ones since the last pause, are missing if the '
      + 'worker is lost before the next pause saves the state. Return results from steps that run side by side, and change '
      + 'the state after them.');
  }

  private hold(key: string, { identity }: StepScope, at: number, changedAt = at): void {
    this.has.set(key, [...this.has.get(key) ?? [], { identity, at, changedAt }]);
  }

  /** The runtime doesn't have the record of a try that failed or was cancelled. */
  private dropRecord({ identity }: StepScope): void {
    for (const [key, records] of this.has) this.has.set(key, records.filter(each => each.identity !== identity));
  }

  /** What `key` holds now comes from this change, if anything changed it. */
  private lastChangeOf(key: string): Change | undefined {
    return this.last.get(key) ?? this.lastOfAll;
  }

  /** Whether the code of `by` is workflow code for `step`, or that of a step around it. */
  private isAround(by: StepScope, step: StepScope): boolean {
    let scope: StepScope | undefined = by;
    while (scope?.passedOn) scope = scope.parent;
    return !scope || (scope !== step && step.isInside(scope));
  }

  /** Whether the last change stays when the run reaches a finished step that changed the key at `at`. */
  private outlasts(last: Change | undefined, at: number, { step, calledAt, endedAt }: Reached): boolean {
    if (!last) return false;
    if (last.live) {
      // This step ran here too, before the runtime said what it had recorded.
      if (last.by.length > 0 && last.by.every(by => by.isInside(step))) return false;
      if (last.by.every(by => this.isAround(by, step))) {
        // That code made the change before the step, unless it waited for a later one first.
        const [by] = last.by;
        const results = by && last.order < by.triedAt ? by.inherited : last.results;
        return last.order > calledAt || results > (endedAt ?? NOTHING);
      }
      if (last.order > calledAt && last.by.some(by => by.isOpen)) return true;
    }
    return at < (last.moved && step.isInside(last.moved.inside) ? last.moved.from : last.at);
  }

  /**
   * Whether the key has a change that no record has, made here after it got this
   * step's. The step around both is tried again then, and this step's record
   * would undo the other change for good.
   */
  private hasUnrecorded(key: string, { identity }: StepScope): boolean {
    const gotAt = this.gotAt.get(identity);
    return gotAt !== undefined && Math.max(this.unrecordedKeys.get(key) ?? 0, this.allUnrecordedAt) > gotAt;
  }

  /** Whether the key stays as it is when the run reaches a finished step that changed it at `at`. */
  private stays(key: string, at: number, reached: Reached, recordedAt = at): boolean {
    const { identity } = reached.step;
    return (this.has.get(key)?.some(each => each.identity === identity && each.at === recordedAt) ?? false)
      || this.hasUnrecorded(key, reached.step)
      || this.outlasts(this.lastChangeOf(key), at, reached);
  }

  /** Make a skipped step's changes. The steps it runs inside record them too. */
  private apply(recorded: RecordedChanges, reached: Reached): void {
    const { step } = reached;
    this.look(step.parent);
    if ('not_recorded' in recorded) {
      this.observe(recorded.at);
      if (!this.saved?.includes(recorded.at)) this.takeBack(step);
      return;
    }
    const ats = 'all_too_large_at' in recorded ? [recorded.all_too_large_at]
      : [recorded.cleared_at ?? 0, ...recorded.changes.map(({ at }) => at)];
    for (const at of ats) this.observe(at);
    const recordedHereAt = this.recordedHere.get(step.identity);
    if (this.tookBackAt !== undefined && !(recordedHereAt !== undefined && recordedHereAt > this.tookBackAt)) return;
    this.putBackSaved(recorded, reached);
    if (!('all_too_large_at' in recorded)) this.applyChanges(recorded, reached);
    // What this worker recorded without its value is in the state, or something newer is.
    else if (recordedHereAt === undefined && !this.saved?.includes(recorded.all_too_large_at)) {
      this.applyAllTooLarge(recorded.all_too_large_at, reached);
    }
    if (!this.gotAt.has(step.identity)) this.gotAt.set(step.identity, ++this.order);
    this.changed();
  }

  /**
   * A step from before the last pause. The saved state has its change, and the
   * ones made after it. The code that made those may not run again, such as a
   * loop that starts from a saved position, so the saved state stays.
   *
   * But code that did run again can have set a key as it did before the step,
   * without a look at the saved value. When this step was the last to change
   * the key, the saved value is what it left. So the key gets that one back.
   */
  private putBackSaved(recorded: KeyChanges | { all_too_large_at: number }, reached: Reached): void {
    if (!this.saved) return;
    const changes = new Map('changes' in recorded ? recorded.changes.map(change => [change.key, change]) : []);
    const otherwiseAt = 'changes' in recorded ? recorded.cleared_at : recorded.all_too_large_at;
    for (const [key, at] of Object.entries(this.saved.last)) {
      const change = changes.get(key);
      if ((change?.at ?? otherwiseAt) !== at || !this.setUnseen.has(key) || this.stays(key, at, reached)) continue;
      const isUnknown = change ? 'too_large' in change : 'all_too_large_at' in recorded;
      if (isUnknown && this.isOwnValue(key)) this.keepOwnValue(key, at, reached);
      else this.bring(key, this.saved.read(key), at, reached, this.keptInSaved(key, change));
    }
  }

  /**
   * What a skipped step kept of the value that the key has now, for the saved
   * value to go in. Changes from before this step may be missing in it, as the
   * code that made them didn't run again. Then its places are others than the
   * step's, and what code does to an item would end up in another one.
   */
  private keptInSaved(key: string, change: RecordedChange | undefined): Edited | undefined {
    if (!change || !('edited' in change) || !change.edited || this.replacedBefore.has(key)) return undefined;
    const { edited, before } = change;
    const [now, saved] = [this.state.get(key), this.saved!.read(key)];
    if (!isObject(now) || saved.kind !== 'value') return undefined;
    return new HeldObjects(now, () => this.warnOfBroken()).isBefore(saved.value, edited, before) ? edited : onlyItself(edited);
  }

  private applyChanges({ cleared_at: clearedAt, changes }: KeyChanges, reached: Reached): void {
    const { step } = reached;
    const around = step.parent?.running ?? [];
    if (typeof clearedAt === 'number' && !this.saved?.includes(clearedAt)) {
      this.applyClear(clearedAt, new Map(changes.map(({ key, at }) => [key, at])), reached);
    }
    for (const change of changes) {
      const { key, at } = change;
      if (this.saved?.includes(at)) {
        // `putBackSaved` was here first.
        const isGiven = this.has.get(key)?.some(each => each.identity === step.identity);
        if (!isGiven && !isEditInPlace('edited' in change ? change.edited : undefined)) this.replacedBefore.add(key);
        continue;
      }
      if (this.stays(key, at, reached)) {
        this.disturbAround(key, at, reached, around);
        continue;
      }
      if ('too_large' in change && this.recordedHere.has(step.identity)) continue;
      this.remember(key);
      if ('too_large' in change && this.isOwnValue(key)) this.keepOwnValue(key, at, reached);
      else this.bring(key, this.effectOf(change), at, reached, 'edited' in change ? change.edited : undefined);
      this.before.get(key)?.undo?.afterRecord();
    }
  }

  private noteBrought(key: string, at: number, { step }: Reached): void {
    this.hold(key, step, at);
    const made = this.noteApplied(at, step, this.lastChangeOf(key));
    this.last.set(key, made);
    for (const each of step.parent?.running ?? []) each.changes.set(key, made.at);
  }

  /** A change from a record. After a later one of the step around it, it needs a newer `at` in that step's record. */
  private noteApplied(at: number, step: StepScope, last: Change | undefined): Change {
    const [inside] = step.parent?.running ?? [];
    const made: Change = { at, order: ++this.order, by: [step], live: false, results: NOTHING };
    return inside && last && at < last.at ? { ...made, at: this.nextAt(), moved: { from: at, inside } } : made;
  }

  /**
   * Code outside a running step changed a key after a finished step inside it
   * was called. So the record of the running step can't have that key right.
   */
  private disturbAround(key: string, at: number, { calledAt }: Reached, around: StepScope[]): void {
    const last = this.lastChangeOf(key);
    if (!last?.live || last.order <= calledAt) return;
    for (const each of around) {
      if (last.by.some(by => by.isInside(each))) continue;
      each.isDisturbed = true;
      if (!each.changes.has(key)) each.changes.set(key, at);
    }
  }

  private applyClear(at: number, set: Map<string, number>, reached: Reached): void {
    const { step } = reached;
    const last = this.lastOfAll;
    const isLast = !this.outlasts(last, at, reached);
    const around = step.parent?.running ?? [];
    const removed = new Set<string>();
    for (const key of new Set([...this.state.keys(), ...this.lost, ...this.last.keys()])) {
      if (this.stays(key, at, reached, set.get(key))) continue;
      const made = this.noteApplied(at, step, this.last.get(key));
      const isThere = this.state.has(key);
      this.remember(key);
      this.make(key, { kind: 'deleted' });
      this.last.set(key, made);
      if (isThere) this.hold(key, step, at);
      if (isLast && !made.moved) {
        removed.add(key);
        continue;
      }
      for (const each of around) each.changes.set(key, made.at);
    }
    if (!isLast) return;
    const made = this.noteApplied(at, step, last);
    this.forgetAllLost(false);
    this.lastOfAll = made;
    for (const each of around) {
      each.cleared = made.at;
      each.first.clear();
      for (const [key, changedAt] of each.changes) {
        if (removed.has(key)) each.changes.delete(key);
        // It stays, so the record must have it after the clear.
        else if (changedAt <= made.at) each.changes.set(key, this.nextAt());
      }
    }
  }

  private forgetAllLost(allLost: boolean): void {
    this.allLostBefore ??= { allLost: this.allLost, deletedSince: new Set(this.deletedSince) };
    this.allLost = allLost;
    this.deletedSince.clear();
  }

  /** The step's changes didn't fit, and neither did their keys: any key may have changed. */
  private applyAllTooLarge(at: number, reached: Reached): void {
    const { step } = reached;
    const isLast = !this.outlasts(this.lastOfAll, at, reached);
    const keys = new Set([...this.state.keys(), ...this.lost, ...this.last.keys()]);
    const stay = [...keys].filter(key => this.stays(key, at, reached));
    for (const key of stay) keys.delete(key);
    for (const key of keys) this.remember(key);
    if (isLast) {
      this.forgetAllLost(true);
      for (const key of stay) if (!this.state.has(key) && !this.lost.has(key)) this.deletedSince.add(key);
    }
    const made = this.noteApplied(at, step, this.lastOfAll);
    for (const key of keys) {
      this.make(key, { kind: 'lost' });
      // `allLost` covers it, and nothing says that it had a value.
      if (isLast) this.lost.delete(key);
      this.last.set(key, made);
      this.hold(key, step, at);
    }
    if (isLast) this.lastOfAll = made;
    for (const each of step.parent?.running ?? []) each.allLostAt = Math.max(each.allLostAt ?? 0, made.at);
  }

  /** Before a record changes the key. */
  private remember(key: string): void {
    const known = this.before.get(key);
    if (known) {
      known.undo?.beforeRecord();
      return;
    }
    const effect = this.nowIn(key);
    const value = effect.kind === 'value' && isObject(effect.value) ? effect.value : undefined;
    this.before.set(key, { effect, undo: value && this.lookOf(key, value).startUndo() });
  }

  /**
   * The run reached a step that recorded only that it changed something. The
   * changes of other records don't fit what is missing, such as a count without
   * the votes it counted. So undo them, and go on as if nothing was recorded.
   */
  private takeBack(step: StepScope): void {
    if (this.notRecorded.has(step.identity)) return;
    this.notRecorded.add(step.identity);
    this.warnOfUnrecorded(step);
    this.unrecorded.set(step, ++this.order);
    this.tookBackAt = ++this.order;
    if (this.allLostBefore) {
      const { allLost, deletedSince } = this.allLostBefore;
      this.allLost = allLost;
      // What code deleted here since stays deleted.
      const deleted = [...this.last].filter(([key, { live }]) => live && !this.state.has(key) && !this.lost.has(key)).map(([key]) => key);
      this.deletedSince = new Set(allLost ? [...deletedSince, ...deleted] : []);
      this.allLostBefore = undefined;
    }
    for (const [key, { effect, undo, isTaken }] of this.before) {
      const now = this.state.get(key);
      for (const each of step.parent?.running ?? []) each.noteFirst(key, isObject(now) ? this.lookOf(key, now) : undefined);
      // Code that took the value from the state since holds that one, and not the one before.
      const taken = isTaken && isObject(now) && this.handedOut.get(key) === now ? now : undefined;
      this.make(key, undo ? { kind: 'value', value: undo.putBack(taken) } : effect);
      const at = this.nextAt();
      this.last.set(key, { at, order: ++this.order, by: [step], live: false, results: NOTHING });
      for (const each of step.parent?.running ?? []) each.changes.set(key, at);
    }
    this.before.clear();
    this.changed();
  }

  /**
   * Give a key what a skipped step's change makes of it. Whoever holds a list or
   * object that the step kept gets what the step did to it too.
   */
  private bring(key: string, effect: Effect, at: number, reached: Reached, edited?: Edited): void {
    const now = this.state.get(key);
    for (const each of reached.step.parent?.running ?? []) each.noteFirst(key, isObject(now) ? this.lookOf(key, now) : undefined);
    if (effect.kind === 'value') {
      const value = edited ? this.edit(key, at, now, effect.value, edited) : effect.value;
      effect = { kind: 'value', value: value === effect.value ? this.withDates(now, value) : value };
    }
    if (effect.kind !== 'value' || effect.value !== now || !this.state.has(key)) this.make(key, effect);
    else if (isObject(now) && this.looks.has(key)) this.lookAgain(key, now);
    this.noteBrought(key, at, reached);
  }

  /**
   * Whether the key has a value that JSON can't hold, which code that ran again
   * gave it, and the step couldn't record its change of it either. Without the
   * recovery the workflow goes on with its value, and with it too.
   */
  private isOwnValue(key: string): boolean {
    const now = this.state.get(key);
    return this.givenByCode.has(key) && now !== undefined && recordedJson(now) === undefined;
  }

  private keepOwnValue(key: string, at: number, reached: Reached): void {
    this.warn('A finished step changed a value of the workflow\'s state that JSON can\'t hold, such as a Map, so it '
      + 'couldn\'t be recorded. The workflow set the key again, and goes on with its value without that change.');
    this.behind.add(key);
    this.noteBrought(key, at, reached);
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
  private edit(key: string, at: number, now: unknown, value: unknown, edited: Edited): unknown {
    // Of the held ones only the value itself is sure to be the one that the record means.
    if (this.behind.delete(key)) edited = onlyItself(edited);
    if (toJson(now) === toJson(value)) return now;
    if (!isObject(now) || !isObject(value)) return value;
    // A change made after the step isn't in the value any more.
    this.has.set(key, (this.has.get(key) ?? []).filter(each => each.at <= at));
    return this.unlessBroken(() => editInPlace(now, value, edited), value);
  }

  /** What a recorded change makes of its key, as a value of its own. */
  private effectOf(change: RecordedChange): Effect {
    if ('deleted' in change) return { kind: 'deleted' };
    if ('value' in change) return { kind: 'value', value: change.value };
    return { kind: 'lost' };
  }
}

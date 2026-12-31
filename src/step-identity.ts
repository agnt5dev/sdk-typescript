/**
 * Which saved result belongs to which call, where steps are saved by name.
 *
 * Durable activations have keys of their own. This is for the places without
 * them: serverless workflows and local contexts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isFailure, restoreFailure, saveFailure } from './step-failure.js';

// Starts every key of ours, so a step of any other name can't be taken for one.
const OURS = '__agnt5__/';
const CALL_NOTE = `${OURS}step@`;
const LATER_STEP = `${OURS}step#`;
const FAILED_STEP = `${OURS}fail#`;
const WARNED = `${OURS}step!`;
/** A read of the time inside a step. */
export const READ_IN_STEP = `${OURS}read@`;

/** One call of a step or a pause: which name, and which call of that name. */
export interface StepCall {
  /** With an explicit key, `<name>:<key>`. */
  readonly name: string;
  /** A call with an explicit key isn't counted: the key says which step it is. */
  readonly number: number | 'key';
  /**
   * The step whose body made the call. Calls inside it are counted apart: a
   * replay skips the body of a finished step, and the workflow's next call of
   * that name would otherwise get the result of the one inside.
   */
  readonly inside: string;
}

/** How many calls of each name a context made. */
export type StepCalls = Map<string, number>;

/** The step whose body is running, whose it is, and the one around it. */
interface RunningStep { calls: StepCalls; label: string; outer?: RunningStep }

const running = new AsyncLocalStorage<RunningStep>();

/** Run a step's body, so the calls it makes on the same context are known as inside it. */
export function runInsideStep<T>(calls: StepCalls, call: StepCall, body: () => T): T {
  return running.run({ calls, label: callLabel(call), outer: running.getStore() }, body);
}

/** A child workflow has a context and names of its own, so the step that started it doesn't count. */
function enclosingLabel(calls: StepCalls): string {
  let step = running.getStore();
  while (step && step.calls !== calls) step = step.outer;
  return step?.label ?? '';
}

const counterFor = (inside: string, name: string) => JSON.stringify([inside, name]);

/** The next call of `name`, counted in `calls`. */
export function nextStepCall(calls: StepCalls, name: string, key?: string): StepCall {
  // A key names the same step wherever it is called from.
  if (key) return { name: `${name}:${key}`, number: 'key', inside: '' };
  const inside = enclosingLabel(calls);
  const counter = counterFor(inside, name);
  const number = calls.get(counter) ?? 0;
  calls.set(counter, number + 1);
  return { name, number, inside };
}

/**
 * These join the parts of a key. Names are escaped there, so two different
 * calls never have the same key.
 */
const escapeName = (name: string) => name.replace(/[%/#:]/g, character =>
  `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

export function callLabel(call: StepCall): string {
  const label = call.number === 0 ? escapeName(call.name) : `${escapeName(call.name)}#${call.number}`;
  return call.inside ? `${call.inside}/${label}` : label;
}

/** What the note says: which call of the name this is. */
const position = (call: StepCall): number | string =>
  call.inside ? `${call.inside}/${call.number}` : call.number;

/** The label of the call that a label, or a position, is inside. */
const enclosing = (label: string) => label.slice(0, Math.max(label.lastIndexOf('/'), 0));

/** The call of the name with this position. */
function callAt(saved: string, name: string): StepCall {
  const last = saved.slice(saved.lastIndexOf('/') + 1);
  return { name, number: last === 'key' ? last : Number(last), inside: enclosing(saved) };
}

/** The call that `keyFor` made a key of, without the kind. */
const callFrom = (key: string) => callAt(key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1));

// A position holds no ":", so the first one is where the name begins.
const keyFor = (kind: string, call: StepCall) => `${kind}${position(call)}:${call.name}`;

/** What followed a failure that can't be thrown again. */
interface Unclear { first: number; type: string; finished: string[]; begun?: StepCall }

/**
 * Finds and saves the results of a run's steps and pauses.
 *
 * Each call is its own step: the first call of a name, the second, and so on.
 * The versions before knew a step by its name alone, and answered every later
 * call from the first result. A run can move between the two, because a
 * deployment can change its code under the same address. So:
 *
 * - The first result of a name is saved where the versions before look for it,
 *   and `__agnt5__/step@<name>` beside it says which call it is of. They
 *   find the finished step and ignore the note.
 * - Later results are saved under `__agnt5__/step#<call>:<name>`.
 * - A result with no note was saved by a version before. The run may have
 *   passed its second call already, on the first one's answer, so that name
 *   keeps the old rule until the run ends.
 * - A call that failed is saved under `__agnt5__/fail#<call>:<name>`. See `result`.
 */
export class SavedSteps {
  // What was saved when the attempt began. Results saved since don't change
  // it, so every replay decides the same way.
  private readonly old = new Set<string>();
  private readonly answered = new Set<string>();
  // The calls that finished or saved something inside them, by their labels, and
  // the last such call of each name, by the label of the name's first call.
  // Going through the values for each failure would make a long retry loop slow
  // to replay.
  private readonly progressed = new Set<string>();
  private readonly furthest = new Map<string, number>();
  // The calls with a key whose bodies ran in this attempt.
  private readonly begun = new Set<string>();
  // Names whose calls can't be told apart from `first` on.
  private readonly unclear = new Map<string, Unclear>();

  /** `prefix` starts every key. `persist` also keeps what is added to `values`. */
  constructor(
    private readonly values: Map<string, unknown>,
    private readonly prefix: string,
    private readonly warn: (message: string) => void,
    private readonly persist?: (key: string, value: unknown) => Promise<void>,
    readonly calls: StepCalls = new Map(),
  ) {
    for (const key of values.keys()) {
      if (!key.startsWith(prefix) || this.isReserved(key)) continue;
      const name = key.slice(prefix.length);
      if (!this.hasNote(name)) this.old.add(name);
    }
    const lost = new Map<string, { call: StepCall; type: string }>();
    for (const [key, value] of values) this.index(key, value, lost);
    for (const [counter, { call, type }] of lost) {
      const { finished, begun } = this.reachedAfter(call);
      if (finished.length > 0 || begun) this.unclear.set(counter, { first: Number(call.number), type, finished, begun });
    }
  }

  /**
   * Notes how far a saved key says its name got. `lost` gets the first failure
   * of each name that can't be thrown again as it was.
   *
   * After such a failure the workflow may have tried again or gone on to the
   * next item, and which one isn't saved. Throwing something else could take a
   * branch the run didn't take, such as a refund. Running a call again could do
   * finished work twice.
   */
  private index(key: string, value: unknown, lost: Map<string, { call: StepCall; type: string }>): void {
    const after = (kind: string) => key.startsWith(this.prefix + kind) ? key.slice(this.prefix.length + kind.length) : undefined;
    const read = after(READ_IN_STEP);
    if (read !== undefined) return this.reached(enclosing(read));
    const noted = after(CALL_NOTE);
    if (noted !== undefined) return this.reached(callLabel(callAt(String(value), noted)));
    const later = after(LATER_STEP);
    if (later !== undefined) return this.reached(callLabel(callFrom(later)));
    const failed = after(FAILED_STEP);
    if (failed === undefined) return;
    const call = callFrom(failed);
    this.reached(call.inside);
    if (!isFailure(value) || this.isOld(call.name) || this.savedUnder(call) !== undefined || restoreFailure(value)) return;
    const counter = counterFor(call.inside, call.name);
    if (Number(call.number) < Number(lost.get(counter)?.call.number ?? Infinity)) lost.set(counter, { call, type: value.type });
  }

  /**
   * Note that the labelled call got further: it finished, or something inside
   * it was saved. So did the calls it is inside.
   */
  reached(label: string): void {
    for (let at = label; at; at = enclosing(at)) {
      this.progressed.add(at);
      const hash = at.lastIndexOf('#');
      const [first, number] = hash > at.lastIndexOf('/') ? [at.slice(0, hash), Number(at.slice(hash + 1))] : [at, 0];
      if (number > (this.furthest.get(first) ?? -1)) this.furthest.set(first, number);
    }
  }

  /** Whether a saved key is one of the notes, and not a step's own name. */
  private isReserved(key: string): boolean {
    return key.startsWith(this.prefix + OURS);
  }

  /**
   * `values` changes at once, all together, so two calls that finish at the
   * same time can't both take the first result's place.
   */
  private async save(...entries: Array<[string, unknown]>): Promise<void> {
    const before = new Map(entries.filter(([key]) => this.values.has(key)).map(([key]) => [key, this.values.get(key)]));
    for (const [key, value] of entries) this.values.set(key, value);
    if (!this.persist) return;
    try {
      for (const [key, value] of entries) await this.persist(key, value);
    } catch (error) {
      for (const [key] of entries) {
        if (before.has(key)) this.values.set(key, before.get(key));
        else this.values.delete(key);
      }
      throw error;
    }
  }

  private noteKey(name: string): string {
    return `${this.prefix}${CALL_NOTE}${name}`;
  }

  private laterKey(call: StepCall): string {
    return `${this.prefix}${keyFor(LATER_STEP, call)}`;
  }

  private failedKey(call: StepCall): string {
    return `${this.prefix}${keyFor(FAILED_STEP, call)}`;
  }

  next(name: string, key?: string): StepCall {
    return nextStepCall(this.calls, name, key);
  }

  isOld(name: string): boolean {
    return this.old.has(name);
  }

  hasNote(name: string): boolean {
    return this.values.has(this.noteKey(name));
  }

  /** The keys that hold results, without the notes about them. */
  resultKeys(): string[] {
    return [...this.values.keys()].filter(key =>
      key.startsWith(this.prefix) && (!this.isReserved(key) || key.startsWith(`${this.prefix}${LATER_STEP}`)));
  }

  /** The keys the call's result can be under. */
  keys(call: StepCall): [bare: string, later: string] {
    return [`${this.prefix}${call.name}`, this.laterKey(call)];
  }

  private savedUnder(call: StepCall): string | undefined {
    const [bare, later] = this.keys(call);
    if (this.values.get(this.noteKey(call.name)) === position(call) && this.values.has(bare)) return bare;
    return this.values.has(later) ? later : undefined;
  }

  /** The last call of the name, from the same place, that got further than failing. */
  private furthestOf(call: StepCall): number {
    return this.furthest.get(callLabel({ ...call, number: 0 })) ?? 0;
  }

  /**
   * What later calls of the name left, from the same place: where the results
   * are, and the last call after those that saved something inside it. Such a
   * call may have paused in its body, and the run then has to go on with it.
   */
  private reachedAfter(call: StepCall): { finished: string[]; begun?: StepCall } {
    const finished: string[] = [];
    let begun: StepCall | undefined;
    for (let number = Number(call.number) + 1; number <= this.furthestOf(call); number++) {
      const next = { ...call, number };
      const key = this.savedUnder(next);
      if (key !== undefined) {
        finished.push(key);
        begun = undefined;
      } else if (this.progressed.has(callLabel(next))) {
        begun = next;
      }
    }
    return { finished, begun };
  }

  /** Counts the calls inside `call` from the start, because its body runs again. */
  private restart(call: StepCall): void {
    const label = callLabel(call);
    for (const counter of this.calls.keys()) {
      const [inside] = JSON.parse(counter) as [string, string];
      if (inside === label || inside.startsWith(`${label}/`)) this.calls.delete(counter);
    }
  }

  /**
   * The call's saved result, or the call to run and save the result as.
   *
   * Throws the failure the call ended with, when the workflow went on from it
   * to a later call that got further. Trying again could succeed now, and the
   * workflow would then do that later call's work twice, as in a retry loop.
   * A failure with no such call after it is tried again.
   *
   * After a failure that can't be thrown again, the calls get the results that
   * finished, in order. The next ones go on with the call that had begun, until
   * it finishes. From then on they get the last result, and nothing runs.
   */
  async result(call: StepCall): Promise<{ value: unknown; key: string } | { runAs: StepCall }> {
    const found = (key: string) => ({ value: this.values.get(key), key });
    if (this.isOld(call.name)) {
      const again = call.number !== 'key' && this.answered.has(call.name);
      this.answered.add(call.name);
      if (again) await this.noteOldAnswer(call.name);
      return found(`${this.prefix}${call.name}`);
    }
    const unclear = call.number === 'key' ? undefined : this.unclear.get(counterFor(call.inside, call.name));
    if (unclear && Number(call.number) >= unclear.first) {
      await this.warnOnce(call.name,
        `Step '${call.name}' failed before this run was resumed, with an error that can't be restored (${unclear.type}). ` +
        'In this run its next calls get the results that finished, in order, and go on with the call that had begun, if any. ' +
        "A further call gets the last result again and doesn't run. To keep the calls apart, give each its own `key`.");
      const finished = unclear.finished[Number(call.number) - unclear.first];
      if (finished !== undefined) return found(finished);
      if (!unclear.begun) return found(unclear.finished.at(-1)!);
      const last = this.savedUnder(unclear.begun);
      if (last !== undefined) return found(last);
      this.restart(unclear.begun);
      return { runAs: unclear.begun };
    }
    const key = this.savedUnder(call);
    if (key !== undefined) return found(key);
    // Trying a call with a key again is the same step, so the steps inside it are too.
    if (call.number === 'key') {
      if (this.begun.has(call.name)) this.restart(call);
      this.begun.add(call.name);
    }
    const failure = this.values.get(this.failedKey(call));
    if (isFailure(failure) && this.furthestOf(call) > Number(call.number)) {
      const restored = restoreFailure(failure);
      if (restored) throw restored.error;
    }
    return { runAs: call };
  }

  async record(call: StepCall, value: unknown): Promise<void> {
    const [bare, later] = this.keys(call);
    const note = this.noteKey(call.name);
    this.reached(callLabel(call));
    if (this.isOld(call.name)) return this.save([bare, value]);
    const taken = this.values.has(bare) && this.values.get(note) !== position(call);
    // A name like one of the notes would take the note's place.
    if (taken || this.isReserved(bare)) return this.save([later, value]);
    return this.save([note, position(call)], [bare, value]);
  }

  /** Mark the result saved under the bare name as this call's. */
  async noteFirst(call: StepCall): Promise<void> {
    await this.save([this.noteKey(call.name), position(call)]);
  }

  async fail(call: StepCall, error: unknown): Promise<void> {
    if (call.number === 'key') return;
    this.reached(call.inside);
    await this.save([this.failedKey(call), saveFailure(error)]);
  }

  /** Say once per run that a later call got the first one's result. */
  noteOldAnswer(name: string): Promise<void> {
    return this.warnOnce(name,
      `This run began on an SDK version that treats steps and pauses of one name as one, so a later call of '${name}' ` +
      "got the first one's result. New runs treat each call as its own.");
  }

  private async warnOnce(name: string, message: string): Promise<void> {
    const noted = `${this.prefix}${WARNED}${name}`;
    if (this.values.has(noted)) return;
    await this.save([noted, true]);
    this.warn(message);
  }
}

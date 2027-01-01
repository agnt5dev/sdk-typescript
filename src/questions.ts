/**
 * Which question of a run a person's answer belongs to.
 *
 * A resumed run starts its workflow again, and its questions are then asked in
 * another order when parallel branches finish differently, or when a question
 * is skipped. So an answer is kept with what was asked, not only with its
 * number, and is only used for that question.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ActivationError, ActivationErrorCode } from './errors.js';
import type { HITLInputType, HITLOption } from './errors.js';
import type { Call } from './branch.js';
import { digestOf } from './digest.js';

/**
 * The first number of a question that can't have its place as its number.
 * Versions before this rule give a question the answer with the number of its
 * place. They never count this far, so after a rollback they can't take the
 * answer to such a question for another one's.
 */
const FIRST_EXTRA_NUMBER = 1_000_000;
/**
 * How many times to look, this far apart, before the other branches have had
 * their turn. Counted, because a clock also runs while a busy machine holds up
 * the whole process.
 */
const QUIET_LOOKS = 10;
const LOOK_MS = 20;
/**
 * How long to wait for that. A call beside the question may itself wait for the
 * question's answer and would never end.
 */
const TURN_LIMIT_MS = 60_000;

/** What a question is asked from, when that isn't the workflow's own code. */
interface Work {
  /** The steps, agents and tools around the question, outermost first. */
  names: string[];
  /** What each of them was called with. */
  args: string[];
  /** Part of that can't be compared, so another call may look the same. */
  unclear?: boolean;
  /** Whose steps the question is inside of, once per step. They end after it, so they don't run beside it. */
  steps: Questions[];
  /** Set when the innermost is a tool that an agent's model called. */
  agent?: AgentCall;
  /** What is known of each step around it that may ask. */
  asking?: StepNote[];
  /** What a confirmed call does. It stands for the question's text, which shows the arguments in the order they came in. */
  says?: string;
  /** Only the model reads the answer. Gets `told` when the answer is a sentence about another question. */
  forModel?: { told: boolean };
}

/** Whether a step asked a question, and whether another branch was at work beside it. */
export interface StepNote { asked: boolean; beside: boolean }

/** One run of an agent: who, and what it was asked to do. */
export interface AgentCall { name: string; input: string }

const works = new AsyncLocalStorage<Work>();

/** Run a tool call that may ask, so its questions are known as its own. */
export function runInWork<T>(name: string, args: unknown, run: () => T, agent?: AgentCall): T {
  const outer = works.getStore();
  let encoded = '';
  let unclear = outer?.unclear;
  try {
    encoded = JSON.stringify(comparable(args));
  } catch {
    unclear = true;
  }
  return works.run({
    names: [...(outer?.names ?? []), ...(agent === undefined ? [] : [`agent ${agent.name}`]), name],
    args: [...(outer?.args ?? []), encoded],
    unclear,
    asking: outer?.asking,
    steps: outer?.steps ?? [],
    agent,
  }, run);
}

/**
 * A tool's arguments in a form that is equal only for equal arguments. Throws
 * for a value that doesn't show all it holds, such as a function. A value that
 * JSON carries has the form of its JSON, because a step's result is passed on
 * as it is at first and comes back as JSON after a pause.
 */
export function comparable(value: unknown, around: object[] = []): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : { number: String(value) };
  if (typeof value === 'bigint') return { bigint: String(value) };
  if (value === undefined) return { undefined: true };
  if (typeof value !== 'object') throw new TypeError(`cannot compare a ${typeof value}`);

  const depth = around.indexOf(value);
  if (depth >= 0) return { around: depth };
  const inside = [...around, value];
  const list = (items: Iterable<unknown>) => Array.from(items, item => comparable(item, inside));
  if (Array.isArray(value)) return list(value);
  if (value instanceof Map) return { map: list([...value].flat()) };
  if (value instanceof Set) return { set: list(value) };
  if (value instanceof ArrayBuffer) return { bytes: Array.from(new Uint8Array(value)) };
  if (ArrayBuffer.isView(value)) return { bytes: Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
  if (value instanceof RegExp) return { pattern: String(value) };
  if (value instanceof Date && Number.isNaN(value.getTime())) return { date: 'invalid' };
  const { toJSON } = value as { toJSON?: unknown };
  const json = typeof toJSON === 'function' ? toJSON.call(value, '') as unknown : value;
  if (json !== value) {
    // Two that lead back here would look the same, whatever they hold.
    if (inside.includes(json as object)) throw new TypeError('cannot compare an object whose toJSON leads back to it');
    return comparable(json, inside);
  }

  const fields = Object.entries(value).filter(([, item]) => item !== undefined);
  if (value instanceof Error) fields.push(['name', value.name], ['message', value.message], ['cause', (value as { cause?: unknown }).cause]);
  const prototype = Object.getPrototypeOf(value);
  if (fields.length === 0 && prototype !== null && Object.getPrototypeOf(prototype) !== null) {
    throw new TypeError('cannot compare an object that shows no fields');
  }
  fields.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { object: fields.map(([key, item]) => [key, comparable(item, inside)]) };
}

/**
 * Ask from a built-in tool. Called by an agent, it may get a sentence that says
 * what the person was asked instead of an answer, and `told` is then true. Code
 * that decides by the answer must not take it for one. `says` is what a call
 * that needs confirmation does; without it, the question holds all the
 * arguments of the tool, and they aren't compared a second time.
 */
export async function askForTool<T>(ask: () => Promise<T>, says?: string): Promise<{ answer: T; told: boolean }> {
  const outer = works.getStore();
  const work: Work = { names: [], args: [], steps: [], ...outer, says };
  if (says === undefined) work.args = work.args.slice(0, -1);
  if (!work.agent) return { answer: await works.run(work, ask), told: false };
  const forModel = { told: false };
  return { answer: await works.run({ ...work, forModel }, ask), told: forModel.told };
}

interface Identity {
  /** Everything that makes it this question, but for the agent's run it comes from. */
  digest: string;
  /** The same without the options. */
  asked: string;
  /** `asked` as it would be if a date in the text had been printed from a `Date`. */
  printed?: string;
  /** One for each option, in an order of their own. */
  offered: string[];
  /** The same with the times of day left out of the text. A tool's argument that looks like one can be an ID. */
  shape: string;
  /** Another question may look the same, so no answer is known to be its own. */
  unclear?: boolean;
  /** The tool that asks, without what it was called with. */
  tool: string;
  /** The run of the agent whose model called the tool that asks. */
  call?: string;
  /** Which question of that run it is, when its model reads the answer. */
  nth?: number;
}

interface Asked extends Identity {
  place: number;
  /** Whether another branch was, or may have been, at work while it was asked. */
  beside: boolean;
  /** The text, only for a tool whose answer an agent's model reads. */
  text?: string;
}

export interface Question {
  text: string;
  inputType?: HITLInputType;
  options?: HITLOption[];
  /** One for each option, in their order. */
  optionDigests?: string[];
}

export interface AskOptions {
  /** The steps and calls that the runtime counts as running. */
  running?: () => number;
  /** Runs before the pause: lets the steps beside it finish. */
  settle?: (limitMs?: number) => Promise<unknown>;
  /** Reads the saved answers, where they don't come with the run. */
  refresh?: (place: number) => Promise<void>;
  signal?: AbortSignal;
  /** The question among the calls of its branch. Gets the number of its answer. */
  call?: Call;
  /** When the invocation must end, in milliseconds since the epoch. */
  deadlineMs?: number;
}

/** The answer, or the number to ask it under. */
export type Outcome = { answered: true; answer: string | null } | { answered: false; number: number };

const CLOCK = String.raw`(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?`;
const TIME_OF_DAY = new RegExp(
  // Not part of a longer word, number or range, which could be an ID or an amount.
  String.raw`(?<![\p{L}\p{N}\p{Sc}_:.,/#+-])`
  + String.raw`(?:(\d{4}-\d\d-\d\dT)${CLOCK}(Z|[+-]\d\d:?\d\d)?|${CLOCK}(?: ?[ap]m)?)`
  + String.raw`(?![\p{L}\p{N}\p{Sc}_:/%+-]|[.,]\d)`,
  'giu',
);

/** Only a time of day may change and leave it the same question. Amounts, IDs and dates are what is asked. */
const withoutTimes = (text: string) => text.replace(TIME_OF_DAY, '$1<time>$2');

const PRINTED_DATE = /\b(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d\d \d{4} \d\d:\d\d:\d\d GMT[+-]\d{4}(?: \([^()]*\))?/g;
const JSON_DATE = /\b(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.\d{3}Z/g;
/**
 * A `Date` prints without its milliseconds. The mark keeps it apart from a text that had them, or never had any.
 * Only the very text that a `Date` prints here counts: what follows a date in parentheses can be what is asked.
 */
const printedDate = (text: string) => text.replace(PRINTED_DATE, printed => {
  const date = new Date(printed.replace(/ \(.*/, ''));
  return String(date) === printed ? `${date.toISOString().slice(0, 19)}\0` : printed;
});
const asPrinted = (text: string) => text.replace(JSON_DATE, '$1\0');

/** The ids in an answer that chose from the options, or none when it can't be read as such. */
function chosenIn(answer: string | null, inputType?: string): string[] {
  if (answer === null) return [];
  if (inputType !== 'multiselect' || !answer.startsWith('[')) return [answer];
  try {
    const ids = JSON.parse(answer) as unknown;
    return Array.isArray(ids) && ids.every(id => typeof id === 'string') ? ids : [];
  } catch {
    return [];
  }
}

/** An option as the person gets it: JSON leaves out what it can't carry, such as a function. */
const encodeOption = (option: unknown) => JSON.stringify(comparable(JSON.parse(JSON.stringify(option) ?? 'null')));

/** The questions of one run, as one attempt asks them. */
export class Questions {
  /** The answers the run has, by number. */
  readonly answers = new Map<number, string | null>();
  private readonly asked = new Map<number, Asked>();
  /** Answers that were used for the very question they were given to, in any attempt. */
  private readonly ownUsed = new Set<number>();
  /** Answers used in this attempt. */
  private readonly used = new Set<number>();
  /** Numbers given out in this attempt. */
  private readonly given = new Set<number>();
  private readonly waiting = new Set<{ beside: boolean }>();
  private order: Promise<unknown> = Promise.resolve();
  private places = 0;
  /** How many questions each run of an agent asked through the built-in tools, in this attempt. */
  private readonly askedByCall = new Map<string, number>();
  /** How many questions of this attempt have this text. */
  private readonly askedTexts = new Map<string, number>();
  private openCalls = 0;
  private readonly stepsAtWork = new Set<StepNote>();
  /** Goes up with each call and question that starts or ends. */
  private changes = 0;

  /** The place of the next question: how many this attempt asked before it. */
  get nextPlace(): number {
    return this.places;
  }

  /** The numbers questions were asked under. */
  numbers(): number[] {
    return [...this.asked.keys()];
  }

  /** Read back what {@link saved} gave. */
  load(saved: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(saved)) {
      if (/^q\d+$/.test(key)) this.loadAsked(Number(key.slice(1)), value);
      else if (/^u\d+$/.test(key)) this.ownUsed.add(Number(key.slice(1)));
      else {
        const number = Number.parseInt(key, 10);
        if (!Number.isNaN(number)) this.answers.set(number, value as string | null);
      }
    }
  }

  private loadAsked(number: number, value: unknown): void {
    try {
      const { d, s, w, p, b, t, c, n, x, o } = JSON.parse(String(value)) as Record<string, any>;
      if (typeof d !== 'string' || !Number.isSafeInteger(p)) return;
      this.asked.set(number, {
        digest: d, shape: s, tool: w, place: p, beside: b !== 0, asked: x, offered: Array.isArray(o) ? o : [], call: c, nth: n,
        ...(typeof t === 'string' ? { text: t } : {}),
      });
    } catch {
      // Then the answer counts as one from a version that saved no question.
    }
  }

  /**
   * The answers by number, and beside them what was asked: `q<number>`, and
   * `u<number>` once the answer was used for that question. Earlier versions
   * read only the keys that start with a digit.
   */
  saved(): Record<string, string | null> {
    const entries: Record<string, string | null> = {};
    for (const [number, answer] of this.answers) entries[String(number)] = answer;
    for (const [number, asked] of this.asked) {
      if (!this.answers.has(number) && !this.given.has(number)) continue;
      const { digest: d, shape: s, tool: w, place: p, beside, text: t, call: c, nth: n, asked: x, offered } = asked;
      entries[`q${number}`] = JSON.stringify({ d, s, w, p, b: beside ? 1 : 0, t, c, n, x, ...(offered.length ? { o: offered } : {}) });
      if (this.ownUsed.has(number)) entries[`u${number}`] = '1';
    }
    return entries;
  }

  /** Run the body of a step that may ask. {@link during} counts the step. */
  async insideStep<T>(label: string, run: () => Promise<T>, note: StepNote): Promise<T> {
    const outer = works.getStore();
    // One of the open calls is this step.
    note.beside = this.openBeside(outer) > 1 || this.waiting.size > 0;
    this.stepsAtWork.add(note);
    try {
      return await this.runStep(label, run, [...(outer?.asking ?? []), note]);
    } finally {
      this.stepsAtWork.delete(note);
    }
  }

  private runStep<T>(label: string, run: () => T, asking: StepNote[]): T {
    const outer = works.getStore();
    return works.run({
      asking,
      names: [...(outer?.names ?? []), `step ${label}`], args: outer?.args ?? [], unclear: outer?.unclear,
      steps: [...(outer?.steps ?? []), this],
    }, run);
  }

  /** A step around this one holds its answer too. */
  askedBefore(beside: boolean): void {
    for (const step of works.getStore()?.asking ?? []) {
      step.asked = true;
      step.beside ||= beside;
    }
  }

  /** A call, or a question, is beside every step that it isn't inside of. */
  private besideSteps(): void {
    const around = works.getStore()?.asking ?? [];
    for (const step of this.stepsAtWork) if (!around.includes(step)) step.beside = true;
  }

  /** How many calls are open, apart from the steps around the question. */
  private openBeside(work: Work | undefined): number {
    return this.openCalls - (work?.steps.filter(questions => questions === this).length ?? 0);
  }

  /** Count a step, a pause or a model call as at work until it ends. */
  async during<T>(run: () => Promise<T>): Promise<T> {
    const end = this.openCall();
    try {
      return await run();
    } finally {
      end();
    }
  }

  openCall(): () => void {
    this.openCalls += 1;
    this.besideSteps();
    this.changes += 1;
    for (const question of this.waiting) question.beside = true;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.openCalls -= 1;
      this.changes += 1;
    };
  }

  /** Find the answer to a question, or the number to ask it under. */
  async ask(question: Question, options: AskOptions = {}): Promise<Outcome> {
    const place = this.places++;
    const running = options.running ?? (() => 0);
    const work = works.getStore();
    this.askedBefore(false);
    this.besideSteps();
    // A step that is at work already has to end before the run can pause. One
    // that starts after the question may wait for its answer.
    const limitMs = running() > 0 ? undefined : TURN_LIMIT_MS;
    const own = { beside: this.openBeside(work) > 0 || running() > 0 || this.waiting.size > 0 };
    for (const other of this.waiting) other.beside = true;
    this.waiting.add(own);
    this.changes += 1;
    const use = (number: number): Outcome => {
      this.used.add(number);
      this.askedBefore(this.asked.get(number)?.beside !== false);
      if (options.call) options.call.number = number;
      return { answered: true, answer: this.answers.get(number)! };
    };
    try {
      // One after another, so that questions claim their answers in the order they were asked in.
      const turn = this.order.then(async () => {
        await options.refresh?.(place);
        const identity = await identify(question, work);
        if (work?.forModel) {
          identity.nth = this.askedByCall.get(identity.call!) ?? 0;
          this.askedByCall.set(identity.call!, identity.nth + 1);
        }
        this.askedTexts.set(identity.asked, (this.askedTexts.get(identity.asked) ?? 0) + 1);
        const found = this.claim(question, identity, place, own);
        if (found !== undefined) {
          this.used.add(found);
          this.ownUsed.add(found);
        }
        return { identity, found };
      });
      this.order = turn.catch(() => {});
      const { identity, found } = await turn;
      if (found !== undefined) return use(found);

      const tell = (number: number): Outcome => {
        // The model words its question anew when it is called again after the
        // pause. It is told what was asked, so it can't take the answer for
        // one to its new words, and the person isn't asked again.
        const { answer } = use(number) as { answer: string | null };
        // Now it belongs to this run of the agent, and isn't told to the next one.
        if (this.asked.get(number)!.call === identity.call) this.ownUsed.add(number);
        work!.forModel!.told = true;
        const reply = answer === null ? 'skipped it' : `answered ${JSON.stringify(answer)}`;
        return { answered: true, answer: `The user was asked ${JSON.stringify(this.asked.get(number)!.text)} and ${reply}.` };
      };
      const sameCall = work?.forModel ? this.toTell(identity) : [];
      if (sameCall.length === 1) return tell(sameCall[0]!);

      own.beside ||= running() > 0;
      await options.settle?.(limitMs);
      // Another branch may still have to ask for the answers left at this place.
      const reworded = () => (work?.forModel ? this.left(place).filter(number => this.asked.get(number)!.text !== undefined
        && this.asked.get(number)!.tool === identity.tool) : []);
      const alike = () => this.onlyOneAlike(question, identity);
      // A branch that has its answer may be about to act on it, and one may
      // still be on its way to its question. What starts just as the run
      // pauses would be started again when it goes on.
      if (this.answers.size > 0) {
        await this.othersHadTheirTurn(own, () => running() + this.openBeside(work), options);
      }
      const other = alike();
      if (other !== undefined) {
        this.ownUsed.add(other);
        return use(other);
      }
      // The agent's input changes too. Beside other work the answer could be another agent's.
      const told = this.alone(own) ? reworded().at(-1) : undefined;
      if (told !== undefined) return tell(told);
      // The pause saves which answers were used, so let the questions asked
      // meanwhile take theirs first.
      for (let order; order !== this.order;) await (order = this.order);

      const left = this.left(place);
      if (left.length > 1) return use(this.changing(question, identity, place, own, left));

      const number = this.newNumber(place);
      this.given.add(number);
      this.asked.set(number, { ...identity, place, beside: own.beside, ...(work?.forModel ? { text: question.text } : {}) });
      return { answered: false, number };
    } finally {
      this.waiting.delete(own);
      this.changes += 1;
    }
  }

  /** No other branch was, or may have been, at work beside any question of the run. */
  private alone(own: { beside: boolean }): boolean {
    return !own.beside && [...this.answers.keys()].every(number => this.asked.get(number)?.beside === false);
  }

  private unused(): Array<[number, Asked]> {
    return [...this.answers.keys()].sort((a, b) => a - b)
      .filter(number => !this.used.has(number) && this.asked.has(number))
      .map(number => [number, this.asked.get(number)!]);
  }

  /** The answer that is this question's own. */
  private claim(question: Question, identity: Identity, place: number, own: { beside: boolean }): number | undefined {
    if (this.answers.has(place) && !this.asked.has(place) && !this.used.has(place)) {
      // Saved by a version that kept no question: it goes by its place, as there.
      this.asked.set(place, { ...identity, place, beside: own.beside });
      return place;
    }
    if (identity.unclear) return undefined;
    const alone = this.alone(own);
    const first = (found: Array<[number, Asked]>) =>
      (found.find(([, asked]) => asked.place === place) ?? found[0])?.[0];
    const same = this.unused().filter(([, asked]) => asked.digest === identity.digest);
    const exact = first(same.filter(([, asked]) => asked.call === identity.call))
      // The same words for another input can be about something else. One after
      // another they can't be mixed up, and the input may hold the time. An
      // approval is never taken over: the input can say what it is for.
      ?? (alone && question.inputType !== 'approval' ? first(same) : undefined);
    if (exact !== undefined) return exact;
    return this.unused().find(([number, asked]) => asked.place === place && asked.call === identity.call
      && sameText(asked, identity)
      && (sameOptions(asked, identity) || (alone && this.stillOffered(number, asked, question))))?.[0];
  }

  /** What was chosen is offered now too, with the same content. */
  private stillOffered(number: number, asked: Asked, question: Question): boolean {
    const chosen = chosenIn(this.answers.get(number)!, question.inputType);
    return chosen.length > 0 && chosen.every(id => {
      const at = (question.options ?? []).findIndex(option => (typeof option === 'string' ? option : option.id) === id);
      return at >= 0 && asked.offered.includes(question.optionDigests![at]!);
    });
  }

  /**
   * Beside other branches, the one answer to these words with other options,
   * when what was chosen is still offered and this is the one call that asks so.
   */
  private onlyOneAlike(question: Question, identity: Identity): number | undefined {
    if (identity.unclear || this.askedTexts.get(identity.asked) !== 1) return undefined;
    const alike = [...this.asked].filter(([number, asked]) => this.answers.has(number) && sameText(asked, identity));
    if (alike.length !== 1) return undefined;
    const [[number, asked]] = alike as [[number, Asked]];
    return !this.used.has(number) && asked.call === identity.call && this.stillOffered(number, asked, question) ? number : undefined;
  }

  /** The answers given at a place that no question, in any attempt, was found for. */
  private left(place: number): number[] {
    return [...this.answers.keys()].sort((a, b) => a - b).filter(number =>
      !this.used.has(number) && !this.ownUsed.has(number) && this.asked.get(number)?.place === place);
  }

  /**
   * What the person was asked for this question of this run of the agent, in
   * other words. It counts after later pauses too: the model may repeat its
   * question after one pause, and word it anew after the next.
   */
  private toTell(identity: Identity): number[] {
    return this.unused().filter(([, asked]) => asked.text !== undefined && asked.tool === identity.tool
      && asked.call === identity.call && asked.nth === identity.nth).map(([number]) => number);
  }

  /** The place was asked at least twice, and each time under another text. */
  private changing(question: Question, identity: Identity, place: number, own: { beside: boolean }, left: number[]): number {
    const latest = left.at(-1)!;
    // An approval is only ever for the words the person saw.
    if (this.alone(own) && question.inputType !== 'approval' && !identity.unclear && this.asked.get(latest)!.shape === identity.shape) {
      return latest;
    }
    throw new ActivationError(
      ActivationErrorCode.NonDeterministicReplay,
      `the question at place ${place} of this run isn't one of those already answered at place ${place} ` +
      `(pause_index ${left.join(' and ')}), so the run can't tell whose answers they are. ` + (identity.unclear
        ? 'It is asked by a tool whose arguments can\'t be compared. Call the tool with plain data, ' +
          'without functions or objects that hide what they hold.'
        : 'Give the question a text and options that don\'t change when the run resumes: compute them in a step, ' +
          'so they stay the same after a pause.'),
    );
  }

  private newNumber(place: number): number {
    const free = !this.answers.has(place) && !this.given.has(place)
      && ![...this.answers.keys()].some(number => this.asked.get(number)?.place === place);
    return free ? place : Math.max(FIRST_EXTRA_NUMBER - 1, ...this.answers.keys(), ...this.given) + 1;
  }

  private async othersHadTheirTurn(own: { beside: boolean }, open: () => number, options: AskOptions): Promise<void> {
    const limit = Math.min(options.deadlineMs ?? Infinity, Date.now() + TURN_LIMIT_MS);
    let changes = this.changes;
    for (let quiet = 0; quiet < QUIET_LOOKS && Date.now() < limit;) {
      await new Promise(resolve => setTimeout(resolve, LOOK_MS));
      options.signal?.throwIfAborted();
      const busy = open() > 0;
      if (busy) own.beside = true;
      quiet = busy || changes !== this.changes ? 0 : quiet + 1;
      changes = this.changes;
    }
  }
}

const sameText = (asked: Asked, identity: Identity) =>
  asked.asked !== undefined && (asked.asked === identity.asked || asked.asked === identity.printed);
const sameOptions = (asked: Asked, identity: Identity) => asked.offered.join() === identity.offered.join();

async function identify(question: Question, work: Work | undefined): Promise<Identity> {
  const from = [question.inputType ?? null, work?.names ?? [], work?.args ?? []];
  // A model can leave the text out.
  const text = work?.says ?? String(question.text);
  question.optionDigests = await Promise.all((question.options ?? []).map(option => digestOf(encodeOption(option))));
  const offered = [...question.optionDigests].sort();
  const printed = asPrinted(text);
  return {
    digest: await digestOf([text, ...from, offered]),
    asked: await digestOf([printedDate(text), ...from]),
    ...(printed === text ? {} : { printed: await digestOf([printed, ...from]) }),
    offered,
    shape: await digestOf([withoutTimes(text), ...from, offered]),
    tool: await digestOf(work?.names ?? []),
    ...(work?.unclear ? { unclear: true } : {}),
    ...(work?.agent ? { call: await digestOf([work.names, work.agent.input]) } : {}),
  };
}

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

/**
 * The first number of a question that can't have its place as its number.
 * Versions before this rule give a question the answer with the number of its
 * place. They never count this far, so after a rollback they can't take the
 * answer to such a question for another one's.
 */
const FIRST_EXTRA_NUMBER = 1_000_000;
/** How long nothing may happen before the other branches have had their turn. */
const QUIET_MS = 200;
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
  /** Only the model reads the answer. Gets `told` when the answer is a sentence about another question. */
  forModel?: { told: boolean };
}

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
function comparable(value: unknown, around: object[] = []): unknown {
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
  if (typeof toJSON === 'function') return comparable(toJSON.call(value, ''), inside);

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
 * that decides by the answer must not take it for one.
 */
export async function askForTool<T>(ask: () => Promise<T>): Promise<{ answer: T; told: boolean }> {
  const work = works.getStore();
  if (!work?.agent) return { answer: await ask(), told: false };
  const forModel = { told: false };
  return { answer: await works.run({ ...work, forModel }, ask), told: forModel.told };
}

interface Identity {
  /** Everything that makes it this question. */
  digest: string;
  /** The same with the times of day left out of the text. A tool's argument that looks like one can be an ID. */
  shape: string;
  /** Another question may look the same, so no answer is known to be its own. */
  unclear?: boolean;
  /** The tool that asks, without what it was called with. */
  tool: string;
  /** The run of the agent whose model reads the answer. */
  call?: string;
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
}

export interface AskOptions {
  /** The steps and calls that the runtime counts as running. */
  running?: () => number;
  /** Runs before the pause: lets the steps beside it finish. */
  settle?: () => Promise<unknown>;
  /** Reads the saved answers, where they don't come with the run. */
  refresh?: (place: number) => Promise<void>;
  signal?: AbortSignal;
  /** When the invocation must end, in milliseconds since the epoch. */
  deadlineMs?: number;
}

/** The answer, or the number to ask it under. */
export type Outcome = { answered: true; answer: string | null } | { answered: false; number: number };

async function digestOf(value: unknown): Promise<string> {
  // Node 18 has no global Web Crypto. Everywhere else, edge runtimes included, it is there.
  const { subtle } = globalThis.crypto ?? (await import('node:crypto')).webcrypto;
  const bytes = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))));
  return Array.from(bytes.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
}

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
  private openCalls = 0;
  private changedAt = 0;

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
      const { d, s, w, p, b, t, c } = JSON.parse(String(value)) as Record<string, any>;
      if (typeof d !== 'string' || !Number.isSafeInteger(p)) return;
      this.asked.set(number, { digest: d, shape: s, tool: w, place: p, beside: b !== 0, ...(typeof t === 'string' ? { text: t, call: c } : {}) });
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
      const { digest: d, shape: s, tool: w, place: p, beside, text: t, call: c } = asked;
      entries[`q${number}`] = JSON.stringify({ d, s, w, p, b: beside ? 1 : 0, ...(t === undefined ? {} : { t, c }) });
      if (this.ownUsed.has(number)) entries[`u${number}`] = '1';
    }
    return entries;
  }

  /** Run the body of a step that may ask. {@link during} counts the step. */
  insideStep<T>(label: string, run: () => T): T {
    const outer = works.getStore();
    return works.run({
      names: [...(outer?.names ?? []), `step ${label}`], args: outer?.args ?? [], unclear: outer?.unclear,
      steps: [...(outer?.steps ?? []), this],
    }, run);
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
    this.changedAt = Date.now();
    for (const question of this.waiting) question.beside = true;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.openCalls -= 1;
      this.changedAt = Date.now();
    };
  }

  /** Find the answer to a question, or the number to ask it under. */
  async ask(question: Question, options: AskOptions = {}): Promise<Outcome> {
    const place = this.places++;
    const running = options.running ?? (() => 0);
    const work = works.getStore();
    const own = { beside: this.openBeside(work) > 0 || running() > 0 || this.waiting.size > 0 };
    for (const other of this.waiting) other.beside = true;
    this.waiting.add(own);
    this.changedAt = Date.now();
    try {
      // One after another, so that questions claim their answers in the order they were asked in.
      const turn = this.order.then(async () => {
        await options.refresh?.(place);
        const identity = await identify(question, work);
        return { identity, answer: this.claim(identity, place, own) };
      });
      this.order = turn.catch(() => {});
      const { identity, answer } = await turn;
      if (answer) return answer;

      own.beside ||= running() > 0;
      await options.settle?.();
      // Another branch may still have to ask for the answers left at this place.
      const toTell = () => (work?.forModel ? this.toTell(identity, place) : []);
      if (this.left(place).length > 1 || toTell().length > 0) await this.othersHadTheirTurn(own, () => running() + this.openBeside(work), options);

      const told = toTell().at(-1);
      if (told !== undefined) {
        // The model words its question anew when it is called again after the
        // pause. It is told what was asked, so it can't take the answer for
        // one to its new words, and the person isn't asked again.
        this.used.add(told);
        // Now it belongs to this run of the agent, and isn't told to the next one.
        if (this.asked.get(told)!.call === identity.call) this.ownUsed.add(told);
        work!.forModel!.told = true;
        const answer = this.answers.get(told)!;
        const reply = answer === null ? 'skipped it' : `answered ${JSON.stringify(answer)}`;
        return { answered: true, answer: `The user was asked ${JSON.stringify(this.asked.get(told)!.text)} and ${reply}.` };
      }
      // The pause saves which answers were used, so let the questions asked
      // meanwhile take theirs first.
      for (let order; order !== this.order;) await (order = this.order);

      const left = this.left(place);
      if (left.length > 1) return this.changing(question, identity, place, own, left);

      const number = this.newNumber(place);
      this.given.add(number);
      this.asked.set(number, { ...identity, place, beside: own.beside, ...(work?.forModel ? { text: question.text } : {}) });
      return { answered: false, number };
    } finally {
      this.waiting.delete(own);
      this.changedAt = Date.now();
    }
  }

  private claim(identity: Identity, place: number, own: { beside: boolean }): Outcome | undefined {
    let found: number | undefined;
    if (this.answers.has(place) && !this.asked.has(place) && !this.used.has(place)) {
      // Saved by a version that kept no question: it goes by its place, as there.
      found = place;
      this.asked.set(place, { ...identity, place, beside: own.beside });
    } else {
      const same = identity.unclear ? [] : [...this.answers.keys()].sort((a, b) => a - b)
        .filter(number => !this.used.has(number) && this.asked.get(number)?.digest === identity.digest);
      found = same.find(number => this.asked.get(number)!.place === place) ?? same[0];
    }
    if (found === undefined) return undefined;
    this.used.add(found);
    this.ownUsed.add(found);
    return { answered: true, answer: this.answers.get(found)! };
  }

  /** The answers given at a place that no question, in any attempt, was found for. */
  private left(place: number): number[] {
    return [...this.answers.keys()].sort((a, b) => a - b).filter(number =>
      !this.used.has(number) && !this.ownUsed.has(number) && this.asked.get(number)?.place === place);
  }

  /**
   * The answers an agent's tool got at a place under other words. One that was
   * used before counts only in the same run of the agent: the model may have
   * repeated its question after one pause, and word it anew after the next. In
   * another run of the agent it is the answer to an earlier question.
   */
  private toTell(identity: Identity, place: number): number[] {
    return [...this.answers.keys()].sort((a, b) => a - b).filter(number => {
      const asked = this.asked.get(number);
      return !this.used.has(number) && asked?.place === place && asked.text !== undefined && asked.tool === identity.tool
        && (!this.ownUsed.has(number) || asked.call === identity.call);
    });
  }

  /** The place was asked at least twice, and each time under another text. */
  private changing(question: Question, identity: Identity, place: number, own: { beside: boolean }, left: number[]): Outcome {
    const latest = left.at(-1)!;
    const alone = !own.beside && [...this.answers.keys()].every(number => this.asked.get(number)?.beside === false);
    // An approval is only ever for the words the person saw.
    if (alone && question.inputType !== 'approval' && !identity.unclear && this.asked.get(latest)!.shape === identity.shape) {
      this.used.add(latest);
      return { answered: true, answer: this.answers.get(latest)! };
    }
    throw new ActivationError(
      ActivationErrorCode.NonDeterministicReplay,
      `the question at place ${place} of this run isn't one of those already answered at place ${place} ` +
      `(pause_index ${left.join(' and ')}), so the run can't tell whose answers they are. ` + (identity.unclear
        ? 'It is asked by a tool whose arguments can\'t be compared. Call the tool with plain data, ' +
          'without functions or objects that hide what they hold.'
        : 'Give the question a text that doesn\'t change when the run resumes: compute a changing value in a step, ' +
          'so it stays the same after a pause.'),
    );
  }

  private newNumber(place: number): number {
    const free = !this.answers.has(place) && !this.given.has(place)
      && ![...this.answers.keys()].some(number => this.asked.get(number)?.place === place);
    return free ? place : Math.max(FIRST_EXTRA_NUMBER - 1, ...this.answers.keys(), ...this.given) + 1;
  }

  private async othersHadTheirTurn(own: { beside: boolean }, open: () => number, options: AskOptions): Promise<void> {
    const limit = Math.min(options.deadlineMs ?? Infinity, Date.now() + TURN_LIMIT_MS);
    while (true) {
      options.signal?.throwIfAborted();
      const busy = open() > 0;
      if (busy) own.beside = true;
      const now = Date.now();
      if (!busy && now - this.changedAt >= QUIET_MS) return;
      if (now >= limit) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}

async function identify(question: Question, work: Work | undefined): Promise<Identity> {
  const rest = [question.inputType ?? null, question.options ?? null, work?.names ?? []];
  const args = work?.args ?? [];
  return {
    digest: await digestOf([question.text, ...rest, args]),
    shape: await digestOf([withoutTimes(question.text), ...rest, args]),
    tool: await digestOf(work?.names ?? []),
    ...(work?.unclear ? { unclear: true } : {}),
    ...(work?.forModel ? { call: await digestOf([work.names, work.agent!.input]) } : {}),
  };
}

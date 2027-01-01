/**
 * Random workflows whose code and steps hold lists and objects of the state and
 * edit them in place. Recovery must never make that worse than it is without:
 *
 * - P1: without a retry, a pause or a lost worker, both end with the same state.
 * - P2: after a retry on the same worker, nothing is missing that the run
 *   without recovery keeps.
 * - P3: the same after a pause or a lost worker.
 * - P4: nothing is there twice that the run without recovery has once, unless
 *   one worker has it twice too, as after a step that was tried again.
 *
 * Every edit adds a text of its own, so a lost edit and one made twice show.
 * After a pause or a lost worker the state must also be the one that a single
 * worker has, unless the workflow has steps side by side or a known limit. The workflows
 * are random but fixed: a number gives the same one each time.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LM } from '../lm.js';
import { step } from '../step.js';
import { WorkflowRegistry } from '../workflow.js';
import { RecordedRun } from './recorded-run.js';

vi.mock('#native-loader', () => {
  const stream = async (_request: unknown, callback: (chunk: unknown) => void) => {
    callback({ chunkType: 'delta', content: 'text' });
    for (let turn = 0; turn < 3; turn += 1) await new Promise(resolve => { setImmediate(resolve); });
    callback({ chunkType: 'completed', response: { id: 'r', model: 'gpt-4o-mini', text: 'text', finishReason: 'stop' } });
  };
  const bindings = { LanguageModel: { openai: () => ({ stream }) } };
  return { getLoadedNativeBindings: () => null, tryLoadNativeBindings: () => bindings, loadNativeBindings: () => bindings };
});

/** Which list or object of a value: itself, one of its lists, a row, or a row's list. `row` picks one by what it is called. */
type Part = { part: 'root' | 'rows' | 'notes' } | { part: 'row' | 'tags'; row: string };
type Action =
  | { do: 'set'; key: string; text: string }
  | { do: 'set again'; key: string; text: string; copied: boolean }
  | { do: 'hold'; key: string; name: string; of: Part }
  | { do: 'edit'; name: string; how: 'add' | 'add first' | 'remove' | 'turn round' | 'replace'; text: string }
  | { do: 'wait'; turns: number }
  /** `leaves` is what work that the step left running does, after the step ended. */
  | { do: 'step'; name: string; actions: Action[]; leaves?: Action[] }
  | { do: 'set if missing'; key: string; text: string }
  | { do: 'sleep'; name: string }
  /** The workflow's own code adds it with a copy, unless it is there, as in a saved state. */
  | { do: 'add if missing'; key: string; text: string }
  | { do: 'stream'; actions: Action[]; waits: boolean }
  | { do: 'together'; branches: Action[][] }
  /** Steps side by side, whose results the code around them adds to one list. */
  | { do: 'gather'; key: string; steps: Array<{ name: string; turns: number; text: string }> }
  | { do: 'fail once' }
  | { do: 'lose worker' };

interface Scenario {
  fails?: boolean; loses?: boolean; pause?: 'question' | 'sleep';
  /** Steps side by side change the same keys. */
  shares?: boolean;
  /** Steps side by side also edit what code outside them got. */
  outside?: boolean;
  /** The workflow edits the same keys beside steps, after each one's result. The steps read and edit them, or also give them a copy. */
  beside?: 'edits' | 'copies';
  /** The workflow also pauses while such steps run, and replaces the value then. */
  pausesBeside?: boolean;
  /** Steps leave work running. */
  leaves?: boolean;
  /** The run also sleeps before its last steps, so a worker can be lost after it. */
  sleeps?: boolean;
  /** Where the first values come from, if not from the workflow's own code: a step, or that code only when there is none. */
  first?: 'step' | 'if missing';
  /** No value fits in a record. */
  large?: boolean;
}

const KEYS = ['a', 'b', 'c'];
/** The row that every value starts with. */
const FIRST = 'first';
const LARGE = 'x'.repeat(70_000);

function plan(seed: number, { fails, loses, shares, outside, beside, leaves, sleeps, pausesBeside, first: from }: Scenario): Action[] {
  let state = Math.imul(seed + 1, 2654435761) >>> 0;
  const pick = (count: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % count;
  };
  let count = 0;
  const text = () => `t${count++}`;
  const rows = [FIRST];
  const partOf = (): Part => {
    // The one limit: what is inside a value that such work changed isn't the held one any more.
    if (leaves) return { part: 'root' };
    const kind = pick(6);
    if (kind < 4) return { part: (['root', 'rows', 'notes', 'root'] as const)[kind]! };
    return { part: kind === 4 ? 'row' : 'tags', row: rows[pick(rows.length)]! };
  };
  /**
   * `keys` are the ones this code may use, and `around` what the code around it
   * holds that it may edit. `only adds` is for keys that other code changes at
   * the same time.
   */
  const actions = (keys: string[], depth: number, { onlyAdds = false, isAlone = true, around = [] as Array<{ name: string; key: string }> } = {}): Action[] => {
    const top = depth === 0;
    const names = around.filter(({ key }) => keys.includes(key));
    const made: Action[] = [];
    const hold = (key: string, of = partOf()) => {
      const name = `h${count++}`;
      names.push({ name, key });
      made.push({ do: 'hold', key, name, of });
      return name;
    };
    for (let left = (top ? 5 : 2) + pick(5); left > 0; left -= 1) {
      const kind = pick(22);
      const key = keys[pick(keys.length)]!;
      if (kind < 2 && !onlyAdds) made.push({ do: 'set', key, text: text() });
      else if (kind < 3) made.push({ do: 'set again', key, text: text(), copied: !onlyAdds && pick(2) === 0 });
      else if (kind < 6) hold(key);
      else if (kind < 12) {
        if (names.length === 0) hold(key);
        const how = onlyAdds ? 0 : pick(9);
        const added = text();
        if (how === 1) rows.push(added);
        made.push({
          do: 'edit', name: names[pick(names.length)]!.name, text: added,
          how: (['add', 'add first', 'remove', 'turn round', 'replace'] as const)[how < 5 ? how : 0]!,
        });
      } else if (kind < 13) made.push({ do: 'wait', turns: 1 + pick(5) });
      else if (depth >= 3) continue;
      else if (kind >= 20) {
        made.push({ do: 'gather', key, steps: Array.from({ length: 2 + pick(2) }, () => ({ name: `s${count++}`, turns: pick(5), text: text() })) });
      }
      else if (kind < 17) {
        const inside = actions(keys, depth + 1, { onlyAdds, isAlone, around: isAlone || outside ? [...names] : [] });
        if (fails && pick(3) === 0) inside.splice(pick(inside.length + 1), 0, { do: 'fail once' });
        const left = leaves && pick(3) === 0 ? actions(keys, 3, { onlyAdds, isAlone: false }).filter(({ do: kind }) => ['set', 'set again', 'hold', 'edit'].includes(kind)) : undefined;
        made.push({ do: 'step', name: `s${count++}`, actions: inside, ...(left ? { leaves: left } : {}) });
      } else if (beside && top && kind >= 18) {
        // Every branch is a step, and then the workflow's own edits of what it holds.
        // A list in it, when a step gives the key a copy: what the workflow writes to the old one is then lost on one worker too.
        const outer = Array.from({ length: 2 }, () => hold(key, beside === 'copies' ? { part: pick(2) === 0 ? 'rows' : 'notes' } : partOf()));
        const pauses: Action[][] = pausesBeside ? [[{ do: 'wait', turns: pick(6) }, { do: 'sleep', name: `s${count++}` }]] : [];
        made.push({
          do: 'together',
          branches: [...pauses, ...Array.from({ length: 2 + pick(2) }, () => {
            const branch: Action[] = [];
            const inStep = actions([key], 2, { onlyAdds: true, isAlone: false }).filter(each => ['hold', 'edit', 'set again', 'wait'].includes(each.do));
            if (beside === 'copies' && pick(3) === 0) inStep.push({ do: 'set again', key, text: text(), copied: true });
            if (pick(2) === 0) inStep.push({ do: 'wait', turns: 1 + pick(6) });
            if (fails && pick(4) === 0) inStep.splice(pick(inStep.length + 1), 0, { do: 'fail once' });
            branch.push({ do: 'step', name: `s${count++}`, actions: inStep });
            if (pausesBeside && pick(2) === 0) branch.push({ do: 'add if missing', key, text: text() });
            else branch.push({ do: 'edit', name: outer[pick(outer.length)]!, how: 'add', text: text() });
            return branch;
          })],
        });
      } else if (kind < 18) made.push({ do: 'stream', actions: actions(keys, 3, { onlyAdds, isAlone, around: isAlone || outside ? [...names] : [] }), waits: true });
      else if (shares || keys.length > 1) {
        const parts = shares ? [keys, keys] : [keys.slice(0, 1), keys.slice(1)];
        made.push({
          do: 'together',
          branches: parts.map(each => [{
            do: 'step', name: `s${count++}`,
            actions: actions(each, depth + 1, { onlyAdds: onlyAdds || shares === true, isAlone: false, around: outside ? [...names] : [] }),
          }]),
        });
      }
    }
    if (sleeps && top) made.splice(pick(made.length + 1), 0, { do: 'sleep', name: 'first nap' });
    if (loses && pick(top ? 2 : 6) === 0) made.splice(pick(made.length + 1), 0, { do: 'lose worker' });
    return made;
  };
  const first: Action[] = KEYS.map(key => ({ do: from === 'if missing' ? 'set if missing' : 'set', key, text: `${key}0` }));
  return [...(from === 'step' ? [{ do: 'step', name: 'setup', actions: first } as const] : first), ...actions(KEYS, 0)];
}

const value = (text: string, large = false): any => ({ rows: [{ name: FIRST, tags: [] }], notes: [text], results: [], ...(large ? { large: LARGE } : {}) });

function partIn(root: any, of: Part): any {
  if (!root || of.part === 'root') return root;
  if (of.part === 'rows' || of.part === 'notes') return root[of.part];
  const row = root.rows.find((each: any) => each.name === of.row);
  return of.part === 'row' ? row : row?.tags;
}

function edit(held: any, how: string, text: string): void {
  if (Array.isArray(held)) {
    const items = held.every(item => typeof item === 'object') && held.length > 0;
    const item = items ? { name: text, tags: [] } : text;
    if (how === 'add') held.push(item);
    else if (how === 'add first') held.unshift(item);
    else if (how === 'turn round') held.reverse();
    // The first row stays, so a list of rows never looks like a list of texts.
    else if (how === 'remove') { if (items && held.length > 1) held.splice(held.findIndex(each => each.name !== FIRST), 1); else if (!items) held.shift(); }
    else if (items) held[held.length - 1] = { name: held.at(-1).name, tags: [text] };
    else held.push(text);
  } else if (how === 'replace' && held.notes) held.notes = [text];
  else held[text] = text;
}

const pause = () => new Promise(resolve => { setImmediate(resolve); });

/** The state at the end, and before the pause if there is one. */
async function run(actions: Action[], { pause: kind, large }: Scenario, options: { recovers: boolean; writes: boolean; canLose: boolean; stepsRunAgain?: boolean }) {
  WorkflowRegistry.clear();
  const seen: any[] = [];
  /** Starts the work that a step left running. */
  const starts = new Map<string, () => void>();
  let finished: string[] = [];
  const recorded = new RecordedRun(async (run, ctx) => {
    // A step fails again on the next worker, as it would have without a lost one.
    const failed = new Set<Action>();
    const perform = async (list: Action[], each: any, around = new Map<string, any>()): Promise<void> => {
      const held = new Map(around);
      const running: Promise<unknown>[] = [];
      for (const action of list) {
        if (action.do === 'set') await each.set(action.key, value(action.text, large));
        else if (action.do === 'set if missing') { if (!await each.get(action.key)) await each.set(action.key, value(action.text, large)); }
        else if (action.do === 'sleep') { if (kind) await (kind === 'sleep' ? ctx.sleep(60_000, action.name) : ctx.waitForUser('ok?')); }
        else if (action.do === 'add if missing') {
          const now = await each.get(action.key);
          if (now && !(action.text in now)) await each.set(action.key, { ...now, [action.text]: action.text });
        }
        else if (action.do === 'set again') {
          const now = await each.get(action.key);
          if (!now) continue;
          if (!action.copied) now[action.text] = action.text;
          await each.set(action.key, action.copied ? { ...now, [action.text]: action.text } : now);
        } else if (action.do === 'hold') held.set(action.name, partIn(await each.get(action.key), action.of));
        else if (action.do === 'edit') { if (held.get(action.name)) edit(held.get(action.name), action.how, action.text); }
        else if (action.do === 'wait') for (let turn = 0; turn < action.turns; turn += 1) await pause();
        else if (action.do === 'step' && options.stepsRunAgain) {
          for (let again = true; again;) {
            again = false;
            await perform(action.actions, each, held).catch(() => { again = true; });
          }
        } else if (action.do === 'step') {
          let end = () => {};
          let left: Promise<void> | undefined;
          await each.step(step(action.name, async inside => {
            await perform(action.actions, inside, held);
            const ended = new Promise<void>(resolve => { end = resolve; });
            starts.set(action.name, end);
            if (action.leaves) left = ended.then(() => perform(action.leaves!, inside));
            return null;
          }, { retries: { maxAttempts: 5, initialIntervalMs: 0 } }));
          end();
          await left;
        } else if (action.do === 'stream') {
          await LM.openai().stream({ model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'x' }] }, chunk => {
            if (chunk.chunkType === 'delta') running.push(perform(action.actions, each, held));
          });
          await Promise.all(running);
        } else if (action.do === 'together') await Promise.all(action.branches.map(branch => perform(branch, each, held)));
        else if (action.do === 'gather') {
          const now = await each.get(action.key);
          await Promise.all(action.steps.map(async ({ name, turns, text }) => {
            const result = await each.step(name, async () => { await perform([{ do: 'wait', turns }], each); return text; });
            now?.results.push(result);
          }));
        }
        else if (action.do === 'lose worker') {
          const lost = run.loseWorker();
          if (lost) finished = run.settled.map(({ name }) => name).sort();
          await lost;
        }
        else if (!failed.has(action)) { failed.add(action); throw new Error('again'); }
      }
    };
    await perform(actions, ctx);
    const read = async () => structuredClone(Object.fromEntries(await Promise.all(KEYS.map(async key => [key, await ctx.get(key)]))));
    seen.push(await read());
    if (kind === 'question') await ctx.waitForUser('ok?');
    else if (kind === 'sleep') await ctx.sleep(60_000, 'nap');
    return null;
  }, { recovers: options.recovers, writes: options.writes });
  // The runtime's answers come in another order than the steps ended.
  recorded.beforeAnswer = async name => {
    for (let turn = createHash('sha256').update(`${name} ${recorded.pauses.length}`).digest()[0]! % 4; turn > 0; turn -= 1) await pause();
  };
  // Some of that work runs while its step is still being recorded.
  recorded.beforeReceipt = async name => {
    if (!starts.has(name) || createHash('sha256').update(name).digest()[1]! % 2 === 0) return;
    starts.get(name)!();
    for (let turn = 0; turn < 8; turn += 1) await pause();
  };
  await recorded.output(options.canLose ? 1 : 0);
  // Side by side, the results can come in another order.
  for (const state of seen) for (const each of Object.values<any>(state)) each?.results.sort();
  return { first: seen[0], last: seen.at(-1), finished };
}

/** How often each text is in the state. */
function texts(state: unknown): Map<string, number> {
  const found = new Map<string, number>();
  const visit = (item: any) => {
    if (typeof item === 'string') found.set(item, (found.get(item) ?? 0) + 1);
    else if (item && typeof item === 'object') Object.values(item).forEach(visit);
  };
  visit(state);
  found.delete(FIRST);
  found.delete(LARGE);
  return found;
}

type Property = 'P1' | 'P2' | 'P3' | 'P4' | 'same as one worker';

async function broken(actions: Action[], scenario: Scenario, writes: boolean): Promise<Property | undefined> {
  const moves = Boolean(scenario.loses || scenario.pause);
  const on = await run(actions, scenario, { recovers: true, writes, canLose: true });
  const off = await run(actions, scenario, { recovers: false, writes, canLose: true });
  // Side by side, another step can have finished before the worker was lost. Then the two can't be compared.
  if (!isDeepStrictEqual(on.finished, off.finished)) return undefined;
  const [here, without] = [texts(on.last), texts(off.last)];
  if (!moves && !scenario.fails) {
    // Steps side by side can take their turns in another order.
    return isDeepStrictEqual(...(scenario.shares ? [here, without] : [on.last, off.last]) as [unknown, unknown]) ? undefined : 'P1';
  }
  // Without recovery a text can also stay that a step had removed. So this is
  // what one worker has when nothing takes the run from it, or where only tries
  // fail, what it has when they run their inner steps again.
  const whole = (await run(actions, { large: scenario.large }, { recovers: true, writes, canLose: false, stepsRunAgain: !moves })).last;
  const kept = texts(whole);
  const before = texts(off.first);
  for (const [text, count] of without) {
    // One that it didn't have before the pause is back because it lost what a step had removed.
    if (!here.has(text) && kept.has(text) && (!moves || before.has(text))) return moves ? 'P3' : 'P2';
    // The workflow's own edits after work that a step left running can count twice.
    if (scenario.leaves && !scenario.first) continue;
    if (count === 1 && here.get(text)! > 1 && !(kept.get(text)! > 1)) return 'P4';
  }
  // Steps side by side leave their edits in place to the saved state.
  const isParallel = (list: Action[]): boolean => list.some(each => each.do === 'together' || each.do === 'gather' || ('actions' in each && isParallel(each.actions)));
  const hasLimits = isParallel(actions) || scenario.beside || scenario.outside || scenario.large || scenario.leaves || scenario.first;
  if (moves && !hasLimits && !isDeepStrictEqual(on.last, whole)) return 'same as one worker';
  return undefined;
}

beforeEach(() => { for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

/** How many workflows to try, and from which one. A larger number tries more of the same series. */
const COUNT = Number(process.env.STATE_WORKFLOWS ?? 10);
const FROM = Number(process.env.STATE_WORKFLOWS_FROM ?? 0);

describe.each([false, true])('step writes: %s', writes => {
  it.each<[string, Scenario]>([
    ['on one worker', {}],
    ['on one worker, side by side on the same keys', { shares: true }],
    ['when steps are tried again', { fails: true }],
    ['when steps are tried again, side by side on the same keys', { fails: true, shares: true }],
    ['after a question', { pause: 'question', fails: true }],
    ['after a sleep', { pause: 'sleep', fails: true }],
    ['after a sleep, when a step made the first values', { pause: 'sleep', fails: true, first: 'step' }],
    ['after a sleep, with values too large to record', { pause: 'sleep', large: true }],
    ['after a sleep, with such values that a step made first', { pause: 'sleep', large: true, first: 'step' }],
    ['after a question, side by side on what code outside holds', { pause: 'question', fails: true, outside: true }],
    ['after a question, side by side on the same keys', { pause: 'question', fails: true, shares: true }],
    ['after a sleep, side by side on the same keys', { pause: 'sleep', fails: true, shares: true }],
    ['after a lost worker, side by side on the same keys', { loses: true, fails: true, shares: true }],
    ['when the workflow edits the same keys beside steps', { fails: true, beside: 'edits' }],
    ['after a question, when the workflow edits the same keys beside steps', { pause: 'question', beside: 'edits' }],
    ['after a sleep, when the workflow edits the same keys beside steps', { pause: 'sleep', beside: 'edits' }],
    ['after a sleep, when the workflow edits the same keys beside steps that are tried again', { pause: 'sleep', fails: true, beside: 'edits', first: 'step' }],
    ['after a lost worker, when the workflow edits the same keys beside steps', { loses: true, fails: true, beside: 'edits' }],
    ['after a question, when the workflow edits the same keys beside steps that set copies', { pause: 'question', beside: 'copies' }],
    ['after a sleep, when the workflow edits the same keys beside steps that set copies', { pause: 'sleep', beside: 'copies' }],
    ['after a lost worker, when the workflow edits the same keys beside steps that set copies', { loses: true, beside: 'copies' }],
    ['after a question beside steps, when the workflow changes the same keys', { pause: 'question', beside: 'edits', pausesBeside: true }],
    ['after a sleep beside steps, when the workflow changes the same keys', { pause: 'sleep', beside: 'edits', pausesBeside: true }],
    ['after a sleep beside steps, when the workflow changes the same keys and a step made the first values', { pause: 'sleep', beside: 'copies', pausesBeside: true, first: 'step' }],
    ['after a sleep, side by side on what code outside holds', { pause: 'sleep', fails: true, outside: true }],
    ['after a sleep, side by side on what code outside holds, when a step made the first values', { pause: 'sleep', fails: true, outside: true, first: 'step' }],
    ['after a sleep, when the workflow sets the first values only when there are none', { pause: 'sleep', fails: true, first: 'if missing' }],
    ['after a sleep, with work that a step left running', { pause: 'sleep', fails: true, leaves: true }],
    ['after a sleep, with such work, when a step made the first values', { pause: 'sleep', fails: true, leaves: true, first: 'step' }],
    ['after a sleep and a lost worker', { pause: 'sleep', sleeps: true, loses: true, fails: true }],
    ['after a sleep and a lost worker, side by side on what code outside holds', { pause: 'sleep', sleeps: true, loses: true, fails: true, outside: true, first: 'step' }],
    ['after a lost worker', { loses: true, fails: true }],
    ['after a lost worker and a sleep', { loses: true, fails: true, pause: 'sleep' }],
  ])('loses and repeats nothing %s', async (_name, scenario) => {
    const found: unknown[] = [];
    for (let seed = FROM; seed < FROM + COUNT; seed += 1) {
      // Side by side, a run can take its turns in another order than the one it is compared with. So it has to fail each time.
      let property: Property | undefined;
      for (let tries = 0; tries < 3; tries += 1) if (!(property = await broken(plan(seed, scenario), scenario, writes))) break;
      if (property) found.push({ seed, property });
    }
    expect(found).toEqual([]);
  }, 60_000 + COUNT * 400);
});

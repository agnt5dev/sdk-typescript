/**
 * Whatever steps do one after another, inside each other and over their tries,
 * the worker that ran them and one that only has their records must hold the
 * same state. After steps side by side, the next worker has all that they did or
 * nothing, and all of it when a pause saved the state. The workflows are random
 * but fixed: a number gives the same one each time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { step } from '../step.js';
import { WorkflowRegistry } from '../workflow.js';
import { RecordedRun } from './recorded-run.js';

type Action =
  | { do: 'set'; key: string; value: string }
  | { do: 'delete'; key: string }
  | { do: 'wait'; turns: number }
  | { do: 'step'; step: Planned }
  | { do: 'fail once' }
  | { do: 'lose worker' };
interface Planned { name: string; actions: Action[] }

const KEYS = ['a', 'b'];

function plan(seed: number, loses: boolean): Planned[] {
  let state = seed + 1;
  const pick = (count: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 12) % count;
  };
  let steps = 0;
  let values = 0;
  const planned = (depth: number): Planned => {
    const name = `s${steps++}`;
    const actions: Action[] = [];
    for (let count = 2 + pick(4); count > 0; count -= 1) {
      const kind = pick(10);
      const key = KEYS[pick(KEYS.length)]!;
      if (kind < 4) actions.push({ do: 'set', key, value: `${name}-${values++}` });
      else if (kind < 5) actions.push({ do: 'delete', key });
      else if (kind < 7) actions.push({ do: 'wait', turns: 1 + pick(8) });
      else if (depth < 2) actions.push({ do: 'step', step: planned(depth + 1) });
    }
    if (pick(3) === 0) actions.splice(pick(actions.length + 1), 0, { do: 'fail once' });
    if (loses && pick(3) === 0) actions.splice(pick(actions.length + 1), 0, { do: 'lose worker' });
    return { name, actions };
  };
  return Array.from({ length: 2 + pick(2) }, () => planned(0));
}

/** What the keys hold when the steps run one after another: every last try makes all its changes. */
function inOrder(steps: Planned[]): Record<string, string> {
  const state = Object.fromEntries(KEYS.map(key => [key, 'nothing']));
  const run = ({ actions }: Planned): void => {
    for (const action of actions) {
      if (action.do === 'set') state[action.key] = action.value;
      else if (action.do === 'delete') state[action.key] = 'nothing';
      else if (action.do === 'step') run(action.step);
    }
  };
  steps.forEach(run);
  return state;
}

async function compare(
  seed: number, { loses, writes, together, saves }: { loses: boolean; writes: boolean; together: boolean; saves: boolean },
): Promise<{ here: unknown; next: unknown; expected?: unknown }> {
  WorkflowRegistry.clear();
  const failed = new Set<string>();
  const seen: unknown[] = [];
  const top = plan(seed, loses);
  const run = new RecordedRun(async (run, ctx) => {
    const execute = ({ name, actions }: Planned, inside: any): Promise<unknown> => inside.step(step(name, async each => {
      for (const action of actions) {
        if (action.do === 'set') await each.set(action.key, action.value);
        else if (action.do === 'delete') await each.delete(action.key);
        else if (action.do === 'step') await execute(action.step, each);
        else if (action.do === 'lose worker') await run.loseWorker();
        else if (action.do === 'wait') for (let turn = 0; turn < action.turns; turn += 1) await new Promise(resolve => { setImmediate(resolve); });
        else if (!failed.has(name)) { failed.add(name); throw new Error('again'); }
      }
      return null;
    }, { retries: { maxAttempts: 2, initialIntervalMs: 0 } }));
    if (together) await Promise.all(top.map(each => execute(each, ctx)));
    else for (const each of top) await execute(each, ctx);
    seen.push(Object.fromEntries(await Promise.all(KEYS.map(async key => [key, await ctx.get(key, 'nothing')]))));
    if (saves) await ctx.sleep(60_000, 'nap');
    else await ctx.waitForUser('ok?');
    return null;
  }, { writes });
  await run.output(loses ? 1 : 0);
  return { here: seen.at(-2), next: seen.at(-1), ...(together ? {} : { expected: inOrder(top) }) };
}

beforeEach(() => { for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

/** How many workflows to try. A larger number tries more of the same series. */
const COUNT = Number(process.env.STATE_WORKFLOWS ?? 60);

describe.each([false, true])('step writes: %s', writes => {
  const differences = async (options: { loses: boolean; together: boolean; saves?: boolean }, allowsNone = false) => {
    const different: unknown[] = [];
    for (let seed = 0; seed < COUNT; seed += 1) {
      const { here, next, expected = here } = await compare(seed, { saves: false, writes, ...options });
      const [inNext, ...others] = [next, here, expected].map(each => JSON.stringify(each));
      const hasNone = allowsNone && inNext === JSON.stringify(inOrder([]));
      if (others[0] !== others[1] || (inNext !== others[0] && !hasNone)) different.push({ seed, here, next, expected });
    }
    return different;
  };

  describe.each([['is never lost', false], ['is lost once', true]])('when the worker %s', (_worker, loses) => {
    it.each([['a question', false], ['a sleep', true]])('the next one holds the same state after steps one after another and %s', async (_pause, saves) => {
      expect(await differences({ loses, together: false, saves })).toEqual([]);
    }, 60_000 + COUNT * 200);

    it('the next one holds the same state after steps side by side and a sleep', async () => {
      expect(await differences({ loses, together: true, saves: true })).toEqual([]);
    }, 60_000 + COUNT * 200);

    it('the next one holds the same state or none after steps side by side and a question', async () => {
      expect(await differences({ loses, together: true }, true)).toEqual([]);
    }, 60_000 + COUNT * 200);
  });
});

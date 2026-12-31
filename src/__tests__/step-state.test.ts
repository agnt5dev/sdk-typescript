/**
 * The rules for bringing back what finished steps did to a workflow's state,
 * on the state alone. `state-after-lost-worker.test.ts` covers whole runs.
 *
 * `fixtures/step_state_v1.json` is the same file as the Python SDK's
 * `tests/fixtures/step_state_v1.json`. Both SDKs must pass the same cases, so
 * change both copies together. `held-objects.test.ts` runs its `edits` and `runs`.
 */
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StateLoadError } from '../errors.js';
import { StepStateRecovery } from '../step-state.js';
import type { StateThrough, StepStateRun } from '../step-state.js';

afterEach(() => vi.restoreAllMocks());

interface SharedCase {
  name: string;
  saved?: { state: Record<string, unknown>; through?: StateThrough };
  running?: Array<{ step: 'beside' | 'other' | 'around'; when?: 'asking' } & ({ key: string; value: unknown } | { clear: true })>;
  other_finished?: boolean;
  records: unknown[];
  steps?: string[];
  next_worker?: boolean;
  values: Record<string, unknown>;
  absent: string[];
  unreadable: string[];
  through?: StateThrough;
}

interface SharedScript {
  name: string;
  acts: Array<{ do: string; step: string; inside?: string; key: string; value: unknown }>;
  values: Record<string, unknown>;
}

const { cases, scripts } = JSON.parse(
  readFileSync(new URL('./fixtures/step_state_v1.json', import.meta.url), 'utf8'),
) as { cases: SharedCase[]; scripts: SharedScript[] };

function started(saved?: SharedCase['saved']) {
  const state = new Map<string, unknown>(Object.entries(saved?.state ?? {}));
  const recovery = new StepStateRecovery(state, async change => change(), () => {});
  if (saved) recovery.load(JSON.stringify(saved.state), saved.through && JSON.stringify(saved.through));
  const get = (key: string) => {
    recovery.checkReadable(key);
    recovery.noteRead(key);
    return state.get(key);
  };
  return { state, recovery, get, set: (key: string, value: unknown) => recovery.set(key, value, recovery.currentScope()) };
}

const encoded = (record: unknown) => new TextEncoder().encode(JSON.stringify(record));
const decoded = (record: Uint8Array | undefined) => record && JSON.parse(new TextDecoder().decode(record));
const setTo = (key: string, at: number, value: unknown) => encoded({ cleared_at: null, changes: [{ key, at, value }] });
const inEveryOrder = <T>(items: T[]): T[][] => items.length < 2 ? [items]
  : items.flatMap((item, index) => inEveryOrder(items.filter((_, other) => other !== index)).map(rest => [item, ...rest]));
/** What a worker that only has the records brings back from them. */
async function nextWorker(records: Array<Uint8Array | undefined>, saved?: SharedCase['saved']) {
  const next = started(saved);
  for (const [index, record] of records.entries()) {
    const step = next.recovery.start(`step-${index}`);
    step.asking();
    await step.apply(record);
    step.end();
  }
  return next;
}
const FAR_AHEAD = Date.now() * 1000 + 60_000_000;

describe('the cases shared with the Python SDK', () => {
  const check = ({ state, recovery, get }: ReturnType<typeof started>, shared: SharedCase) => {
    for (const [key, value] of Object.entries(shared.values)) expect(get(key)).toEqual(value);
    for (const key of shared.absent) {
      expect(get(key)).toBeUndefined();
      expect(state.has(key)).toBe(false);
    }
    for (const key of shared.unreadable) expect(() => get(key)).toThrow(StateLoadError);
    if (shared.through) expect(recovery.through()).toEqual(shared.through);
  };

  it.each(cases.map(each => [each.name, each] as const))('%s', async (_name, shared) => {
    const worker = started(shared.saved);
    const { recovery } = worker;
    const scopes = new Map<string, ReturnType<typeof recovery.currentScope>>();
    /** Make the running steps' changes in the order they are listed. */
    const change = (when?: 'asking') => {
      for (const each of shared.running ?? []) {
        if (each.when !== when) continue;
        const scope = scopes.get(each.step);
        if ('clear' in each) recovery.clear(scope);
        else recovery.set(each.key, each.value, scope);
      }
    };
    const run = (name: 'beside' | 'other') => {
      const step = recovery.start(name);
      let finish = () => {};
      const finished = new Promise<void>(resolve => { finish = resolve; });
      const ran = step.execute(async () => {
        scopes.set(name, recovery.currentScope());
        await finished;
      });
      return { step, end: async () => { finish(); await ran; step.end(); } };
    };
    const beside = run('beside');
    const other = run('other');
    // Only this one has the finished steps in it.
    await recovery.start('around').execute(async () => {
      scopes.set('around', recovery.currentScope());
      change();
      for (const [index, record] of shared.records.entries()) {
        const step = recovery.start(shared.steps?.[index] ?? `step-${index}`);
        step.asking();
        if (index === 0) {
          change('asking');
          if (shared.other_finished) await other.end();
        }
        await step.apply(encoded(record));
        step.end();
      }
      check(worker, shared);
    });
    await beside.end();
    if (!shared.other_finished) await other.end();
    if (!shared.next_worker) return;

    const own = [beside.step.changes, other.step.changes].filter(record => record !== undefined);
    expect(own).toHaveLength(new Set(shared.running?.map(each => each.step)).size);
    for (const records of inEveryOrder([...shared.records.map(encoded), ...own])) {
      check(await nextWorker(records, shared.saved), shared);
    }
  });
});

describe('the scripts shared with the Python SDK', () => {
  it.each(scripts.map(each => [each.name, each] as const))('%s', async (_name, { acts, values }) => {
    // One clock for every worker, which moves with each look at it.
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now += 1);
    type Running = { step: StepStateRun; scope?: ReturnType<StepStateRecovery['currentScope']>; endTry: () => Promise<void> };
    const running = new Map<string, Running>();
    const records = new Map<string, Uint8Array | undefined>();
    const top = new Set<string>();
    let worker = started();
    const begin = (name: string, inside?: string): StepStateRun => {
      if (!inside) {
        top.add(name);
        return worker.recovery.start(name);
      }
      let step: StepStateRun | undefined;
      running.get(inside)!.step.within(() => { step = worker.recovery.start(name); });
      return step!;
    };
    const tryStep = (name: string, step: StepStateRun) => {
      let finish = () => {};
      const finished = new Promise<void>(resolve => { finish = resolve; });
      const each: Running = { step, endTry: async () => { finish(); await ran; } };
      running.set(name, each);
      const ran = step.execute(async () => {
        each.scope = worker.recovery.currentScope();
        await finished;
      });
    };
    for (const act of acts) {
      const { step: name, inside } = act;
      if (act.do === 'start') tryStep(name, begin(name, inside));
      else if (act.do === 'set') worker.recovery.set(act.key, act.value, running.get(name)!.scope);
      else if (act.do === 'clear') worker.recovery.clear(running.get(name)!.scope);
      else if (act.do === 'try_again') {
        await running.get(name)!.endTry();
        tryStep(name, running.get(name)!.step);
      } else if (act.do === 'finish') {
        const { step, endTry } = running.get(name)!;
        await endTry();
        records.set(name, step.changes);
        step.end();
        running.delete(name);
      } else if (act.do === 'reach') {
        const step = begin(name, inside);
        step.asking();
        await step.apply(records.get(name));
        step.end();
      } else if (act.do === 'lose_worker') {
        worker = started();
        running.clear();
      } else throw new Error(`unknown act ${act.do}`);
    }
    expect(running.size).toBe(0);
    expect(Object.fromEntries(worker.state)).toEqual(values);
    for (const order of inEveryOrder([...top].map(name => records.get(name)))) {
      expect(Object.fromEntries((await nextWorker(order)).state)).toEqual(values);
    }
  });
});

describe('a step that runs again beside or around a finished one', () => {
  it('keeps the value it set before the worker asked about the other, if that is the later one', async () => {
    const { get, set, recovery } = started();
    const running = recovery.start('running');
    await running.execute(async () => {
      set('k', 'running');
    });
    const done = recovery.start('done');
    done.asking();
    await done.apply(setTo('k', 10, 'done'));
    expect(get('k')).toBe('running');
  });

  it('keeps it while that step still runs', async () => {
    const { get, set, recovery } = started();
    const done = recovery.start('done');
    let finish = () => {};
    const running = recovery.start('running');
    const ran = running.execute(async () => {
      set('k', 'running');
      await new Promise<void>(resolve => { finish = resolve; });
    });
    await Promise.resolve();
    done.asking();
    await done.apply(setTo('k', 10, 'done'));
    expect(get('k')).toBe('running');
    finish();
    await ran;
    expect(decoded(running.changes).changes).toMatchObject([{ key: 'k', value: 'running' }]);
  });

  it('gives an inner change that replaces a newer one of the outer step a newer `at` in the outer record', async () => {
    const { get, set, recovery } = started();
    const before = Date.now() * 1000;
    const outer = recovery.start('outer');
    await outer.execute(async () => {
      set('k', 'outer');
      const inner = recovery.start('inner');
      inner.asking();
      await inner.apply(setTo('k', 10, 'inner'));
      inner.end();
      expect(get('k')).toBe('inner');
    });
    expect(decoded(outer.changes)).toMatchObject({ changes: [{ key: 'k', value: 'inner' }] });
    expect(decoded(outer.changes).changes[0].at).toBeGreaterThanOrEqual(before);
  });

  it('lets the second of two finished inner steps win, though the first now has a later `at`', async () => {
    const { get, set, recovery } = started();
    const outer = recovery.start('outer');
    await outer.execute(async () => {
      set('k', 'outer');
      await recovery.start('first').apply(setTo('k', 10, 'first'));
      await recovery.start('second').apply(setTo('k', 20, 'second'));
    });
    expect(get('k')).toBe('second');
    expect((await nextWorker([setTo('k', 30, 'beside'), outer.changes])).state.get('k')).toBe('second');
  });

  it('compares such a change by its new `at` with a step beside the outer one', async () => {
    const { get, set, recovery } = started();
    const outer = recovery.start('outer');
    await outer.execute(async () => {
      set('k', 'outer');
      await recovery.start('inner').apply(setTo('k', 10, 'inner'));
    });
    // The worker reaches it only now, though it finished between the two.
    const beside = setTo('k', 20, 'beside');
    await recovery.start('beside').apply(beside);
    expect(get('k')).toBe('inner');
    for (const records of inEveryOrder([outer.changes, beside])) {
      expect((await nextWorker(records)).state.get('k')).toBe('inner');
    }
  });

  it("moves only the keys the outer step had set when the finished inner one cleared the state", async () => {
    const { state, set, recovery } = started();
    const outer = recovery.start('outer');
    const [early, late] = [setTo('k', 15, 'early'), setTo('other', 20, 'late')];
    await recovery.start('early').apply(early);
    await recovery.start('late').apply(late);
    await outer.execute(async () => {
      set('k', 'outer');
      await recovery.start('inner').apply(encoded({ cleared_at: 10, changes: [] }));
    });
    expect(Object.fromEntries(state)).toEqual({ other: 'late' });
    for (const records of inEveryOrder([outer.changes, early, late])) {
      expect(Object.fromEntries((await nextWorker(records)).state)).toEqual({ other: 'late' });
    }
  });

  it('gives a value that stays a later `at` than the recorded one, when the other clock was ahead', async () => {
    const { get, set, recovery } = started();
    const done = recovery.start('done');
    done.asking();
    const running = recovery.start('running');
    await running.execute(async () => {
      set('k', 'running');
      await done.apply(setTo('k', FAR_AHEAD, 'done'));
    });
    expect(get('k')).toBe('running');
    expect(decoded(running.changes).changes[0].at).toBeGreaterThan(FAR_AHEAD);
  });

  it('moves what the step changed after that too, in the same order', async () => {
    const { set, recovery } = started();
    const running = recovery.start('running');
    const done = recovery.start('done');
    await running.execute(async () => {
      set('before', 1);
      done.asking();
      recovery.clear(recovery.currentScope());
      set('first', 1);
      set('second', 2);
      await done.apply(setTo('k', FAR_AHEAD, 'done'));
    });
    const { cleared_at: clearedAt, changes } = decoded(running.changes);
    expect(changes.map((change: { key: string }) => change.key)).toEqual(['first', 'second']);
    expect(clearedAt).toBeGreaterThan(FAR_AHEAD);
    expect(changes[0].at).toBeGreaterThan(clearedAt);
    expect(changes[1].at).toBeGreaterThan(changes[0].at);
  });

  it('moves what a finished inner step set after a clear, because the outer step records it too', async () => {
    const { state, set, recovery } = started();
    const outer = recovery.start('outer');
    const done = recovery.start('done');
    await outer.execute(async () => {
      done.asking();
      recovery.clear(recovery.currentScope());
      const inner = recovery.start('inner');
      await inner.execute(async () => set('a', 'inner'));
      inner.end();
      await done.apply(setTo('k', FAR_AHEAD, 'done'));
    });
    expect(Object.fromEntries(state)).toEqual({ a: 'inner' });
    const { cleared_at: clearedAt, changes } = decoded(outer.changes);
    expect(changes).toMatchObject([{ key: 'a', value: 'inner' }]);
    expect(changes[0].at).toBeGreaterThan(clearedAt);
    for (const records of inEveryOrder([outer.changes, setTo('k', FAR_AHEAD, 'done')])) {
      expect(Object.fromEntries((await nextWorker(records)).state)).toEqual({ a: 'inner' });
    }
  });

  it('goes by the later `at` once that step has finished, because its record is written', async () => {
    const { get, set, recovery } = started();
    const done = recovery.start('done');
    done.asking();
    const running = recovery.start('running');
    await running.execute(async () => set('k', 'running'));
    await done.apply(setTo('k', FAR_AHEAD, 'done'));
    expect(get('k')).toBe('done');
  });
});

describe('a clear by a finished step inside another one', () => {
  it("leaves an earlier change out of the outer step's record as well", async () => {
    const { state, recovery } = started();
    const outer = recovery.start('outer');
    await outer.execute(async () => {
      const clears = recovery.start('clears');
      const earlier = recovery.start('earlier');
      await clears.apply(encoded({ cleared_at: 20, changes: [] }));
      await earlier.apply(setTo('k', 10, 'earlier'));
    });
    expect(state.has('k')).toBe(false);
    expect(decoded(outer.changes)).toEqual({ cleared_at: 20, changes: [] });
  });
});

describe('a step that ran here before the runtime said it was recorded', () => {
  it('takes the recorded change instead of its own', async () => {
    const { get, set, recovery } = started();
    const step = recovery.start('step');
    await step.execute(async () => set('k', 'mine'));
    await step.apply(setTo('k', 10, 'recorded'));
    expect(get('k')).toBe('recorded');
  });

  it.each([1, 2_000])('keeps its own values that were too large to record (%i keys)', async count => {
    const { get, set, recovery } = started();
    const text = 'x'.repeat(70_000 / count);
    const name = (index: number) => `${index}-${'k'.repeat(60)}`;
    const step = recovery.start('step');
    await step.execute(async () => { for (let index = 0; index < count; index += 1) set(name(index), text); });
    await step.apply(step.changes);
    expect(get(name(0))).toBe(text);
    expect(recovery.through().too_large).toHaveLength(1);
    expect(recovery.through()).not.toHaveProperty('lost');
    expect(recovery.through()).not.toHaveProperty('all_lost');
  });
});

describe('a record that lost every key, reached again on the worker that wrote it', () => {
  it("doesn't hide what another step set earlier", async () => {
    const { get, set, recovery } = started();
    const step = recovery.start('step');
    await step.execute(async () => { for (let index = 0; index < 2_000; index += 1) set(`${index}-${'k'.repeat(60)}`, 1); });
    expect(decoded(step.changes)).toHaveProperty('all_too_large_at');
    await step.apply(step.changes);
    await recovery.start('earlier').apply(setTo('other', 10, 'earlier'));
    expect(get('other')).toBe('earlier');
    expect(get(`0-${'k'.repeat(60)}`)).toBe(1);
  });
});

describe('a saved state', () => {
  it('gives a too large value as it was saved, though the workflow edited it since', async () => {
    const list = ['saved'];
    const { state, recovery, get } = started({ state: { list }, through: { at: 10, too_large: [10] } });
    list.push('edited by code that runs again');
    expect(state.get('list')).toHaveLength(2);
    const step = recovery.start('step');
    step.asking();
    await step.apply(encoded({ cleared_at: null, changes: [{ key: 'list', at: 10, too_large: true }] }));
    expect(get('list')).toEqual(['saved']);
  });

  it("doesn't say that it includes a value the outer step only knows was lost", async () => {
    const { recovery } = started();
    const outer = recovery.start('outer');
    await outer.execute(async () => {
      const inner = recovery.start('inner');
      inner.asking();
      await inner.apply(encoded({ cleared_at: null, changes: [{ key: 'doc', at: 10, too_large: true }] }));
    });
    expect(recovery.through()).toEqual({ at: 10, lost: ['doc'] });
  });
});

describe('a value read more than once', () => {
  it.each([
    ['read again', (get: (key: string) => unknown) => { get('list'); }],
    ['set again', (get: (key: string) => unknown, set: (key: string, value: unknown) => void) => { set('list', get('list')); }],
    ['read by an inner step', undefined],
  ])('records an edit in place from before it was %s', async (_name, between) => {
    const { state, get, set, recovery } = started({ state: { list: ['saved'] }, through: {} });
    const outer = recovery.start('outer');
    await outer.execute(async () => {
      const list = get('list') as string[];
      list.push('first');
      if (between) between(get, set);
      else await recovery.start('inner').execute(async () => { get('list'); });
      list.push('second');
    });
    expect(state.get('list')).toEqual(['saved', 'first', 'second']);
    expect(decoded(outer.changes).changes).toMatchObject([{ key: 'list', value: ['saved', 'first', 'second'] }]);
  });

  it("doesn't record an edit of a list the key no longer holds", async () => {
    const { get, set, recovery } = started({ state: { list: ['saved'] }, through: {} });
    const step = recovery.start('step');
    await step.execute(async () => {
      const old = get('list') as string[];
      set('list', ['new']);
      old.push('gone');
    });
    expect(decoded(step.changes).changes).toMatchObject([{ key: 'list', value: ['new'] }]);
  });
});

describe('a value JSON would change without a word', () => {
  class Order { constructor(readonly id: string, readonly due = new Date(0), readonly note?: string) {} }
  it.each<[string, unknown]>([
    ['a Set', new Set([1])], ['a Map', new Map([[1, 2]])], ['an Error', new TypeError('no')], ['NaN', Number.NaN],
    ['Infinity', -Infinity], ['a function', () => {}], ['a symbol', Symbol('s')], ['a BigInt', 1n],
  ])('is recorded as one without its value: %s', async (_name, value) => {
    const warned: string[] = [];
    const recovery = new StepStateRecovery(new Map(), async change => change(), () => {}, message => warned.push(message));
    const step = recovery.start('step');
    await step.execute(async () => {
      const scope = recovery.currentScope();
      recovery.set('secret-key', value, scope);
      recovery.set('nested', { list: [{ value }] }, scope);
      recovery.set('fine', 1, scope);
    });
    expect(decoded(step.changes).changes).toMatchObject([
      { key: 'secret-key', too_large: true }, { key: 'nested', too_large: true }, { key: 'fine', value: 1 },
    ]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).not.toContain('secret-key');
  });

  it('is recorded as JSON holds it when it is a class instance, a Date or undefined in an object', async () => {
    const { recovery, set } = started();
    const step = recovery.start('step');
    await step.execute(async () => set('order', new Order('o1')));
    expect(decoded(step.changes).changes[0].value).toEqual({ id: 'o1', due: '1970-01-01T00:00:00.000Z' });
  });
});

describe('what cannot be read', () => {
  it('keeps what it read out of the error', async () => {
    const broken = new TextEncoder().encode('{"changes":[{"key":"k","value":"sk-secret');
    const error = await started().recovery.start('step').apply(broken).catch((each: unknown) => each);
    expect(inspect(error, { depth: 9 })).not.toContain('sk-secret');
    let loading: unknown;
    try { started().recovery.load('{}', '["sk-secret'); } catch (each) { loading = each; }
    expect(loading).toBeInstanceOf(StateLoadError);
    expect(inspect(loading, { depth: 9 })).not.toContain('sk-secret');
  });

  it.each(['{', '[]', '{"changes":[{"at":1,"value":2}]}', '{"changes":[{"key":"k","at":1}]}', '{"all_too_large_at":"1"}'])(
    'fails the step instead of losing its changes: %s', async record => {
      const step = started().recovery.start('step');
      await expect(step.apply(new TextEncoder().encode(record))).rejects.toMatchObject({
        name: 'StateLoadError', retryable: false,
      });
    });

  it.each(['{', '[]', '{"at":"1"}', '{"lost":"doc"}', '{"not_lost":[1]}', '{"too_large":[1.5]}'])(
    'fails the dispatch instead of forgetting what was lost: %s', through => {
      expect(() => started().recovery.load('{}', through)).toThrow(StateLoadError);
    });
});

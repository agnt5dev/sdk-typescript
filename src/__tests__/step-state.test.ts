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
  running?: Array<{ step: 'beside' | 'around'; when?: 'asking' } & ({ key: string; value: unknown } | { clear: true })>;
  records: unknown[];
  values: Record<string, unknown>;
  absent: string[];
  unreadable: string[];
  through?: StateThrough;
}

const { cases } = JSON.parse(
  readFileSync(new URL('./fixtures/step_state_v1.json', import.meta.url), 'utf8'),
) as { cases: SharedCase[] };

function started(saved?: SharedCase['saved']) {
  const state = new Map<string, unknown>(Object.entries(saved?.state ?? {}));
  const recovery = new StepStateRecovery(state, async change => change(), () => {});
  if (saved) recovery.load(JSON.stringify(saved.state), saved.through && JSON.stringify(saved.through));
  const get = (key: string) => {
    recovery.checkReadable(key);
    recovery.noteRead(key);
    return state.get(key);
  };
  return { state, recovery, get, set: (key: string, value: unknown) => recovery.set(key, value, recovery.moment()) };
}

const encoded = (record: unknown) => new TextEncoder().encode(JSON.stringify(record));
const decoded = (record: Uint8Array | undefined) => record && JSON.parse(new TextDecoder().decode(record));
const setTo = (key: string, at: number, value: unknown) => encoded({ cleared_at: null, changes: [{ key, at, value }] });
/** Skip a finished step, whose outcome has the place `endedAt` in the journal. */
async function reach(recovery: StepStateRecovery, name: string, record: Uint8Array | undefined, endedAt = 1, beforeAnswer = () => {}) {
  const step = begin(recovery, name);
  beforeAnswer();
  await step.apply(record, BigInt(endedAt));
  step.end();
}
function begin(recovery: StepStateRecovery, name: string) {
  const step = recovery.start();
  step.identify(name, name);
  return step;
}
/** Run a step that nothing is open beside. Returns what it records. */
async function ranAlone(recovery: StepStateRecovery, name: string, body: () => Promise<void>) {
  const step = begin(recovery, name);
  await step.execute(body);
  const record = step.changes;
  step.end();
  return record;
}
/** What a worker that only has the records brings back from them. */
async function nextWorker(records: Array<Uint8Array | undefined>, saved?: SharedCase['saved']) {
  const next = started(saved);
  for (const [index, record] of records.entries()) {
    await reach(next.recovery, `step-${index}`, record, index + 1);
  }
  return next;
}
const FAR_AHEAD = Date.now() * 1000 + 60_000_000;

describe('the cases shared with the Python SDK', () => {
  it.each(cases.map(each => [each.name, each] as const))('%s', async (_name, shared) => {
    const worker = started(shared.saved);
    const { state, recovery, get } = worker;
    const running = new Map<string, StepStateRun>();
    /** Make the running steps' changes in the order they are listed. */
    const change = (when?: 'asking') => {
      for (const each of shared.running ?? []) {
        if (each.when !== when) continue;
        running.get(each.step)!.within(() => {
          if ('clear' in each) recovery.clear(recovery.moment());
          else worker.set(each.key, each.value);
        });
      }
    };
    /** Run a step until `body` ends. */
    const during = async (name: string, body: () => Promise<void>) => {
      const step = recovery.start();
      step.identify(name, name);
      running.set(name, step);
      await step.execute(body);
      step.end();
    };
    const finished = async () => {
      change();
      for (const [index, record] of shared.records.entries()) {
        await reach(recovery, `step-${index}`, encoded(record), index + 1, () => { if (index === 0) change('asking'); });
      }
      for (const [key, value] of Object.entries(shared.values)) expect(get(key)).toEqual(value);
      for (const key of shared.absent) {
        expect(get(key)).toBeUndefined();
        expect(state.has(key)).toBe(false);
      }
      for (const key of shared.unreadable) expect(() => get(key)).toThrow(StateLoadError);
      if (shared.through) expect(recovery.through()).toEqual(shared.through);
    };
    const steps = new Set(shared.running?.map(each => each.step));
    const around = steps.has('around') ? () => during('around', finished) : finished;
    // Called in the workflow, so `around` isn't inside it.
    if (!steps.has('beside')) return around();
    let finish = () => {};
    const beside = during('beside', () => new Promise(resolve => { finish = resolve; }));
    await around();
    finish();
    await beside;
  });
});

describe('a step that runs again beside or around a finished one', () => {
  it('keeps the value it set while that one was asked about, but doesn\'t record it', async () => {
    const { get, set, recovery } = started();
    const done = begin(recovery, 'done');
    const running = begin(recovery, 'running');
    let finish = () => {};
    const ran = running.execute(async () => {
      set('k', 'running');
      await new Promise<void>(resolve => { finish = resolve; });
    });
    await Promise.resolve();
    await done.apply(setTo('k', FAR_AHEAD, 'done'), 1n);
    done.end();
    expect(get('k')).toBe('running');
    finish();
    await ran;
    expect(decoded(running.changes)).toEqual({ not_recorded: true, at: expect.any(Number) });
    expect(decoded(running.changes).at).toBeGreaterThan(FAR_AHEAD);
  });

  it('takes the later change once both have finished', async () => {
    const { get, set, recovery } = started();
    const done = begin(recovery, 'done');
    await ranAlone(recovery, 'running', async () => set('k', 'running'));
    await done.apply(setTo('k', FAR_AHEAD, 'done'), 1n);
    expect(get('k')).toBe('done');
  });

  it('gives an inner change that replaces a newer one of the outer step a newer `at` in the outer record', async () => {
    const { get, set, recovery } = started();
    const before = Date.now() * 1000;
    const record = await ranAlone(recovery, 'outer', async () => {
      set('k', 'outer');
      await reach(recovery, 'inner', setTo('k', 10, 'inner'));
      expect(get('k')).toBe('inner');
    });
    expect(decoded(record)).toMatchObject({ changes: [{ key: 'k', value: 'inner' }] });
    expect(decoded(record).changes[0].at).toBeGreaterThanOrEqual(before);
  });

  it('lets the second of two finished inner steps win, though the first now has a later `at`', async () => {
    const { get, set, recovery } = started();
    const record = await ranAlone(recovery, 'outer', async () => {
      set('k', 'outer');
      await reach(recovery, 'first', setTo('k', 10, 'first'), 1);
      await reach(recovery, 'second', setTo('k', 20, 'second'), 2);
    });
    expect(get('k')).toBe('second');
    expect((await nextWorker([setTo('k', 30, 'before'), record])).state.get('k')).toBe('second');
  });

  it("moves only the keys the outer step had set when the finished inner one cleared the state", async () => {
    const { state, set, recovery } = started();
    const [early, late] = [setTo('k', 15, 'early'), setTo('other', 20, 'late')];
    await reach(recovery, 'early', early, 1);
    await reach(recovery, 'late', late, 2);
    const record = await ranAlone(recovery, 'outer', async () => {
      set('k', 'outer');
      await reach(recovery, 'inner', encoded({ cleared_at: 10, changes: [] }), 3);
    });
    expect(Object.fromEntries(state)).toEqual({ other: 'late' });
    expect(Object.fromEntries((await nextWorker([early, late, record])).state)).toEqual({ other: 'late' });
  });

  it("leaves a change from before a finished inner step's clear out of its record", async () => {
    const { state, recovery } = started();
    const record = await ranAlone(recovery, 'outer', async () => {
      await reach(recovery, 'clears', encoded({ cleared_at: 20, changes: [] }), 2);
      await reach(recovery, 'earlier', setTo('k', 10, 'earlier'), 1);
    });
    expect(state.has('k')).toBe(false);
    expect(decoded(record)).toEqual({ cleared_at: 20, changes: [] });
  });
});

describe('a step that ran here before the runtime said it was recorded', () => {
  it('takes the recorded change instead of its own', async () => {
    const { get, set, recovery } = started();
    const step = begin(recovery, 'step');
    await step.execute(async () => set('k', 'mine'));
    await step.apply(setTo('k', 10, 'recorded'), 1n);
    expect(get('k')).toBe('recorded');
  });

  it.each([1, 2_000])('keeps its own values that were too large to record (%i keys)', async count => {
    const { get, set, recovery } = started();
    const text = 'x'.repeat(70_000 / count);
    const name = (index: number) => `${index}-${'k'.repeat(60)}`;
    const step = begin(recovery, 'step');
    await step.execute(async () => { for (let index = 0; index < count; index += 1) set(name(index), text); });
    const record = step.changes;
    expect(decoded(record)).toHaveProperty(count === 1 ? 'changes' : 'all_too_large_at');
    await step.apply(record, 1n);
    step.end();
    await reach(recovery, 'step', record);
    expect(get(name(0))).toBe(text);
    const last = Object.values(recovery.through().last!);
    expect(last).toEqual(Array(count).fill(decoded(record).all_too_large_at ?? decoded(record).changes[0].at));
    await reach(recovery, 'earlier', setTo('other', 10, 'earlier'));
    expect(get('other')).toBe('earlier');
  });
});

describe('a saved state', () => {
  it('stays as it is for a step from before the pause, with what the workflow edited since', async () => {
    const list = ['saved'];
    const { recovery, get } = started({ state: { list }, through: { at: 10, last: { list: 10 } } });
    list.push('edited by code that runs again');
    await reach(recovery, 'step', encoded({ cleared_at: null, changes: [{ key: 'list', at: 10, too_large: true }] }));
    expect(get('list')).toEqual(['saved', 'edited by code that runs again']);
  });

  it.each<[string, Record<string, number> | undefined, (worker: ReturnType<typeof started>) => void, unknown]>([
    ['comes back after the workflow set the key again', { k: 10 }, ({ set }) => set('k', 'again'), 'saved'],
    ['not when another change came after the step', undefined, ({ set }) => set('k', 'again'), 'again'],
    ['not when the workflow looked at it first', { k: 10 }, ({ get, set }) => { get('k'); set('k', 'again'); }, 'again'],
    ['not when the workflow only looks at it', { k: 10 }, ({ get }) => { get('k'); }, 'saved'],
  ])('%s', async (_name, last, before, expected) => {
    const worker = started({ state: { k: 'saved' }, through: { at: 20, last } });
    before(worker);
    await reach(worker.recovery, 'step', setTo('k', 10, 'recorded'));
    expect(worker.get('k')).toBe(expected);
  });

  it('keeps what it put back when the run then reaches a step without a record', async () => {
    const { recovery, set, get } = started({ state: { k: 'saved' }, through: { at: 20, last: { k: 10 } } });
    set('k', 'again');
    await reach(recovery, 'step', setTo('k', 10, 'saved'));
    await reach(recovery, 'beside', encoded({ not_recorded: true, at: 30 }));
    expect(get('k')).toBe('saved');
  });

  it('is never changed by a step when an SDK without the recovery saved it, until the next pause', async () => {
    const madeAt = Date.now() * 1000;
    const { recovery, set, get } = started({ state: { k: 'saved' } });
    set('k', 'again');
    await reach(recovery, 'step', setTo('k', madeAt, 'recorded'));
    expect(get('k')).toBe('again');
    // So the next worker doesn't bring back a change that this one never got to.
    expect(started().recovery.through()).toEqual({});
    expect(started({ state: {} }).recovery.through().at).toBeGreaterThanOrEqual(madeAt);
  });

  it('lists a value that the outer step only knows was lost', async () => {
    const { recovery } = started();
    await ranAlone(recovery, 'outer', () => reach(recovery, 'inner',
      encoded({ cleared_at: null, changes: [{ key: 'doc', at: 10, too_large: true }] })));
    expect(recovery.through()).toEqual({ at: 10, last: { doc: 10 }, lost: ['doc'] });
  });
});

describe('a value read more than once', () => {
  it.each([
    ['read again', (get: (key: string) => unknown) => { get('list'); }],
    ['set again', (get: (key: string) => unknown, set: (key: string, value: unknown) => void) => { set('list', get('list')); }],
    ['read by an inner step', undefined],
  ])('records an edit in place from before it was %s', async (_name, between) => {
    const { state, get, set, recovery } = started({ state: { list: ['saved'] }, through: {} });
    const record = await ranAlone(recovery, 'outer', async () => {
      const list = get('list') as string[];
      list.push('first');
      if (between) between(get, set);
      else await ranAlone(recovery, 'inner', async () => { get('list'); });
      list.push('second');
    });
    expect(state.get('list')).toEqual(['saved', 'first', 'second']);
    expect(decoded(record).changes).toMatchObject([{ key: 'list', value: ['saved', 'first', 'second'] }]);
  });

  it("doesn't record an edit of a list the key no longer holds", async () => {
    const { get, set, recovery } = started({ state: { list: ['saved'] }, through: {} });
    const record = await ranAlone(recovery, 'step', async () => {
      const old = get('list') as string[];
      set('list', ['new']);
      old.push('gone');
    });
    expect(decoded(record).changes).toMatchObject([{ key: 'list', value: ['new'] }]);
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
    const record = await ranAlone(recovery, 'step', async () => {
      recovery.set('secret-key', value, recovery.moment());
      recovery.set('nested', { list: [{ value }] }, recovery.moment());
      recovery.set('fine', 1, recovery.moment());
    });
    expect(decoded(record).changes).toMatchObject([
      { key: 'secret-key', too_large: true }, { key: 'nested', too_large: true }, { key: 'fine', value: 1 },
    ]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).not.toContain('secret-key');
  });

  it('is recorded as JSON holds it when it is a class instance, a Date or undefined in an object', async () => {
    const { recovery, set } = started();
    const record = await ranAlone(recovery, 'step', async () => set('order', new Order('o1')));
    expect(decoded(record).changes[0].value).toEqual({ id: 'o1', due: '1970-01-01T00:00:00.000Z' });
  });
});

describe('what cannot be read', () => {
  it('keeps what it read out of the error', async () => {
    const broken = new TextEncoder().encode('{"changes":[{"key":"k","value":"sk-secret');
    const error = await started().recovery.start().apply(broken, 1n).catch((each: unknown) => each);
    expect(inspect(error, { depth: 9 })).not.toContain('sk-secret');
    let loading: unknown;
    try { started().recovery.load('{}', '["sk-secret'); } catch (each) { loading = each; }
    expect(loading).toBeInstanceOf(StateLoadError);
    expect(inspect(loading, { depth: 9 })).not.toContain('sk-secret');
  });

  it.each(['{', '[]', '{"changes":[{"at":1,"value":2}]}', '{"changes":[{"key":"k","at":1}]}', '{"all_too_large_at":"1"}'])(
    'fails the step instead of losing its changes: %s', async record => {
      const step = started().recovery.start();
      await expect(step.apply(new TextEncoder().encode(record), 1n)).rejects.toMatchObject({
        name: 'StateLoadError', retryable: false,
      });
    });

  it.each(['{', '[]', '{"at":"1"}', '{"lost":"doc"}', '{"not_lost":[1]}', '{"last":["k"]}', '{"last":{"k":"1"}}'])(
    'fails the dispatch instead of forgetting what was lost: %s', through => {
      expect(() => started().recovery.load('{}', through)).toThrow(StateLoadError);
    });
});

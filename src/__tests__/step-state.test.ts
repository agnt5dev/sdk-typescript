/**
 * The rules for bringing back what finished steps did to a workflow's state,
 * on the state alone. `state-after-lost-worker.test.ts` covers whole runs.
 *
 * `fixtures/step_state_v1.json` is a copy of the Python SDK's
 * `tests/fixtures/step_state_v1.json`. Both SDKs must pass the same cases, so
 * change both copies together.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { StateLoadError } from '../errors.js';
import { StepStateRecovery } from '../step-state.js';
import type { StateThrough } from '../step-state.js';

interface SharedCase {
  name: string;
  saved?: { state: Record<string, unknown>; through?: StateThrough };
  running?: Array<{ step: 'beside' | 'around'; key: string; value: unknown }>;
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
  return { state, recovery, get, set: (key: string, value: unknown) => recovery.set(key, value, recovery.currentScope()) };
}

const encoded = (record: unknown) => new TextEncoder().encode(JSON.stringify(record));
const decoded = (record: Uint8Array | undefined) => record && JSON.parse(new TextDecoder().decode(record));
const setTo = (key: string, at: number, value: unknown) => encoded({ cleared_at: null, changes: [{ key, at, value }] });
const FAR_AHEAD = Date.now() * 1000 + 60_000_000;

describe('the cases shared with the Python SDK', () => {
  it.each(cases.map(each => [each.name, each] as const))('%s', async (_name, shared) => {
    const { state, recovery, get, set } = started(shared.saved);
    const setIn = (step: 'beside' | 'around') => {
      for (const change of shared.running ?? []) if (change.step === step) set(change.key, change.value);
    };
    let checked = () => {};
    const untilChecked = new Promise<void>(resolve => { checked = resolve; });
    // Both still run when the state is checked, and only `around` has the finished steps in it.
    const beside = recovery.start('beside').execute(async () => {
      setIn('beside');
      await untilChecked;
    });
    await recovery.start('around').execute(async () => {
      setIn('around');
      for (const [index, record] of shared.records.entries()) {
        const step = recovery.start(`step-${index}`);
        step.asking();
        await step.apply(encoded(record));
        step.end();
      }
      for (const [key, value] of Object.entries(shared.values)) expect(get(key)).toEqual(value);
      for (const key of shared.absent) {
        expect(get(key)).toBeUndefined();
        expect(state.has(key)).toBe(false);
      }
      for (const key of shared.unreadable) expect(() => get(key)).toThrow(StateLoadError);
      if (shared.through) expect(recovery.through()).toEqual(shared.through);
    });
    checked();
    await beside;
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

  it("replaces what the outer step set before it reached a finished inner one, though its `at` is later", async () => {
    const { get, set, recovery } = started();
    const outer = recovery.start('outer');
    await outer.execute(async () => {
      set('k', 'outer');
      const inner = recovery.start('inner');
      inner.asking();
      await inner.apply(setTo('k', 10, 'inner'));
      inner.end();
      expect(get('k')).toBe('inner');
    });
    expect(decoded(outer.changes)).toEqual({ cleared_at: null, changes: [{ key: 'k', at: 10, value: 'inner' }] });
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

describe('what cannot be read', () => {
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

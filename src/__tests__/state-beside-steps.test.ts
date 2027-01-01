/**
 * A workflow that writes to a value of the state while steps side by side use
 * the same one. Whatever the steps' times are, what the workflow wrote must be
 * there once, as it is without the recovery.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkflowRegistry } from '../workflow.js';
import { RecordedRun } from './recorded-run.js';
import type { RunOptions } from './recorded-run.js';

beforeEach(() => {
  WorkflowRegistry.clear();
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const pause = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
const UNITS = ['a', 'b', 'c'];
const TIMES: Array<[string, number[]]> = [['the same time', [5, 5, 5]], ['nearly the same time', [5, 6, 7]], ['different times', [25, 5, 45]]];
const MOVES = ['a question', 'a sleep', 'a lost worker'] as const;

/** What `key` holds on the worker that goes on after the move. The first answers come late, so the steps are reached in another order. */
async function afterMove(move: typeof MOVES[number], body: (ctx: any) => Promise<unknown>, key: string, recovers = true): Promise<any> {
  let value: unknown;
  let moved = false;
  const run = new RecordedRun(async (each, ctx) => {
    await body(ctx);
    if (!moved) {
      moved = true;
      if (move === 'a lost worker') await each.loseWorker();
    }
    if (move === 'a question') await ctx.waitForUser('ok?');
    if (move === 'a sleep') await ctx.sleep(60_000, 'nap');
    value = structuredClone(await ctx.get(key));
    return null;
  }, { recovers });
  run.beforeAnswer = async name => { if (moved && name === 'a') await pause(5); };
  await run.output(1);
  return value;
}

describe.each(MOVES)('after %s', move => {
  describe.each(TIMES)('with steps that take %s', (_name, times) => {
    const beside = (ctx: any, body: (unit: string) => unknown, then: (unit: string) => unknown) =>
      Promise.all(UNITS.map(async (unit, index) => {
        await ctx.step(unit, async () => { await body(unit); await pause(times[index]!); return null; });
        await then(unit);
      }));

    it('has what the workflow adds to an object that the steps only read', async () => {
      const job = await afterMove(move, async ctx => {
        await ctx.set('job', { results: [] });
        const held = await ctx.get('job');
        await beside(ctx, () => ctx.get('job'), unit => held.results.push(unit));
      }, 'job');
      expect(job.results.sort()).toEqual(UNITS);
    });

    it('has what the workflow writes beside the edits of the steps', async () => {
      const job = await afterMove(move, async ctx => {
        await ctx.set('job', { status: {}, results: {} });
        const held = await ctx.get('job');
        await beside(ctx, async unit => { (await ctx.get('job')).status[unit] = 'done'; }, unit => { held.results[unit] = 1; });
      }, 'job');
      expect(job.results).toEqual({ a: 1, b: 1, c: 1 });
    });

    it('has what the workflow adds to a list that a step takes over in a copy', async () => {
      const body = async (ctx: any) => {
        await ctx.set('job', { results: [] });
        const { results } = await ctx.get('job');
        await beside(ctx, async unit => {
          if (unit !== 'c') return;
          await pause(15);
          await ctx.set('job', { ...await ctx.get('job'), done: true });
        }, unit => results.push(unit));
      };
      const job = await afterMove(move, body, 'job');
      expect(job.results.sort()).toEqual(UNITS);
    });

    it.each<[string, (ctx: any, held: unknown[]) => unknown]>([
      ['a copy of it', async ctx => ctx.set('rows', [...await ctx.get('rows'), 'step'])],
      ['a copy of it that was taken outside', (ctx, held) => ctx.set('rows', [...held, 'step'])],
      ['a list without reading it', ctx => ctx.set('rows', ['step'])],
      ['an object with it', async ctx => ctx.set('rows', { items: await ctx.get('rows') })],
    ])('has what the workflow adds to a list when a step sets %s', async (_what, change) => {
      const rows = await afterMove(move, async ctx => {
        await ctx.set('rows', []);
        const held = await ctx.get('rows');
        await beside(ctx, unit => unit === 'b' && change(ctx, held), async unit => {
          const now = await ctx.get('rows');
          (now.items ?? now).push(unit);
        });
      }, 'rows');
      expect(rows.sort()).toEqual(UNITS);
    });

    it('has each field that the workflow sets when a step sets a copy of the object', async () => {
      const job = await afterMove(move, async ctx => {
        await ctx.set('job', {});
        const held = await ctx.get('job');
        await beside(ctx, async unit => unit === 'b' && ctx.set('job', { ...await ctx.get('job'), checked: true }), unit => { held[unit] = 1; });
      }, 'job');
      expect(job).toEqual({ a: 1, b: 1, c: 1 });
    });

    it('has a list once when one step adds to its front and another sets a copy', async () => {
      const rows = await afterMove(move, async ctx => {
        await ctx.set('rows', [{ id: 1, notes: [] }]);
        const [first] = await ctx.get('rows');
        await beside(ctx, async unit => {
          const now = await ctx.get('rows');
          if (unit === 'b') await ctx.set('rows', [...now, { id: 2, notes: [] }]);
          else now.unshift({ id: unit, notes: [] });
        }, unit => first.notes.push(unit));
      }, 'rows');
      expect(rows.map(({ id }: any) => id)).toEqual([1]);
      expect(rows[0].notes.sort()).toEqual(UNITS);
    });
  });

  it.each<[string, (ctx: any) => unknown]>([
    ['adds to it', async ctx => (await ctx.get('doc')).items.push('first')],
    ['sets it', ctx => ctx.set('doc', { items: ['first'] })],
  ])('has every entry or none when the workflow fills in what is missing in the saved value, and the first step %s', async (_what, change) => {
    const doc = await afterMove(move, async ctx => {
      await ctx.set('doc', { items: [], notes: [], ...await ctx.get('doc') });
      await ctx.step('first', async () => { await change(ctx); return null; });
      await Promise.all(['a', 'b'].map(unit => ctx.step(unit, async () => { (await ctx.get('doc')).items.push(unit); return null; })));
    }, 'doc');
    // Only the sleep saves the state. Without it, steps side by side bring nothing back, and nor does the one before them.
    // Either of the two can start first.
    expect([doc.items[0], ...doc.items.slice(1).sort()]).toEqual(move === 'a sleep' ? ['first', 'a', 'b'] : [undefined]);
  });

  it("goes on with the workflow's own Map when a step set another", async () => {
    const seen = await afterMove(move, async ctx => {
      await ctx.set('seen', new Map([['a', 1]]));
      await ctx.step('add', async () => { await ctx.set('seen', new Map([...await ctx.get('seen'), ['b', 2]])); return null; });
      await ctx.set('size', (await ctx.get('seen')).get('a'));
    }, 'size');
    expect(seen).toBe(1);
  });

  it('has the rows that a step sorted, though a list of where each was does not fit in the record', async () => {
    const make = () => Array.from({ length: 1800 }, (_, id) => ({ id, name: `row ${id}` }));
    const rows = await afterMove(move, async ctx => {
      await ctx.set('rows', make());
      await ctx.step('sort', async () => { (await ctx.get('rows')).reverse(); return null; });
    }, 'rows');
    expect(rows).toEqual(make().reverse());
  });
});

describe('a pause beside steps', () => {
  /** What `rows` holds on the worker that goes on after the pause. */
  const afterPause = async (body: (ctx: any) => Promise<unknown>, options: RunOptions = {}) => {
    let rows: string[] | undefined;
    const run = new RecordedRun(async (_run, ctx) => {
      await ctx.step('make', async () => { await ctx.set('rows', ['first']); return null; });
      await body(ctx);
      rows = structuredClone(await ctx.get('rows'));
      return null;
    }, options);
    await run.output(0);
    // The steps can start in another order.
    return rows && [...rows].sort((left, right) => Number(right === 'first') - Number(left === 'first') || left.localeCompare(right));
  };
  const append = (ctx: any, name: string, ms: number) => ctx.step(name, async () => { (await ctx.get('rows')).push(name); await pause(ms); return null; });

  it.each<[string, (ctx: any) => unknown, RunOptions, string[] | undefined]>([
    ['a sleep', ctx => ctx.sleep(60_000, 'nap'), {}, ['first', 'a', 'b']],
    ['a signal on a push worker', ctx => ctx.waitForSignal('go'), { mode: 'push' }, ['first', 'a', 'b']],
    // These save no state, so the next worker has none of the entries.
    ['a question', ctx => ctx.waitForUser('ok?'), {}, undefined],
    ['a signal on a pull worker', ctx => ctx.waitForSignal('go'), {}, undefined],
  ])('waits for them, so %s has what they added when it saves the state', async (_what, wait, options, expected) => {
    const body = (ctx: any) => Promise.all([append(ctx, 'a', 10), append(ctx, 'b', 30), pause(5).then(() => wait(ctx))]);
    expect(await afterPause(body, options)).toEqual(expected);
    expect(await afterPause(body, { ...options, recovers: false })).toEqual(expected);
  });

  it.each(['sleep', 'waitForUser', 'waitForSignal'])('cannot be a %s in a step', async method => {
    const body = (ctx: any) => Promise.all([append(ctx, 'a', 1), ctx.step('b', async () => { await ctx[method](method === 'sleep' ? 60_000 : 'ok?'); return null; })]);
    await expect(afterPause(body)).rejects.toThrow('Managed waits must be called between workflow steps');
  });

  it.each([true, false])('has what a step added when the workflow then replaced the list while another step ran (recovery: %s)', async recovers => {
    const body = async (ctx: any) => {
      await Promise.all([
        append(ctx, 'a', 1).then(async () => {
          const rows = await ctx.get('rows');
          if (!rows.includes('workflow')) await ctx.set('rows', [...rows, 'workflow']);
        }),
        ctx.step('b', async () => { await pause(20); return null; }),
      ]);
      await ctx.sleep(60_000, 'nap');
    };
    expect(await afterPause(body, { recovers })).toEqual(['first', 'a', 'workflow']);
  });
});

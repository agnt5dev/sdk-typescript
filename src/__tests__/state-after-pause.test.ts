import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '../types.js';
import { WorkflowRegistry } from '../workflow.js';
import { RecordedRun } from './recorded-run.js';

type Ctx = Context & Record<string, any>;
/** `pause` stands for a sleep, a question or a wait for a signal. */
type Program = (ctx: Ctx, pause: () => Promise<unknown>) => Promise<unknown>;

const PAUSES: Record<string, (ctx: Ctx) => Promise<unknown>> = {
  'a sleep': ctx => ctx.sleep(60_000, 'nap'),
  'a question': ctx => ctx.waitForUser('Go on?'),
  'a signal': ctx => ctx.waitForSignal('go'),
};
const MOST_ANSWERS = 9;

/** A step that returns nothing and only changes the state. */
const run = (ctx: Ctx, name: string, body: () => Promise<unknown>) => ctx.step(name, async () => { await body(); return null; });
/** Three pages, from the one that the state says is next. */
async function pages(ctx: Ctx, pause: () => Promise<unknown>, page: (index: number) => Promise<unknown>): Promise<void> {
  for (let index = await ctx.get('next', 0); index < 3; index += 1) {
    await run(ctx, `page${index}`, () => page(index));
    await ctx.set('next', index + 1);
    await pause();
  }
}

/**
 * After a pause the workflow starts from the top with the saved state, and
 * skips what the state says is done. So no step that it skips may undo what
 * code after it did before the pause, because that code doesn't run again.
 */
const programs: Array<[string, unknown, Program]> = [
  ['a total over pages, from a position in the state', 30, async (ctx, pause) => {
    await run(ctx, 'init', () => ctx.set('total', 0));
    await pages(ctx, pause, async () => ctx.set('total', await ctx.get('total') + 10));
    return ctx.get('total');
  }],
  ['rows added to a list in place', ['row 0', 'row 1', 'row 2'], async (ctx, pause) => {
    await run(ctx, 'init', () => ctx.set('rows', []));
    await pages(ctx, pause, async index => (await ctx.get('rows')).push(`row ${index}`));
    return ctx.get('rows');
  }],
  ['a position that the steps themselves set', { done: [0, 1, 2], next: 3 }, async (ctx, pause) => {
    await run(ctx, 'init', () => ctx.set('job', { done: [], next: 0 }));
    for (let index = (await ctx.get('job')).next; index < 3; index += 1) {
      await run(ctx, `page${index}`, async () => {
        const job = await ctx.get('job');
        job.done.push(index);
        job.next = index + 1;
      });
      await pause();
    }
    return ctx.get('job');
  }],
  ['a fee that is added once', 115, async (ctx, pause) => {
    await run(ctx, 'load', () => ctx.set('order', { total: 100 }));
    if (!await ctx.get('feeAdded')) {
      (await ctx.get('order')).total += 15;
      await ctx.set('feeAdded', true);
    }
    await pause();
    return ctx.step('charge', async () => (await ctx.get('order')).total);
  }],
  ...[false, true].map((setsFirst): [string, unknown, Program] => [
    `a refused refund${setsFirst ? ', with a value set before the step' : ''}`, 'kept', async (ctx, pause) => {
      if (setsFirst) await ctx.set('decision', 'pending');
      await run(ctx, 'check', () => ctx.set('decision', 'yes'));
      if (!await ctx.get('reviewed')) {
        await ctx.waitForUser('Refund?');
        await ctx.set('decision', 'no');
        await ctx.set('reviewed', true);
      }
      await pause();
      return ctx.step('act', async () => (await ctx.get('decision') === 'yes' ? 'refunded' : 'kept'));
    }]),
  ['a status that a later step set', 'notified', async (ctx, pause) => {
    await ctx.set('status', await ctx.get('status', 'new'));
    await run(ctx, 'load', () => ctx.set('status', 'loaded'));
    if (!await ctx.get('notified')) {
      await run(ctx, 'notify', async () => { await ctx.set('status', 'notified'); await ctx.set('notified', true); });
    }
    await pause();
    return ctx.get('status');
  }],
  ['a status that the workflow set back once', 'idle', async (ctx, pause) => {
    await ctx.set('status', 'idle');
    await run(ctx, 'run', () => ctx.set('status', 'running'));
    if (!await ctx.get('done')) { await ctx.set('status', 'idle'); await ctx.set('done', true); }
    await pause();
    return ctx.get('status');
  }],
  ['an object filled with defaults each time', { ok: 1, seen: 1 }, async (ctx, pause) => {
    await ctx.set('doc', { ok: 0, seen: 0, ...await ctx.get('doc') });
    await run(ctx, 'check', async () => { (await ctx.get('doc')).ok = 1; });
    if (!await ctx.get('done')) { (await ctx.get('doc')).seen = 1; await ctx.set('done', true); }
    await pause();
    return ctx.get('doc');
  }],
  ['a list put in order each time', ['a', 'b', 'c', 'd'], async (ctx, pause) => {
    await ctx.set('tags', [...await ctx.get('tags', [])].sort());
    await run(ctx, 'first', () => ctx.set('tags', ['d']));
    await pages(ctx, pause, async index => ctx.set('tags', [...await ctx.get('tags'), 'cba'[index]]));
    return [...await ctx.get('tags')].sort();
  }],
  ['a status that the workflow sets each time before the step', 'paid', async (ctx, pause) => {
    await ctx.set('status', 'started');
    await run(ctx, 'pay', () => ctx.set('status', 'paid'));
    await pause();
    return ctx.get('status');
  }],
];

type Item = Record<string, unknown>;
const once = async (ctx: Ctx, change: () => unknown) => {
  if (await ctx.get('changed')) return;
  await change();
  await ctx.set('changed', true);
};
/** Code takes the first row, which has the id 1, out of a new list before the steps, and marks it after the pause. */
const held = (change: (ctx: Ctx, rows: () => Promise<any[]>, item: Item) => Promise<unknown>): Program => async (ctx, pause) => {
  const item: Item = { id: 1 };
  await ctx.set('rows', [item]);
  await change(ctx, () => ctx.get('rows'), item);
  await pause();
  item.done = true;
  return ctx.get('rows');
};
/** With what the program gives on one worker. After a saving pause `done` may be missing in some. */
const heldItems: Array<[string, unknown[], 'done stays' | 'done can be missing', Program]> = [
  ['two steps that add a row', [{ id: 1, done: true }, 'a', 'b'], 'done stays', held(async (ctx, rows) => {
    await run(ctx, 'a', async () => (await rows()).push('a'));
    await run(ctx, 'b', async () => (await rows()).push('b'));
  })],
  ['a step that edits the row', [{ id: 1, seen: 1, done: true }], 'done stays', held((ctx, _rows, item) =>
    run(ctx, 'b', async () => { await ctx.get('rows'); item.seen = 1; }))],
  ['a row put first, then one added', [{ id: 0 }, { id: 1, done: true }, 'b'], 'done can be missing', held(async (ctx, rows) => {
    await run(ctx, 'a', async () => (await rows()).unshift({ id: 0 }));
    await run(ctx, 'b', async () => (await rows()).push('b'));
  })],
  ['a row put first by the workflow, then one added', [{ id: 0 }, { id: 1, done: true }, 'b'], 'done can be missing', held(async (ctx, rows) => {
    await once(ctx, async () => (await rows()).unshift({ id: 0 }));
    await run(ctx, 'b', async () => (await rows()).push('b'));
  })],
  ['two rows put first', [{ id: 9 }, { id: 0 }, { id: 1, done: true }], 'done can be missing', held(async (ctx, rows) => {
    await run(ctx, 'a', async () => (await rows()).unshift({ id: 0 }));
    await run(ctx, 'b', async () => (await rows()).unshift({ id: 9 }));
  })],
  ['another list, then an edit in it', [{ id: 5, seen: 1 }], 'done stays', held(async (ctx, rows) => {
    await run(ctx, 'a', () => ctx.set('rows', [{ id: 5 }]));
    await run(ctx, 'b', async () => { (await rows())[0].seen = 1; });
  })],
  ['a row put first by the workflow, then an edit in it', [{ id: 0, seen: 1 }, { id: 1, done: true }], 'done can be missing', held(async (ctx, rows) => {
    await once(ctx, async () => (await rows()).unshift({ id: 0 }));
    await run(ctx, 'b', async () => { (await rows())[0].seen = 1; });
  })],
  ['another object in the place of the held one', [{ id: 5, seen: 1 }], 'done stays', async (ctx, pause) => {
    const item: Item = { id: 1 };
    await ctx.set('current', item);
    await run(ctx, 'a', () => ctx.set('current', { id: 5 }));
    await run(ctx, 'b', async () => { (await ctx.get('current')).seen = 1; });
    await pause();
    item.done = true;
    return [await ctx.get('current')];
  }],
];
const withoutDone = (rows: unknown[]) => rows.map(row => {
  if (typeof row !== 'object') return row;
  const { done: _done, ...others } = row as Item;
  return others;
});

beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  WorkflowRegistry.clear();
});

describe.each(['pull', 'push'] as const)('on a %s worker', mode => {
  describe.each(Object.entries(PAUSES))('after %s', (_kind, pause) => {
    it.each(programs)('keeps %s, wherever a worker is lost', async (_name, expected, program) => {
      const got = new Map<number | undefined, unknown>();
      for (const lostAt of [undefined, ...Array(MOST_ANSWERS).keys()]) {
        const recorded = new RecordedRun((_run, ctx) => program(ctx, () => pause(ctx)), { mode, writes: (lostAt ?? 0) % 2 === 1 });
        let answers = 0;
        recorded.beforeAnswer = async () => { if (answers++ === lostAt) await recorded.loseWorker(); };
        got.set(lostAt, await recorded.output(lostAt === undefined ? 0 : 1));
        WorkflowRegistry.clear();
      }
      expect(got).toEqual(new Map([...got.keys()].map(lostAt => [lostAt, expected])));
    });

    it.each(heldItems)('marks no other row than the one that code holds, after %s', async (_name, expected, done, program) => {
      for (const lostAt of [undefined, ...Array(MOST_ANSWERS).keys()]) {
        const recorded = new RecordedRun((_run, ctx) => program(ctx, () => pause(ctx)), { mode, writes: (lostAt ?? 0) % 2 === 1 });
        let answers = 0;
        recorded.beforeAnswer = async () => { if (answers++ === lostAt) await recorded.loseWorker(); };
        const got = await recorded.output(lostAt === undefined ? 0 : 1);
        WorkflowRegistry.clear();
        expect(done === 'done stays' ? [expected] : [expected, withoutDone(expected)], `worker lost at ${lostAt}`).toContainEqual(got);
      }
    });
  });
});

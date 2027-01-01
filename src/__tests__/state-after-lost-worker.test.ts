import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateLoadError } from '../errors.js';
import { executeFunction } from '../function-execution.js';
import { step } from '../step.js';
import { Tool } from '../tool.js';
import { WorkflowRegistry } from '../workflow.js';
import { RecordedRun, savedBySleep } from './recorded-run.js';
import type { RunOptions } from './recorded-run.js';

const MINUTE = 60_000;

beforeEach(() => {
  WorkflowRegistry.clear();
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** A last step that loses the worker once, after the ones before it finished. */
const lastStep = (run: RecordedRun, ctx: any) => ctx.step('last', async () => { await run.loseWorker(); return null; });

// Both ways a step is recorded have to carry its changes.
describe.each<[string, RunOptions]>([['begin and complete', {}], ['one write', { writes: true }]])('a step recorded with %s', (_, options) => {
  it('keeps the state a finished step set when another worker takes over', async () => {
    let paid = 0;
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('pay', async () => { paid += 1; await ctx.set('order', 'paid'); return null; });
      await lastStep(run, ctx);
      return ctx.get('order', 'nothing');
    }, options);
    expect(await run.output()).toBe('paid');
    expect(paid).toBe(1);
    expect(run.finalState).toEqual({ order: 'paid' });
  });

  it('records the last change to each key, in the shared shape', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.set('hold', true);
      await ctx.step('pay', async () => {
        await ctx.set('refund_id', 're_80');
        await ctx.delete('hold');
        await ctx.set('refund_id', 're_81');
        return null;
      });
      await lastStep(run, ctx);
      return [await ctx.get('refund_id'), await ctx.get('hold', 'gone')];
    }, options);
    expect(await run.output()).toEqual(['re_81', 'gone']);
    const recorded = run.changes('pay');
    expect(recorded).toEqual({
      cleared_at: null,
      changes: [{ key: 'hold', at: expect.any(Number), deleted: true }, { key: 'refund_id', at: expect.any(Number), value: 're_81' }],
    });
    const [hold, refund] = recorded.changes;
    expect(refund.at).toBeGreaterThan(hold.at);
    // Microseconds, not milliseconds.
    expect(Math.abs(hold.at / 1000 - Date.now())).toBeLessThan(MINUTE);
  });

  it('counts an edit in place as a change to a key the step read', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.set('messages', ['hello']);
      await ctx.set('untouched', ['a']);
      await ctx.step('reply', async () => {
        (await ctx.get('messages')).push('hi');
        await ctx.get('untouched');
        const own = { n: 1 };
        await ctx.set('own', own);
        own.n = 2;
        return null;
      });
      await lastStep(run, ctx);
      return [await ctx.get('messages'), await ctx.get('own')];
    }, options);
    expect(await run.output()).toEqual([['hello', 'hi'], { n: 2 }]);
    expect(run.changes('reply').changes.map((change: any) => change.key)).toEqual(['messages', 'own']);
  });

  it('brings back what a failed step changed when the workflow catches the failure', async () => {
    let tries = 0;
    const run = new RecordedRun(async (run, ctx) => {
      let caught = '';
      try {
        await ctx.step('charge', async () => {
          tries += 1;
          await ctx.set('declined', true);
          throw new TypeError('card declined');
        });
      } catch (error) { caught = (error as Error).message; }
      await lastStep(run, ctx);
      return [caught, await ctx.get('declined', false)];
    }, options);
    expect(await run.output()).toEqual(['card declined', true]);
    expect(tries).toBe(1);
  });

  it('records what a failed try changed with the try that finished', async () => {
    let tries = 0;
    const flaky = step('flaky', async ctx => {
      tries += 1;
      if (tries === 1) { await ctx.set('first', 'tried'); throw new Error('again'); }
      await ctx.set('second', 'done');
      return null;
    }, { retries: { maxAttempts: 2, initialIntervalMs: 0 } });
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step(flaky);
      await lastStep(run, ctx);
      return [await ctx.get('first', 'lost'), await ctx.get('second', 'lost')];
    }, options);
    expect(await run.output()).toEqual(['tried', 'done']);
    expect(tries).toBe(2);
    expect(run.changes('flaky').changes.map((change: any) => change.key)).toEqual(['first', 'second']);
  });

  it('records the changes of the steps inside a step with it', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('outer', async () => {
        await ctx.set('a', 1);
        await ctx.step('inner', async () => { await ctx.set('b', 2); return null; });
        await ctx.set('c', 3);
        return null;
      });
      await lastStep(run, ctx);
      return [await ctx.get('a'), await ctx.get('b'), await ctx.get('c')];
    }, options);
    expect(await run.output()).toEqual([1, 2, 3]);
    expect(run.changes('outer').changes.map((change: any) => change.key)).toEqual(['a', 'b', 'c']);
    expect(run.changes('inner').changes.map((change: any) => change.key)).toEqual(['b']);
  });

  it('records the changes of a tool, and of a function with retries, in the call\'s own record', async () => {
    const save = new Tool('save', 'Save the order', async (ctx: any) => { await ctx.set('tool', 1); return null; });
    const run = new RecordedRun(async (run, ctx) => {
      await save.invoke(ctx, {}, 'call-1');
      await executeFunction(ctx, 'bill', {}, { retries: { maxAttempts: 2 } } as any, async (each: any) => { await each.set('fn', 2); return null; });
      await lastStep(run, ctx);
      return [await ctx.get('tool'), await ctx.get('fn')];
    }, options);
    expect(await run.output()).toEqual([1, 2]);
    expect(run.changes('save').changes).toMatchObject([{ key: 'tool', value: 1 }]);
    expect(run.changes('bill').changes).toMatchObject([{ key: 'fn', value: 2 }]);
  });

  it('records a skipped inner step with the outer step that ran again', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('outer', async () => {
        await ctx.step('inner', async () => { await ctx.set('list', ['inner']); return null; });
        await ctx.step('stop', async () => { await run.loseWorker(); return null; });
        (await ctx.get('list')).push('outer');
        return null;
      });
      // The second worker is lost here, so the third has only outer's record.
      await lastStep(run, ctx);
      return ctx.get('list', 'lost');
    }, options);
    expect(await run.output(2)).toEqual(['inner', 'outer']);
    expect(run.changes('outer').changes.map((change: any) => change.key)).toEqual(['list']);
  });

  it('waits for a change the step started but did not wait for', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('pay', async () => { void ctx.set('order', 'paid'); return null; });
      await lastStep(run, ctx);
      return ctx.get('order', 'nothing');
    }, options);
    expect(await run.output()).toBe('paid');
  });

  it('marks only the largest values too large, and fails only when one is read', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('think', async () => {
        await ctx.set('transcript', 'x'.repeat(50_000));
        await ctx.set('draft', 'y'.repeat(40_000));
        await ctx.set('small', 'kept');
        return null;
      });
      await lastStep(run, ctx);
      return [await ctx.get('small'), (await ctx.get<string>('draft'))!.length, await ctx.get('transcript')];
    }, options);
    const failed = await run.finish();
    expect(failed).toMatchObject({ eventType: 'run.failed', errorType: 'StateLoadError' });
    expect(failed.error).toContain('"transcript"');
    // The runtime's word for "don't try this run again".
    expect(failed.metadata).toEqual({ workerless_retryable: 'false' });
    expect(run.changes('think').changes).toEqual([
      { key: 'transcript', at: expect.any(Number), too_large: true },
      { key: 'draft', at: expect.any(Number), value: 'y'.repeat(40_000) },
      { key: 'small', at: expect.any(Number), value: 'kept' },
    ]);
  });
});

describe('what a new worker starts from', () => {
  it('makes a step\'s change again over what code outside steps set before it', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.set('status', 'started');
      const before = await ctx.get('status');
      await ctx.step('pay', async () => { await ctx.set('status', 'paid'); return null; });
      await lastStep(run, ctx);
      return [before, await ctx.get('status')];
    });
    expect(await run.output()).toEqual(['started', 'paid']);
  });

  it('makes a step\'s change after a change the workflow did not wait for', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      void ctx.set('status', 'started');
      await ctx.step('pay', async () => { await ctx.set('status', 'paid'); return null; });
      await lastStep(run, ctx);
      return ctx.get('status');
    });
    expect(await run.output()).toBe('paid');
  });

  it("records a step's edit beside a change the workflow made before the call and did not wait for", async () => {
    const run = new RecordedRun(async (run, ctx) => {
      void ctx.set('doc', { rows: [] });
      await ctx.step('add', async () => { (await ctx.get('doc') as any).rows.push('a'); return null; });
      await lastStep(run, ctx);
      return ctx.get('doc');
    });
    expect(await run.output()).toEqual({ rows: ['a'] });
    expect(run.changes('add').changes.map((change: any) => change.key)).toEqual(['doc']);
  });

  it("doesn't record a step's change of a key that the workflow set between the call and the step's code", async () => {
    const run = new RecordedRun(async (run, ctx) => {
      const paying = ctx.step('pay', async () => { await ctx.set('status', 'paid'); return null; });
      await ctx.set('status', 'started');
      await paying;
      await lastStep(run, ctx);
      return ctx.get('status');
    });
    // As before steps recorded anything.
    expect(await run.output()).toBe('started');
    expect(run.changes('pay')).toMatchObject({ not_recorded: true });
  });

  it("records a step's change when the workflow changed only another key between the call and the step's code", async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.set('log', []);
      const log = await ctx.get('log') as string[];
      const paying = ctx.step('pay', async () => { await ctx.set('status', 'paid'); return null; });
      log.push('asked');
      await ctx.set('total', 3);
      await paying;
      await lastStep(run, ctx);
      return [await ctx.get('status'), await ctx.get('log'), await ctx.get('total')];
    });
    expect(await run.output()).toEqual(['paid', ['asked'], 3]);
    expect(run.changes('pay').changes.map((change: any) => change.key)).toEqual(['status']);
  });

  it('keeps what code outside steps set after a step', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('pay', async () => { await ctx.set('status', 'paid'); return null; });
      await ctx.set('status', 'told');
      await lastStep(run, ctx);
      return ctx.get('status');
    });
    expect(await run.output()).toBe('told');
  });

  it('brings back nothing of steps side by side, nor of the one before them, whichever is reached first', async () => {
    for (const reversed of [false, true]) {
      WorkflowRegistry.clear();
      const run = new RecordedRun(async (run, ctx) => {
        const set = (key: string) => ctx.step(key, async () => { await ctx.set(key, 'set'); return null; }, { key });
        await set('before');
        // On the second worker, answers come in the order the steps are reached.
        await Promise.all(reversed ? [set('b'), set('a')] : [set('a'), set('b')]);
        await lastStep(run, ctx);
        return Promise.all(['before', 'a', 'b'].map(key => ctx.get(key, 'nothing')));
      });
      expect(await run.output(), `reversed: ${reversed}`).toEqual(['nothing', 'nothing', 'nothing']);
      expect(run.changes('a')).toEqual({ not_recorded: true, at: expect.any(Number) });
    }
  });

  it('never goes back in time when the next worker\'s clock is behind', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('a', async () => { await ctx.set('k', 'a'); return null; });
      await ctx.step('b', async () => { await run.loseWorker(); await ctx.set('k', 'b'); return null; });
      await lastStep(run, ctx);
      return ctx.get('k');
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60 * MINUTE);
    expect(await run.dispatch()).toBe('lost');
    clock.mockReturnValue(now);
    expect(await run.output()).toBe('b');
    expect(run.changes('b').changes[0].at).toBeGreaterThan(run.changes('a').changes[0].at);
  });

  it('does not repeat the events of the changes it brings back', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('pay', async () => { await ctx.set('order', 'paid'); return null; });
      await lastStep(run, ctx);
      return ctx.get('order');
    });
    await run.output();
    expect(run.events.filter(event => event[1] === 'workflow.state.changed')).toHaveLength(1);
  });
});

describe('a pause', () => {
  // Each step brings back its own changes. Code outside steps runs again from
  // an empty state, so it counts once, as it did before.
  it.each([
    ['question', (ctx: any) => ctx.waitForUser('Ship it?')],
    ['signal', (ctx: any) => ctx.waitForSignal('go')],
  ])('keeps steps\' changes after an answered %s, and counts code outside steps once', async (_, pause) => {
    const run = new RecordedRun(async (_run, ctx) => {
      await ctx.set('n', (await ctx.get<number>('n', 0))! + 1);
      await ctx.step('pay', async () => { await ctx.set('order', 'paid'); return null; });
      const answer = await pause(ctx);
      return [answer, await ctx.get('order', 'nothing'), await ctx.get('n')];
    });
    expect(await run.output()).toEqual(['yes', 'paid', 1]);
    expect(run.pauses).toHaveLength(1);
    expect(run.pauses[0].metadata).not.toHaveProperty('workflow_state');
    expect(run.pauses[0].metadata).not.toHaveProperty('workflow_state_through');
  });

  it('goes on from the state a sleep saved, which has the changes of the steps before it', async () => {
    const seen: unknown[] = [];
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('one', async () => { await ctx.set('k', 1); return null; });
      seen.push(await ctx.get('k'));
      await ctx.step('two', async () => { await ctx.set('k', 2); return null; });
      await ctx.sleep(MINUTE, 'nap');
      await ctx.step('three', async () => { await ctx.set('after', 3); return null; });
      await lastStep(run, ctx);
      return [await ctx.get('k'), await ctx.get('after')];
    });
    expect(await run.output()).toEqual([2, 3]);
    // Code between two skipped steps reads what the pause saved.
    expect(seen).toEqual([1, 2, 2]);
    const saved = savedBySleep(run.pauses[0]);
    expect(saved.workflow_state).toEqual({ k: 2 });
    expect(saved.workflow_state_through).toEqual({
      at: run.changes('two').changes[0].at, last: { k: run.changes('two').changes[0].at },
    });
  });

  it('writes an empty through beside a saved state no step changed', async () => {
    const run = new RecordedRun(async (_run, ctx) => { await ctx.sleep(MINUTE, 'nap'); return null; });
    await run.output();
    expect(savedBySleep(run.pauses[0]).workflow_state_through).toEqual({});
  });

  it('keeps the changes of steps before and after a sleep when a question follows it', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('before', async () => { await ctx.set('a', 1); await ctx.set('big', 'x'.repeat(70_000)); return null; });
      await ctx.sleep(MINUTE, 'nap');
      await ctx.step('after', async () => { await ctx.set('b', 2); await ctx.set('a', 3); return null; });
      const answer = await ctx.waitForUser('Go on?');
      await lastStep(run, ctx);
      return [answer, await ctx.get('a'), await ctx.get('b'), (await ctx.get<string>('big'))!.length];
    });
    expect(await run.output()).toEqual(['yes', 3, 2, 70_000]);
    expect(run.pauses).toHaveLength(2);
  });

  it('brings back a step\'s changes though the pause already holds its result', async () => {
    const run = new RecordedRun(async (_run, ctx) => {
      await ctx.step('one', async () => { await ctx.set('one', 1); return null; });
      await ctx.sleep(MINUTE, 'nap');
      await ctx.step('two', async () => { await ctx.set('two', 2); return null; });
      await ctx.waitForUser('Ship it?');
      return [await ctx.get('one'), await ctx.get('two')];
    }, { byReference: false });
    expect(await run.output()).toEqual([1, 2]);
    expect(JSON.parse(run.pauses[1].metadata.completed_steps)).toMatchObject({ 'step:one:0': null, 'step:two:2': null });
    expect(run.settled).toHaveLength(2);
  });

  it('uses the saved value for a change that was too large', async () => {
    const run = new RecordedRun(async (_run, ctx) => {
      await ctx.step('write', async () => { await ctx.set('doc', ['x'.repeat(70_000)]); return null; });
      const doc = (await ctx.get<string[]>('doc'))!;
      doc.push('edited outside');
      await ctx.sleep(MINUTE, 'nap');
      return (await ctx.get<string[]>('doc'))!.map(part => part.length);
    });
    // Code outside steps edits the saved value again, as today.
    expect(await run.output()).toEqual([70_000, 14, 14]);
    const { at } = run.changes('write').changes[0];
    // The workflow was the last to change it.
    expect(savedBySleep(run.pauses[0]).workflow_state_through).toEqual({ at });
  });

  it('keeps a lost value lost over a pause, and carries what the first pause included to the next', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('one', async () => { await ctx.set('lost', 'x'.repeat(70_000)); return null; });
      await ctx.step('stop', async () => { await run.loseWorker(); return null; });
      await ctx.step('two', async () => { await ctx.set('kept', 'y'.repeat(70_000)); return null; });
      await ctx.sleep(MINUTE, 'first');
      await ctx.sleep(MINUTE, 'second');
      return [(await ctx.get<string>('kept'))!.length, await ctx.get('lost', 'default')];
    });
    const failed = await run.finish();
    expect(failed).toMatchObject({ errorType: 'StateLoadError', error: expect.stringContaining('"lost"') });
    const { at } = run.changes('two').changes[0];
    for (const pause of run.pauses) {
      expect(savedBySleep(pause).workflow_state_through).toEqual({
        at, last: { kept: at, lost: run.changes('one').changes[0].at }, lost: ['lost'],
      });
      expect(Object.keys(savedBySleep(pause).workflow_state)).toEqual(['kept']);
    }
  });

  it('does not take a saved value for a change that is not in the saved state', async () => {
    const run = new RecordedRun(async (_run, ctx) => {
      await ctx.step('write', async () => { await ctx.set('doc', 'x'.repeat(70_000)); return null; });
      await ctx.sleep(MINUTE, 'nap');
      return ctx.get('doc');
    });
    run.resume(await run.dispatch());
    const saved = savedBySleep(run.pauses[0]);
    saved.workflow_state.doc = 'older';
    saved.workflow_state_through.at -= 1;
    run.row.continuation_b64 = Buffer.from(JSON.stringify(saved)).toString('base64');
    expect(await run.dispatch()).toMatchObject({ eventType: 'run.failed', errorType: 'StateLoadError' });
  });

  it('goes on from a saved state without a through as it is, because an older version wrote it', async () => {
    const run = new RecordedRun(async (_run, ctx) => {
      const start = await ctx.get('old', 'none');
      await ctx.step('pay', async () => { await ctx.set('order', 'paid'); return null; });
      await ctx.sleep(MINUTE, 'nap');
      return [start, await ctx.get('order')];
    });
    run.resume(await run.dispatch());
    const saved = savedBySleep(run.pauses[0]);
    delete saved.workflow_state_through;
    saved.workflow_state = { old: 'kept', order: 'stale' };
    run.row.continuation_b64 = Buffer.from(JSON.stringify(saved)).toString('base64');
    // A through with no `workflow_state` beside it is another pause's.
    run.row.workflow_state_through = JSON.stringify({ at: 9e15, all_lost: true });
    expect(await run.output()).toEqual(['kept', 'stale']);
  });

  describe('on a push worker, where a signal wait saves the state in metadata', () => {
    // What each part of the workflow finds in `k` when it is reached the last time.
    const seenBy = async (pauses: string[]) => {
      let seen: unknown;
      const run = new RecordedRun(async (_run, ctx) => {
        seen = await ctx.get('k', 'empty');
        for (const [index, pause] of pauses.entries()) {
          await ctx.step(`set${index}`, async () => { await ctx.set('k', index); return null; });
          if (pause === 'signal') await ctx.waitForSignal(`s${index}`);
          else if (pause === 'sleep') await ctx.sleep(MINUTE, `n${index}`);
          else await ctx.waitForUser(`q${index}`);
        }
        return ctx.get('k');
      }, { mode: 'push' });
      expect(await run.output()).toBe(pauses.length - 1);
      return { seen, run };
    };

    it.each([
      [['signal'], 0],
      [['signal', 'sleep'], 1],
      [['sleep', 'signal'], 1],
      [['signal', 'sleep', 'question'], 1],
      [['signal', 'sleep', 'signal'], 2],
      [['sleep', 'signal', 'sleep'], 2],
      [['signal', 'question'], 0],
    ])('goes on from the newest saved state after %s', async (pauses, newest) => {
      expect((await seenBy(pauses)).seen).toBe(newest);
    });

    it('saves both keys in the pause\'s metadata', async () => {
      const { run } = await seenBy(['signal']);
      const { workflow_state, workflow_state_through } = run.pauses[0].metadata;
      expect(JSON.parse(workflow_state)).toEqual({ k: 0 });
      const { at } = run.changes('set0').changes[0];
      expect(JSON.parse(workflow_state_through)).toEqual({ at, last: { k: at } });
    });
  });
});

describe('a value that can\'t be brought back', () => {
  /** A step sets `values`, its worker is lost, then `read` runs on the next one. */
  const afterLoss = (values: Record<string, unknown>, read: (ctx: any) => Promise<unknown>) => new RecordedRun(async (run, ctx) => {
    await ctx.step('set', async () => {
      for (const [key, value] of Object.entries(values)) await ctx.set(key, value);
      return null;
    });
    await lastStep(run, ctx);
    return read(ctx);
  });

  it('marks what JSON refuses or drops as a whole', async () => {
    // ctx.set refuses a BigInt and a cycle at once, so only an edit makes one.
    const makes: Record<string, (ctx: any) => Promise<void>> = {
      fn: ctx => ctx.set('fn', () => 1),
      symbol: ctx => ctx.set('symbol', Symbol('s')),
      cycle: async ctx => { const value: any = {}; await ctx.set('cycle', value); value.self = value; },
      big: async ctx => { const value: any = {}; await ctx.set('big', value); value.deep = 1n; },
    };
    for (const [key, make] of Object.entries(makes)) {
      WorkflowRegistry.clear();
      const run = new RecordedRun(async (run, ctx) => {
        await ctx.step('set', async () => { await make(ctx); return null; });
        await lastStep(run, ctx);
        return ctx.get(key);
      });
      expect(await run.finish(), key).toMatchObject({ eventType: 'run.failed', errorType: 'StateLoadError' });
      expect(run.changes('set').changes).toEqual([{ key, at: expect.any(Number), too_large: true }]);
    }
  });

  it('writes other values as a sleep does, and an undefined one as deleted', async () => {
    const date = new Date(0);
    const run = afterLoss({ date, nested: { a: undefined, b: 1 }, nothing: undefined, nil: null }, async ctx => [
      await ctx.get('date'), await ctx.get('nested'), await ctx.get('nothing', 'default'), await ctx.get('nil', 'default'),
    ]);
    expect(await run.output()).toEqual([date.toISOString(), { b: 1 }, 'default', null]);
    expect(run.changes('set').changes[2]).toEqual({ key: 'nothing', at: expect.any(Number), deleted: true });
  });

  it('is readable again once it is set, and deleting it says it existed', async () => {
    const run = afterLoss({ fn: () => 1, other: () => 2 }, async ctx => {
      await ctx.set('fn', 'new');
      const existed = await ctx.delete('other');
      return [await ctx.get('fn'), existed, await ctx.get('other', 'none')];
    });
    expect(await run.output()).toEqual(['new', true, 'none']);
  });

  it('makes every key unreadable when the keys alone don\'t fit', async () => {
    const keys = Array.from({ length: 2000 }, (_, index) => `key-${index}`);
    const read = async (ctx: any) => {
      const existed = await ctx.delete('key-1');
      await ctx.set('key-2', 'new');
      const readable = [existed, await ctx.get('key-1', 'none'), await ctx.get('key-2')];
      try { await ctx.get('never set'); } catch (error) { readable.push((error as Error).name); }
      return readable;
    };
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('delete all', async () => { for (const key of keys) await ctx.delete(key); return null; });
      await lastStep(run, ctx);
      return read(ctx);
    });
    expect(await run.output()).toEqual([false, 'none', 'new', 'StateLoadError']);
    expect(run.changes('delete all')).toEqual({ all_too_large_at: expect.any(Number) });
  });

  it('says over a pause which keys are readable after such a step', async () => {
    const run = new RecordedRun(async (run, ctx) => {
      await ctx.step('delete all', async () => { for (let i = 0; i < 2000; i++) await ctx.delete(`key-${i}`); return null; });
      await ctx.step('stop', async () => { await run.loseWorker(); return null; });
      await ctx.step('fix', async () => { await ctx.set('back', 1); await ctx.delete('hold'); return null; });
      await ctx.sleep(MINUTE, 'nap');
      return [await ctx.get('back'), await ctx.get('hold', 'none'), await ctx.get('key-1')];
    });
    expect(await run.finish()).toMatchObject({ errorType: 'StateLoadError', error: expect.stringContaining('"key-1"') });
    const [back, hold] = run.changes('fix').changes;
    expect(savedBySleep(run.pauses[0]).workflow_state_through).toEqual({
      at: hold.at, last: { back: back.at, hold: hold.at }, all_lost: true, not_lost: ['hold'],
    });
  });

  it('uses the saved state for such a step when the pause includes it', async () => {
    const run = new RecordedRun(async (_run, ctx) => {
      await ctx.set('kept', 1);
      await ctx.set('key-1', 'here');
      await ctx.step('delete all', async () => { for (let i = 0; i < 2000; i++) await ctx.delete(`key-${i}`); return null; });
      await ctx.sleep(MINUTE, 'nap');
      return [await ctx.get('kept'), await ctx.get('key-1', 'none')];
    });
    expect(await run.output()).toEqual([1, 'none']);
  });

  it('fails a step that reads it for good, without trying the step again', async () => {
    let tries = 0;
    const reads = step('reads', async ctx => { tries += 1; return ctx.get('fn'); }, { retries: { maxAttempts: 3, initialIntervalMs: 0 } });
    const run = afterLoss({ fn: () => 1 }, ctx => ctx.step(reads));
    expect(await run.finish()).toMatchObject({ errorType: 'StateLoadError', metadata: { workerless_retryable: 'false' } });
    expect(tries).toBe(1);
  });

  it('says in a push worker\'s own event that the run isn\'t to be tried again', async () => {
    const failedEvent = async (recovers: boolean) => {
      WorkflowRegistry.clear();
      const run = new RecordedRun(async () => { throw new StateLoadError('lost', { retryable: false }); }, { mode: 'push', recovers });
      await run.finish();
      return run.events.find(([, type]) => type === 'run.failed')!;
    };
    expect(JSON.stringify(await failedEvent(true))).toContain('"workerless_retryable":"false"');
    expect(JSON.stringify(await failedEvent(false))).not.toContain('workerless_retryable');
  });

  it('is left out of the final state without failing a run that never reads it', async () => {
    const run = afterLoss({ fn: () => 1, a: 1 }, async () => 'done');
    expect(await run.output()).toBe('done');
    expect(run.finalState).toEqual({ a: 1 });
  });
});

describe('what stays as it was', () => {
  const body = async (run: RecordedRun, ctx: any) => {
    await ctx.step('pay', async () => { await ctx.set('order', 'x'.repeat(70_000)); return null; });
    await ctx.sleep(MINUTE, 'nap');
    await ctx.step('after', async () => { await ctx.set('after', 1); return null; });
    await lastStep(run, ctx);
    return [(await ctx.get('order')).length, await ctx.get('after', 'lost')];
  };

  // The core leaves the capability out of the dispatch in both cases: a runtime
  // that doesn't offer it, and AGNT5_STEP_STATE_RECOVERY=off.
  it.each([false, true])('records and applies nothing without the capability (step writes: %s)', async writes => {
    const run = new RecordedRun(body, { recovers: false, writes });
    expect(await run.output()).toEqual([70_000, 'lost']);
    expect(run.settled.flatMap(request => request.evidence ?? [])).toEqual([]);
    expect(savedBySleep(run.pauses[0])).not.toHaveProperty('workflow_state_through');
  });

  it('ignores recorded changes and a saved through without the capability', async () => {
    const run = new RecordedRun(body);
    run.resume(await run.dispatch());
    (run.options as RunOptions).recovers = false;
    expect(await run.output()).toEqual([70_000, 'lost']);
  });

  it('sends nothing extra for a step that changes no state', async () => {
    for (const writes of [false, true]) {
      WorkflowRegistry.clear();
      const requests = async (recovers: boolean) => {
        const run = new RecordedRun(async (_run, ctx) => {
          await ctx.set('outside', [1]);
          await ctx.step('read', async () => ctx.get('outside'));
          await ctx.step('fail', async () => { throw new Error('no'); }).catch(() => {});
          return null;
        }, { recovers, writes });
        await run.output();
        return run.settled.map(({ latencyMs, ...request }) => request);
      };
      expect(await requests(true)).toEqual(await requests(false));
    }
  });
});

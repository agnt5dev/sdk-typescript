import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activationId, ActivationKind } from '../activation.js';
import { FunctionRegistry } from '../function.js';
import { WorkflowRegistry } from '../workflow.js';
import type { Context } from '../types.js';
import { DurableRun, DurableRunByValue, LocalRun, OlderRuntimeRun, Run, ServerlessRun } from './step-runs.js';

// Every call of a step or a pause is its own, also when names repeat. A run
// that an earlier SDK version began keeps its old answers.

const NAME_KEYED = [ServerlessRun, LocalRun];
const RESTARTS = [...NAME_KEYED, DurableRun, DurableRunByValue];
const named = <T extends { name: string }>(surfaces: T[]) => surfaces.map(surface => [surface.name, surface] as [string, T]);

let warnings: string[];

beforeEach(() => {
  FunctionRegistry.clear();
  WorkflowRegistry.clear();
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((...parts) => { warnings.push(parts.join(' ')); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const oldAnswerWarnings = () => warnings.filter(text => text.includes('began on an SDK version'));

describe.each(named(RESTARTS))('%s', (_name, Surface) => {
  it.each([undefined, 1, 2, 3, 4])('runs two steps and two pauses of one name, crashed after point %s', async crashAfter => {
    const run = new Surface(async (r, ctx) => {
      const results: string[] = [];
      for (const number of [0, 1]) {
        results.push(await r.step(ctx, 'charge', `charge-${number}`));
        r.point(ctx);
        await ctx.sleep(r.hour, 'wait');
        r.point(ctx);
      }
      return results;
    }, crashAfter);
    expect(await run.finish()).toEqual(['charge-0', 'charge-1']);
    expect(run.ran).toEqual(['charge-0', 'charge-1']);
    if (Surface !== LocalRun) {
      expect(run.paused).toHaveLength(2);
      expect(new Set(run.paused).size).toBe(2);
    }
  });

  it('waits for both unnamed pauses of one length', async () => {
    const run = new Surface(async (r, ctx) => {
      await ctx.sleep(r.hour);
      await ctx.sleep(r.hour);
      return 'done';
    });
    const started = performance.now();
    expect(await run.finish()).toBe('done');
    if (Surface === LocalRun) expect(performance.now() - started).toBeGreaterThan(8);
    else expect(new Set(run.paused).size).toBe(2);
  });

  it.each([undefined, 1, 2, 3])('keeps a step inside a finished step apart, crashed after point %s', async crashAfter => {
    const run = new Surface(async (r, ctx) => {
      const first = await ctx.step('order', async () => {
        const inside = await r.step(ctx, 'charge', 'inside');
        r.point(ctx);
        return inside;
      });
      r.point(ctx);
      const second = await r.step(ctx, 'charge', 'outside');
      r.point(ctx);
      return [first, second];
    }, crashAfter);
    expect(await run.finish()).toEqual(['inside', 'outside']);
    expect(run.ran).toEqual(['inside', 'outside']);
  });

  it('finds a step by its explicit key', async () => {
    const run = new Surface(async (r, ctx) => {
      const results = [
        await r.step(ctx, 'charge', 'a', { key: 'order-a' }),
        await r.step(ctx, 'charge', 'b', { key: 'order-b' }),
        await r.step(ctx, 'charge', 'again', { key: 'order-a' }),
        await r.step(ctx, 'charge', 'unkeyed'),
      ];
      r.point(ctx);
      return results;
    }, 1);
    expect(await run.finish()).toEqual(['a', 'b', 'a', 'unkeyed']);
    expect(run.ran).toEqual(['a', 'b', 'unkeyed']);
  });
});

describe.each(named(NAME_KEYED))('%s', (_name, Surface) => {
  it.each([undefined, 1, 2])('keeps the finished step inside a retried step with a key, crashed after point %s', async crashAfter => {
    let tries = 0;
    const run = new Surface(async (r, ctx) => {
      for (;;) {
        try {
          return await ctx.step('order', async () => {
            const charged = await r.step(ctx, 'charge', 'charged');
            r.point(ctx);
            if (++tries === 1) throw new Error('busy');
            return [charged, await r.step(ctx, 'ship', 'shipped')];
          }, { key: 'order-42' });
        } catch (error) {
          if ((error as Error).message !== 'busy') throw error;
        }
      }
    }, crashAfter);
    expect(await run.finish()).toEqual(['charged', 'shipped']);
    expect(run.ran).toEqual(['charged', 'shipped']);
  });
});

it('runs two steps and two pauses of one name on a runtime without durable steps', async () => {
  const run = new OlderRuntimeRun(async (r, ctx) => {
    const results = [await r.step(ctx, 'charge', 'first')];
    await ctx.sleep(r.hour, 'wait');
    results.push(await r.step(ctx, 'charge', 'second'));
    await ctx.sleep(r.hour, 'wait');
    return results;
  });
  const started = performance.now();
  expect(await run.finish()).toEqual(['first', 'second']);
  expect(performance.now() - started).toBeGreaterThan(8);
});

/** The version before answered the second "charge", "wait" and "ship" from the first ones. */
async function begunBefore(run: Run, ctx: Context) {
  const first = await run.step(ctx, 'charge', 'first');
  await ctx.sleep(run.hour, 'wait');
  const second = await run.step(ctx, 'charge', 'second');
  await ctx.sleep(run.hour, 'wait');
  const shipped = await run.step(ctx, 'ship', 'ship');
  await ctx.sleep(run.hour, 'wait-more');
  const again = await run.step(ctx, 'ship', 'ship-again');
  run.point(ctx);
  return [first, second, shipped, again];
}

describe('a run that began on an earlier version', () => {
  const HOUR = 3_600_000;
  it.each([undefined, 1])('keeps its old answers in a serverless workflow, crashed after point %s', async crashAfter => {
    for (const [steps, ran, output, waited] of [
      // "ship" was not reached, so its second call is a step of its own.
      [{ charge: 'old', wait: 2 * HOUR }, ['ship', 'ship-again'], ['old', 'old', 'ship', 'ship-again'], HOUR],
      [{ charge: 'old', wait: 2 * HOUR, ship: 'shipped', 'wait-more': 0 }, [], ['old', 'old', 'shipped', 'shipped'], HOUR],
      // The open pause keeps its deadline: half of it is left.
      [{ charge: 'old', wait: HOUR / 2 }, ['ship', 'ship-again'], ['old', 'old', 'ship', 'ship-again'], 1.5 * HOUR],
    ] as const) {
      const started = Date.now();
      // A pause was saved as the time it began, given here as how long ago.
      const saved = Object.fromEntries(Object.entries(steps)
        .map(([name, value]) => [name, typeof value === 'number' ? started - value : value]));
      const run = new ServerlessRun(begunBefore, crashAfter, saved);
      expect(await run.finish()).toEqual(output);
      expect(run.ran).toEqual(ran);
      expect(Date.now() - started).toBe(waited);
    }
  });

  it('keeps its old answers in a local context', async () => {
    const run = new LocalRun(begunBefore, 1, { charge: 'old' });
    expect(await run.finish()).toEqual(['old', 'old', 'ship', 'ship-again']);
    expect(run.ran).toEqual(['ship', 'ship-again']);
  });

  it.each(named(NAME_KEYED))('logs a reused answer once per run on %s', async (_name, Surface) => {
    const run = new Surface(async (r, ctx) => {
      for (let i = 0; i < 3; i++) await r.step(ctx, 'charge', 'again');
      r.point(ctx);
      return 'done';
    }, 1, { charge: 'secret' });
    expect(await run.finish()).toBe('done');
    expect(run.ran).toEqual([]);
    expect(oldAnswerWarnings()).toHaveLength(1);
    expect(oldAnswerWarnings()[0]).toContain('charge');
    expect(oldAnswerWarnings()[0]).not.toContain('secret');
  });

  it.each(named(NAME_KEYED))('finds a finished step with an explicit key on %s', async (_name, Surface) => {
    const run = new Surface(async (r, ctx) => [
      await r.step(ctx, 'charge', 'a', { key: 'order-a' }),
      await r.step(ctx, 'charge', 'b', { key: 'order-b' }),
    ], undefined, { 'charge:order-a': 'old' });
    expect(await run.finish()).toEqual(['old', 'b']);
    expect(run.ran).toEqual(['b']);
  });

  it.each(named(NAME_KEYED))('keeps a finished step that is named like a key on %s', async (_name, Surface) => {
    const names = ['step#1:charge', 'step@charge', 'fail#0:charge'];
    const run = new Surface(async (r, ctx) => {
      const old = [];
      for (const name of names) old.push(await r.step(ctx, name, 'again'));
      r.point(ctx);
      const charges = [await r.step(ctx, 'charge', 'first'), await r.step(ctx, 'charge', 'second')];
      r.point(ctx);
      return [...old, ...charges];
    }, 2, Object.fromEntries(names.map(name => [name, `old ${name}`])));
    expect(await run.finish()).toEqual([...names.map(name => `old ${name}`), 'first', 'second']);
    expect(run.ran).toEqual(['first', 'second']);
  });

  const LONG_AGO = 1_700_000_000_000;
  it.each(['order', 'order:42', 'a/b', '50%', 'order:key'].flatMap(name => [[name, false], [name, true]] as const))(
    'keeps the time it read inside step %s, nested %s', async (name, nested) => {
      const reads: number[][] = [];
      const options = name === 'order:key' ? { key: 'key' } : {};
      const run = new ServerlessRun(async (r, ctx) => {
        const stamp = () => ctx.step(options.key ? 'order' : name, async () => {
          reads.push([(await ctx.now()).getTime(), (await ctx.now()).getTime()]);
          r.point(ctx);
        }, options);
        await (nested ? ctx.step('around', stamp) : stamp());
      }, 1, { [`${name}/now:clock:0`]: String(BigInt(LONG_AGO) * 1_000_000n) });
      await run.invoke();
      vi.setSystemTime(Date.now() + 1000);
      await run.finish();
      expect(reads[0]).toEqual([LONG_AGO, 1_800_000_000_000]);
      expect(reads[1]).toEqual(reads[0]);
    });

  it.each(named([DurableRun, DurableRunByValue]))('keeps its old pause on %s', async (_name, Surface) => {
    const id = await activationId('project-1', 'run-1', '', ActivationKind.Timer, 'sleep:wait');
    for (const how of ['saved', 'resumed', 'replayed']) {
      warnings.length = 0;
      const run = new Surface(async (r, ctx) => {
        for (const name of ['wait', 'wait', 'more', 'more']) await ctx.sleep(r.hour, name);
        return 'done';
      });
      if (how === 'saved') run.dispatch = { completed_steps: JSON.stringify({ 'sleep:wait': null }) };
      if (how === 'resumed') run.dispatch = { timer_key: 'sleep:wait', activation_id: id };
      if (how === 'replayed') run.done.set(id, new TextEncoder().encode('null'));
      expect(await run.finish()).toBe('done');
      // "wait" was already saved. "more" was not reached, so it gets both pauses.
      expect(run.paused).toEqual(['sleep:more', 'sleep#1:more']);
      expect(oldAnswerWarnings()).toHaveLength(1);
    }
  });
});

it('keeps the time read in a step apart from one in a nested step of that name', async () => {
  const reads: number[] = [];
  const run = new ServerlessRun(async (r, ctx) => {
    const stamp = () => ctx.step('stamp', async () => { reads.push((await ctx.now()).getTime()); });
    await stamp();
    r.point(ctx);
    await ctx.step('around', stamp);
  }, 1);
  await run.invoke();
  vi.setSystemTime(Date.now() + 1000);
  await run.finish();
  expect(reads[1]! - reads[0]!).toBe(1000);
});

it('goes on with a retry stopped after it read the time', async () => {
  const tries: number[] = [];
  const run = new ServerlessRun(async (r, ctx) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await ctx.step('order', async () => {
          tries.push(attempt);
          if (tries.length === 1) throw new Error('busy');
          await ctx.now();
          r.point(ctx);
          return attempt;
        });
      } catch (error) {
        if ((error as Error).message !== 'busy') throw error;
      }
    }
  }, 1);
  expect(await run.finish()).toBe(1);
  expect(tries).toEqual([0, 1, 1]);
});

it.each(named([DurableRun, DurableRunByValue]))('lets a step have the name of a pause on %s', async (_name, Surface) => {
  const run = new Surface(async (r, ctx) => {
    const first = await r.step(ctx, 'sleep:wait', 'step');
    r.point(ctx);
    await ctx.sleep(r.hour, 'wait');
    await ctx.sleep(r.hour, 'wait');
    return first;
  }, 1);
  expect(await run.finish()).toBe('step');
  expect(run.ran).toEqual(['step']);
  expect(run.paused).toHaveLength(2);
});

it('knows a pause that its worker held as new after a replay', async () => {
  // The worker waits by the clock.
  vi.useRealTimers();
  const run = new DurableRun(async (r, ctx) => {
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const slow = ctx.step('slow', async () => { await released; return 'slow'; });
    await ctx.sleep(10, 'wait');
    release();
    await slow;
    r.point(ctx);
    await ctx.sleep(r.hour, 'wait');
    return 'done';
  }, 1);
  expect(await run.finish()).toBe('done');
  expect(run.paused).toEqual(['sleep#1:wait']);
});

it('tells two pauses of one name started together apart', async () => {
  const run = new DurableRun(async (_r, ctx) => {
    await Promise.all([ctx.sleep(10, 'wait'), ctx.sleep(10, 'wait')]);
    return 'done';
  });
  await run.finish();
  expect(new Set(run.begun)).toEqual(new Set(['sleep:wait', 'sleep#1:wait']));
});

describe.each(named(NAME_KEYED))('names on %s', (_name, Surface) => {
  it('stay apart when they look like keys', async () => {
    const everyStep = ['root', 'c', 'in x', 'in second x', 'in x#1', 'b/0:c', 'in a', 'in a/0:b', 'looks like a key', 'second'];
    for (const crashAfter of [undefined, 1, 2, 3, 4, 5, 6]) {
      const run = new Surface(async (r, ctx) => {
        const inner = async (outer: string, name: string, result: string) => {
          await ctx.step(outer, () => r.step(ctx, name, result));
          r.point(ctx);
        };
        await r.step(ctx, 'charge', 'root');
        await r.step(ctx, 'c', 'c');
        await inner('x', 'charge', 'in x');
        await inner('x', 'charge', 'in second x');
        await inner('x#1', 'charge', 'in x#1');
        await r.step(ctx, 'b/0:c', 'b/0:c');
        await inner('a', 'b/0:c', 'in a');
        await inner('a/0:b', 'c', 'in a/0:b');
        // A name like the key of a second "charge".
        await r.step(ctx, '__agnt5__/step#1:charge', 'looks like a key');
        await r.step(ctx, 'charge', 'second');
        r.point(ctx);
        for (const name of ['wait', 'wait', 'wait#1']) await ctx.sleep(r.hour, name);
        return 'done';
      }, crashAfter);
      await run.finish();
      expect(run.ran).toEqual(everyStep);
      expect(new Set(run.paused).size).toBe(run.paused.length);
    }
  });

  it('keep the results of steps started together', async () => {
    const run = new Surface(async (r, ctx) => {
      const results = await Promise.all(['a', 'b', 'c'].map(item => r.step(ctx, 'charge', item)));
      r.point(ctx);
      return results;
    }, 1);
    expect(await run.finish()).toEqual(['a', 'b', 'c']);
    expect(run.ran).toEqual(['a', 'b', 'c']);
  });

  it('are found by the version before, whichever call the result is of', async () => {
    const run = new Surface(async (r, ctx) => {
      await expect(ctx.step('charge', async () => { throw new Error('declined'); })).rejects.toThrow('declined');
      await r.step(ctx, 'charge', 'charged');
      r.point(ctx);
    }, 1);
    await run.invoke();
    const saved = run instanceof ServerlessRun ? run.steps.charge : JSON.parse((run as LocalRun).rows.get('step:charge')!);
    expect(saved).toBe('charged');
  });

  it('try a failed step again when nothing followed it', async () => {
    let attempts = 0;
    const run = new Surface(async (r, ctx) => {
      const result = await ctx.step('charge', async () => {
        if (++attempts === 1) throw new Error('declined');
        return 'charged';
      }).catch(() => 'declined');
      r.point(ctx);
      return result;
    }, 1);
    expect(await run.finish()).toBe('charged');
  });
});

/**
 * Values that code still holds: an object the workflow or a step got or set,
 * and edits in place later. What a run without the recovery keeps, one with it
 * must keep too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LM } from '../lm.js';
import { step } from '../step.js';
import { WorkflowRegistry } from '../workflow.js';
import { RecordedRun } from './recorded-run.js';
import type { RunOptions } from './recorded-run.js';

vi.mock('#native-loader', () => {
  const stream = async (_request: unknown, callback: (chunk: unknown) => void) => {
    for (const content of ['one ', 'two']) {
      callback({ chunkType: 'delta', content });
      await new Promise(resolve => { setTimeout(resolve, 5); });
    }
    callback({ chunkType: 'completed', response: { id: 'r', model: 'gpt-4o-mini', text: 'one two', finishReason: 'stop' } });
  };
  const bindings = { LanguageModel: { openai: () => ({ stream }) } };
  return { getLoadedNativeBindings: () => null, tryLoadNativeBindings: () => bindings, loadNativeBindings: () => bindings };
});

beforeEach(() => {
  WorkflowRegistry.clear();
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const pause = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
const twice = { retries: { maxAttempts: 2, initialIntervalMs: 0 } };
const failsOnce = () => {
  let failed = false;
  return () => { if (!failed) { failed = true; throw new Error('again'); } };
};
const ask = (onText: (text: string) => unknown) => LM.openai().stream(
  { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }] },
  chunk => { if (chunk.chunkType === 'delta') void onText(chunk.content ?? ''); },
);

/** What `key` holds before a question, and on the worker that gets the answer. */
async function aroundQuestion(body: (ctx: any) => Promise<unknown>, key: string, options: RunOptions = {}) {
  const seen: unknown[] = [];
  await new RecordedRun(async (_run, ctx) => {
    await body(ctx);
    seen.push(structuredClone(await ctx.get(key, 'nothing')));
    await ctx.waitForUser('ok?');
    return null;
  }, options).output(0);
  return seen;
}

describe('an object that code holds while a finished step is skipped', () => {
  it('gets the edits made to it after the step around was tried again', async () => {
    const fail = failsOnce();
    const [here] = await aroundQuestion(async ctx => {
      await ctx.set('log', { ok: [] });
      await ctx.step(step('outer', async each => {
        const log = await each.get('log') as any;
        await each.step('inner', async () => { (await each.get('log') as any).fetched = true; return null; });
        fail();
        log.approved = true;
        return null;
      }, twice));
    }, 'log');
    expect(here).toEqual({ ok: [], fetched: true, approved: true });
  });

  it("keeps the workflow's edit and the step's on the next worker", async () => {
    const seen = await aroundQuestion(async ctx => {
      const report: any = { items: [] };
      await ctx.set('log', report);
      await ctx.step('fetch', async () => { (await ctx.get('log')).items.push('fetched'); return null; });
      report.approved = true;
    }, 'log');
    expect(seen).toEqual([{ items: ['fetched'], approved: true }, { items: ['fetched'], approved: true }]);
  });

  it("keeps what a step did and the workflow's edit, made before the step's code started, after a sleep", async () => {
    for (const again of [false, true]) {
      WorkflowRegistry.clear();
      const run = new RecordedRun(async (_run, ctx) => {
        await ctx.step('setup', async () => { await ctx.set('doc', { rows: [] }); return null; });
        const doc = await ctx.get('doc');
        const { rows } = doc;
        const adding = ctx.step('add', async () => { (await ctx.get('doc')).step = true; return null; });
        doc.workflow = true;
        if (again) await ctx.set('doc', doc);
        await adding;
        await ctx.sleep(60_000, 'nap');
        rows.push('later');
        return ctx.get('doc');
      });
      expect(await run.output(0)).toEqual({ rows: ['later'], step: true, workflow: true });
      expect(run.changes('add')).toMatchObject({ not_recorded: true });
    }
  });


  it("does so when the step sets the object it got again", async () => {
    const seen = await aroundQuestion(async ctx => {
      const report: any = { items: [] };
      await ctx.set('log', report);
      await ctx.step('fetch', async () => {
        const log = await ctx.get('log');
        log.items.push('fetched');
        await ctx.set('log', log);
        return null;
      });
      report.approved = true;
    }, 'log');
    expect(seen).toEqual([{ items: ['fetched'], approved: true }, { items: ['fetched'], approved: true }]);
  });

  it('stays an instance of its class, with its dates', async () => {
    class Report { items: string[] = []; at = new Date(0); add(item: string) { this.items.push(item); } }
    const kinds: unknown[] = [];
    await aroundQuestion(async ctx => {
      await ctx.set('log', new Report());
      await ctx.step('fetch', async () => { (await ctx.get('log')).add('fetched'); return null; });
      const log = await ctx.get('log');
      kinds.push([log instanceof Report, log.at instanceof Date, log.items]);
    }, 'log');
    expect(kinds).toEqual([[true, true, ['fetched']], [true, true, ['fetched']]]);
  });

  it('keeps an element of a list that code holds, though the step removed one before it', async () => {
    const seen = await aroundQuestion(async ctx => {
      const [first, second]: any[] = [{ name: 'first' }, { name: 'second' }];
      await ctx.set('list', [first, second]);
      await ctx.step('drop', async () => { (await ctx.get('list')).shift(); return null; });
      second.approved = true;
    }, 'list');
    expect(seen).toEqual([[{ name: 'second', approved: true }], [{ name: 'second', approved: true }]]);
  });
});

describe('steps side by side that push to one list', () => {
  it('keep every entry when one of them is tried again on the same worker', async () => {
    const fail = failsOnce();
    const [here] = await aroundQuestion(async ctx => {
      await ctx.set('list', []);
      await Promise.all([
        ctx.step(step('outer', async each => {
          await each.step('fetch', async () => { (await each.get('list') as any).push('fetched'); return null; });
          await pause(60);
          fail();
          (await each.get('list') as any).push('outer done');
          return null;
        }, twice)),
        ctx.step('sibling', async () => { await pause(25); (await ctx.get('list')).push('sibling'); return null; }),
      ]);
    }, 'list');
    // On a busy machine the sibling can come first.
    expect([...here].sort()).toEqual(['fetched', 'outer done', 'sibling']);
  });
});

describe('a list that the workflow adds to beside steps', () => {
  it.each(['fetch-1', 'fetch-2', 'fetch-3'])('has each result once when the answer for %s comes last on the next worker', async slow => {
    const seen: number[][] = [];
    const run = new RecordedRun(async (_run, ctx) => {
      const results: number[] = [];
      await ctx.set('results', results);
      await Promise.all([1, 2, 3].map(async n => {
        results.push(await ctx.step(`fetch-${n}`, async () => { await pause(n * 10); return n; }));
      }));
      seen.push([...await ctx.get('results') as number[]].sort());
      await ctx.waitForUser('ok?');
      return null;
    });
    run.beforeAnswer = async name => { if (seen.length > 0 && name === slow) await pause(5); };
    await run.output(0);
    expect(seen).toEqual([[1, 2, 3], [1, 2, 3]]);
  });

  it('keeps over a sleep what steps side by side added to it, when a step made it', async () => {
    const seen: unknown[] = [];
    await new RecordedRun(async (_run, ctx) => {
      await ctx.step('make', async () => { await ctx.set('log', []); return null; });
      const log = (await ctx.get<string[]>('log'))!;
      await Promise.all(['one', 'two'].map(name => ctx.step(name, async () => { await pause(5); log.push(name); return null; })));
      await ctx.sleep(60_000, 'nap');
      // The two can start in another order.
      seen.push([...(await ctx.get<string[]>('log'))!].sort());
      return null;
    }).output(0);
    expect(seen).toEqual([['one', 'two']]);
  });
});

describe('what a stream callback changes after the stream ended', () => {
  const late = 40;
  it.each<[string, string, unknown, (ctx: any, keep: (work: Promise<unknown>) => void) => Promise<unknown>]>([
    ['another key', 'flagged', true, async (ctx, keep) => ask(text => {
      void ctx.set('draft', text);
      keep(pause(late).then(() => ctx.set('flagged', true)));
    })],
    ['the same key', 'status', 'checked', async (ctx, keep) => ask(() => {
      void ctx.set('status', 'streaming');
      keep(pause(late).then(() => ctx.set('status', 'checked')));
    })],
    ['through a promise chain', 'draft', 'one two', async (ctx, keep) => {
      let chain: Promise<unknown> = Promise.resolve();
      let draft = '';
      await ask(text => { chain = chain.then(async () => { await pause(8); draft += text; await ctx.set('draft', draft); }); keep(chain); });
    }],
    ['after a step it runs', 'verdict', 'bad', async (ctx, keep) => {
      let asked = false;
      await ask(() => {
        if (asked) return;
        asked = true;
        void ctx.set('verdict', 'checking');
        keep(ctx.step('moderate', async () => { await pause(late); return 'bad'; }).then((verdict: string) => ctx.set('verdict', verdict)));
      });
    }],
    ['a list, in place', 'lines', ['late'], async (ctx, keep) => {
      let asked = false;
      await ctx.set('lines', []);
      await ask(() => {
        if (asked) return;
        asked = true;
        void ctx.set('draft', 'x');
        keep(ctx.get('lines').then(async (lines: string[]) => { await pause(late); lines.push('late'); }));
      });
    }],
    ['a value it adds to, after another call', 'draft', 'one two', async (ctx, keep) => ask(text => {
      keep(Promise.resolve().then(async () => {
        for (let turn = 0; turn < 20; turn += 1) await null;
        await ctx.set('draft', `${await ctx.get('draft', '')}${text}`);
      }));
    })],
  ])('is there on the next worker: %s', async (_name, key, value, body) => {
    const run = (options: RunOptions) => aroundQuestion(async ctx => {
      const work: Promise<unknown>[] = [];
      await body(ctx, each => work.push(each));
      await Promise.all(work);
    }, key, options);
    expect(await run({ recovers: false })).toEqual([value, value]);
    expect(await run({})).toEqual([value, value]);
  });
});

describe('a stream whose callback changes the state', () => {
  it('has its changes in the record of the step around it, and nothing twice when that step is tried again', async () => {
    const fail = failsOnce();
    const run = new RecordedRun(async (_run, ctx) => {
      await ctx.set('lines', []);
      await ctx.step(step('write', async each => {
        await ask(text => { void each.get('lines').then((lines: any) => { lines.push(text); }); void each.set('draft', text); });
        fail();
        return null;
      }, twice));
      const seen = [structuredClone(await ctx.get('lines')), await ctx.get('draft')];
      await ctx.waitForUser('ok?');
      return seen;
    });
    // The second try gets the whole text at once, as every replay does.
    expect(await run.output(0)).toEqual([['one ', 'two', 'one two'], 'one two']);
    expect(run.changes('write').changes).toEqual([
      expect.objectContaining({ key: 'lines', value: ['one ', 'two', 'one two'], edited: [[[], []]] }),
      expect.objectContaining({ key: 'draft', value: 'one two' }),
    ]);
    expect(run.changes('openai/gpt-4o-mini')).toBeUndefined();
  });

  it('has nothing twice when work it started before the end is slower than the replay', async () => {
    const run = (options: RunOptions) => aroundQuestion(async ctx => {
      const work: Promise<unknown>[] = [];
      await ctx.set('draft', '');
      await ask(text => { work.push(pause(2).then(async () => ctx.set('draft', `${await ctx.get('draft')}${text}`))); });
      await Promise.all(work);
    }, 'draft', options);
    expect(await run({ recovers: false })).toEqual(['one two', 'one two']);
    expect(await run({})).toEqual(['one two', 'one two']);
  });

  it('beside a step that set another list for the same key is the same as without the recovery', async () => {
    const run = (options: RunOptions) => aroundQuestion(async ctx => {
      await ctx.set('lines', []);
      const streamed = ask(text => { void ctx.get('lines').then((lines: string[]) => { lines.push(text); }); });
      await Promise.all([streamed, ctx.step('beside', async () => { await streamed; await ctx.set('lines', ['beside']); return null; })]);
    }, 'lines', options);
    expect((await run({ recovers: false }))[1]).toEqual(['one two']);
    expect((await run({}))[1]).toEqual(['one two']);
  });
});

describe('across a pause that saves the state', () => {
  const run = async (body: (ctx: any) => Promise<unknown>, key: string, options: RunOptions = {}) => {
    const seen: unknown[] = [];
    const recorded = new RecordedRun(async (_run, ctx) => {
      await body(ctx);
      await ctx.sleep(60_000, 'nap');
      seen.push(structuredClone(await ctx.get(key, 'nothing')));
      await ctx.sleep(60_000, 'again');
      return null;
    }, options);
    await recorded.output(0);
    return { seen, recorded };
  };

  it('goes on with the value that the workflow sets again when work of a finished step changed it, as without the recovery', async () => {
    const body = async (ctx: any) => {
      await ctx.set('status', 'new');
      let work: Promise<unknown> | undefined;
      await ctx.step('ask', async () => {
        await ctx.set('status', 'streaming');
        work = pause(10).then(() => ctx.set('status', 'checked'));
        return null;
      });
      await work;
    };
    for (const recovers of [true, false]) expect((await run(body, 'status', { recovers })).seen).toEqual(['new', 'new']);
  });

  it.each([
    ['sets a key', 'with one write', true, (ctx: any) => ctx.set('log', ['streaming', 'checked'])],
    ['sets a key', 'with the classic calls', false, (ctx: any) => ctx.set('log', ['streaming', 'checked'])],
    ['edits a list', 'with one write', true, async (ctx: any) => { (await ctx.get('log')).push('checked'); }],
    ['edits a list', 'with the classic calls', false, async (ctx: any) => { (await ctx.get('log')).push('checked'); }],
  ])('keeps it when that work %s while the step is being recorded %s', async (_what, _how, writes, change) => {
    const seen: unknown[] = [];
    const recorded = new RecordedRun(async (_run, ctx) => {
      let work: Promise<unknown> | undefined;
      await ctx.step('ask', async () => {
        await ctx.set('log', ['streaming']);
        work = written.then(() => change(ctx));
        return null;
      });
      await work;
      await ctx.sleep(60_000, 'nap');
      seen.push(structuredClone(await ctx.get('log')));
      return null;
    }, { writes });
    let write = () => {};
    const written = new Promise<void>(resolve => { write = resolve; });
    recorded.beforeReceipt = async () => { write(); await pause(20); };
    await recorded.output(0);
    expect(seen).toEqual([['streaming', 'checked']]);
  });

  it('keeps the list that the workflow holds when a step made it too large to record', async () => {
    const big = 'x'.repeat(70_000);
    const { seen, recorded } = await run(async ctx => {
      const history = [big];
      await ctx.set('history', history);
      await ctx.step('ask', async () => { (await ctx.get('history')).push('answer'); return null; });
      history.push('thanks');
    }, 'history');
    // The workflow's own edit after the step is in the saved state too, so it counts once: without that step's.
    expect(seen).toEqual([[big, 'thanks'], [big, 'thanks']]);
    expect(recorded.changes('ask').changes).toEqual([{
      key: 'history', at: expect.any(Number), too_large: true, edited: [[[], []]], sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    }]);
  });

  it("counts the workflow's own additions once when a step set a copy that was too large to record", async () => {
    const big = 'x'.repeat(70_000);
    const { seen } = await run(async ctx => {
      await ctx.set('history', [big]);
      await ctx.step('ask', async () => { await ctx.set('history', [...await ctx.get('history'), 'answer']); return null; });
      await ctx.set('history', [...await ctx.get('history'), 'thanks']);
    }, 'history');
    expect(seen).toEqual([[big, 'thanks'], [big, 'thanks']]);
  });

  it('gives the held list a too large edit that nothing changed since', async () => {
    const big = 'x'.repeat(70_000);
    let held: string[] = [];
    const { seen } = await run(async ctx => {
      held = [big];
      await ctx.set('history', held);
      await ctx.step('ask', async () => { (await ctx.get('history')).push('answer'); return null; });
    }, 'history');
    expect(seen).toEqual([[big, 'answer'], [big, 'answer']]);
    expect(held).toEqual([big, 'answer']);
  });
});

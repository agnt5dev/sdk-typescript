/** State that code around a model call changes: the callback of `lm.stream`, and an agent's `afterModel`. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { LM } from '../lm.js';
import { WorkflowRegistry } from '../workflow.js';
import { RecordedRun } from './recorded-run.js';
import type { RunOptions } from './recorded-run.js';

// On Node 24 native code calls the callback without the caller's async context.
const withoutContext = AsyncLocalStorage.snapshot();
const calls = { made: 0, fail: false };

vi.mock('#native-loader', () => {
  const stream = async (_request: unknown, callback: (chunk: unknown) => void) => {
    calls.made += 1;
    for (const content of ['one ', 'two']) {
      withoutContext(callback, { chunkType: 'delta', content });
      await new Promise(resolve => { setImmediate(resolve); });
    }
    if (calls.fail) throw new Error('provider stream interrupted');
    withoutContext(callback, { chunkType: 'completed', response: { id: 'r', model: 'gpt-4o-mini', text: 'one two', finishReason: 'stop' } });
  };
  const generate = async (request: any) => {
    calls.made += 1;
    return { id: 'r', model: request.model, text: 'hi', finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  };
  const bindings = { LanguageModel: { openai: () => ({ stream, generate }) } };
  return { getLoadedNativeBindings: () => null, tryLoadNativeBindings: () => bindings, loadNativeBindings: () => bindings };
});

beforeEach(() => {
  WorkflowRegistry.clear();
  Object.assign(calls, { made: 0, fail: false });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const ask = (onText: (text: string) => void) => LM.openai().stream(
  { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }] },
  chunk => { if (chunk.chunkType === 'delta') onText(chunk.content ?? ''); },
);

/** What the workflow reads before and after a question, which another worker answers. */
async function beforeAndAfter(body: (ctx: any) => Promise<unknown>, key: string, options?: RunOptions) {
  const seen: unknown[] = [];
  const run = new RecordedRun(async (_run, ctx) => {
    await body(ctx);
    seen.push(await ctx.get(key, 'nothing'));
    await ctx.waitForUser('ok?');
    return null;
  }, options);
  await run.output(0);
  return { seen, run };
}

describe('state that a stream callback changes', () => {
  it('comes back with the step around the stream', async () => {
    const { seen } = await beforeAndAfter(ctx => ctx.step('write', async () => {
      let draft = '';
      await ask(text => { draft += text; void ctx.set('draft', draft); });
      return null;
    }), 'draft');
    expect(seen).toEqual(['one two', 'one two']);
    expect(calls.made).toBe(1);
  });

  it('is not added twice by a callback that appends, which a replay calls again', async () => {
    const texts: string[] = [];
    const { seen } = await beforeAndAfter(ctx => ask(text => {
      texts.push(text);
      void ctx.get('draft', '').then((draft: string) => ctx.set('draft', draft + text));
    }), 'draft');
    expect(seen).toEqual(['one two', 'one two']);
    expect(texts).toEqual(['one ', 'two', 'one two']);
  });

  it('gives way to a step beside it that changed the key later', async () => {
    const { seen } = await beforeAndAfter(async ctx => {
      const streamed = ask(text => { void ctx.set('status', text); });
      await Promise.all([streamed, ctx.step('beside', async () => {
        await streamed;
        await ctx.set('status', 'beside');
        return null;
      })]);
    }, 'status');
    expect(seen).toEqual(['beside', 'beside']);
  });

  it("doesn't edit what a step beside it set later, when a replay calls the callback again", async () => {
    const { seen } = await beforeAndAfter(async ctx => {
      await ctx.set('lines', []);
      const streamed = ask(text => { void ctx.get('lines').then((lines: string[]) => { lines.push(text); }); });
      await Promise.all([ctx.step('beside', async () => {
        await streamed;
        await ctx.set('lines', ['beside']);
        return null;
      }), streamed]);
    }, 'lines');
    expect(seen).toEqual([['beside'], ['beside']]);
  });

  it('comes back when the stream failed and the workflow caught it, though the callback is not called again', async () => {
    calls.fail = true;
    let texts = 0;
    const { seen } = await beforeAndAfter(ctx => ask(text => { texts += 1; void ctx.set('draft', text); }).catch(() => {}), 'draft');
    expect(seen).toEqual(['two', 'two']);
    expect(texts).toBe(2);
  });

  it('is not recorded without the capability, and the callback changes it again', async () => {
    const { seen, run } = await beforeAndAfter(async ctx => {
      let written: Promise<void> | undefined;
      await ask(text => { written = ctx.set('draft', text); });
      await written;
    }, 'draft', { recovers: false });
    expect(seen).toEqual(['two', 'one two']);
    expect(run.settled.flatMap(each => each.evidence.map((item: any) => item.evidenceType))).toEqual(['model_provider_terminal_v1']);
  });
});

describe("state that an agent's afterModel changes", () => {
  // It runs after the recorded call, so a skipped call doesn't skip it.
  it.each([['in a step', true], ['in the workflow', false]])('is there on the next worker when the agent runs %s', async (_name, inStep) => {
    const { seen } = await beforeAndAfter(async ctx => {
      const agent = new Agent({
        name: 'greeter', model: LM.openai(), modelName: 'openai/gpt-4o-mini', instructions: 'Greet.',
        callbacks: { afterModel: async (_model: unknown, _request: unknown, response: any) => { await ctx.set('reply', response.text); } },
      } as any);
      if (inStep) await ctx.step('greet', async () => (await agent.run('hello', ctx)).output);
      else await agent.run('hello', ctx);
    }, 'reply');
    expect(seen).toEqual(['hi', 'hi']);
    expect(calls.made).toBe(1);
  });
});

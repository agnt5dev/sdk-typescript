import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Agent } from '../agent.js';
import { lmCompleted } from '../events.js';
import { LM, type Citation, type GenerateRequest, type StreamChunk } from '../lm.js';
import { tool } from '../tool.js';

const generate = vi.fn();
const stream = vi.fn();

vi.mock('#native-loader', () => {
  const bindings = {
    LanguageModel: {
      anthropic: () => ({ generate, stream }),
    },
  };
  return {
    getLoadedNativeBindings: () => null,
    tryLoadNativeBindings: () => bindings,
    loadNativeBindings: () => bindings,
  };
});

const crmGuide: Citation = {
  url: 'https://example.com/crm',
  title: 'CRM guide',
  citedText: 'Built for accounting firms.',
};
const review: Citation = {
  url: 'https://example.org/review',
  title: 'Review',
  citedText: 'Billing is the standout.',
};

// napi-rs returns a missing Option as null, not undefined.
function nativeCitation(citation: Citation) {
  return {
    url: citation.url,
    title: citation.title ?? null,
    citedText: citation.citedText ?? null,
  };
}

const request = {
  model: 'anthropic/claude-sonnet-5-5',
  messages: [{ role: 'user' as const, content: 'Best CRM for accountants?' }],
};

describe('LM citations', () => {
  beforeEach(() => {
    generate.mockReset();
    stream.mockReset();
  });

  it('returns the sources the provider cited', async () => {
    generate.mockResolvedValue({
      id: 'response-1',
      model: 'anthropic/claude-sonnet-5-5',
      text: 'Firms like it for billing.',
      citations: [nativeCitation(crmGuide), nativeCitation({ url: 'https://example.net' })],
    });

    const response = await LM.anthropic({ apiKey: 'test-key' }).generate(request);

    expect(response.text).toBe('Firms like it for billing.');
    expect(response.citations).toEqual([crmGuide, { url: 'https://example.net' }]);
  });

  it('returns an empty list when the provider cited nothing', async () => {
    generate.mockResolvedValue({
      id: 'response-2',
      model: 'anthropic/claude-sonnet-5-5',
      text: 'No sources.',
    });

    const response = await LM.anthropic({ apiKey: 'test-key' }).generate(request);

    expect(response.citations).toEqual([]);
  });

  it('returns the sources on a completed stream chunk', async () => {
    stream.mockImplementation(async (_request: unknown, callback: (chunk: unknown) => void) => {
      callback({ chunkType: 'delta', content: 'Firms like it.' });
      callback({
        chunkType: 'completed',
        response: {
          id: 'response-3',
          model: 'anthropic/claude-sonnet-5-5',
          text: 'Firms like it.',
          citations: [nativeCitation(crmGuide)],
        },
      });
    });
    const chunks: StreamChunk[] = [];

    await LM.anthropic({ apiKey: 'test-key' }).stream(request, chunk => chunks.push(chunk));

    expect(chunks.at(-1)?.response?.citations).toEqual([crmGuide]);
  });
});

function callbackStreamingLM(
  streamFn: (request: GenerateRequest, callback: (chunk: StreamChunk) => void) => Promise<void>,
): LM {
  const model = Object.create(LM.prototype) as LM;
  Object.defineProperty(model, 'providerName', { value: 'anthropic' });
  (model as any).stream = streamFn;
  (model as any).generate = async () => {
    throw new Error('callback streaming LM fell back to generate');
  };
  return model;
}

describe('Agent citations', () => {
  it('collects the sources from every model turn, once each', async () => {
    let call = 0;
    const model = callbackStreamingLM(async (_request, callback) => {
      if (call === 0) {
        call += 1;
        callback({
          chunkType: 'completed',
          response: {
            id: 'response-tool',
            model: 'claude-sonnet-5-5',
            text: '',
            toolCalls: [{ id: 'call-1', name: 'lookup', arguments: '{}' }],
            citations: [crmGuide],
          },
        });
        return;
      }
      callback({
        chunkType: 'completed',
        response: {
          id: 'response-final',
          model: 'claude-sonnet-5-5',
          text: 'Firms like it for billing.',
          citations: [review, crmGuide],
        },
      });
    });
    const agent = new Agent({
      name: 'citing-agent',
      model,
      modelName: 'anthropic/claude-sonnet-5-5',
      instructions: 'Answer the question.',
      tools: [tool('lookup', { description: 'Look something up' }, async () => 'ok')],
      maxIterations: 3,
    });

    const result = await agent.run('Best CRM for accountants?');

    expect(result.output).toBe('Firms like it for billing.');
    expect(result.citations).toEqual([crmGuide, review]);
  });
});

describe('lm.completed citations', () => {
  const base = {
    model: 'anthropic/claude-sonnet-5-5',
    provider: 'anthropic',
    output: 'Firms like it.',
    inputTokens: 1,
    outputTokens: 1,
    totalTokens: 2,
    durationMs: 5,
  };

  it('records the cited sources as the Python SDK spells them', () => {
    const event = lmCompleted('lm-1', 'parent-1', {
      ...base,
      citations: [crmGuide, { url: 'https://example.net' }],
    });

    expect(event.outputData).toMatchObject({
      citations: [
        { url: crmGuide.url, title: crmGuide.title, cited_text: crmGuide.citedText },
        { url: 'https://example.net', title: null, cited_text: null },
      ],
    });
  });

  it('leaves the payload unchanged when nothing was cited', () => {
    const event = lmCompleted('lm-1', 'parent-1', { ...base, citations: [] });

    expect(event.outputData).toEqual({ output: 'Firms like it.', tool_calls: null });
  });
});

describe('handoff citations', () => {
  it('keeps the sources the handoff target cited', async () => {
    const target = new Agent({
      name: 'researcher',
      model: callbackStreamingLM(async (_request, callback) => {
        callback({
          chunkType: 'completed',
          response: {
            id: 'response-target',
            model: 'claude-sonnet-5-5',
            text: 'Firms like it for billing.',
            citations: [review],
          },
        });
      }),
      modelName: 'anthropic/claude-sonnet-5-5',
      instructions: 'Research the question.',
    });
    const coordinator = new Agent({
      name: 'coordinator',
      model: callbackStreamingLM(async (_request, callback) => {
        callback({
          chunkType: 'completed',
          response: {
            id: 'response-coordinator',
            model: 'claude-sonnet-5-5',
            text: '',
            toolCalls: [{
              id: 'call-handoff',
              name: 'transfer_to_researcher',
              arguments: '{"message":"Best CRM for accountants?"}',
            }],
            citations: [crmGuide],
          },
        });
      }),
      modelName: 'anthropic/claude-sonnet-5-5',
      instructions: 'Hand research questions off.',
      handoffs: [target],
    });

    const result = await coordinator.run('Best CRM for accountants?');

    expect(result.handoffTo).toBe('researcher');
    expect(result.output).toBe('Firms like it for billing.');
    expect(result.citations).toEqual([crmGuide, review]);
  });
});

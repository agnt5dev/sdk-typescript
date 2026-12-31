import { describe, expect, it, vi } from 'vitest';

import {
  ActivationClient,
  ActivationKind,
  ActivationRecoveryPolicy,
  activationId,
} from '../activation.js';
import type {
  ActivationDecision,
  BeginActivationRequest,
} from '../activation.js';
import { runWithContext } from '../async-context.js';
import { ContextImpl } from '../context.js';
import { LM } from '../lm.js';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';

const generate = vi.fn(async (request: any) => ({
  id: 'response-1',
  model: request.model,
  text: 'provider final',
  usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
  finishReason: 'stop',
}));
const stream = vi.fn(async (request: any, callback: (chunk: any) => void) => {
  callback({ chunkType: 'delta', content: 'provider ' });
  callback({
    chunkType: 'completed',
    response: {
      id: 'response-stream-1',
      model: request.model,
      text: 'provider final',
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      finishReason: 'stop',
    },
  });
});

vi.mock('#native-loader', () => {
  const bindings = {
    LanguageModel: {
      openai: vi.fn(() => ({ generate, stream })),
    },
  };
  return {
    getLoadedNativeBindings: () => null,
    tryLoadNativeBindings: () => bindings,
    loadNativeBindings: () => bindings,
  };
});

class ModelActivationTransport {
  readonly beginRequests: BeginActivationRequest[] = [];
  readonly completeRequests: any[] = [];
  readonly failRequests: any[] = [];

  constructor(private readonly replay?: Record<string, unknown>) {}

  async begin(request: BeginActivationRequest): Promise<ActivationDecision> {
    this.beginRequests.push(request);
    return {
      kind: this.replay ? 'REPLAY' : 'EXECUTE',
      activationId: await activationId(
        request.projectId,
        request.runId,
        request.parentActivationId,
        request.kind,
        request.stableKey,
      ),
      attempt: 1,
      acceptedJournalOffset: 7n,
      fenceToken: this.replay ? undefined : new Uint8Array([1]),
      replayOutput: this.replay
        ? new TextEncoder().encode(JSON.stringify(this.replay))
        : undefined,
    };
  }

  async complete(request: any) {
    this.completeRequests.push(request);
    return {
      activationId: request.activationId,
      attempt: request.attempt,
      acceptedJournalOffset: 8n,
    };
  }

  async fail(request: any) {
    this.failRequests.push(request);
    return {
      activationId: request.activationId,
      attempt: request.attempt,
      acceptedJournalOffset: 8n,
      status: 'UNKNOWN_OUTCOME',
    };
  }
}

function durableContext(transport: ModelActivationTransport): ContextImpl {
  return new ContextImpl('inv-1', 'run-1', 0, 'research-agent', {
    metadata: {
      durable_activation_v1: 'true',
      project_id: 'project-1',
      component_name: 'research-agent',
      worker_session_id: 'worker-session-1',
      run_authority: 'run-authority-1',
      lease_authority: 'lease-authority-1',
      activation_definition_version: 'v1',
      activation_artifact_sha256: '00'.repeat(32),
      activation_definition_config: '["object",[]]',
    },
    activationClient: new ActivationClient(transport),
  });
}

describe('LM durable activation', () => {
  it('commits an accepted model final and exposes a downstream key', async () => {
    generate.mockClear();
    const transport = new ModelActivationTransport();
    const context = durableContext(transport);
    let observedActivation: unknown;
    generate.mockImplementationOnce(async request => {
      observedActivation = context.activation;
      return {
        id: 'response-1',
        model: request.model,
        text: 'provider final',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        finishReason: 'stop',
      };
    });

    const response = await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().generate({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    );

    expect(response.text).toBe('provider final');
    expect(transport.beginRequests[0].kind).toBe(ActivationKind.Model);
    expect(transport.beginRequests[0].stableKey).toBe('model:openai/gpt-4o-mini:0');
    expect(transport.beginRequests[0].recoveryPolicy)
      .toBe(ActivationRecoveryPolicy.UnknownOutcome);
    expect(transport.beginRequests[0].displayName).toBe('openai/gpt-4o-mini');
    expect(JSON.parse(new TextDecoder().decode(transport.beginRequests[0].inputData)))
      .toMatchObject({
        model: 'openai/gpt-4o-mini',
        provider: 'openai',
        tools_count: 0,
        max_tokens: null,
        messages: [{ role: 'user', content: 'hello' }],
      });
    expect(transport.completeRequests).toHaveLength(1);
    expect(transport.completeRequests[0].usage).toMatchObject({
      tokensIn: 3,
      tokensOut: 2,
      provider: 'openai',
      model: 'openai/gpt-4o-mini',
    });
    expect(transport.completeRequests[0].evidence[0].evidenceType)
      .toBe('model_provider_terminal_v1');
    expect(observedActivation).toMatchObject({
      idempotencyKey: expect.stringMatching(/^agnt5:actv1_/),
    });
    expect(context.activation).toBeUndefined();
    expect(generate).toHaveBeenCalledOnce();
  });

  it('sends kept reasoning to the model and leaves it out of the shown record', async () => {
    generate.mockClear();
    const transport = new ModelActivationTransport();
    const context = durableContext(transport);
    const providerData = { anthropic: { layout: [{ type: 'thinking', thinking: '', signature: 'sig-1' }] } };

    await runWithContext({ runId: context.runId, executionContext: context }, () => LM.openai().generate({
      model: 'openai/gpt-4o-mini',
      messages: [
        { role: 'user', content: 'Weather?' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'weather', arguments: '{}', providerData }] },
        { role: 'user', content: '20C', toolCallId: 'call-1' },
      ],
    }));

    expect(JSON.parse(generate.mock.calls[0][0].messages[1].toolCalls[0].providerData)).toEqual(providerData);
    const shown = new TextDecoder().decode(transport.beginRequests[0].inputData);
    expect(shown).toContain('call-1');
    expect(shown).not.toContain('sig-1');
  });

  it('replays an accepted final without another provider call', async () => {
    generate.mockClear();
    const transport = new ModelActivationTransport({
      id: 'response-replay',
      model: 'openai/gpt-4o-mini',
      text: 'replayed final',
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      finishReason: 'stop',
    });
    const context = durableContext(transport);

    const response = await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().generate({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    );

    expect(response.text).toBe('replayed final');
    expect(response.usage?.totalTokens).toBe(5);
    expect(generate).not.toHaveBeenCalled();
    expect(transport.completeRequests).toHaveLength(0);
  });

  it('records the cited sources with the accepted final', async () => {
    generate.mockClear();
    const transport = new ModelActivationTransport();
    const context = durableContext(transport);
    const citations = [{ url: 'https://example.com/crm', title: 'CRM guide', citedText: 'Built for accounting firms.' }];
    generate.mockImplementationOnce(async request => ({
      id: 'response-cited',
      model: request.model,
      text: 'cited final',
      finishReason: 'stop',
      citations: citations.map(citation => ({ ...citation })),
    }) as any);

    const response = await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().generate({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    );

    expect(response.citations).toEqual(citations);
    const recorded = JSON.parse(new TextDecoder().decode(transport.completeRequests[0].output));
    expect(recorded.citations).toEqual(citations);
  });

  it('replays the cited sources of an accepted final', async () => {
    generate.mockClear();
    const citations = [{ url: 'https://example.com/crm', title: 'CRM guide' }];
    const transport = new ModelActivationTransport({
      id: 'response-replay',
      model: 'openai/gpt-4o-mini',
      text: 'replayed final',
      finishReason: 'stop',
      citations,
    });
    const context = durableContext(transport);

    const response = await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().generate({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    );

    expect(response.citations).toEqual(citations);
    expect(generate).not.toHaveBeenCalled();
  });

  it('records and returns structured output recovered from text (AGNT5-1416)', async () => {
    generate.mockClear();
    const transport = new ModelActivationTransport();
    const context = durableContext(transport);
    generate.mockImplementationOnce(async request => ({
      id: 'response-json',
      model: request.model,
      text: '{"city":"Paris"}',
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      finishReason: 'stop',
    }));

    const response = await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().generate({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'city?' }],
        config: { responseFormat: { formatType: 'json_schema', schemaName: 'city', schema: '{}' } },
      }),
    );

    expect(response.structuredOutput).toEqual({ city: 'Paris' });
    expect(transport.completeRequests).toHaveLength(1);
    const recorded = JSON.parse(new TextDecoder().decode(transport.completeRequests[0].output));
    expect(recorded.structuredOutput).toEqual({ city: 'Paris' });
  });

  it('recovers structured output on replay of a final recorded without it (AGNT5-1416)', async () => {
    generate.mockClear();
    const transport = new ModelActivationTransport({
      id: 'response-replay',
      model: 'openai/gpt-4o-mini',
      text: '{"city":"Paris"}',
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      finishReason: 'stop',
    });
    const context = durableContext(transport);

    const response = await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().generate({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'city?' }],
        config: { responseFormat: { formatType: 'json', schemaName: 'city' } },
      }),
    );

    expect(response.structuredOutput).toEqual({ city: 'Paris' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('recovers structured output on a replayed stream final (AGNT5-1416)', async () => {
    stream.mockClear();
    const transport = new ModelActivationTransport({
      id: 'response-replay',
      model: 'openai/gpt-4o-mini',
      text: '{"city":"Paris"}',
      finishReason: 'stop',
    });
    const context = durableContext(transport);
    const chunks: any[] = [];

    await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().stream({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'city?' }],
        config: { responseFormat: { formatType: 'json_schema', schemaName: 'city', schema: '{}' } },
      }, chunk => chunks.push(chunk)),
    );

    expect(chunks.at(-1)?.response?.structuredOutput).toEqual({ city: 'Paris' });
    expect(stream).not.toHaveBeenCalled();
  });

  it('withholds a stream final until durable completion is accepted', async () => {
    stream.mockClear();
    const transport = new ModelActivationTransport();
    const context = durableContext(transport);
    const chunks: any[] = [];

    await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().stream({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }, chunk => {
        if (chunk.chunkType === 'completed') {
          expect(transport.completeRequests).toHaveLength(1);
        }
        chunks.push(chunk);
      }),
    );

    expect(chunks.map(chunk => chunk.chunkType)).toEqual(['delta', 'completed']);
    expect(transport.completeRequests[0].usage).toMatchObject({
      tokensIn: 3,
      tokensOut: 2,
      provider: 'openai',
      model: 'openai/gpt-4o-mini',
    });
    expect(transport.completeRequests[0].evidence[0].evidenceType)
      .toBe('model_provider_terminal_v1');
    expect(transport.failRequests).toHaveLength(0);
    expect(stream).toHaveBeenCalledOnce();
  });

  it('replays an accepted stream final without another provider stream', async () => {
    stream.mockClear();
    const transport = new ModelActivationTransport({
      id: 'response-replay',
      model: 'openai/gpt-4o-mini',
      text: 'replayed stream final',
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      finishReason: 'stop',
    });
    const context = durableContext(transport);
    const chunks: any[] = [];

    await runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().stream({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }, chunk => chunks.push(chunk)),
    );

    expect(chunks).toMatchObject([
      { chunkType: 'delta', content: 'replayed stream final' },
      { chunkType: 'completed', response: { text: 'replayed stream final' } },
    ]);
    expect(stream).not.toHaveBeenCalled();
    expect(transport.completeRequests).toHaveLength(0);
  });

  it.each(['generate', 'stream'] as const)('throws the recorded error of a failed %s call again, without calling the model', async method => {
    const model = method === 'generate' ? generate : stream;
    model.mockReset();
    model.mockRejectedValueOnce(Object.assign(new TypeError('provider refused'), { name: 'ProviderError' }));
    const transport = new ModelActivationTransport();
    const call = async () => {
      const context = durableContext(transport);
      const request = { model: 'openai/gpt-4o-mini', messages: [{ role: 'user' as const, content: 'hello' }] };
      return runWithContext({ runId: context.runId, executionContext: context }, async () =>
        (method === 'generate' ? LM.openai().generate(request) : LM.openai().stream(request, () => {})));
    };
    await expect(call()).rejects.toThrow('provider refused');

    const [{ activationId: id, errorCode, errorData }] = transport.failRequests;
    const recorded = { kind: 'UNKNOWN_OUTCOME' as const, activationId: id, attempt: 0, acceptedJournalOffset: 9n, message: errorCode, errorCode };
    transport.begin = async () => ({ ...recorded, errorData });
    const replayed = await call().catch(error => error);
    expect(replayed).toBeInstanceOf(TypeError);
    expect(replayed).toMatchObject({ name: 'ProviderError', message: 'provider refused', code: errorCode });
    expect(model).toHaveBeenCalledOnce();

    transport.begin = async () => recorded;
    await expect(call()).rejects.toMatchObject({ name: 'ActivationError', code: 'UNKNOWN_OUTCOME' });
  });

  it.each([
    ['sets its name', true],
    ['never sets its name', false],
  ])('gives an agent\'s next model call the same input on a replay when the tool\'s error class %s', async (_name, named) => {
    class CardDeclined extends Error {}
    if (named) CardDeclined.prototype.name = 'CardDeclined';
    const answer = { id: 'r', model: 'openai/gpt-4o-mini', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    const charge = vi.fn(async () => { throw new CardDeclined('card declined'); });
    let failure: any;

    const run = async () => {
      const responses = [
        { ...answer, text: '', finishReason: 'tool_calls', toolCalls: [{ id: 'call-1', name: 'charge', arguments: '{}' }] },
        { ...answer, text: 'done', finishReason: 'stop' },
      ];
      stream.mockReset();
      stream.mockImplementation(async (_request, callback) => callback({ chunkType: 'completed', response: responses.shift() }));
      const transport = new ModelActivationTransport();
      const execute = transport.begin.bind(transport);
      transport.begin = async request => {
        const decision = await execute(request);
        return request.kind === ActivationKind.Tool && failure
          ? { ...decision, kind: 'UNKNOWN_OUTCOME', errorCode: failure.errorCode, errorData: failure.errorData }
          : decision;
      };
      const context = durableContext(transport);
      const agent = new Agent({
        name: 'cashier', model: LM.openai(), modelName: 'openai/gpt-4o-mini', instructions: 'Charge the card.',
        tools: [new Tool('charge', 'Charge a card', charge)],
      } as any);
      await runWithContext({ runId: context.runId, executionContext: context }, () => agent.run('Charge it', context as any));
      failure ??= transport.failRequests.find(request => request.errorCode === 'TOOL_FAILED');
      const digests = transport.beginRequests.filter(request => request.kind === ActivationKind.Model).map(request => request.inputDigest);
      expect(digests).toHaveLength(2);
      return { digests, shown: JSON.stringify(stream.mock.calls[1][0].messages) };
    };
    const first = await run();
    const replayed = await run();

    expect(charge).toHaveBeenCalledOnce();
    expect(replayed.digests[0]).toEqual(first.digests[0]);
    expect(first.shown).toContain(named ? '"CardDeclined: card declined' : '"Error: card declined');
    expect(replayed.shown).toBe(first.shown);
    expect(replayed.digests[1]).toEqual(first.digests[1]);
  });

  it('keeps an unknown outcome when a stream ended without a response', async () => {
    stream.mockReset();
    stream.mockResolvedValueOnce(undefined);
    const transport = new ModelActivationTransport();
    const call = async () => {
      const context = durableContext(transport);
      return runWithContext({ runId: context.runId, executionContext: context }, () => LM.openai().stream({
        model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }],
      }, () => {}));
    };
    await expect(call()).rejects.toMatchObject({ name: 'ActivationError', code: 'UNKNOWN_OUTCOME' });
    const [{ activationId: id, errorCode, errorData }] = transport.failRequests;
    transport.begin = async () => ({ kind: 'UNKNOWN_OUTCOME', activationId: id, attempt: 0, acceptedJournalOffset: 9n, message: errorCode, errorCode, errorData });
    await expect(call()).rejects.toMatchObject({ name: 'ActivationError', code: 'UNKNOWN_OUTCOME' });
  });

  it('classifies an interrupted stream with bounded non-text evidence', async () => {
    stream.mockReset();
    stream.mockImplementationOnce(async (_request, callback) => {
      callback({ chunkType: 'delta', content: 'partial' });
      throw new Error('provider stream interrupted');
    });
    const transport = new ModelActivationTransport();
    const context = durableContext(transport);
    const chunks: any[] = [];

    await expect(runWithContext(
      { runId: context.runId, executionContext: context },
      () => LM.openai().stream({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }, chunk => chunks.push(chunk)),
    )).rejects.toThrow('provider stream interrupted');

    expect(chunks).toEqual([{ chunkType: 'delta', content: 'partial' }]);
    expect(transport.completeRequests).toHaveLength(0);
    expect(transport.failRequests).toHaveLength(1);
    const failure = transport.failRequests[0];
    expect(failure.errorCode).toBe('MODEL_STREAM_INTERRUPTED');
    const evidenceText = new TextDecoder().decode(failure.evidence[0].payload);
    expect(evidenceText).toContain('"partial_chunks":1');
    expect(evidenceText).toContain('"partial_utf8_bytes":7');
    expect(evidenceText).not.toContain('"partial"');
  });
});

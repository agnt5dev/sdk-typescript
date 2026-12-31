import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('#native-loader', () => ({
  getLoadedNativeBindings: () => null,
  tryLoadNativeBindings: () => null,
  loadNativeBindings: () => {
    throw new TypeError("createRequire received 'undefined'");
  },
}));

import { LM, type GenerateRequest, type GenerateResponse } from '../lm.js';

/**
 * A model's reasoning across the steps of a tool loop: each test sends a
 * reply back the way an agent loop does and looks at the next request.
 * Mirrors sdk-core's `kept_reasoning_tests`.
 */

type Json = Record<string, any>;

function stub(replies: Array<{ status?: number; body: string }>): Json[] {
  const seen: Json[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(String(init.body)));
    const reply = replies[seen.length - 1];
    if (!reply) throw new Error('unexpected extra request');
    return new Response(reply.body, { status: reply.status ?? 200 });
  }));
  return seen;
}

function weather(model: string): GenerateRequest {
  return {
    model,
    messages: [{ role: 'user', content: 'Weather in Paris?' }],
    tools: [{ name: 'weather', parameters: '{"type":"object"}' }],
  };
}

function nextStep(request: GenerateRequest, reply: GenerateResponse): GenerateRequest {
  // Journaled and read back between steps, as on a durable run.
  const toolCalls = JSON.parse(JSON.stringify(reply.toolCalls)) as NonNullable<GenerateResponse['toolCalls']>;
  return {
    ...request,
    messages: [
      ...request.messages!,
      { role: 'assistant', content: reply.text, toolCalls },
      ...toolCalls.map(call => ({ role: 'user' as const, content: '20C', toolCallId: call.id })),
    ],
  };
}

async function streamed(lm: LM, request: GenerateRequest): Promise<GenerateResponse> {
  let response: GenerateResponse | undefined;
  await lm.stream(request, chunk => {
    if (chunk.chunkType === 'completed') response = chunk.response;
  });
  return response!;
}

const sse = (events: Json[]) => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

const claudeTurn = [
  { type: 'thinking', thinking: '', signature: 'sig-1' },
  { type: 'redacted_thinking', data: 'redacted-1' },
  { type: 'text', text: 'Checking.' },
  { type: 'thinking', thinking: 'Paris, France.', signature: 'sig-2' },
  { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Paris' } },
  { type: 'tool_use', id: 'toolu_2', name: 'weather', input: { city: 'Lyon' } },
];
const withoutThinking = claudeTurn.filter(block => !block.type.includes('thinking'));
const claude = (content: Json[]) => ({ body: JSON.stringify({ id: 'msg_1', model: 'claude-opus-5-6', content }) });
const claudeAnswer = claude([{ type: 'text', text: '20C.' }]);
const claudeStream = {
  body: sse([
    { type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-5-6' } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'redacted-1' } },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Check' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'ing.' } },
    { type: 'content_block_start', index: 3, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'thinking_delta', thinking: 'Paris, ' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'thinking_delta', thinking: 'France.' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'signature_delta', signature: 'sig-2' } },
    { type: 'content_block_start', index: 4, content_block: { type: 'tool_use', id: 'toolu_1', name: 'weather', input: {} } },
    { type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '{"city": "Pa' } },
    { type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: 'ris"}' } },
    { type: 'content_block_start', index: 5, content_block: { type: 'tool_use', id: 'toolu_2', name: 'weather', input: {} } },
    { type: 'content_block_delta', index: 5, delta: { type: 'input_json_delta', partial_json: '{"city": "Lyon"}' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ]),
};

const openaiTurn = [
  { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc-1' },
  { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] },
  { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{"city": "Paris"}' },
  { type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'enc-2' },
  { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'weather', arguments: '{"city": "Lyon"}' },
];
const openaiResponse = (output: Json[]) => ({ id: 'resp_1', created_at: 1, model: 'gpt-6-luna', status: 'completed', output });
const openaiAnswer = {
  body: JSON.stringify(openaiResponse([{ type: 'message', content: [{ type: 'output_text', text: '20C.' }] }])),
};

describe('reasoning between tool steps on edge runtimes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([false, true])('sends Claude its thinking back unchanged and in order (stream: %s)', async (stream) => {
    const seen = stub([stream ? claudeStream : claude(claudeTurn), claudeAnswer]);
    const lm = LM.anthropic({ apiKey: 'test' });
    const request = weather('anthropic/claude-opus-5-6');
    const reply = stream ? await streamed(lm, request) : await lm.generate(request);
    await lm.generate(nextStep(request, reply));
    expect(seen[1].messages[1]).toEqual({ role: 'assistant', content: claudeTurn });
  });

  it('goes on without the thinking when Claude refuses it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refusal = JSON.stringify({ error: { message:
      'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.' } });
    const seen = stub([claude(claudeTurn), { status: 400, body: refusal }, claudeAnswer]);
    const lm = LM.anthropic({ apiKey: 'test' });
    const request = weather('anthropic/claude-opus-5-6');
    const answer = await lm.generate(nextStep(request, await lm.generate(request)));
    expect(answer.text).toBe('20C.');
    expect(seen[2].messages[1].content).toEqual(withoutThinking);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('does not resend after another Claude 400', async () => {
    const refusal = JSON.stringify({ error: { message: 'prompt is too long' } });
    const seen = stub([claude(claudeTurn), { status: 400, body: refusal }]);
    const lm = LM.anthropic({ apiKey: 'test' });
    const request = weather('anthropic/claude-opus-5-6');
    const next = nextStep(request, await lm.generate(request));
    await expect(lm.generate(next)).rejects.toThrow('prompt is too long');
    expect(seen).toHaveLength(2);
  });

  it('leaves thinking out of a reply that was edited, or that used a hosted tool', async () => {
    const hosted = [
      claudeTurn[0],
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
      claudeTurn[4],
    ];
    const seen = stub([claude(claudeTurn), claudeAnswer, claude(hosted)]);
    const lm = LM.anthropic({ apiKey: 'test' });
    const request = weather('anthropic/claude-opus-5-6');
    const reply = await lm.generate(request);
    await lm.generate(nextStep(request, { ...reply, text: 'Looking.' }));
    expect(JSON.stringify(seen[1])).not.toContain('sig-1');
    expect((await lm.generate(request)).toolCalls?.[0].providerData).toBeUndefined();
  });

  it('does not keep reasoning too large to record', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub([claude([{ type: 'thinking', thinking: '', signature: 's'.repeat(240 * 1024) }, claudeTurn[4]])]);
    const reply = await LM.anthropic({ apiKey: 'test' }).generate(weather('anthropic/claude-opus-5-6'));
    expect(reply.toolCalls?.[0].providerData).toBeUndefined();
  });

  it('counts both copies of the reasoning that a recorded reply holds', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const limit = 256 * 1024;
    for (const [kib, kept] of [[60, true], [130, false]] as const) {
      const secret = 's'.repeat(kib * 1024);
      const thinking = { type: 'thinking', thinking: '', signature: secret };
      const response = openaiResponse([{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: secret },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{}' }]);
      stub([
        claude([thinking, claudeTurn[4]]),
        { body: JSON.stringify(response) },
        { body: sse([{ type: 'response.completed', response }]) },
      ]);
      const openai = LM.openai({ apiKey: 'test' });
      const replies = [
        await LM.anthropic({ apiKey: 'test' }).generate(weather('anthropic/claude-opus-5-6')),
        await openai.generate(weather('openai/gpt-5')),
        await streamed(openai, weather('openai/gpt-5')),
      ];
      for (const reply of replies) {
        expect(reply.toolCalls?.[0].providerData !== undefined).toBe(kept);
        expect(JSON.stringify(reply).length).toBeLessThan(limit);
      }
    }
  });

  it('counts the parsed object of a structured reply', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const [kib, kept] of [[20, true], [50, false]] as const) {
      const text = JSON.stringify({ note: 'n'.repeat(kib * 1024) });
      stub([{ body: JSON.stringify(openaiResponse([
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 's'.repeat(30 * 1024) },
        { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text }] },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{}' },
      ])) }]);
      const reply = await LM.openai({ apiKey: 'test' }).generate({
        ...weather('openai/gpt-5'),
        config: { responseFormat: { formatType: 'json' } },
      });
      expect(reply.structuredOutput).toEqual(JSON.parse(text));
      expect(reply.toolCalls?.[0].providerData !== undefined).toBe(kept);
      expect(JSON.stringify(reply).length).toBeLessThan(256 * 1024);
    }
  });

  it.each([
    ['claude-opus-5-6', 'high', { effort: 'high' }],
    ['claude-haiku-5-5', 'minimal', { effort: 'low' }],
    ['claude-haiku-4-5', 'high', undefined],
    ['claude-sonnet-4-5', 'high', undefined],
    ['claude-opus-4-5', 'medium', { effort: 'medium' }],
  ])('asks %s for %s effort only when it takes one', async (model, reasoningEffort, sent) => {
    const seen = stub([claudeAnswer]);
    await LM.anthropic({ apiKey: 'test' }).generate({
      ...weather(`anthropic/${model}`),
      config: { reasoningEffort: reasoningEffort as any },
    });
    expect(seen[0].output_config).toEqual(sent);
  });

  it.each([false, true])('sends OpenAI its reasoning back unchanged and in order (stream: %s)', async (stream) => {
    const turn = openaiResponse(openaiTurn);
    const seen = stub([
      { body: stream ? sse([{ type: 'response.completed', response: turn }]) : JSON.stringify(turn) },
      openaiAnswer,
    ]);
    const lm = LM.openai({ apiKey: 'test' });
    const request = weather('openai/gpt-6-luna');
    const reply = stream ? await streamed(lm, request) : await lm.generate(request);
    await lm.generate(nextStep(request, reply));
    expect(seen[0].include).toEqual(['reasoning.encrypted_content']);
    expect(seen[1].input.slice(1, 6)).toEqual(openaiTurn);
  });

  it('goes on without the reasoning when OpenAI refuses it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refusal = JSON.stringify({ error: { message: 'The encrypted content for item rs_1 could not be verified.' } });
    const seen = stub([
      { body: JSON.stringify(openaiResponse(openaiTurn)) },
      { status: 400, body: refusal },
      openaiAnswer,
    ]);
    const lm = LM.openai({ apiKey: 'test' });
    const request = weather('openai/gpt-6-luna');
    await lm.generate(nextStep(request, await lm.generate(request)));
    expect(seen[2].include).toBeUndefined();
    expect(seen[2].input.slice(1, 4)).toEqual([
      { type: 'message', role: 'assistant', content: 'Checking.' },
      { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city": "Paris"}' },
      { type: 'function_call', call_id: 'call_2', name: 'weather', arguments: '{"city": "Lyon"}' },
    ]);
  });
});

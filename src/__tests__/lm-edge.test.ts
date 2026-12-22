import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loader = vi.hoisted(() => ({ bindings: null as any }));

vi.mock('#native-loader', () => ({
  getLoadedNativeBindings: () => loader.bindings,
  tryLoadNativeBindings: () => loader.bindings,
  loadNativeBindings: () => {
    if (!loader.bindings) throw new TypeError("createRequire received 'undefined'");
    return loader.bindings;
  },
}));

import { LM } from '../lm.js';
import { Agent, AgentRegistry } from '../agent.js';
import { serveCloudflare } from '../workerless-cloudflare.js';

describe('LM edge fallback', () => {
  beforeEach(() => {
    loader.bindings = null;
    AgentRegistry.clear();
  });

  afterEach(() => {
    AgentRegistry.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('constructs every provider when native bindings are unavailable', () => {
    expect(() => [
      LM.openai({ apiKey: 'test' }),
      LM.anthropic({ apiKey: 'test' }),
      LM.azure({ apiKey: 'test', endpoint: 'https://example.openai.azure.com' }),
      LM.baseten({ apiKey: 'test' }),
      LM.bedrock({
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      }),
      LM.groq({ apiKey: 'test' }),
      LM.fireworks({ apiKey: 'test' }),
      LM.openrouter({ apiKey: 'test' }),
      LM.deepseek({ apiKey: 'test' }),
      LM.google({ apiKey: 'test' }),
      LM.mistral({ apiKey: 'test' }),
      LM.lepton({ apiKey: 'test', baseUrl: 'https://example.test/v1' }),
      LM.ollama(),
      LM.together({ apiKey: 'test' }),
      LM.xai({ apiKey: 'test' }),
      LM.moonshot({ apiKey: 'test' }),
      LM.huggingface({ apiKey: 'test' }),
      LM.openaiChat({ apiKey: 'test' }),
    ]).not.toThrow();
  });

  it('keeps a module-scope edge agent in the Cloudflare manifest', () => {
    const agent = new Agent({
      name: 'edge-agent',
      model: LM.openai({ apiKey: 'test' }),
      modelName: 'openai/gpt-4.1-mini',
      instructions: 'Be concise.',
    });

    const handler = serveCloudflare({ agents: [agent] });

    expect(handler.manifest().components).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'edge-agent', type: 'agent' }),
    ]));
  });

  it('generates through the OpenAI edge adapter', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'resp_123',
      created_at: 1_725_000_000,
      model: 'gpt-4.1-mini',
      status: 'completed',
      output: [{
        type: 'message',
        content: [{ type: 'output_text', text: 'Hello from the edge' }],
      }],
      usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await LM.openai({ apiKey: 'edge-key' }).generate({
      model: 'openai/gpt-4.1-mini',
      systemPrompt: 'Be concise.',
      messages: [{ role: 'user', content: 'Say hello.' }],
      tools: [{ name: 'lookup', parameters: '{"type":"object"}' }],
      config: { maxOutputTokens: 64, reasoningEffort: 'minimal' },
    });

    expect(response).toMatchObject({
      id: 'resp_123',
      model: 'gpt-4.1-mini',
      text: 'Hello from the edge',
      finishReason: 'completed',
      usage: { promptTokens: 5, completionTokens: 4, totalTokens: 9 },
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer edge-key',
    });
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      model: 'gpt-4.1-mini',
      instructions: 'Be concise.',
      max_output_tokens: 64,
      reasoning: { effort: 'minimal' },
    });
  });

  it('sends new Claude models no sampling parameters and room to think (AGNT5-1403)', async () => {
    const body = async (model: string, config: Record<string, unknown>) => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model,
        content: [{ type: 'text', text: '391' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      await LM.anthropic({ apiKey: 'anthropic-key' }).generate({
        model,
        messages: [{ role: 'user', content: 'What is 17 x 23?' }],
        config,
      });
      return JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    };

    const opus = await body('anthropic/claude-opus-5', { temperature: 0.7, topP: 0.9 });
    expect(opus.temperature).toBeUndefined();
    expect(opus.top_p).toBeUndefined();
    expect(opus.max_tokens).toBe(16_384);

    const haiku = await body('anthropic/claude-haiku-4-5', { temperature: 0.7, topP: 0.9 });
    expect(haiku.temperature).toBe(0.7);
    expect(haiku.top_p).toBe(0.9);
    expect(haiku.max_tokens).toBe(4_096);

    expect((await body('anthropic/claude-opus-5', { maxOutputTokens: 512 })).max_tokens).toBe(512);
  });

  it('sends gpt-6 models no sampling parameters, like gpt-5 (AGNT5-1302)', async () => {
    // Responses API: temperature and top_p are dropped; the token limit stays.
    let fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'resp_6', model: 'gpt-6-luna', status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await LM.openai({ apiKey: 'edge-key' }).generate({
      model: 'openai/gpt-6-luna',
      messages: [{ role: 'user', content: 'Say hello.' }],
      config: { temperature: 0.7, topP: 0.9, maxOutputTokens: 64 },
    });
    let body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body.model).toBe('gpt-6-luna');
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.max_output_tokens).toBe(64);

    // Chat Completions (Azure): max_completion_tokens replaces max_tokens as well.
    fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'chat_6', model: 'gpt-6-luna', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await LM.azure({ apiKey: 'edge-key', endpoint: 'https://example.openai.azure.com' }).generate({
      model: 'azure/gpt-6-luna',
      messages: [{ role: 'user', content: 'Say hello.' }],
      config: { temperature: 0.7, topP: 0.9, maxOutputTokens: 64 },
    });
    body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
    expect(body.max_completion_tokens).toBe(64);
  });

  it('accumulates streamed OpenAI-compatible tool-call argument deltas', async () => {
    const events = [
      { id: 'chat_123', model: 'custom-model', created: 1, choices: [{ index: 0, delta: { content: 'Checking ' } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"city"' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':"Paris"}' } }] }, finish_reason: 'tool_calls' }] },
    ];
    const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));

    const chunks: any[] = [];
    await LM.openaiChat({ apiKey: 'edge-key', baseUrl: 'https://chat.example/v1' }).stream({
      model: 'openai_chat/custom-model',
      messages: [{ role: 'user', content: 'Check Paris.' }],
    }, chunk => chunks.push(chunk));

    expect(chunks).toEqual([
      { chunkType: 'delta', content: 'Checking ' },
      {
        chunkType: 'completed',
        response: expect.objectContaining({
          id: 'chat_123',
          model: 'custom-model',
          text: 'Checking ',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call_1', name: 'lookup', arguments: '{"city":"Paris"}' }],
        }),
      },
    ]);
  });

  it('maps Anthropic messages, tools, and usage on the edge path', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      id: 'msg_123',
      model: 'claude-sonnet-4-20250514',
      content: [
        { type: 'text', text: 'I will look it up.' },
        { type: 'tool_use', id: 'tool_1', name: 'lookup', input: { city: 'Paris' } },
      ],
      stop_reason: 'tool_use',
      usage: {
        input_tokens: 6,
        output_tokens: 5,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 1,
      },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await LM.anthropic({ apiKey: 'anthropic-key' }).generate({
      model: 'anthropic/claude-sonnet-4-20250514',
      systemPrompt: 'Be concise.',
      messages: [{ role: 'user', content: 'Check Paris.' }],
      tools: [{ name: 'lookup', parameters: '{"type":"object"}' }],
      config: { cache: { ttl: '1h' } },
    });

    expect(response).toMatchObject({
      id: 'msg_123',
      text: 'I will look it up.',
      toolCalls: [{ id: 'tool_1', name: 'lookup', arguments: '{"city":"Paris"}' }],
      usage: {
        promptTokens: 6,
        completionTokens: 5,
        totalTokens: 11,
        cachedTokens: 2,
        cacheCreationTokens: 1,
      },
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect((init as RequestInit).headers).toMatchObject({
      'x-api-key': 'anthropic-key',
      'anthropic-version': '2023-06-01',
    });
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      model: 'claude-sonnet-4-20250514',
      system: [{
        type: 'text',
        text: 'Be concise.',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      }],
    });
  });

  it.each(['openai', 'anthropic', 'google'] as const)(
    'reports %s web search usage from JSON and streaming responses',
    async provider => {
      const options = { apiKey: 'test' };
      const openai = { status: 'completed', output: [
        { type: 'web_search_call', id: 'a', action: { type: 'search' } },
        { type: 'web_search_call', id: 'b', status: 'completed' },
        { type: 'web_search_call', id: 'c', status: 'in_progress' },
        { type: 'web_search_call', id: 'd', status: 'completed', action: { type: 'open_page' } },
        { type: 'web_search_call', id: 'e', status: 'completed', action: { type: 'find_in_page' } },
      ] };
      const anthropic = { usage: { server_tool_use: { web_search_requests: 2 } } };
      const google = { candidates: [{ groundingMetadata: { webSearchQueries: ['a', 'b', 'a', ''] } }] };
      const { lm, model, response, events } = {
        openai: {
          lm: LM.openai(options), model: 'openai/gpt-6-luna', response: openai,
          events: [{ type: 'response.completed', response: openai }],
        },
        anthropic: {
          lm: LM.anthropic(options), model: 'anthropic/claude-sonnet-5', response: anthropic,
          events: [
            { type: 'message_start', message: { usage: { input_tokens: 5 } } },
            { type: 'message_delta', usage: anthropic.usage },
            { type: 'message_delta', usage: { output_tokens: 1 } },
          ],
        },
        google: {
          lm: LM.google(options), model: 'google/gemini-3.5-flash', response: google,
          events: [google, google],
        },
      }[provider];
      const request = { model, messages: [{ role: 'user' as const, content: 'Search the web.' }] };
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(response))));
      expect((await lm.generate(request)).usage?.webSearchRequests).toBe(2);

      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
      )));
      const callback = vi.fn();
      await lm.stream(request, callback);
      expect(callback).toHaveBeenLastCalledWith(expect.objectContaining({
        chunkType: 'completed', response: expect.objectContaining({
          usage: expect.objectContaining({ webSearchRequests: 2 }),
        }),
      }));
    },
  );

  it('maps Gemini functions and hosted search on the edge path', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      responseId: 'gemini_123',
      modelVersion: 'gemini-2.5-flash',
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ text: 'Gemini edge response' }] },
      }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await LM.google({ apiKey: 'google-key' }).generate({
      model: 'google/gemini-2.5-flash',
      messages: [{ role: 'user', content: 'Find this.' }],
      tools: [{ name: 'lookup', parameters: '{"type":"object"}' }],
      config: { builtInTools: ['web_search'] },
    });

    expect(response).toMatchObject({ id: 'gemini_123', text: 'Gemini edge response' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=google-key');
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      tools: [
        { functionDeclarations: [{ name: 'lookup', parameters: { type: 'object' } }] },
        { google_search: {} },
      ],
    });
  });

  it('preserves Gemini function calls and native tool results on continuation', async () => {
    const requests: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      const body = requests.length === 1
        ? {
          responseId: 'gemini_tool_1',
          modelVersion: 'gemini-3.5-flash-lite',
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{
              functionCall: { id: 'google-call-123', name: 'calculate', args: { expression: '15 * 23' } },
              thoughtSignature: 'opaque-google-signature',
            }] },
          }],
        }
        : {
          responseId: 'gemini_tool_2',
          modelVersion: 'gemini-3.5-flash-lite',
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: '345' }] },
          }],
        };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const model = LM.google({ apiKey: 'google-key' });
    const first = await model.generate({
      model: 'google/gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'Calculate 15 * 23' }],
      tools: [{ name: 'calculate', parameters: '{"type":"object"}' }],
    });
    expect(first.toolCalls).toEqual([{
      id: 'google-call-123',
      name: 'calculate',
      arguments: '{"expression":"15 * 23"}',
      providerData: { google: { thought_signature: 'opaque-google-signature' } },
    }]);

    const second = await model.generate({
      model: 'google/gemini-3.5-flash-lite',
      messages: [
        { role: 'user', content: 'Calculate 15 * 23' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'user', content: '345', name: 'calculate', toolCallId: 'google-call-123' },
      ],
      config: {
        reasoningEffort: 'minimal',
        responseFormat: {
          formatType: 'json_schema',
          schemaName: 'answer',
          schema: '{"type":"object"}',
        },
      },
    });
    expect(second.text).toBe('345');
    expect(requests[1]).toMatchObject({
      contents: [
        { role: 'user', parts: [{ text: 'Calculate 15 * 23' }] },
        {
          role: 'model',
          parts: [{
            functionCall: { id: 'google-call-123', name: 'calculate', args: { expression: '15 * 23' } },
            thoughtSignature: 'opaque-google-signature',
          }],
        },
        {
          role: 'user',
          parts: [{
            functionResponse: {
              id: 'google-call-123',
              name: 'calculate',
              response: { result: 345 },
            },
          }],
        },
      ],
      generationConfig: {
        responseJsonSchema: { type: 'object' },
        thinkingConfig: { thinkingLevel: 'minimal' },
      },
    });
  });

  it('signs Bedrock requests with an edge-safe Web Crypto implementation', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      output: { message: { content: [{ text: 'Bedrock edge response' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await LM.bedrock({
      accessKeyId: 'AKIATEST',
      secretAccessKey: 'secret',
    }).generate({
      model: 'bedrock/us-west-2/anthropic.claude-3-5-sonnet-20241022-v2:0',
      messages: [{ role: 'user', content: 'Hello.' }],
    });

    expect(response.text).toBe('Bedrock edge response');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://bedrock-runtime.us-west-2.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2%3A0/converse',
    );
    expect((init as RequestInit).headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: expect.stringContaining('Credential=AKIATEST/'),
    });
  });

  it('keeps using native bindings when they are available', async () => {
    const nativeGenerate = vi.fn(async () => ({
      id: 'native',
      model: 'openai/gpt-4.1-mini',
      text: 'native response',
    }));
    const nativeFactory = vi.fn(() => ({ generate: nativeGenerate }));
    loader.bindings = { LanguageModel: { openai: nativeFactory } };
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await LM.openai({ apiKey: 'native-key' }).generate({
      model: 'openai/gpt-4.1-mini',
      messages: [],
    });

    expect(nativeFactory).toHaveBeenCalledWith({ apiKey: 'native-key' });
    expect(nativeGenerate).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.text).toBe('native response');
  });

  describe('strict schemas', () => {
    // A loose schema: one optional field, no `additionalProperties`.
    const loose = {
      type: 'object',
      properties: { city: { type: 'string' }, country: { type: 'string' } },
      required: ['city'],
    };
    const rewritten = {
      type: 'object',
      properties: { city: { type: 'string' }, country: { type: ['string', 'null'] } },
      required: ['city', 'country'],
      additionalProperties: false,
    };
    const request = (strict?: boolean) => ({
      model: 'm',
      messages: [{ role: 'user' as const, content: 'Where?' }],
      tools: [{ name: 'lookup', parameters: JSON.stringify(loose), strict }],
      config: {
        responseFormat: {
          formatType: 'json_schema' as const,
          schemaName: 'place',
          schema: JSON.stringify(loose),
          ...(strict === undefined ? {} : { strict }),
        },
      },
    });

    function captureBodies(reply: unknown) {
      const bodies: any[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify(reply), { status: 200 });
      }));
      return bodies;
    }
    const chatReply = { id: 'c', model: 'm', choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] };
    const responsesReply = {
      id: 'r', model: 'm', status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }],
    };

    it('rewrites them for the OpenAI Responses API, as sdk-core does', async () => {
      const bodies = captureBodies(responsesReply);

      await LM.openai({ apiKey: 'k' }).generate({ ...request(true), model: 'openai/gpt-4.1-mini' });

      expect(bodies[0].text.format).toEqual({ type: 'json_schema', name: 'place', schema: rewritten, strict: true });
      expect(bodies[0].tools[0]).toMatchObject({ name: 'lookup', parameters: rewritten, strict: true });
    });

    it('rewrites a response format that defaults to strict, but not a non-strict tool', async () => {
      const bodies = captureBodies(responsesReply);

      await LM.openai({ apiKey: 'k' }).generate({ ...request(), model: 'openai/gpt-4.1-mini' });

      expect(bodies[0].text.format.schema).toEqual(rewritten);
      expect(bodies[0].tools[0].parameters).toEqual(loose);
    });

    it('sends a non-strict response format as given', async () => {
      const bodies = captureBodies(responsesReply);

      await LM.openai({ apiKey: 'k' }).generate({ ...request(false), model: 'openai/gpt-4.1-mini' });

      expect(bodies[0].text.format).toMatchObject({ schema: loose, strict: false });
      expect(bodies[0].tools[0]).toMatchObject({ parameters: loose, strict: false });
    });

    it('rewrites them for OpenAI Chat Completions and Azure OpenAI', async () => {
      const bodies = captureBodies(chatReply);

      await LM.openaiChat({ apiKey: 'k' }).generate({ ...request(true), model: 'openai_chat/gpt-4.1-mini' });
      await LM.azure({ apiKey: 'k', endpoint: 'https://example.openai.azure.com' })
        .generate({ ...request(true), model: 'azure/my-deployment' });

      for (const body of bodies) {
        expect(body.response_format.json_schema).toEqual({ name: 'place', schema: rewritten, strict: true });
        expect(body.tools[0].function).toMatchObject({ parameters: rewritten, strict: true });
      }
      expect(bodies).toHaveLength(2);
    });

    it('sends them as given to other OpenAI-compatible backends', async () => {
      const bodies = captureBodies(chatReply);

      await LM.groq({ apiKey: 'k' }).generate({ ...request(true), model: 'groq/llama' });
      await LM.openaiChat({ apiKey: 'k', baseUrl: 'https://chat.example/v1' })
        .generate({ ...request(true), model: 'openai_chat/custom' });

      for (const body of bodies) {
        expect(body.response_format.json_schema.schema).toEqual(loose);
        expect(body.tools[0].function.parameters).toEqual(loose);
      }
      expect(bodies).toHaveLength(2);
    });
  });
});

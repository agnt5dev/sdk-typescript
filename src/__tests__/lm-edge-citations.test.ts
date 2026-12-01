import { afterEach, describe, expect, it, vi } from 'vitest';

// No native bindings, so LM falls back to the edge providers, as on
// Cloudflare Workers.
vi.mock('#native-loader', () => ({
  getLoadedNativeBindings: () => null,
  tryLoadNativeBindings: () => null,
  loadNativeBindings: () => {
    throw new TypeError("createRequire received 'undefined'");
  },
}));

import { LM, type StreamChunk } from '../lm.js';

function stubJson(body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
}

function stubSse(events: Array<{ event?: string; data: unknown }>) {
  const body = events
    .map(({ event, data }) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`)
    .join('');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })));
}

const anthropicRequest = {
  model: 'anthropic/claude-sonnet-5-5',
  messages: [{ role: 'user' as const, content: 'Best CRM for accountants?' }],
  config: { builtInTools: ['web_search' as const] },
};

const googleRequest = {
  model: 'google/gemini-3.5-flash',
  messages: [{ role: 'user' as const, content: 'Best CRM for accountants?' }],
  config: { builtInTools: ['web_search' as const] },
};

const webSearchCitation = (url: string, title: string, citedText: string) => ({
  type: 'web_search_result_location',
  url,
  title,
  encrypted_index: 'opaque',
  cited_text: citedText,
});

const groundingMetadata = {
  webSearchQueries: ['best CRM for accountants'],
  groundingChunks: [
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a', title: 'example.com' } },
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/b', title: 'example.org' } },
    { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a', title: 'example.com' } },
  ],
};

const groundingCitations = [
  { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a', title: 'example.com' },
  { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/b', title: 'example.org' },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('edge Anthropic citations', () => {
  it('calls web search directly so the answer cites its sources', async () => {
    // Dynamic filtering, the default for web_search_20260209, has Claude
    // search from code execution and answer without citations.
    stubJson({
      id: 'msg_1',
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'Firms like it.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    await LM.anthropic({ apiKey: 'test' }).generate(anthropicRequest);

    const fetchMock = vi.mocked(fetch);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.tools).toContainEqual({
      type: 'web_search_20260209',
      name: 'web_search',
      allowed_callers: ['direct'],
    });
  });

  it('returns text-block citations from generate', async () => {
    stubJson({
      id: 'msg_ws',
      model: 'claude-sonnet-5-5',
      content: [
        { type: 'server_tool_use', id: 'srvtoolu_ws', name: 'web_search', input: { query: 'crm' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_ws', content: [] },
        {
          type: 'text',
          text: 'Firms like it for billing.',
          citations: [
            webSearchCitation('https://example.com/crm', 'CRM guide', 'Built for accounting firms.'),
            { type: 'char_location', document_index: 0, cited_text: 'no url' },
          ],
        },
        {
          type: 'text',
          text: ' It also syncs mail.',
          citations: [webSearchCitation('https://example.com/crm', 'CRM guide', 'Built for accounting firms.')],
        },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5 },
    });

    const response = await LM.anthropic({ apiKey: 'test' }).generate(anthropicRequest);

    expect(response.text).toBe('Firms like it for billing. It also syncs mail.');
    expect(response.citations).toEqual([
      { url: 'https://example.com/crm', title: 'CRM guide', citedText: 'Built for accounting firms.' },
    ]);
  });

  it('returns citations_delta citations on the completed stream chunk', async () => {
    stubSse([
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_ws', model: 'claude-sonnet-5-5', usage: { input_tokens: 10 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: [] } } },
      {
        event: 'content_block_delta',
        data: {
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'citations_delta',
            citation: webSearchCitation('https://example.com/crm', 'CRM guide', 'Built for accounting firms.'),
          },
        },
      },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Firms like it.' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]);
    const chunks: StreamChunk[] = [];

    await LM.anthropic({ apiKey: 'test' }).stream(anthropicRequest, chunk => chunks.push(chunk));

    const completed = chunks.at(-1)?.response;
    expect(completed?.text).toBe('Firms like it.');
    expect(completed?.citations).toEqual([
      { url: 'https://example.com/crm', title: 'CRM guide', citedText: 'Built for accounting firms.' },
    ]);
  });
});

describe('edge Gemini citations', () => {
  it('returns grounding sources from generate, one per page', async () => {
    stubJson({
      candidates: [{
        content: { parts: [{ text: 'Firms like it for billing.' }], role: 'model' },
        finishReason: 'STOP',
        groundingMetadata,
      }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
    });

    const response = await LM.google({ apiKey: 'test' }).generate(googleRequest);

    expect(response.text).toBe('Firms like it for billing.');
    expect(response.citations).toEqual(groundingCitations);
  });

  it('returns grounding sources from the last stream chunk', async () => {
    stubSse([
      { data: { candidates: [{ content: { parts: [{ text: 'Firms like it ' }], role: 'model' } }] } },
      {
        data: {
          candidates: [{
            content: { parts: [{ text: 'for billing.' }], role: 'model' },
            finishReason: 'STOP',
            groundingMetadata,
          }],
        },
      },
    ]);
    const chunks: StreamChunk[] = [];

    await LM.google({ apiKey: 'test' }).stream(googleRequest, chunk => chunks.push(chunk));

    const completed = chunks.at(-1)?.response;
    expect(completed?.text).toBe('Firms like it for billing.');
    expect(completed?.citations).toEqual(groundingCitations);
  });
});

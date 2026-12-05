/**
 * File parts on the edge providers, checked against sdk-core's shared
 * fixtures in `test-fixtures/lm/` (copied from agnt5dev/sdk-core), so the
 * edge path and the native path send the same requests and refuse the same
 * files.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#native-loader', () => ({
  getLoadedNativeBindings: () => null,
  tryLoadNativeBindings: () => null,
  loadNativeBindings: () => {
    throw new TypeError('native bindings are unavailable in this test');
  },
}));

import type { ContentPart, FilePart } from '../content.js';
import {
  AGNT5Error,
  FileTooLargeError,
  InvalidDataContentError,
  UnsupportedFunctionalityError,
} from '../errors.js';
import { LM, userMessage, type Message, type MessageRole } from '../lm.js';
import { acceptsMedia } from '../providers/model-caps.js';
import { chatProviderId } from '../providers/edge.js';
import { encodeBase64, type MediaProvider } from '../providers/media.js';

interface FixturePart {
  type: 'text' | 'file';
  text?: string;
  data?: string;
  mediaType?: string;
  filename?: string;
}

interface RequestCase {
  name: string;
  provider: MediaProvider;
  model: string;
  message: { role: MessageRole; parts: FixturePart[] };
  expect?: unknown;
  expect_error?: string;
}

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../test-fixtures/lm/${name}`, import.meta.url), 'utf8'));
const requestCases: RequestCase[] = fixture('media_requests.json').cases;
const capsRows: Array<{ provider: MediaProvider; model: string; mediaType: string; support: string }> =
  fixture('media_caps.json').rows;

/** An edge LM for a fixture provider, the request model, and where the message lands in the body. */
function target(provider: MediaProvider, model: string) {
  switch (provider) {
    case 'openai_responses':
      return { lm: LM.openai({ apiKey: 'test' }), model: `openai/${model}`, sent: (body: any) => body.input[0] };
    case 'openai_chat':
      return { lm: LM.openaiChat({ apiKey: 'test' }), model: `openai_chat/${model}`, sent: (body: any) => body.messages[0] };
    case 'anthropic':
      return { lm: LM.anthropic({ apiKey: 'test' }), model: `anthropic/${model}`, sent: (body: any) => body.messages[0] };
    case 'google':
      return { lm: LM.google({ apiKey: 'test' }), model: `google/${model}`, sent: (body: any) => body.contents[0] };
    default:
      return { lm: LM.mistral({ apiKey: 'test' }), model: `mistral/${model}`, sent: (body: any) => body.messages[0] };
  }
}

/** A provider reply each edge parser accepts, so a request that is sent completes. */
function providerReply(provider: MediaProvider): unknown {
  switch (provider) {
    case 'openai_responses':
      return { id: 'r', status: 'completed', output: [] };
    case 'anthropic':
      return { id: 'r', content: [{ type: 'text', text: 'ok' }] };
    case 'google':
      return { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
    default:
      return { id: 'r', choices: [{ message: { content: 'ok' } }] };
  }
}

let fetchMock: ReturnType<typeof vi.fn>;
let provider: MediaProvider = 'openai_responses';

function sentBody(): any {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const init = fetchMock.mock.calls[0][1] as RequestInit;
  return JSON.parse(init.body as string);
}

async function send(
  caseProvider: MediaProvider,
  model: string,
  messages: Message[],
): Promise<any> {
  provider = caseProvider;
  fetchMock.mockClear();
  const t = target(caseProvider, model);
  await t.lm.generate({ model: t.model, messages });
  return t.sent(sentBody());
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify(providerReply(provider)), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('edge file parts match the shared request fixture', () => {
  for (const testCase of requestCases) {
    it(testCase.name, async () => {
      const message = {
        role: testCase.message.role,
        content: testCase.message.parts as ContentPart[],
      } as Message;
      if (testCase.expect_error) {
        provider = testCase.provider;
        const t = target(testCase.provider, testCase.model);
        const error = await t.lm.generate({ model: t.model, messages: [message] }).catch(e => e);
        expect(error).toBeInstanceOf(AGNT5Error);
        expect(codeOf(error)).toBe(testCase.expect_error);
        expect(error.retryable).toBe(false);
        // Refused before any provider call.
        expect(fetchMock).not.toHaveBeenCalled();
        return;
      }
      expect(await send(testCase.provider, testCase.model, [message])).toEqual(testCase.expect);
    });
  }
});

describe('edge media rules match the shared capability fixture', () => {
  for (const row of capsRows) {
    it(`${row.provider} ${row.model} ${row.mediaType} is ${row.support}`, () => {
      expect(acceptsMedia(row.provider, row.model, row.mediaType)).toBe(row.support);
    });
  }
});

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BASE64 = 'iVBORw0KGgo=';

function png(data: FilePart['data']): FilePart {
  return { type: 'file', data, mediaType: 'image/png' };
}

describe('edge file parts', () => {
  it('sends string content exactly as before', async () => {
    const sent = await send('anthropic', 'claude-sonnet-4-6', [
      { role: 'user', content: 'Hello' },
    ]);
    expect(sent).toEqual({ role: 'user', content: 'Hello' });
    expect(await send('openai_responses', 'gpt-5', [userMessage('Hi')]))
      .toEqual({ type: 'message', role: 'user', content: 'Hi' });
  });

  it('sends bytes, an ArrayBuffer, base64 and a data URL as the same request', async () => {
    const forms: FilePart['data'][] = [
      PNG_BYTES,
      PNG_BYTES.buffer.slice(0),
      PNG_BASE64,
      `data:image/png;base64,${PNG_BASE64}`,
    ];
    const bodies = [];
    for (const data of forms) {
      bodies.push(await send('google', 'gemini-3-pro', [userMessage([png(data)])]));
    }
    for (const body of bodies) {
      expect(body).toEqual({
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: PNG_BASE64 } }],
      });
    }
  });

  it('keeps parts in the order given', async () => {
    const sent = await send('anthropic', 'claude-sonnet-4-6', [userMessage([
      { type: 'text', text: 'first' },
      png(PNG_BYTES),
      { type: 'text', text: 'second' },
    ])]);
    expect(sent.content.map((block: { type: string }) => block.type)).toEqual(['text', 'image', 'text']);
  });

  it('refuses URL data until downloads are supported', async () => {
    const t = target('openai_responses', 'gpt-5');
    for (const data of ['https://example.com/a.png', new URL('https://example.com/a.png')]) {
      const error = await t.lm.generate({ model: t.model, messages: [userMessage([png(data)])] }).catch(e => e);
      expect(error).toBeInstanceOf(UnsupportedFunctionalityError);
      expect(error.functionality).toBe('file parts with URL data');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names the model and media type when the model refuses the file', async () => {
    const t = target('anthropic', 'claude-sonnet-4-6');
    const error = await t.lm.generate({
      model: t.model,
      messages: [userMessage([{ type: 'file', data: 'UklGRiQAAABXQVZF', mediaType: 'audio/wav' }])],
    }).catch(e => e);
    expect(error).toBeInstanceOf(UnsupportedFunctionalityError);
    expect(error).toMatchObject({
      code: 'unsupported_functionality',
      functionality: 'audio/wav input',
      provider: 'anthropic',
      model: 'anthropic/claude-sonnet-4-6',
      retryable: false,
    });
    expect(error.message).toBe(
      'Unsupported functionality: audio/wav input is not supported by anthropic/claude-sonnet-4-6 on anthropic',
    );
  });

  it('refuses files on Azure, Bedrock and OpenAI-compatible providers other than OpenAI', async () => {
    const lms = [
      LM.azure({ apiKey: 'test', endpoint: 'https://example.openai.azure.com' }),
      LM.bedrock({ region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 'b' }),
      LM.groq({ apiKey: 'test' }),
      LM.openaiChat({ apiKey: 'test', baseUrl: 'https://llm.example.com/v1' }),
    ];
    const models = ['azure/gpt-4o', 'bedrock/anthropic.claude-sonnet-4-6', 'groq/llama-4', 'openai_chat/gpt-4o'];
    for (const [index, lm] of lms.entries()) {
      const error = await lm.generate({
        model: models[index],
        messages: [userMessage([png(PNG_BYTES)])],
      }).catch(e => e);
      expect(error, models[index]).toBeInstanceOf(UnsupportedFunctionalityError);
      expect(error.model).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends text-only parts to a provider without file support as plain text', async () => {
    const sent = await send('unsupported', 'mistral-large', [userMessage([
      { type: 'text', text: 'Hi' },
      { type: 'text', text: 'there' },
    ])]);
    expect(sent).toEqual({ role: 'user', content: 'Hi\nthere' });
  });

  it('refuses a file over 20 MiB, and files over 50 MiB in one call', async () => {
    const t = target('openai_responses', 'gpt-5');
    const big = new Uint8Array(20 * 1024 * 1024 + 1);
    const one = await t.lm.generate({ model: t.model, messages: [userMessage([png(big)])] }).catch(e => e);
    expect(one).toBeInstanceOf(FileTooLargeError);
    expect(one).toMatchObject({
      code: 'file_too_large',
      limit: 'per-file',
      limitBytes: 20 * 1024 * 1024,
      sizeBytes: 20 * 1024 * 1024 + 1,
    });

    const max = new Uint8Array(20 * 1024 * 1024);
    const many = await t.lm.generate({
      model: t.model,
      messages: [userMessage([png(max), png(max), png(max)])],
    }).catch(e => e);
    expect(many).toBeInstanceOf(FileTooLargeError);
    expect(many).toMatchObject({ limit: 'per-call', limitBytes: 50 * 1024 * 1024, sizeBytes: 60 * 1024 * 1024 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a bare string in a content list', async () => {
    const t = target('openai_responses', 'gpt-5');
    const error = await t.lm.generate({
      model: t.model,
      messages: [{ role: 'user', content: ['hello'] as unknown as ContentPart[] }],
    }).catch(e => e);
    expect(error).toBeInstanceOf(InvalidDataContentError);
    expect(error.content).toBe('hello');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the undecodable data on the error', async () => {
    const t = target('openai_responses', 'gpt-5');
    const error = await t.lm.generate({
      model: t.model,
      messages: [userMessage([png('not base64!!')])],
    }).catch(e => e);
    expect(error).toBeInstanceOf(InvalidDataContentError);
    expect(error.content).toBe('not base64!!');
  });

  it('checks files before a stream starts', async () => {
    const t = target('anthropic', 'claude-sonnet-4-6');
    const error = await t.lm.stream(
      { model: t.model, messages: [{ role: 'system', content: [png(PNG_BYTES)] }] },
      () => {},
    ).catch(e => e);
    expect(error).toBeInstanceOf(UnsupportedFunctionalityError);
    expect(error.functionality).toBe('file parts in system messages');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

const TEXT_PARTS: ContentPart[] = [{ type: 'text', text: 'Hi' }, { type: 'text', text: 'there' }];
const TOOL_CALL = { id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' };

describe('edge text-only part lists', () => {
  it('send a tool result as plain text on every provider', async () => {
    const result: Message = { role: 'user', content: TEXT_PARTS, toolCallId: 'call_1', name: 'lookup' };
    expect(await send('anthropic', 'claude-sonnet-4-6', [result])).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Hi\nthere' }],
    });
    expect((await send('google', 'gemini-3-pro', [result])).parts[0].functionResponse)
      .toMatchObject({ name: 'lookup', id: 'call_1', response: { result: 'Hi\nthere' } });
    expect(await send('openai_responses', 'gpt-5', [result]))
      .toEqual({ type: 'function_call_output', call_id: 'call_1', output: 'Hi\nthere' });
    expect(await send('openai_chat', 'gpt-4o', [result]))
      .toEqual({ role: 'tool', content: 'Hi\nthere', tool_call_id: 'call_1', name: 'lookup' });
  });

  it('send an assistant tool call text as plain text on every provider', async () => {
    const call: Message = { role: 'assistant', content: TEXT_PARTS, toolCalls: [TOOL_CALL] };
    expect((await send('anthropic', 'claude-sonnet-4-6', [call])).content[0])
      .toEqual({ type: 'text', text: 'Hi\nthere' });
    expect((await send('google', 'gemini-3-pro', [call])).parts[0]).toEqual({ text: 'Hi\nthere' });
    expect(await send('openai_responses', 'gpt-5', [call]))
      .toEqual({ type: 'message', role: 'assistant', content: 'Hi\nthere' });
    expect((await send('openai_chat', 'gpt-4o', [call])).content).toBe('Hi\nthere');
  });

  it('send text parts to Bedrock as one text block', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
    }), { status: 200 }));
    await LM.bedrock({ region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 'b' }).generate({
      model: 'bedrock/anthropic.claude-sonnet-4-6',
      messages: [userMessage(TEXT_PARTS)],
    });
    expect(sentBody().messages[0]).toEqual({ role: 'user', content: [{ text: 'Hi\nthere' }] });
  });

  it('pass content that is neither a string nor a list through', async () => {
    const sent = await send('openai_chat', 'gpt-4o', [
      { role: 'assistant', content: null as unknown as string },
    ]);
    expect(sent).toEqual({ role: 'assistant', content: null });
  });
});

describe('edge media checks match sdk-core', () => {
  it('match model ids in any case', async () => {
    const t = target('anthropic', 'Claude-Sonnet-4-6');
    const error = await t.lm.generate({
      model: t.model,
      messages: [userMessage([{ type: 'file', data: 'UklGRg==', mediaType: 'audio/wav' }])],
    }).catch(e => e);
    expect(error).toBeInstanceOf(UnsupportedFunctionalityError);
    expect((await send('anthropic', 'Claude-Sonnet-4-6', [userMessage([png(PNG_BYTES)])])).content[0].type)
      .toBe('image');
  });

  it('refuse base64 with a leading byte order mark', async () => {
    const t = target('openai_responses', 'gpt-5');
    const error = await t.lm.generate({
      model: t.model,
      messages: [userMessage([png(`\uFEFF${PNG_BASE64}`)])],
    }).catch(e => e);
    expect(error).toBeInstanceOf(InvalidDataContentError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuse a media type that is not a string', async () => {
    const t = target('openai_responses', 'gpt-5');
    const error = await t.lm.generate({
      model: t.model,
      messages: [userMessage([{ type: 'file', data: PNG_BYTES, mediaType: 42 as unknown as string }])],
    }).catch(e => e);
    expect(error).toBeInstanceOf(InvalidDataContentError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('name the provider with its short id', async () => {
    const cases: Array<[LM, string, string]> = [
      [LM.azure({ apiKey: 'test', endpoint: 'https://example.openai.azure.com' }), 'azure/gpt-4o', 'azure-openai'],
      [LM.bedrock({ region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 'b' }), 'bedrock/anthropic.claude-sonnet-4-6', 'bedrock'],
      [LM.groq({ apiKey: 'test' }), 'groq/llama-4', 'groq'],
      [LM.ollama(), 'ollama/llama3', 'ollama'],
      [LM.openaiChat({ apiKey: 'test', baseUrl: 'https://llm.example.com/v1' }), 'openai_chat/gpt-4o', 'openai-compatible'],
    ];
    for (const [lm, model, id] of cases) {
      const error = await lm.generate({ model, messages: [userMessage([png(PNG_BYTES)])] }).catch(e => e);
      expect(error, model).toBeInstanceOf(UnsupportedFunctionalityError);
      expect(error.provider, model).toBe(id);
    }
  });

  it('read the provider id from an OpenAI-compatible host', () => {
    expect(chatProviderId('https://api.openai.com/v1')).toBe('openai');
    expect(chatProviderId('https://my.openai.azure.com/openai')).toBe('azure-openai');
    expect(chatProviderId('https://openrouter.ai/api/v1')).toBe('openrouter');
    expect(chatProviderId('https://api.groq.com/openai/v1')).toBe('groq');
    expect(chatProviderId('http://localhost:11434/v1')).toBe('ollama');
    expect(chatProviderId('http://localhost:8080/v1')).toBe('openai-compatible');
    expect(chatProviderId('https://evil-openai.com/v1')).toBe('openai-compatible');
    expect(chatProviderId('not a url')).toBe('openai-compatible');
  });

  it('encode base64 the same as Node for any length', () => {
    for (const length of [0, 1, 2, 3, 0x7fff, 0x8000, 0x8001, 100_000]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 31 + length) & 0xff);
      expect(encodeBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    }
  });
});

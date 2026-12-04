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
import type { MediaProvider } from '../providers/media.js';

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
      provider: 'Anthropic',
      model: 'anthropic/claude-sonnet-4-6',
      retryable: false,
    });
    expect(error.message).toBe(
      'Unsupported functionality: audio/wav input is not supported by anthropic/claude-sonnet-4-6 on Anthropic',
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

  it('sends text-only parts to a provider without file support', async () => {
    const sent = await send('unsupported', 'mistral-large', [userMessage([{ type: 'text', text: 'Hi' }])]);
    expect(sent).toEqual({ role: 'user', content: [{ type: 'text', text: 'Hi' }] });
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

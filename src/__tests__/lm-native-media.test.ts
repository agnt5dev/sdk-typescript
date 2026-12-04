/**
 * File parts through the real native binding and sdk-core, against the
 * shared request fixture and a local HTTP server standing in for each
 * provider. The edge tests run the same fixture, so a change to either path
 * that the other doesn't match fails here or there.
 *
 * Needs the built binary (`npm run build:napi`); skipped when it is absent.
 * The OpenAI Chat Completions cases are left out: sdk-core sends files only
 * to api.openai.com there, which a local server can't stand in for, and its
 * own tests cover them.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { tryLoadNativeBindings } from '#native-loader';
import type { ContentPart } from '../content.js';
import {
  FileTooLargeError,
  InvalidDataContentError,
  UnsupportedFunctionalityError,
} from '../errors.js';
import { LM, userMessage, type Message, type MessageRole } from '../lm.js';

const native = tryLoadNativeBindings();

interface RequestCase {
  name: string;
  provider: string;
  model: string;
  message: { role: MessageRole; parts: ContentPart[] };
  expect?: unknown;
  expect_error?: string;
}

const cases: RequestCase[] = JSON.parse(readFileSync(
  new URL('../../test-fixtures/lm/media_requests.json', import.meta.url),
  'utf8',
)).cases.filter((testCase: RequestCase) => testCase.provider !== 'openai_chat');

/** A reply the core's parser for each provider accepts. */
function reply(path: string): unknown {
  if (path.includes('/responses')) {
    return {
      id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-5', status: 'completed',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
  }
  if (path.includes('/messages')) {
    return {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  }
  if (path.includes('generateContent')) {
    return {
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    };
  }
  return {
    id: 'chat_1', object: 'chat.completion', created: 1, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  };
}

describe.skipIf(!native)('native file parts match the shared request fixture', () => {
  let server: Server;
  let endpoint: string;
  const bodies: any[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply(req.url ?? '')));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  beforeEach(() => {
    bodies.length = 0;
  });

  function target(provider: string, model: string) {
    switch (provider) {
      case 'openai_responses':
        return { lm: LM.openai({ apiKey: 'k', baseUrl: `${endpoint}/v1` }), model: `openai/${model}`, sent: (b: any) => b.input[0] };
      case 'anthropic':
        return { lm: LM.anthropic({ apiKey: 'k', baseUrl: endpoint }), model: `anthropic/${model}`, sent: (b: any) => b.messages[0] };
      case 'google':
        return { lm: LM.google({ apiKey: 'k', baseUrl: `${endpoint}/v1beta` }), model: `google/${model}`, sent: (b: any) => b.contents[0] };
      default:
        return { lm: LM.mistral({ apiKey: 'k', baseUrl: `${endpoint}/v1` }), model: `mistral/${model}`, sent: (b: any) => b.messages[0] };
    }
  }

  for (const testCase of cases) {
    it(testCase.name, async () => {
      const t = target(testCase.provider, testCase.model);
      const message = { role: testCase.message.role, content: testCase.message.parts } as Message;
      if (testCase.expect_error) {
        const error = await t.lm.generate({ model: t.model, messages: [message] }).catch(e => e);
        expect((error as { code?: string }).code, String(error)).toBe(testCase.expect_error);
        expect(error.retryable).toBe(false);
        expect(bodies).toHaveLength(0);
        return;
      }
      await t.lm.generate({ model: t.model, messages: [message] });
      expect(bodies).toHaveLength(1);
      expect(t.sent(bodies[0])).toEqual(testCase.expect);
    });
  }

  it('sends bytes as the same request as base64', async () => {
    const t = target('google', 'gemini-3-pro');
    const png = Uint8Array.from(Buffer.from('iVBORw0KGgo=', 'base64'));
    await t.lm.generate({ model: t.model, messages: [userMessage([{ type: 'file', data: png, mediaType: 'image/png' }])] });
    await t.lm.generate({ model: t.model, messages: [userMessage([{ type: 'file', data: Buffer.from(png), mediaType: 'image/png' }])] });
    for (const body of bodies) {
      expect(t.sent(body)).toEqual({
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }],
      });
    }
  });

  it('sends string content exactly as before', async () => {
    const t = target('anthropic', 'claude-sonnet-4-6');
    await t.lm.generate({ model: t.model, messages: [userMessage('Hello')] });
    expect(t.sent(bodies[0])).toEqual({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });
  });

  it('raises typed errors with their fields', async () => {
    const t = target('anthropic', 'claude-sonnet-4-6');
    const unsupported = await t.lm.generate({
      model: t.model,
      messages: [userMessage([{ type: 'file', data: 'UklGRiQAAABXQVZF', mediaType: 'audio/wav' }])],
    }).catch(e => e);
    expect(unsupported).toBeInstanceOf(UnsupportedFunctionalityError);
    expect(unsupported).toMatchObject({
      functionality: 'audio/wav input',
      provider: 'Anthropic',
      model: 'anthropic/claude-sonnet-4-6',
    });

    const url = await t.lm.generate({
      model: t.model,
      messages: [userMessage([{ type: 'file', data: new URL('https://example.com/a.png'), mediaType: 'image/png' }])],
    }).catch(e => e);
    expect(url).toBeInstanceOf(UnsupportedFunctionalityError);
    expect(url.functionality).toBe('file parts with URL data');

    const invalid = await t.lm.generate({
      model: t.model,
      messages: [userMessage([{ type: 'file', data: 'not base64!!', mediaType: 'image/png' }])],
    }).catch(e => e);
    expect(invalid).toBeInstanceOf(InvalidDataContentError);

    const tooLarge = await t.lm.generate({
      model: t.model,
      messages: [userMessage([{ type: 'file', data: new Uint8Array(20 * 1024 * 1024 + 1), mediaType: 'image/png' }])],
    }).catch(e => e);
    expect(tooLarge).toBeInstanceOf(FileTooLargeError);
    expect(tooLarge).toMatchObject({ limit: 'per-file', limitBytes: 20 * 1024 * 1024, sizeBytes: 20 * 1024 * 1024 + 1 });

    const streamed = await t.lm.stream({
      model: t.model,
      messages: [
        { role: 'system', content: [{ type: 'file', data: 'iVBORw0KGgo=', mediaType: 'image/png' }] },
        userMessage('Describe it.'),
      ],
    }, () => {}).catch(e => e);
    expect(streamed).toBeInstanceOf(UnsupportedFunctionalityError);
    expect(streamed.functionality).toBe('file parts in system messages');
    expect(bodies).toHaveLength(0);
  });
});

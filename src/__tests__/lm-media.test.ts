/**
 * File parts on the native path, with the binding mocked: what LM hands the
 * binding, and how the binding's typed errors come back as error classes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import type { ContentPart } from '../content.js';
import {
  FileTooLargeError,
  InvalidDataContentError,
  UnsupportedFunctionalityError,
} from '../errors.js';
import { LM, assistantMessage, userMessage } from '../lm.js';

const model = 'anthropic/claude-sonnet-4-6';
const reply = { id: 'r', model, text: 'ok' };
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

function nativeError(detail: Record<string, unknown>): Error {
  return new Error(`AGNT5_LM_ERROR:${JSON.stringify(detail)}`);
}

describe('native file parts', () => {
  beforeEach(() => {
    generate.mockReset();
    stream.mockReset();
    generate.mockResolvedValue(reply);
  });

  it('hands string content to the binding unchanged', async () => {
    await LM.anthropic({ apiKey: 'k' }).generate({ model, messages: [userMessage('Hello')] });
    const [message] = generate.mock.calls[0][0].messages;
    expect(message).toEqual({ role: 'user', content: 'Hello' });
  });

  it('hands parts to the binding beside empty content, with bytes as bytes', async () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'Compare these.' },
      { type: 'file', data: png, mediaType: 'image/png' },
      { type: 'file', data: png.buffer.slice(0), mediaType: 'image/png' },
      { type: 'file', data: 'JVBERi0=', mediaType: 'application/pdf', filename: 'spec.pdf' },
      { type: 'file', data: new URL('https://example.com/a.png'), mediaType: 'image/png' },
    ];
    await LM.anthropic({ apiKey: 'k' }).generate({ model, messages: [userMessage(parts)] });
    const [message] = generate.mock.calls[0][0].messages;
    expect(message).toEqual({
      role: 'user',
      content: '',
      parts: [
        { type: 'text', text: 'Compare these.' },
        { type: 'file', mediaType: 'image/png', bytes: png },
        { type: 'file', mediaType: 'image/png', bytes: png },
        { type: 'file', mediaType: 'application/pdf', filename: 'spec.pdf', data: 'JVBERi0=' },
        { type: 'file', mediaType: 'image/png', data: 'https://example.com/a.png' },
      ],
    });
    expect(message.parts[1].bytes).toBe(png);
  });

  it('accepts parts in assistant messages from history', () => {
    expect(assistantMessage([{ type: 'text', text: 'Done.' }]))
      .toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] });
  });

  it('refuses a bare string in a content list before calling the binding', async () => {
    const error = await LM.anthropic({ apiKey: 'k' }).generate({
      model,
      messages: [{ role: 'user', content: ['hi'] as unknown as ContentPart[] }],
    }).catch(e => e);
    expect(error).toBeInstanceOf(InvalidDataContentError);
    expect(generate).not.toHaveBeenCalled();
  });

  it('raises the binding’s unsupported-functionality error with its fields', async () => {
    const cause = nativeError({
      code: 'unsupported_functionality',
      message: 'Unsupported functionality: audio/wav input is not supported by anthropic/claude-sonnet-4-6 on Anthropic',
      functionality: 'audio/wav input',
      provider: 'Anthropic',
      model,
      toolName: null,
    });
    generate.mockRejectedValue(cause);
    const error = await LM.anthropic({ apiKey: 'k' }).generate({
      model,
      messages: [userMessage([{ type: 'file', data: 'UklGRg==', mediaType: 'audio/wav' }])],
    }).catch(e => e);
    expect(error).toBeInstanceOf(UnsupportedFunctionalityError);
    expect(error).toMatchObject({
      name: 'UnsupportedFunctionalityError',
      code: 'unsupported_functionality',
      functionality: 'audio/wav input',
      provider: 'Anthropic',
      model,
      retryable: false,
    });
    expect(error.toolName).toBeUndefined();
    expect(error.message).toBe(
      'Unsupported functionality: audio/wav input is not supported by anthropic/claude-sonnet-4-6 on Anthropic',
    );
    expect(error.cause).toBe(cause);
  });

  it('raises the binding’s invalid-data and too-large errors', async () => {
    generate.mockRejectedValueOnce(nativeError({
      code: 'invalid_data_content',
      message: 'Invalid data content: file data is not valid base64',
      detail: 'file data is not valid base64',
    }));
    const invalid = await LM.anthropic({ apiKey: 'k' })
      .generate({ model, messages: [userMessage('x')] })
      .catch(e => e);
    expect(invalid).toBeInstanceOf(InvalidDataContentError);
    expect(invalid.message).toBe('Invalid data content: file data is not valid base64');
    expect(invalid.retryable).toBe(false);

    generate.mockRejectedValueOnce(nativeError({
      code: 'file_too_large',
      message: 'File too large',
      limit: 'per-call',
      limitBytes: 52428800,
      sizeBytes: 62914560,
    }));
    const tooLarge = await LM.anthropic({ apiKey: 'k' })
      .generate({ model, messages: [userMessage('x')] })
      .catch(e => e);
    expect(tooLarge).toBeInstanceOf(FileTooLargeError);
    expect(tooLarge).toMatchObject({ limit: 'per-call', limitBytes: 52428800, sizeBytes: 62914560 });
  });

  it('raises typed errors from a stream, and leaves other errors as they were', async () => {
    stream.mockRejectedValueOnce(nativeError({
      code: 'unsupported_functionality',
      message: 'm',
      functionality: 'file parts in system messages',
      provider: 'Anthropic',
      model: null,
    }));
    const error = await LM.anthropic({ apiKey: 'k' })
      .stream({ model, messages: [userMessage('x')] }, () => {})
      .catch(e => e);
    expect(error).toBeInstanceOf(UnsupportedFunctionalityError);
    expect(error.model).toBeUndefined();

    const plain = new Error('Generate failed: HTTP 500');
    generate.mockRejectedValueOnce(plain);
    await expect(LM.anthropic({ apiKey: 'k' }).generate({ model, messages: [userMessage('x')] }))
      .rejects.toBe(plain);
  });
});

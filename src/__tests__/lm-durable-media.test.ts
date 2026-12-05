/**
 * File parts in durable model activations: the input digest takes the
 * canonical form every SDK uses, the journal record holds no bytes, string
 * content digests exactly as before, and a file error isn't retried.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { ActivationClient, activationId } from '../activation.js';
import type { ActivationDecision, BeginActivationRequest } from '../activation.js';
import { runWithContext } from '../async-context.js';
import type { ContentPart } from '../content.js';
import { ContextImpl } from '../context.js';
import { InvalidDataContentError, UnsupportedFunctionalityError } from '../errors.js';
import { LM, userMessage, type GenerateRequest } from '../lm.js';

const generate = vi.fn(async (request: any) => ({ id: 'r', model: request.model, text: 'ok', finishReason: 'stop' }));

vi.mock('#native-loader', () => {
  const bindings = { LanguageModel: { openai: () => ({ generate, stream: vi.fn() }) } };
  return {
    getLoadedNativeBindings: () => null,
    tryLoadNativeBindings: () => bindings,
    loadNativeBindings: () => bindings,
  };
});

class Transport {
  readonly beginRequests: BeginActivationRequest[] = [];
  readonly failRequests: any[] = [];

  async begin(request: BeginActivationRequest): Promise<ActivationDecision> {
    this.beginRequests.push(request);
    return {
      kind: 'EXECUTE',
      activationId: await activationId(
        request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey,
      ),
      attempt: 1,
      acceptedJournalOffset: 7n,
      fenceToken: new Uint8Array([1]),
    };
  }

  async complete(request: any) {
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 8n };
  }

  async fail(request: any) {
    this.failRequests.push(request);
    return {
      activationId: request.activationId,
      attempt: request.attempt,
      acceptedJournalOffset: 8n,
      status: 'FAILED',
    };
  }
}

async function runDurable(request: GenerateRequest, recoveryPolicy?: 'idempotent_retry') {
  const transport = new Transport();
  const context = new ContextImpl('inv-1', 'run-1', 0, 'agent', {
    metadata: {
      durable_activation_v1: 'true',
      project_id: 'project-1',
      component_name: 'agent',
      worker_session_id: 'worker-session-1',
      run_authority: 'run-authority-1',
      lease_authority: 'lease-authority-1',
      activation_definition_version: 'v1',
      activation_artifact_sha256: '00'.repeat(32),
      activation_definition_config: '["object",[]]',
    },
    activationClient: new ActivationClient(transport),
  });
  const result = await runWithContext(
    { runId: context.runId, executionContext: context },
    () => LM.openai().generate({
      ...request,
      ...(recoveryPolicy ? { config: { recoveryPolicy } } : {}),
    }),
  ).catch((error: unknown) => error);
  return { transport, result };
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');

async function digestOf(parts: ContentPart[]): Promise<string> {
  const { transport } = await runDurable({ model: 'openai/gpt-5', messages: [userMessage(parts)] });
  return hex(transport.beginRequests[0].inputDigest);
}

describe('durable model activations with file parts', () => {
  it('digests string content exactly as before', async () => {
    // Pinned from the release before file parts, so a run in flight across
    // the upgrade still matches its journal.
    const cases: Array<[GenerateRequest['messages'], string]> = [
      [[{ role: 'user', content: 'hello' }],
        'c483a88b494eabd6d1bd2b50da9be429e318ab66d63e798ae9236330942fc6c3'],
      [[{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hello', name: 'x' }],
        'e2c412ee71ab666b5dbce5be554f3f9e916fcef2444db5ca9c1987deab708faf'],
    ];
    for (const [messages, digest] of cases) {
      const { transport } = await runDurable({ model: 'openai/gpt-4o-mini', messages });
      expect(hex(transport.beginRequests[0].inputDigest)).toBe(digest);
    }
  });

  it('digests a file by media type, hash and size, the same in every data form', async () => {
    const forms = [
      PNG,
      PNG.buffer.slice(0),
      Buffer.from(PNG).toString('base64'),
      `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`,
    ];
    const digests = new Set<string>();
    for (const data of forms) {
      digests.add(await digestOf([
        { type: 'text', text: 'What is this?' },
        { type: 'file', data, mediaType: 'IMAGE/PNG' },
      ]));
    }
    expect(digests.size).toBe(1);

    // A different file, or a filename, changes it.
    expect(await digestOf([
      { type: 'text', text: 'What is this?' },
      { type: 'file', data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png' },
    ])).not.toBe([...digests][0]);
    expect(await digestOf([
      { type: 'text', text: 'What is this?' },
      { type: 'file', data: PNG, mediaType: 'image/png', filename: 'a.png' },
    ])).not.toBe([...digests][0]);
  });

  it('digests the canonical form, never the bytes', async () => {
    const { canonicalActivationValue, sha256 } = await import('../activation.js');
    const expected = {
      model: 'openai/gpt-5',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'file', mediaType: 'image/png', sha256: PNG_SHA256, size: PNG.byteLength, filename: 'a.png' },
        ],
      }],
      tools: [],
    };
    const digest = await digestOf([
      { type: 'text', text: 'What is this?' },
      { type: 'file', data: PNG, mediaType: ' Image/PNG ', filename: 'a.png' },
    ]);
    expect(digest).toBe(hex(await sha256(canonicalActivationValue(expected))));
  });

  it('keeps bytes out of the journal record', async () => {
    for (const data of [PNG, Buffer.from(PNG).toString('base64')]) {
      const { transport } = await runDurable({
        model: 'openai/gpt-5',
        messages: [userMessage([
          { type: 'text', text: 'What is this?' },
          { type: 'file', data, mediaType: 'image/png', filename: 'a.png' },
        ])],
      });
      const recorded = new TextDecoder().decode(transport.beginRequests[0].inputData);
      expect(JSON.parse(recorded).messages[0].content).toEqual([
        { type: 'text', text: 'What is this?' },
        { type: 'file', mediaType: 'image/png', filename: 'a.png', sizeBytes: PNG.byteLength },
      ]);
      expect(recorded).not.toContain(Buffer.from(PNG).toString('base64'));
    }
  });

  it('passes content that is neither a string nor a list through', async () => {
    const { transport, result } = await runDurable({
      model: 'openai/gpt-5',
      messages: [{ role: 'assistant', content: null as any, toolCalls: [] } as any],
    });
    expect(result).toMatchObject({ text: 'ok' });
    expect(transport.beginRequests).toHaveLength(1);
  });

  it('refuses undecodable data before the activation begins', async () => {
    const { transport, result } = await runDurable({
      model: 'openai/gpt-5',
      messages: [userMessage([{ type: 'file', data: 'not base64!!', mediaType: 'image/png' }])],
    });
    expect(result).toBeInstanceOf(InvalidDataContentError);
    expect(transport.beginRequests).toHaveLength(0);
  });

  it('reports a file error as not retryable, whatever the recovery policy', async () => {
    generate.mockRejectedValueOnce(new Error(`AGNT5_LM_ERROR:${JSON.stringify({
      code: 'unsupported_functionality',
      message: 'm',
      functionality: 'audio/wav input',
      provider: 'openai',
      model: 'openai/gpt-5',
    })}`));
    const refused = await runDurable({
      model: 'openai/gpt-5',
      messages: [userMessage([{ type: 'file', data: 'UklGRg==', mediaType: 'audio/wav' }])],
    }, 'idempotent_retry');
    expect(refused.result).toBeInstanceOf(UnsupportedFunctionalityError);
    expect(refused.transport.failRequests[0].retryable).toBe(false);

    generate.mockRejectedValueOnce(new Error('Generate failed: HTTP 503'));
    const transient = await runDurable({ model: 'openai/gpt-5', messages: [userMessage('hi')] }, 'idempotent_retry');
    expect(transient.transport.failRequests[0].retryable).toBe(true);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ActivationClient,
  ActivationKind,
  ActivationRecoveryPolicy,
  NativeActivationTransport,
  activationId,
  type BeginActivationRequest,
} from '../activation.js';
import { Agent, AgentRegistry } from '../agent.js';
import { runWithContext } from '../async-context.js';
import { ContextImpl } from '../context.js';
import { ActivationError, ActivationErrorCode, ExecutionError } from '../errors.js';
import { LM } from '../lm.js';
import { step } from '../step.js';
import { Tool } from '../tool.js';
import * as tracing from '../tracing.js';
import type { Context, RecoveryPolicy } from '../types.js';
import { Worker } from '../worker.js';
import { workflow, WorkflowRegistry } from '../workflow.js';

vi.mock('#native-loader', () => ({
  getLoadedNativeBindings: () => null,
  tryLoadNativeBindings: () => null,
}));

const encoder = new TextEncoder();
const LIMITED = '429: rate limited';
type Fault = { kind?: string; message: string; retryable: boolean };
const failing = (retryable = true, message = LIMITED): Fault => ({ message, retryable });
const timingOut = (retryable = true): Fault => ({ kind: 'timeout', message: "The runtime's words.", retryable });

/**
 * The native worker in front of a runtime that answers the begins of `name`
 * with these faults, one for each attempt, and admits every other begin.
 */
class Runtime {
  readonly begins: Array<{ name: string; attempt: number }> = [];
  readonly fails: any[] = [];
  readonly completes: any[] = [];
  private readonly attempts = new Map<string, number>();

  constructor(private readonly name = '', private readonly faults: Fault[] = []) {}

  async beginActivation(request: any) {
    const id = await activationId(request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey);
    const attempt = (this.attempts.get(id) ?? 0) + 1;
    this.attempts.set(id, attempt);
    this.begins.push({ name: request.displayName, attempt });
    const fault = request.displayName === this.name ? this.faults.shift() : undefined;
    return {
      kind: fault ? 'INJECTED_FAULT' : 'EXECUTE', activationId: id, attempt, acceptedJournalOffset: '1',
      fenceToken: encoder.encode('fence'),
      ...(fault && { message: fault.message, faultRetryable: fault.retryable, faultKind: fault.kind ?? 'error' }),
    };
  }

  async completeActivation(request: any) {
    this.completes.push(request);
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: '2', replayed: false };
  }

  async failActivation(request: any) {
    this.fails.push(request);
    return {
      activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: '2',
      status: request.retryable ? 'RETRY_READY' : 'FAILED', replayed: false,
    };
  }

  client(stepWrites = false) {
    return new ActivationClient(new NativeActivationTransport(this), undefined, { stepWrites });
  }

  /** What the runtime was told of each failed attempt. */
  reported() {
    return this.fails.map(({ attempt, errorCode, retryable, errorData }) => ({
      attempt, errorCode, retryable, ...JSON.parse(new TextDecoder().decode(errorData)),
    }));
  }
}

const METADATA = {
  durable_activation_v1: 'true', project_id: 'project-1', run_id: 'run-1', component_name: 'support',
  worker_session_id: 'session-1', run_authority: 'run-authority', lease_authority: 'lease-authority',
  activation_definition_version: 'v1', activation_artifact_sha256: '00'.repeat(32),
  activation_definition_config: '["object",[]]',
};

function context(runtime: Runtime): ContextImpl {
  return new ContextImpl('run-1', 'run-1', 0, 'support', {
    storage: 'memory', metadata: METADATA, activationClient: runtime.client(),
  });
}

const caught = (work: Promise<unknown>) => work.then(
  () => { throw new Error('the call was expected to fail'); },
  (error: unknown) => error as Error,
);

function expectRaised(error: unknown, message = LIMITED) {
  expect(error).toBeInstanceOf(ExecutionError);
  expect(error).toMatchObject({ name: 'ExecutionError', message });
  // Without the paths, which depend on where the repository is checked out.
  const calls = (error as Error).stack!.match(/at [^(\n]+ \(/g);
  expect(calls?.join()).not.toMatch(/inject|fault/i);
}

const stepFailure = { attempt: 1, errorCode: 'STEP_FAILED', message: LIMITED, type: 'ExecutionError' };
const toolFailure = { ...stepFailure, errorCode: 'TOOL_FAILED' };

beforeEach(() => {
  AgentRegistry.clear();
  WorkflowRegistry.clear();
  vi.restoreAllMocks();
});

describe('a step the runtime makes fail', () => {
  it('is tried again after its own delay, and then runs', async () => {
    const runtime = new Runtime('lookup', [failing()]);
    const handler = vi.fn(async (scope: Context) => { ranAt = Date.now(); return scope.attempt; });
    let ranAt = 0;
    const lookup = step('lookup', handler, {
      retries: { maxAttempts: 3, initialIntervalMs: 60 }, backoff: { type: 'constant' },
    });
    const started = Date.now();
    await expect(context(runtime).step(lookup)).resolves.toBe(1);
    expect(handler).toHaveBeenCalledOnce();
    expect(ranAt - started).toBeGreaterThanOrEqual(55);
    expect(runtime.begins).toEqual([{ name: 'lookup', attempt: 1 }, { name: 'lookup', attempt: 2 }]);
    expect(runtime.reported()).toEqual([{ ...stepFailure, retryable: true }]);
    expect(runtime.completes).toHaveLength(1);
  });

  it('raises the error in the handler on its last attempt', async () => {
    const runtime = new Runtime('lookup', [failing(), failing()]);
    const handler = vi.fn();
    const lookup = step('lookup', handler, { retries: { maxAttempts: 2, initialIntervalMs: 1 } });
    expectRaised(await caught(context(runtime).step(lookup)));
    expect(handler).not.toHaveBeenCalled();
    expect(runtime.begins).toHaveLength(2);
    expect(runtime.reported()).toEqual([
      { ...stepFailure, retryable: true }, { ...stepFailure, attempt: 2, retryable: false },
    ]);
  });

  it('has exactly one attempt when the failure is not retryable', async () => {
    const runtime = new Runtime('lookup', [failing(false)]);
    const handler = vi.fn();
    const lookup = step('lookup', handler, { retries: { maxAttempts: 5, initialIntervalMs: 1 } });
    expectRaised(await caught(context(runtime).step(lookup)));
    expect(handler).not.toHaveBeenCalled();
    expect(runtime.begins).toHaveLength(1);
    expect(runtime.reported()).toEqual([{ ...stepFailure, retryable: false }]);
  });

  // FLT-33: what follows is what follows a handler that takes too long.
  it('takes its own timeout on each attempt when it must time out', async () => {
    const run = async (faults: Fault[], handler: (scope: Context) => Promise<unknown>) => {
      const runtime = new Runtime('lookup', faults);
      const lookup = step('lookup', handler, { retries: { maxAttempts: 2, initialIntervalMs: 1 }, timeoutMs: 120 });
      const started = Date.now();
      const error = await caught(context(runtime).step(lookup));
      return { error, runtime, took: Date.now() - started };
    };
    const hangs = (scope: Context) => new Promise((_, reject) => {
      scope.signal.addEventListener('abort', () => reject(scope.signal.reason), { once: true });
    });
    const real = await run([], hangs);
    const handler = vi.fn();
    const injected = await run([timingOut(), timingOut()], handler);
    expect(handler).not.toHaveBeenCalled();
    expect(injected.error).toMatchObject({ name: 'TimeoutError', message: real.error.message });
    expect(injected.runtime.reported()).toEqual(real.runtime.reported());
    expect(injected.runtime.reported()).toHaveLength(2);
    expect(injected.took).toBeGreaterThanOrEqual(230);
    expect(injected.took).toBeLessThan(2_000);
  });

  it('times out at once when it has no timeout', async () => {
    const runtime = new Runtime('lookup', [timingOut(), timingOut()]);
    const handler = vi.fn();
    const lookup = step('lookup', handler, { retries: { maxAttempts: 2, initialIntervalMs: 1 } });
    const error = await caught(context(runtime).step(lookup));
    expect(error).toMatchObject({ name: 'TimeoutError', message: 'The call timed out.' });
    expect(handler).not.toHaveBeenCalled();
    expect(runtime.reported().map(({ name, retryable }) => ({ name, retryable }))).toEqual([
      { name: 'TimeoutError', retryable: true }, { name: 'TimeoutError', retryable: false },
    ]);
  });

  it('has one attempt when the timeout is not retryable', async () => {
    const runtime = new Runtime('lookup', [timingOut(false)]);
    const lookup = step('lookup', vi.fn(), { retries: { maxAttempts: 3, initialIntervalMs: 1 }, timeoutMs: 20 });
    expect(await caught(context(runtime).step(lookup))).toMatchObject({ name: 'TimeoutError' });
    expect(runtime.reported()).toHaveLength(1);
  });

  it('has a message when none was given', async () => {
    const runtime = new Runtime('lookup', [failing(true, '')]);
    const body = vi.fn();
    expectRaised(await caught(context(runtime).step('lookup', body)), 'The call failed.');
    expect(body).not.toHaveBeenCalled();
    expect(runtime.reported()).toEqual([{ ...stepFailure, message: 'The call failed.', retryable: false }]);
  });

  it('fails in a workflow as its own error would, inside its span', async () => {
    const invoke = async (runtime: Runtime, body: () => unknown) => {
      const spans: string[] = [];
      const withSpan = tracing.withSpan;
      vi.spyOn(tracing, 'withSpan').mockImplementation((name: any, run: any, options: any) => {
        spans.push(name);
        return withSpan(name, run, options);
      });
      let error: unknown;
      workflow('support', async ctx => {
        try { await ctx.step('lookup', body as () => Promise<unknown>); } catch (failure) { error = failure; }
        return ctx.step('reply', async () => 'sorry');
      });
      const worker = new Worker('support', { serviceVersion: 'v1' });
      (worker as any).nativeWorker = Object.assign(runtime, {
        queueEvent: vi.fn(), emitCheckpoint: vi.fn(), emitCheckpointBatch: vi.fn(),
      });
      const response = JSON.parse(await (worker as any).processMessage({
        invocationId: 'run-1', componentName: 'support', componentType: 'workflow', inputJson: '{}',
        metadata: { ...METADATA, activation_artifact_sha256: '61'.repeat(32) },
      }));
      vi.restoreAllMocks();
      return { error, spans, response };
    };
    const body = vi.fn();
    const faulted = new Runtime('lookup', [failing()]);
    const real = new Runtime();
    const first = await invoke(faulted, body);
    const second = await invoke(real, () => { throw new ExecutionError(LIMITED); });
    expect(body).not.toHaveBeenCalled();
    for (const { error, response } of [first, second]) {
      expectRaised(error);
      expect(response).toMatchObject({ eventType: 'run.completed', outputJson: '"sorry"' });
    }
    expect(first.spans).toContain('workflow.step.lookup');
    expect(first.spans).toEqual(second.spans);
    expect(faulted.begins).toEqual(real.begins);
    expect(faulted.reported()).toEqual(real.reported());
  });

  it('does not read the time for ctx.now()', async () => {
    const runtime = new Runtime('now', [failing()]);
    expectRaised(await caught(context(runtime).now()));
    expect(runtime.reported()).toEqual([{ ...stepFailure, retryable: false }]);
  });
});

describe('a tool the runtime makes fail', () => {
  const tool = (handler: any, options: { recoveryPolicy?: RecoveryPolicy; confirmation?: boolean } = {}) =>
    new Tool('lookup_order', 'Look up an order', handler, options);

  it.each<[RecoveryPolicy | undefined, boolean, boolean]>([
    [undefined, true, false],
    ['unknown_outcome', true, false],
    ['idempotent_retry', true, true],
    ['durable_steps', true, true],
    ['idempotent_retry', false, false],
  ])('raises the error in the handler that called it (%s, retryable %s)', async (recoveryPolicy, retryable, recorded) => {
    const runtime = new Runtime('lookup_order', [failing(retryable)]);
    const handler = vi.fn();
    expectRaised(await caught(tool(handler, { recoveryPolicy }).invoke(context(runtime), { id: 1 })));
    expect(handler).not.toHaveBeenCalled();
    expect(runtime.begins).toHaveLength(1);
    expect(runtime.reported()).toEqual([{ ...toolFailure, retryable: recorded }]);
  });

  it('times out at once in the handler that called it', async () => {
    const runtime = new Runtime('lookup_order', [timingOut()]);
    const handler = vi.fn();
    const error = await caught(tool(handler, { recoveryPolicy: 'idempotent_retry' }).invoke(context(runtime), { id: 1 }));
    expect(error).toMatchObject({ name: 'TimeoutError', message: 'The call timed out.' });
    expect(handler).not.toHaveBeenCalled();
    expect(runtime.reported()).toEqual([
      { ...toolFailure, name: 'TimeoutError', type: 'Error', message: 'The call timed out.', retryable: true },
    ]);
  });

  it('asks for approval first when it needs one', async () => {
    const runtime = new Runtime('lookup_order', [failing()]);
    const handler = vi.fn();
    const ctx = context(runtime);
    const begunWhenAsked: string[] = [];
    ctx.waitForUser = vi.fn(async () => {
      begunWhenAsked.push(...runtime.begins.map(begin => begin.name));
      return 'approve';
    }) as any;
    expectRaised(await caught(tool(handler, { confirmation: true }).invoke(ctx, { id: 1 })));
    expect(begunWhenAsked).toEqual(['confirm']);
    expect(runtime.begins.map(begin => begin.name)).toEqual(['confirm', 'lookup_order']);
    expect(handler).not.toHaveBeenCalled();
  });

  it('gives the error to the model that called it, and the run goes on', async () => {
    const converse = async (runtime: Runtime, handler: any) => {
      const seen: string[] = [];
      const model = Object.create(LM.prototype) as LM;
      const generate = async (request: any) => {
        const results = request.messages.filter((m: any) => m.toolCallId).map((m: any) => m.content);
        seen.push(...results);
        return {
          id: 'response', model: request.model, text: results.length ? 'sorry' : '',
          toolCalls: results.length ? [] : [{ id: 'call-1', name: 'lookup_order', arguments: '{"id":1}' }],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: results.length ? 'stop' : 'tool_calls',
        };
      };
      Object.assign(model, { providerName: 'openai', model: {
        generate,
        stream: async (request: any, callback: (chunk: unknown) => void) =>
          callback({ chunkType: 'completed', response: await generate(request) }),
      } });
      const agent = new Agent({ name: 'support', instructions: 'go', model, modelName: 'openai/fixture', tools: [tool(handler)] });
      const ctx = context(runtime);
      const { output } = await runWithContext({ runId: ctx.runId, executionContext: ctx }, () => agent.run('question', ctx));
      return { output, seen };
    };
    const handler = vi.fn();
    const faulted = new Runtime('lookup_order', [failing()]);
    const real = new Runtime();
    const first = await converse(faulted, handler);
    const second = await converse(real, () => { throw new ExecutionError(LIMITED); });
    expect(handler).not.toHaveBeenCalled();
    expect(first.output).toBe('sorry');
    expect(first.seen).toHaveLength(1);
    expect(first.seen[0]).toContain(LIMITED);
    expect(first).toEqual(second);
    expect(faulted.begins).toEqual(real.begins);
    expect(faulted.reported()).toEqual([{ ...toolFailure, retryable: false }]);
    expect(faulted.reported()).toEqual(real.reported());
  });
});

describe('other begins answered with a failure', () => {
  const request = (kind: ActivationKind): BeginActivationRequest => ({
    projectId: 'project-1', runId: 'run-1', parentActivationId: '', kind, stableKey: 'key', displayName: 'lookup',
    inputDigest: new Uint8Array(32), definitionDigest: new Uint8Array(32),
    recoveryPolicy: ActivationRecoveryPolicy.DurableSteps, workerSessionId: 'session-1',
    runAuthority: encoder.encode('run'), leaseAuthority: encoder.encode('lease'),
  });
  const options = {
    encodeOutput: (value: unknown) => encoder.encode(JSON.stringify(value)),
    decodeOutput: (value: Uint8Array) => JSON.parse(new TextDecoder().decode(value)),
    latencyMs: () => 1,
  };

  it.each([
    ActivationKind.Model, ActivationKind.Timer, ActivationKind.Child, ActivationKind.Function,
    ActivationKind.Approval, ActivationKind.Eval,
  ])('never run the work of an activation that is no step or tool (kind %s)', async kind => {
    const runtime = new Runtime('lookup', [failing(), failing()]);
    const execute = vi.fn();
    const client = runtime.client();
    for (const begin of [() => client.run(request(kind), execute, options), () => client.begin(request(kind))]) {
      const error = await caught(begin());
      expect(error).toBeInstanceOf(ActivationError);
      expect(error).toMatchObject({ code: ActivationErrorCode.UnknownOutcome });
      expect(error.message).toContain('neither a step nor a tool');
    }
    expect(execute).not.toHaveBeenCalled();
    expect(runtime.fails).toHaveLength(0);
  });

  it('never run the work of a caller that does not know of them', async () => {
    const runtime = new Runtime('lookup', [failing()]);
    const execute = vi.fn();
    expectRaised(await caught(runtime.client().run(request(ActivationKind.Step), execute, options)));
    expect(execute).not.toHaveBeenCalled();
  });

  it('do not let a step that already ran count as a success', async () => {
    const runtime = new Runtime('lookup', [failing()]);
    const writeActivation = vi.fn(async (write: any) => ({
      outcome: 'DECIDED', activationId: '', attempt: 1, acceptedJournalOffset: '1', status: 'ACTIVE',
      decision: {
        kind: 'INJECTED_FAULT', attempt: 1, acceptedJournalOffset: '1', fenceToken: encoder.encode('fence'),
        activationId: await activationId('project-1', 'run-1', '', ActivationKind.Step, write.begin.stableKey),
        message: LIMITED, faultRetryable: true,
      },
    }));
    Object.assign(runtime, { writeActivation });
    const execute = vi.fn(() => 'done');
    expectRaised(await caught(runtime.client(true).run(request(ActivationKind.Step), execute, options)));
    expect(writeActivation).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(runtime.completes).toHaveLength(0);
    expect(runtime.reported()).toEqual([{ ...stepFailure, retryable: false }]);
  });
});

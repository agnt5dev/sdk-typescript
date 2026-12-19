import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ActivationClient,
  ActivationDecision,
  ActivationKind,
  ActivationRecoveryPolicy,
  ActivationRunOptions,
  ActivationTransport,
  ActivationWrite,
  ActivationWriteResult,
  BeginActivationRequest,
  ChildJoinPolicy,
  NativeActivationTransport,
  OrderedActivationTransport,
  activationId,
  jobUsesActivationWrites,
  runWithActivation,
  sha256,
  stepWriteEligible,
} from '../activation.js';
import { ActivationError, ActivationErrorCode } from '../errors.js';
import { step } from '../step.js';
import { FunctionRegistry } from '../function.js';
import { Worker } from '../worker.js';
import { WorkflowRegistry, workflow } from '../workflow.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function request(overrides: Partial<BeginActivationRequest> = {}): BeginActivationRequest {
  return {
    projectId: 'project-1',
    runId: 'run-1',
    parentActivationId: '',
    kind: ActivationKind.Step,
    stableKey: 'step:load:0',
    inputDigest: new Uint8Array(32),
    definitionDigest: new Uint8Array(32),
    recoveryPolicy: ActivationRecoveryPolicy.DurableSteps,
    workerSessionId: 'session-1',
    runAuthority: encoder.encode('run-authority'),
    leaseAuthority: encoder.encode('lease-authority'),
    displayName: 'load',
    ...overrides,
  };
}

async function idOf(value: BeginActivationRequest): Promise<string> {
  return activationId(value.projectId, value.runId, value.parentActivationId, value.kind, value.stableKey);
}

function runOptions<T>(overrides: Partial<ActivationRunOptions<T>> = {}): ActivationRunOptions<T> {
  return {
    encodeOutput: output => encoder.encode(JSON.stringify(output)),
    decodeOutput: output => JSON.parse(decoder.decode(output)),
    latencyMs: () => 5,
    ...overrides,
  };
}

type Answer = (write: ActivationWrite, id: string) => Partial<ActivationWriteResult> | Promise<Partial<ActivationWriteResult>>;

/**
 * A transport whose step writes answer from a script, one answer per call,
 * then WRITTEN. The classic calls answer EXECUTE and accept every settlement.
 */
class WriteTransport implements ActivationTransport {
  writes: ActivationWrite[] = [];
  beginRequests: BeginActivationRequest[] = [];
  completeRequests: Parameters<ActivationTransport['complete']>[0][] = [];
  failRequests: Parameters<ActivationTransport['fail']>[0][] = [];
  failStatus = 'FAILED';
  available = true;
  beginDecision?: (id: string) => ActivationDecision;

  constructor(private readonly answers: Answer[] = []) {}

  async begin(value: BeginActivationRequest): Promise<ActivationDecision> {
    this.beginRequests.push(value);
    const id = await idOf(value);
    return this.beginDecision?.(id) ?? {
      kind: 'EXECUTE',
      activationId: id,
      attempt: 1,
      acceptedJournalOffset: 20n,
      fenceToken: encoder.encode('classic-fence'),
    };
  }

  async complete(value: Parameters<ActivationTransport['complete']>[0]) {
    this.completeRequests.push(value);
    return { activationId: value.activationId, attempt: value.attempt, acceptedJournalOffset: 21n };
  }

  async fail(value: Parameters<ActivationTransport['fail']>[0]) {
    this.failRequests.push(value);
    return {
      activationId: value.activationId,
      attempt: value.attempt,
      acceptedJournalOffset: 21n,
      status: this.failStatus,
    };
  }

  async write(write: ActivationWrite): Promise<ActivationWriteResult> {
    this.writes.push(write);
    const id = await idOf(write.begin);
    const scripted = await this.answers.shift()?.(write, id);
    return {
      outcome: 'WRITTEN',
      activationId: id,
      attempt: write.attempt,
      acceptedJournalOffset: 30n,
      status: write.completed ? 'COMPLETED' : write.failed ? 'FAILED' : 'ACTIVE',
      fenceToken: write.completed || write.failed ? undefined : encoder.encode('late-fence'),
      ...scripted,
    };
  }

  writesAvailable(): boolean {
    return this.available;
  }
}

function writing(transport: ActivationTransport, options: { lateBeginAfterMs?: number; signal?: AbortSignal } = {}) {
  return new ActivationClient(transport, options.signal, {
    stepWrites: true,
    lateBeginAfterMs: options.lateBeginAfterMs ?? 10_000,
  });
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('step writes', () => {
  it('records a fresh step with one write and no begin', async () => {
    const transport = new WriteTransport();
    const value = request();
    const execute = vi.fn(async () => ({ value: 42 }));
    const before = Date.now();
    const response = await writing(transport).run(value, execute, runOptions());

    expect(response.result).toEqual({ value: 42 });
    expect(response.receipt).toMatchObject({ activationId: await idOf(value), attempt: 1, acceptedJournalOffset: 30n });
    expect(execute).toHaveBeenCalledOnce();
    expect(transport.beginRequests).toHaveLength(0);
    expect(transport.completeRequests).toHaveLength(0);
    expect(transport.writes).toHaveLength(1);
    const [write] = transport.writes;
    expect(write.begin).toBe(value);
    expect(write.attempt).toBe(1);
    expect(write.startedAtMs).toBeGreaterThanOrEqual(before);
    expect(write.failed).toBeUndefined();
    expect(decoder.decode(write.completed!.output)).toBe('{"value":42}');
    expect(write.completed!.outputDigest).toEqual(await sha256(encoder.encode('{"value":42}')));
    expect(write.completed!.latencyMs).toBe(5);
  });

  it('admits the body under the step activation ID before it runs', async () => {
    const transport = new WriteTransport();
    const value = request();
    let admitted: ActivationDecision | undefined;
    await writing(transport).run(value, () => {
      expect(admitted).toMatchObject({ kind: 'EXECUTE', attempt: 1 });
      return runWithActivation(admitted!, () => 'ok');
    }, runOptions({ onAdmitted: decision => { admitted = decision; } }));
    expect(admitted!.activationId).toBe(await idOf(value));
  });

  it('returns the result when the write was already recorded (REPLAYED)', async () => {
    const transport = new WriteTransport([() => ({ outcome: 'REPLAYED', acceptedJournalOffset: 7n })]);
    const response = await writing(transport).run(request(), () => 'done', runOptions());
    expect(response.result).toBe('done');
    expect(response.receipt).toMatchObject({ replayed: true, acceptedJournalOffset: 7n });
    expect(transport.beginRequests).toHaveLength(0);
  });

  it.each(['RETRY', 'NOT_ATTEMPTED'] as const)('sends the same write again after %s', async outcome => {
    const transport = new WriteTransport([() => ({ outcome, message: 'partition not ready' })]);
    const execute = vi.fn(() => 'done');
    const response = await writing(transport).run(request(), execute, runOptions());
    expect(response.result).toBe('done');
    expect(execute).toHaveBeenCalledOnce();
    expect(transport.writes).toHaveLength(2);
    expect(transport.writes[1]).toBe(transport.writes[0]);
  });

  it('reports an unknown outcome when the runtime never decides the write', async () => {
    const transport = new WriteTransport(Array.from({ length: 30 }, () => () => ({ outcome: 'RETRY' as const })));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let outcome: unknown;
    try {
      let settled = false;
      writing(transport).run(request(), () => 'done', runOptions()).then(
        () => { settled = true; },
        error => { outcome = error; settled = true; },
      );
      // Skip the resend backoff, yielding to the event loop so the digests
      // the writes compute can finish.
      while (!settled) {
        await vi.advanceTimersByTimeAsync(1000);
        await new Promise(resolve => setImmediate(resolve));
      }
    } finally {
      vi.useRealTimers();
    }
    expect(outcome).toMatchObject({ code: ActivationErrorCode.UnknownOutcome });
    expect(transport.writes).toHaveLength(20);
    expect(transport.beginRequests).toHaveLength(0);
  });

  it('returns the recorded result for a DECIDED replay, and uses the classic calls after it', async () => {
    const transport = new WriteTransport([(write, id) => ({
      outcome: 'DECIDED',
      decision: {
        kind: 'REPLAY',
        activationId: id,
        attempt: 1,
        acceptedJournalOffset: 9n,
        replayOutput: encoder.encode('"recorded"'),
      },
    })]);
    const client = writing(transport);
    const execute = vi.fn(() => 'fresh');
    const onCompleted = vi.fn();
    const response = await client.run(request(), execute, runOptions({ onCompleted }));
    expect(response.result).toBe('recorded');
    expect(onCompleted).toHaveBeenCalledOnce();
    expect(transport.completeRequests).toHaveLength(0);

    // The invocation no longer knows what its run has recorded.
    await client.run(request({ stableKey: 'step:load:1' }), () => 'next', runOptions());
    expect(transport.writes).toHaveLength(1);
    expect(transport.beginRequests).toHaveLength(1);
    expect(transport.completeRequests).toHaveLength(1);
  });

  it('begins a DECIDED EXECUTE step and records the outcome it already produced', async () => {
    const transport = new WriteTransport([(write, id) => ({
      outcome: 'DECIDED',
      decision: { kind: 'EXECUTE', activationId: id, attempt: 2, acceptedJournalOffset: 9n },
    })]);
    transport.beginDecision = id => ({
      kind: 'EXECUTE',
      activationId: id,
      attempt: 2,
      acceptedJournalOffset: 22n,
      fenceToken: encoder.encode('fence-2'),
    });
    const execute = vi.fn(() => 'ran once');
    const response = await writing(transport).run(request(), execute, runOptions());
    expect(response.result).toBe('ran once');
    expect(execute).toHaveBeenCalledOnce();
    expect(transport.beginRequests).toHaveLength(1);
    expect(transport.completeRequests).toHaveLength(1);
    expect(transport.completeRequests[0]).toMatchObject({ attempt: 2, fenceToken: encoder.encode('fence-2') });
    expect(decoder.decode(transport.completeRequests[0].output)).toBe('"ran once"');
  });

  it('raises a DECIDED WAIT as the error a begin would', async () => {
    const transport = new WriteTransport([(write, id) => ({
      outcome: 'DECIDED',
      decision: { kind: 'WAIT', activationId: id, attempt: 1, acceptedJournalOffset: 9n },
    })]);
    await expect(writing(transport).run(request(), () => 'x', runOptions()))
      .rejects.toMatchObject({ code: ActivationErrorCode.Contended });
  });

  it('raises a REFUSED write as the error the classic call would have returned', async () => {
    const transport = new WriteTransport([() => ({
      outcome: 'REFUSED',
      errorCode: 'STALE_AUTHORITY',
      message: 'lease was released',
    })]);
    const error = await writing(transport).run(request(), () => 'x', runOptions()).catch(caught => caught);
    expect(error).toBeInstanceOf(ActivationError);
    expect(error).toMatchObject({ code: ActivationErrorCode.StaleAuthority });
    expect(error.message).toContain('lease was released');
    expect(transport.beginRequests).toHaveLength(0);
  });

  it('records the step with the classic calls, without running it again, when the runtime lacks step writes', async () => {
    const transport = new WriteTransport([() => ({ outcome: 'UNSUPPORTED', message: 'no WriteActivations' })]);
    const client = writing(transport);
    const execute = vi.fn(() => 'once');
    const response = await client.run(request(), execute, runOptions());
    expect(response.result).toBe('once');
    expect(execute).toHaveBeenCalledOnce();
    expect(transport.beginRequests).toHaveLength(1);
    expect(transport.completeRequests).toHaveLength(1);
    expect(decoder.decode(transport.completeRequests[0].output)).toBe('"once"');

    await client.run(request({ stableKey: 'step:load:1' }), () => 'next', runOptions());
    expect(transport.writes).toHaveLength(1);
    expect(transport.beginRequests).toHaveLength(2);
  });

  it('records a failed step with the classic failure call when the runtime lacks step writes', async () => {
    const transport = new WriteTransport([() => ({ outcome: 'UNSUPPORTED' })]);
    const boom = new Error('boom');
    await expect(writing(transport).run(request(), () => { throw boom; }, runOptions())).rejects.toBe(boom);
    expect(transport.beginRequests).toHaveLength(1);
    expect(transport.failRequests).toHaveLength(1);
    expect(transport.failRequests[0]).toMatchObject({ errorCode: 'STEP_FAILED', retryable: false });
  });

  it('records a failed step in one write and raises the error', async () => {
    const transport = new WriteTransport();
    const boom = new Error('boom');
    const onFailed = vi.fn();
    await expect(writing(transport).run(request(), () => { throw boom; }, runOptions({ onFailed }))).rejects.toBe(boom);
    expect(transport.writes).toHaveLength(1);
    expect(transport.writes[0].completed).toBeUndefined();
    expect(transport.writes[0].failed).toMatchObject({ errorCode: 'STEP_FAILED', retryable: false, latencyMs: 5 });
    expect(JSON.parse(decoder.decode(transport.writes[0].failed!.errorData))).toEqual({ message: 'boom', type: 'Error' });
    expect(onFailed).toHaveBeenCalledOnce();
    expect(transport.failRequests).toHaveLength(0);
  });

  it('does not record a step whose body ended for the runtime to resolve', async () => {
    const transport = new WriteTransport();
    const interruption = new ActivationError(ActivationErrorCode.StaleAuthority, 'lease lost');
    await expect(writing(transport).run(request(), () => { throw interruption; }, runOptions())).rejects.toBe(interruption);
    expect(transport.writes).toHaveLength(0);
  });

  it('writes the next attempt after a failed attempt the runtime left retry-ready', async () => {
    const transport = new WriteTransport([() => ({ status: 'RETRY_READY' })]);
    const retryDelay = vi.fn(async () => {});
    let calls = 0;
    const response = await writing(transport).run(request(), () => {
      calls += 1;
      if (calls === 1) throw new Error('flaky');
      return 'second';
    }, runOptions({ maxAttempts: 2, failureRetryable: true, retryDelay }));
    expect(response.result).toBe('second');
    expect(response.receipt).toMatchObject({ attempt: 2 });
    expect(transport.writes.map(write => [write.attempt, !!write.failed, write.failed?.retryable])).toEqual([
      [1, true, true],
      [2, false, undefined],
    ]);
    expect(retryDelay).toHaveBeenCalledWith(1);
    expect(transport.beginRequests).toHaveLength(0);
  });

  it('writes the start of a long step first, then its outcome', async () => {
    const transport = new WriteTransport();
    const response = await writing(transport, { lateBeginAfterMs: 10 }).run(request(), async () => {
      await sleep(60);
      return 'slow';
    }, runOptions());
    expect(response.result).toBe('slow');
    expect(transport.writes).toHaveLength(2);
    const [start, outcome] = transport.writes;
    expect(start.completed).toBeUndefined();
    expect(start.failed).toBeUndefined();
    expect(start.attempt).toBe(1);
    expect(outcome.completed).toBeDefined();
    expect(outcome.startedAtMs).toBe(start.startedAtMs);
  });

  it('does not write a separate start for a step shorter than the late begin', async () => {
    const transport = new WriteTransport();
    await writing(transport, { lateBeginAfterMs: 50 }).run(request(), () => 'fast', runOptions());
    await sleep(80);
    expect(transport.writes).toHaveLength(1);
    expect(transport.writes[0].completed).toBeDefined();
  });

  it('waits for the late begin answer before writing the outcome', async () => {
    let releaseStart!: () => void;
    const startAnswered = new Promise<void>(resolve => { releaseStart = resolve; });
    const transport = new WriteTransport([async () => { await startAnswered; return {}; }]);
    const running = writing(transport, { lateBeginAfterMs: 5 }).run(request(), async () => {
      await sleep(30);
      return 'done';
    }, runOptions());
    await sleep(60);
    expect(transport.writes).toHaveLength(1);
    releaseStart();
    await expect(running).resolves.toMatchObject({ result: 'done' });
    expect(transport.writes).toHaveLength(2);
  });

  it('settles a long step under its start fence when the runtime stops taking writes mid-step', async () => {
    const transport = new WriteTransport([
      () => ({}),
      () => ({ outcome: 'UNSUPPORTED' }),
    ]);
    const response = await writing(transport, { lateBeginAfterMs: 5 }).run(request(), async () => {
      await sleep(40);
      return 'long';
    }, runOptions());
    expect(response.result).toBe('long');
    // A begin would answer WAIT for a step already active under this attempt.
    expect(transport.beginRequests).toHaveLength(0);
    expect(transport.completeRequests).toHaveLength(1);
    expect(transport.completeRequests[0]).toMatchObject({ attempt: 1, fenceToken: encoder.encode('late-fence') });
  });

  it('writes the parent step start before a child run begins inside it', async () => {
    const transport = new WriteTransport();
    const client = writing(transport, { lateBeginAfterMs: 10_000 });
    const parent = request();
    const parentId = await idOf(parent);
    const child = request({
      kind: ActivationKind.Child,
      stableKey: 'child:research',
      parentActivationId: parentId,
      child: {
        childKey: 'child:research',
        childRunId: 'child-run',
        childSessionId: 'child-session',
        childDefinitionDigest: new Uint8Array(32),
        joinPolicy: ChildJoinPolicy.Required,
      },
    });
    const response = await client.run(parent, async () => {
      const nested = await client.run(child, () => 'child result', runOptions());
      return nested.result;
    }, runOptions());
    expect(response.result).toBe('child result');
    expect(transport.writes).toHaveLength(2);
    expect(transport.writes[0].completed).toBeUndefined();
    expect(transport.writes[0].begin).toBe(parent);
    expect(transport.writes[1].completed).toBeDefined();
    // The child itself uses the classic calls.
    expect(transport.beginRequests).toEqual([child]);
  });

  it('does not run a reused step identity twice in one invocation', async () => {
    const transport = new WriteTransport();
    transport.beginDecision = id => ({
      kind: 'REPLAY',
      activationId: id,
      attempt: 1,
      acceptedJournalOffset: 30n,
      replayOutput: encoder.encode('"first"'),
    });
    const client = writing(transport);
    const execute = vi.fn(() => 'first');
    await client.run(request(), execute, runOptions());
    const again = await client.run(request(), execute, runOptions());
    expect(again.result).toBe('first');
    expect(execute).toHaveBeenCalledOnce();
    expect(transport.writes).toHaveLength(1);
    expect(transport.beginRequests).toHaveLength(1);
  });

  it('refuses the same step identity while it runs', async () => {
    const transport = new WriteTransport();
    const client = writing(transport);
    let release!: () => void;
    const first = client.run(request(), () => new Promise<string>(resolve => { release = () => resolve('first'); }), runOptions());
    await sleep(0);
    await expect(client.run(request(), () => 'second', runOptions()))
      .rejects.toMatchObject({ code: ActivationErrorCode.Contended });
    release();
    await expect(first).resolves.toMatchObject({ result: 'first' });
  });

  it('does not run the body of a step in a cancelled invocation', async () => {
    const transport = new WriteTransport();
    const controller = new AbortController();
    controller.abort();
    const execute = vi.fn();
    await expect(writing(transport, { signal: controller.signal }).run(request(), execute, runOptions()))
      .rejects.toMatchObject({ code: ActivationErrorCode.Cancelled });
    expect(execute).not.toHaveBeenCalled();
    expect(transport.writes).toHaveLength(0);
  });

  describe('keeps the classic calls', () => {
    it('without the negotiated mark', async () => {
      const transport = new WriteTransport();
      await new ActivationClient(transport).run(request(), () => 'x', runOptions());
      expect(transport.writes).toHaveLength(0);
      expect(transport.beginRequests).toHaveLength(1);
      expect(transport.completeRequests).toHaveLength(1);
    });

    it('once the runtime said it does not take step writes', async () => {
      const transport = new WriteTransport();
      transport.available = false;
      await writing(transport).run(request(), () => 'x', runOptions());
      expect(transport.writes).toHaveLength(0);
      expect(transport.beginRequests).toHaveLength(1);
    });

    it('when the transport cannot write', async () => {
      const transport = new WriteTransport();
      (transport as any).write = undefined;
      await writing(transport).run(request(), () => 'x', runOptions());
      expect(transport.beginRequests).toHaveLength(1);
    });

    it.each([
      ['a model call', { kind: ActivationKind.Model }],
      ['a tool', { kind: ActivationKind.Tool }],
      ['a function', { kind: ActivationKind.Function }],
      ['a timer', { kind: ActivationKind.Timer }],
      ['a step with an unknown outcome policy', { recoveryPolicy: ActivationRecoveryPolicy.UnknownOutcome }],
      ['a step that compensates', { recoveryPolicy: ActivationRecoveryPolicy.Compensate }],
    ] as const)('for %s', async (_name, overrides) => {
      const transport = new WriteTransport();
      await writing(transport).run(request(overrides), () => 'x', runOptions());
      expect(transport.writes).toHaveLength(0);
      expect(transport.beginRequests).toHaveLength(1);
    });
  });

  it('accepts only ordinary steps whose rerun is safe', () => {
    expect(stepWriteEligible(request())).toBe(true);
    expect(stepWriteEligible(request({ recoveryPolicy: ActivationRecoveryPolicy.IdempotentRetry }))).toBe(true);
    expect(stepWriteEligible(request({ recoveryPolicy: ActivationRecoveryPolicy.Fail }))).toBe(false);
    expect(stepWriteEligible(request({ kind: ActivationKind.Child }))).toBe(false);
  });
});

describe('step write negotiation', () => {
  const negotiated = {
    durable_activation_v1: 'true',
    activation_writes_v1: 'true',
    activations_recorded: 'none',
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('needs the session capability, durable activations and the run mark', () => {
    expect(jobUsesActivationWrites(negotiated)).toBe(true);
    expect(jobUsesActivationWrites(undefined)).toBe(false);
    for (const key of Object.keys(negotiated)) {
      const { [key as keyof typeof negotiated]: _dropped, ...rest } = negotiated;
      expect(jobUsesActivationWrites(rest)).toBe(false);
    }
    // A retried or resumed run is assigned without the mark.
    expect(jobUsesActivationWrites({ ...negotiated, activations_recorded: 'some' })).toBe(false);
  });

  it('stops with the kill switch', () => {
    vi.stubEnv('AGNT5_ACTIVATION_WRITES', ' Classic ');
    expect(jobUsesActivationWrites(negotiated)).toBe(false);
  });
});

describe('native step write transport', () => {
  function native(overrides: Record<string, unknown> = {}) {
    return {
      beginActivation: vi.fn(),
      completeActivation: vi.fn(),
      failActivation: vi.fn(),
      ...overrides,
    };
  }

  it('has no write method on a native worker without one', () => {
    const transport = new NativeActivationTransport(native());
    expect(transport.write).toBeUndefined();
    expect(transport.writesAvailable()).toBe(false);
  });

  it('maps the native result and its decision', async () => {
    const worker = native({
      writeActivation: vi.fn(async () => ({
        outcome: 'DECIDED',
        activationId: 'actv1_x',
        attempt: 1,
        acceptedJournalOffset: '0',
        status: 'UNSPECIFIED',
        fenceToken: null,
        decision: {
          kind: 'REPLAY',
          activationId: 'actv1_x',
          attempt: 1,
          acceptedJournalOffset: '44',
          fenceToken: null,
          replayOutput: Buffer.from('"r"'),
          message: null,
        },
        errorCode: null,
        message: null,
      })),
      activationWritesUnsupported: vi.fn(() => false),
    });
    const transport = new NativeActivationTransport(worker);
    expect(transport.writesAvailable()).toBe(true);
    const write: ActivationWrite = { begin: request(), attempt: 1, startedAtMs: 1 };
    const result = await transport.write!(write);
    expect(worker.writeActivation).toHaveBeenCalledWith(write);
    expect(result).toMatchObject({
      outcome: 'DECIDED',
      acceptedJournalOffset: 0n,
      decision: { kind: 'REPLAY', acceptedJournalOffset: 44n },
    });
    expect(result.errorCode).toBeUndefined();
    expect(decoder.decode(result.decision!.replayOutput!)).toBe('"r"');
  });

  it('reports writes unavailable once the native queue says unsupported', () => {
    const transport = new NativeActivationTransport(native({
      writeActivation: vi.fn(),
      activationWritesUnsupported: vi.fn(() => true),
    }));
    expect(transport.writesAvailable()).toBe(false);
  });

  it('turns a native error into an activation error', async () => {
    const transport = new NativeActivationTransport(native({
      writeActivation: vi.fn(async () => {
        throw new Error('AGNT5_ACTIVATION_ERROR:{"code":"UNKNOWN_OUTCOME","message":"did not settle","activationId":"","attempt":1}');
      }),
    }));
    await expect(transport.write!({ begin: request(), attempt: 1, startedAtMs: 1 }))
      .rejects.toThrow(/UNKNOWN_OUTCOME.*did not settle/);
  });

  it('writes the run lifecycle events before a step write', async () => {
    const order: string[] = [];
    const inner = new WriteTransport();
    const originalWrite = inner.write.bind(inner);
    inner.write = async write => { order.push('write'); return originalWrite(write); };
    const transport = new OrderedActivationTransport(inner, async () => { order.push('flush'); });
    await transport.write!({ begin: request(), attempt: 1, startedAtMs: 1 });
    expect(order).toEqual(['flush', 'write']);
    expect(transport.writesAvailable()).toBe(true);
    expect(new OrderedActivationTransport(new NativeActivationTransport(native()), async () => {}).write).toBeUndefined();
  });
});

describe('worker step writes', () => {
  const encoderBytes = (value: string) => encoder.encode(value);

  function metadata(extra: Record<string, string> = {}): Record<string, string> {
    return {
      run_id: 'run-1',
      project_id: 'project-1',
      worker_session_id: 'session-1',
      lease_id: 'lease-1',
      run_authority: 'run-authority-1',
      lease_authority: 'lease-authority-1',
      durable_activation_v1: 'true',
      activation_artifact_sha256: btoa(String.fromCharCode(...new Uint8Array(32).fill(97))),
      activation_definition_version: 'v1',
      activation_definition_config: '["object",[]]',
      ...extra,
    };
  }

  function nativeWorker() {
    return {
      queueEvent: vi.fn(),
      emitCheckpoint: vi.fn(),
      emitCheckpointBatch: vi.fn(),
      beginActivation: vi.fn(async (value: any) => ({
        kind: 'EXECUTE',
        activationId: await idOf(value),
        attempt: 1,
        acceptedJournalOffset: 11n,
        fenceToken: encoderBytes('fence-1'),
      })),
      completeActivation: vi.fn(async (value: any) => ({
        activationId: value.activationId,
        attempt: value.attempt,
        acceptedJournalOffset: 12n,
        replayed: false,
      })),
      failActivation: vi.fn(),
      writeActivation: vi.fn(async (write: any) => ({
        outcome: 'WRITTEN',
        activationId: await idOf(write.begin),
        attempt: write.attempt,
        acceptedJournalOffset: '13',
        status: 'COMPLETED',
        fenceToken: null,
        decision: null,
        errorCode: null,
        message: null,
      })),
      activationWritesUnsupported: vi.fn(() => false),
    };
  }

  async function dispatch(worker: Worker, dispatchMetadata: Record<string, string>) {
    const response = await (worker as any).processMessage({
      invocationId: 'inv-1',
      componentName: 'written-workflow',
      componentType: 'workflow',
      inputJson: '{}',
      metadata: dispatchMetadata,
    });
    return JSON.parse(response) as Record<string, any>;
  }

  beforeEach(() => {
    FunctionRegistry.clear();
    WorkflowRegistry.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes each step of a run assigned with nothing recorded', async () => {
    const prepare = step('prepare', async (_ctx, topic: string) => topic.trim());
    workflow('written-workflow', async ctx => {
      const query = await ctx.step(prepare, { input: ' research ' });
      return ctx.step('search', async () => `results for ${query}`);
    });
    const native = nativeWorker();
    const worker = new Worker('step-writes', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    const response = await dispatch(worker, metadata({ activation_writes_v1: 'true', activations_recorded: 'none' }));
    expect(response.eventType).toBe('run.completed');
    expect(JSON.parse(response.outputJson)).toBe('results for research');
    expect(native.writeActivation).toHaveBeenCalledTimes(2);
    expect(native.writeActivation.mock.calls.map(call => call[0].begin.stableKey)).toEqual([
      'step:prepare:0',
      'step:search:1',
    ]);
    expect(native.beginActivation).not.toHaveBeenCalled();
    expect(native.completeActivation).not.toHaveBeenCalled();
  });

  it('uses the classic calls for a run assigned without the mark', async () => {
    workflow('written-workflow', async ctx => ctx.step('search', async () => 'results'));
    const native = nativeWorker();
    const worker = new Worker('step-writes', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    const response = await dispatch(worker, metadata({ activation_writes_v1: 'true' }));
    expect(response.eventType).toBe('run.completed');
    expect(native.writeActivation).not.toHaveBeenCalled();
    expect(native.beginActivation).toHaveBeenCalledOnce();
    expect(native.completeActivation).toHaveBeenCalledOnce();
  });
});

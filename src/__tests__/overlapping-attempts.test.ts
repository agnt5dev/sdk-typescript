import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activationId } from '../activation.js';
import { EventEmitter } from '../event-emitter.js';
import { functionStarted, outputDelta, workflowFailed } from '../events.js';
import { fn, FunctionRegistry } from '../function.js';
import { Worker } from '../worker.js';
import { workflow, WorkflowRegistry } from '../workflow.js';

// When a lease expires while its attempt is still running, the runtime hands
// the run out again, and the same worker can get it. Two attempts of one run
// then share the process, and whatever happens to the first must not decide
// the second.

interface Settled { id: string; response: any }

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function staleAuthority() {
  const detail = { code: 'STALE_AUTHORITY', message: 'worker lifecycle mutation rejected: authority_stale', activationId: 'act-1', attempt: 1 };
  return new Error(`activation begin failed: AGNT5_ACTIVATION_ERROR:${JSON.stringify(detail)}`);
}

describe('two attempts of one run on the same worker', () => {
  let settled: Settled[];
  let sent: Array<{ eventType: string; leaseId: string }>;
  let staleLeases: Set<string>;
  let worker: Worker;

  beforeEach(() => {
    FunctionRegistry.clear();
    WorkflowRegistry.clear();
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation(() => {});
    }
    settled = [];
    sent = [];
    staleLeases = new Set();
    worker = new Worker('overlap', { containProcessErrors: false });
    (worker as any).nativeWorker = {
      resolveResponse: (id: string, json: string) => settled.push({ id, response: JSON.parse(json) }),
      queueEvent: (_run: string, eventType: string, _data: string, _index: number, _seq: number, metadata: Record<string, string>) =>
        sent.push({ eventType, leaseId: metadata.lease_id }),
      emitCheckpoint: vi.fn(async (_run: string, eventType: string, _data: string, _seq: number, metadata: Record<string, string>) => {
        sent.push({ eventType, leaseId: metadata.lease_id });
        if (staleLeases.has(metadata.lease_id)) throw new Error('worker lifecycle mutation rejected: authority_stale');
      }),
      persistWorkflowState: vi.fn(async () => {}),
      beginActivation: vi.fn(async (request: any) => {
        if (staleLeases.has(Buffer.from(request.leaseAuthority).toString())) throw staleAuthority();
        const id = await activationId(request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey);
        return { kind: 'EXECUTE', activationId: id, attempt: 1, acceptedJournalOffset: 1, fenceToken: [1] };
      }),
      completeActivation: vi.fn(async (request: any) => ({ ...request, acceptedJournalOffset: 2 })),
      failActivation: vi.fn(async (request: any) => ({ ...request, status: 'FAILED', acceptedJournalOffset: 2 })),
    };
  });
  afterEach(() => { vi.restoreAllMocks(); });

  function dispatch(attempt: number, leaseId = `lease-${attempt}`, componentType = 'workflow') {
    (worker as any).handleMessage({
      invocationId: 'run', dispatchId: `run#${attempt}`, componentName: 'wf', componentType, inputJson: '{}',
      metadata: {
        run_id: 'run', project_id: 'project', dispatch_mode: 'pull', worker_id: 'worker', worker_session_id: 'session',
        lease_id: leaseId, lease_attempt: String(attempt), attempt: String(attempt),
        durable_activation_v1: 'true', pull_completion_lifecycle_v1: 'true',
        activation_artifact_sha256: Buffer.alloc(32, 1).toString('base64'), activation_definition_version: 'v1',
      },
    });
  }

  const outcome = (attempt: number) => settled.filter(entry => entry.id === `run#${attempt}`).map(entry => entry.response.eventType);

  it('answers a refused first attempt under its own dispatch, not the second one', async () => {
    const [firstMayGoOn, secondMayEnd] = [deferred(), deferred()];
    const entered = [deferred(), deferred()];
    workflow('wf', async ctx => {
      entered[ctx.attempt].resolve();
      await (ctx.attempt === 0 ? firstMayGoOn : secondMayEnd).promise;
      return ctx.step('work', async () => ctx.attempt);
    });

    dispatch(0);
    await entered[0].promise;
    staleLeases.add('lease-0');
    dispatch(1);
    await entered[1].promise;
    firstMayGoOn.resolve();
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(settled[0].id).toBe('run#0');
    expect(outcome(1)).toEqual([]);

    secondMayEnd.resolve();
    await vi.waitFor(() => expect(outcome(1)).toEqual(['run.completed']));
    expect(outcome(0)).toEqual(['run.cancelled']);
  });

  it('stops the first attempt when the run is handed out again, and only that one', async () => {
    const signals: AbortSignal[] = [];
    const entered = [deferred(), deferred()];
    workflow('wf', async ctx => {
      signals[ctx.attempt] = ctx.signal;
      entered[ctx.attempt].resolve();
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }));
    });

    dispatch(0);
    await entered[0].promise;
    dispatch(1);
    await entered[1].promise;
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    // The first attempt's end must leave the second one cancellable.
    (worker as any).inflight.get('run')?.abort();
    await vi.waitFor(() => expect(outcome(1)).toEqual(['run.cancelled']));
    expect(signals[1].aborted).toBe(true);
    expect((worker as any).inflight.size).toBe(0);
  });

  it('leaves another dispatch under the same lease running', async () => {
    const signals: AbortSignal[] = [];
    const mayEnd = deferred();
    workflow('wf', async ctx => { signals.push(ctx.signal); await mayEnd.promise; });

    dispatch(0, 'lease');
    dispatch(1, 'lease');
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(signals.map(signal => signal.aborted)).toEqual([false, false]);
    mayEnd.resolve();
    await vi.waitFor(() => expect(settled).toHaveLength(2));
  });

  // sdk-core keeps one event queue per run. An event queued under a lost lease
  // goes out with the next attempt's events, and the runtime refuses them all.
  it('sends no more events for an attempt that was replaced', async () => {
    const entered = [deferred(), deferred()];
    const secondMayEnd = deferred();
    workflow('wf', async ctx => {
      entered[ctx.attempt].resolve();
      if (ctx.attempt === 1) return secondMayEnd.promise;
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }));
    });

    dispatch(0);
    await entered[0].promise;
    const before = sent.length;
    dispatch(1);
    await entered[1].promise;
    await vi.waitFor(() => expect(outcome(0)).toEqual(['run.cancelled']));
    secondMayEnd.resolve();
    await vi.waitFor(() => expect(outcome(1)).toEqual(['run.completed']));
    expect(sent.slice(before).filter(event => event.leaseId === 'lease-0')).toEqual([]);
    expect(sent.some(event => event.leaseId === 'lease-1' && event.eventType === 'workflow.completed')).toBe(true);
  });

  it.each(['workflow', 'function'])('sends no failure for a %s attempt the runtime refused', async componentType => {
    const entered = deferred();
    const mayGoOn = deferred();
    const handler = async (ctx: any) => {
      entered.resolve();
      await mayGoOn.promise;
      return ctx.step('work', async () => 1);
    };
    if (componentType === 'workflow') workflow('wf', handler);
    else fn('wf').run(handler);

    dispatch(0, 'lease-0', componentType);
    await entered.promise;
    staleLeases.add('lease-0');
    mayGoOn.resolve();
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(outcome(0)).toEqual(['run.cancelled']);
    expect(sent.map(event => event.eventType)).not.toContain(`${componentType}.failed`);
  });

  it('still reports the failure of an attempt that owns its run', async () => {
    workflow('wf', async () => { throw new TypeError('boom'); });
    dispatch(0);
    await vi.waitFor(() => expect(outcome(0)).toEqual(['run.failed']));
    expect(sent.map(event => event.eventType)).toContain('workflow.failed');
  });
});

describe('an emitter discarded while a write is in flight', () => {
  it.each([
    ['a stream event', () => outputDelta('cid', 'run', 'text', 0)],
    ['a checkpoint', () => workflowFailed('cid', 'run', { errorCode: 'E', errorMessage: 'late' })],
  ])('sends %s neither then nor later', async (_name, later) => {
    const writing = deferred();
    const written = deferred();
    const native = {
      queueEvent: vi.fn(),
      emitCheckpoint: vi.fn(async () => {}),
      emitCheckpointBatch: vi.fn(async () => { writing.resolve(); await written.promise; }),
    };
    const emitter = new EventEmitter('run', { lease_id: 'lease-0' });
    emitter.setWorker(native);
    await emitter.emit(functionStarted('cid', 'run', {}));
    const pending = emitter.emit(later());
    await writing.promise;
    emitter.discard();
    written.resolve();
    await pending;
    await emitter.flush();

    expect(native.queueEvent).not.toHaveBeenCalled();
    expect(native.emitCheckpoint).not.toHaveBeenCalled();
    expect(native.emitCheckpointBatch).toHaveBeenCalledTimes(1);
  });
});

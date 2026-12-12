import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activationId } from '../activation.js';
import { Worker } from '../worker.js';
import { workflow, WorkflowRegistry } from '../workflow.js';
import { FunctionRegistry } from '../function.js';

// When a run is cancelled, or another attempt takes over its lease, the
// runtime refuses this attempt's next durable call with STALE_AUTHORITY. The
// run's status is settled elsewhere, so the worker must not log run.failed,
// and must not hand sdk-core a failure to send as CompleteJob: the lease fence
// refuses it, and sdk-core retries it. A run.cancelled answer makes sdk-core
// release the run without a CompleteJob.

const pullMetadata = {
  run_id: 'lost', project_id: 'project', dispatch_mode: 'pull', worker_session_id: 'session',
  lease_id: 'lease', durable_activation_v1: 'true',
  activation_artifact_sha256: Buffer.alloc(32, 1).toString('base64'), activation_definition_version: 'v1',
};

function refusal(code: string) {
  const detail = { code, message: 'stale activation authority for act-1: request attempt=1, current attempt=1', activationId: 'act-1', attempt: 1 };
  return new Error(`activation begin failed: AGNT5_ACTIVATION_ERROR:${JSON.stringify(detail)}`);
}

function nativeWorker(refuseWith?: string) {
  return {
    queueEvent: vi.fn(), emitCheckpoint: vi.fn(async () => {}), persistWorkflowState: vi.fn(async () => {}),
    beginActivation: vi.fn(async (request: any) => {
      if (refuseWith) throw refusal(refuseWith);
      const id = await activationId(request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey);
      return { kind: 'EXECUTE', activationId: id, attempt: 1, acceptedJournalOffset: 1, fenceToken: [1] };
    }),
    completeActivation: vi.fn(async (request: any) => ({ ...request, acceptedJournalOffset: 2 })),
    failActivation: vi.fn(async (request: any) => ({ ...request, status: 'FAILED', acceptedJournalOffset: 2 })),
  };
}

let lines: string[];

function runLines(prefix: string) {
  return lines.filter(line => line.includes(`${prefix} |`));
}

function dispatch(worker: Worker, metadata: Record<string, string>) {
  return (worker as any).processMessage({
    invocationId: 'lost', componentName: 'lost-workflow', componentType: 'workflow', inputJson: '{}', metadata,
  }) as Promise<string>;
}

describe('an attempt that no longer owns its run', () => {
  beforeEach(() => {
    FunctionRegistry.clear();
    WorkflowRegistry.clear();
    lines = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('logs a refused pull attempt as superseded and sends no completion', async () => {
    workflow('lost-workflow', async ctx => ctx.step('work', async () => 1));
    const worker = new Worker('lost', { containProcessErrors: false });
    (worker as any).nativeWorker = nativeWorker('STALE_AUTHORITY');

    const result = JSON.parse(await dispatch(worker, pullMetadata));

    // sdk-core answers run.cancelled with no CompleteJob, so nothing is sent
    // against the lease fence and nothing is retried.
    expect(result.eventType).toBe('run.cancelled');
    expect(result.error).toBeUndefined();
    expect(runLines('run.failed')).toEqual([]);
    expect(lines.some(line => line.includes('Execution failed'))).toBe(false);
    const superseded = runLines('run.superseded');
    expect(superseded).toHaveLength(1);
    expect(superseded[0]).toContain('run_id=lost');
    expect(superseded[0]).toContain('reason=stale_authority');
    expect(superseded[0]).toContain('STALE_AUTHORITY');
  });

  it('logs a pull attempt whose activation the runtime cancelled as cancelled', async () => {
    workflow('lost-workflow', async ctx => ctx.step('work', async () => 1));
    const worker = new Worker('lost', { containProcessErrors: false });
    (worker as any).nativeWorker = nativeWorker('CANCELLED');

    const result = JSON.parse(await dispatch(worker, pullMetadata));

    expect(result.eventType).toBe('run.cancelled');
    expect(runLines('run.failed')).toEqual([]);
    const cancelled = runLines('run.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toContain('reason=activation_cancelled');
  });

  it('sees a refusal the handler wrapped in its own error', async () => {
    workflow('lost-workflow', async ctx => {
      try {
        await Promise.all([ctx.step('a', async () => 1), ctx.step('b', async () => 2)]);
      } catch (error) {
        throw new Error('fan-out failed', { cause: new AggregateError([error], 'steps failed') });
      }
    });
    const worker = new Worker('lost', { containProcessErrors: false });
    (worker as any).nativeWorker = nativeWorker('STALE_AUTHORITY');

    const result = JSON.parse(await dispatch(worker, pullMetadata));

    expect(result.eventType).toBe('run.cancelled');
    expect(runLines('run.failed')).toEqual([]);
    expect(runLines('run.superseded')).toHaveLength(1);
  });

  it('logs a cancelled run as cancelled, and a repeated cancel changes nothing', async () => {
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    workflow('lost-workflow', async ctx => {
      entered();
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }));
    });
    const worker = new Worker('lost', { containProcessErrors: false });
    (worker as any).nativeWorker = nativeWorker();
    // What the cancel hook registered in run() does for a run id.
    const cancel = (runId: string) => (worker as any).inflight.get(runId)?.abort();

    const pending = dispatch(worker, pullMetadata);
    await started;
    cancel('lost');
    cancel('lost');
    const result = JSON.parse(await pending);
    cancel('lost');

    expect(result.eventType).toBe('run.cancelled');
    expect(runLines('run.failed')).toEqual([]);
    const cancelled = runLines('run.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toContain('reason=cancel_signal');
  });

  it('still fails a pull run on an ordinary error', async () => {
    workflow('lost-workflow', async () => { throw new TypeError('boom'); });
    const worker = new Worker('lost', { containProcessErrors: false });
    (worker as any).nativeWorker = nativeWorker();

    const result = JSON.parse(await dispatch(worker, pullMetadata));

    expect(result.eventType).toBe('run.failed');
    expect(runLines('run.failed')).toHaveLength(1);
  });
});

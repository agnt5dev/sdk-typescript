import { beforeEach, describe, expect, it } from 'vitest';
import { FunctionRegistry, fn } from '../function.js';
import { Worker } from '../worker.js';

/**
 * What sdk-core relies on when it commits `run.started` itself.
 *
 * With that turned on, the native worker commits the run's start before it
 * hands the job to JavaScript, then drops the `run.started` the SDK sends, so
 * the worker adds no second one. That holds only while the SDK sends its start to the native
 * worker before user code, and while component events name the run by the first
 * 8 characters of its id, the correlation id sdk-core gives the start.
 */
const RUN_ID = '01a05cd2-7c90-7412-a9ee-81e2d128c54c';

type Sent = { type: string; correlationId?: string; parent?: string };

function nativeWorker(order: Sent[]) {
  const record = (type: string, metadata: Record<string, string>) => {
    // Log lines are streamed, not journaled.
    if (type.startsWith('log')) return;
    order.push({ type, correlationId: metadata.cid, parent: metadata.pcid });
  };
  return {
    markExecutionStarted: () => {},
    queueEvent: (_run: string, type: string, _data: string, _index: number, _seq: number, metadata: Record<string, string>) => {
      record(type, metadata);
    },
    emitCheckpoint: async (_run: string, type: string, _data: string, _seq: number, metadata: Record<string, string>) => {
      record(type, metadata);
    },
    emitCheckpointBatch: async (events: Array<{ eventType: string; metadata: Record<string, string> }>) => {
      for (const event of events) record(event.eventType, event.metadata);
    },
  };
}

async function run(metadata: Record<string, string>): Promise<Sent[]> {
  const order: Sent[] = [];
  fn('component').run(async () => {
    order.push({ type: 'user code' });
    return { ok: true };
  });
  const worker = new Worker('test', { serviceVersion: '0.1.0' });
  (worker as any).nativeWorker = nativeWorker(order);
  await (worker as any).processMessage({
    invocationId: RUN_ID,
    componentName: 'component',
    componentType: 'function',
    inputJson: '{}',
    metadata: { run_id: RUN_ID, dispatch_mode: 'pull', lease_id: 'lease-1', ...metadata },
  });
  return order;
}

describe('run.started order', () => {
  beforeEach(() => FunctionRegistry.clear());

  it('hands a deferred start to the native worker before user code', async () => {
    const order = await run({ pull_completion_lifecycle_v1: 'true' });

    expect(order.slice(0, 3).map(({ type }) => type)).toEqual([
      'run.started',
      'function.started',
      'user code',
    ]);
    expect(order.filter(({ type }) => type === 'run.started')).toHaveLength(1);
    expect(order[0].correlationId).toBe(RUN_ID.slice(0, 8));
    expect(order[1].parent).toBe(RUN_ID.slice(0, 8));
  });

  it('sends one start for a run whose lifecycle is not deferred', async () => {
    const order = await run({});

    const starts = order.filter(({ type }) => type === 'run.started');
    expect(starts).toHaveLength(1);
    expect(starts[0].correlationId).toBe(RUN_ID.slice(0, 8));
    expect(order.find(({ type }) => type === 'function.started')?.parent).toBe(RUN_ID.slice(0, 8));
  });
});

/** `ctx.now()`: the run's time, recorded so a retry or a replay reads it again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#native-loader', () => {
  const native = {
    StateManager: class {
      private state = new Map<string, Buffer>();
      async get(key: string) { return this.state.get(key) ?? null; }
      async set(key: string, value: Buffer) { this.state.set(key, value); }
    },
    Span: { create: () => ({ setAttribute() {}, addEvent() {}, recordError() {} }) },
  };
  return {
    loadNativeBindings: () => native,
    tryLoadNativeBindings: () => null,
    getLoadedNativeBindings: () => null,
  };
});

import { ActivationClient, activationId } from '../activation.js';
import type { ActivationTransport, ActivationWrite, BeginActivationRequest } from '../activation.js';
import { runWithContext } from '../async-context.js';
import { ContextImpl } from '../context.js';
import { _setEntityStorage, entity } from '../entity.js';
import { fn } from '../function.js';
import { PlatformContext } from '../platform-context.js';
import { RunClock } from '../run-clock.js';
import { step } from '../step.js';
import { Tool } from '../tool.js';
import type { Context } from '../types.js';
import { Worker } from '../worker.js';
import { serve } from '../workerless.js';
import { WorkerlessContext } from '../workerless-context.js';
import { executeChildWorkflow } from '../workflow-utils.js';
import { workflow, WorkflowRegistry } from '../workflow.js';

const SECOND = 1000;
const HOUR = 3600 * SECOND;
// Past Number.MAX_SAFE_INTEGER, with nanoseconds that must be cut off.
const RUN_TIME_NS = '1800000000123456789';
const RUN_TIME = 1_800_000_000_123;

const idOf = (request: BeginActivationRequest) => activationId(
  request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey,
);

/** A runtime whose recorded results outlive the contexts that wrote them. */
class Journal implements ActivationTransport {
  keys: string[] = [];
  written: string[] = [];
  committed = new Map<string, Uint8Array>();
  error?: Error;

  async begin(request: BeginActivationRequest) {
    if (this.error) throw this.error;
    this.keys.push(request.stableKey);
    const id = await idOf(request);
    const replayOutput = this.committed.get(id);
    return {
      kind: replayOutput ? 'REPLAY' as const : 'EXECUTE' as const,
      activationId: id,
      attempt: 1,
      acceptedJournalOffset: 1n,
      fenceToken: new TextEncoder().encode('fence'),
      replayOutput,
    };
  }

  async complete(request: Parameters<ActivationTransport['complete']>[0]) {
    this.committed.set(request.activationId, request.output);
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 2n };
  }

  async fail(request: Parameters<ActivationTransport['fail']>[0]) {
    return {
      activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 2n,
      status: request.retryable ? 'RETRY_READY' : 'FAILED',
    };
  }

  async write(write: ActivationWrite) {
    const id = await idOf(write.begin);
    this.written.push(write.begin.stableKey);
    this.committed.set(id, write.completed!.output);
    return {
      outcome: 'WRITTEN' as const, activationId: id, attempt: write.attempt,
      acceptedJournalOffset: 1n, status: 'COMPLETED',
    };
  }

  writesAvailable() { return true; }

  outputs() {
    return [...this.committed.values()].map(value => new TextDecoder().decode(value));
  }
}

const authority = {
  durable_activation_v1: 'true', project_id: 'project-1', component_name: 'workflow',
  worker_session_id: 'session-1', run_authority: 'run-1', lease_authority: 'lease-1',
  activation_definition_version: 'v1', activation_artifact_sha256: '00'.repeat(32),
};

function runContext(journal: Journal, runTimeNs?: string, options: { stepWrites?: boolean; signal?: AbortSignal } = {}) {
  return new ContextImpl('inv-1', 'run-1', 0, 'workflow', {
    storage: 'memory',
    signal: options.signal,
    activationClient: new ActivationClient(journal, options.signal, { stepWrites: options.stepWrites }),
    metadata: { ...authority, ...(runTimeNs === undefined ? {} : { run_time_ns: runTimeNs }) },
  });
}

let wall: number;
let steady: number;
const advance = (ms: number) => { wall += ms; steady += ms; };

beforeEach(() => {
  wall = 1_700_000_000_000;
  steady = 5000.25;
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  vi.spyOn(performance, 'now').mockImplementation(() => steady);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  WorkflowRegistry.clear();
});

describe('ctx.now() on a run the runtime records', () => {
  it('reads to the millisecond and records by position, as text', async () => {
    const journal = new Journal();
    const ctx = runContext(journal, RUN_TIME_NS);
    const first = await ctx.now();
    advance(1500);
    const second = await ctx.now();

    expect(first).toBeInstanceOf(Date);
    expect(first.getTime()).toBe(RUN_TIME);
    expect(second.getTime()).toBe(RUN_TIME + 1500);
    expect(journal.keys).toEqual(['now:clock:0', 'now:clock:1']);
    expect(journal.outputs()).toEqual(['"1800000000123000000"', '"1800000001623000000"']);
  });

  it('reads the recorded times again on a retry', async () => {
    const journal = new Journal();
    const ctx = runContext(journal, RUN_TIME_NS);
    const first = [await ctx.now(), await ctx.now()];
    advance(HOUR);
    const retry = runContext(journal, '1800003600123456789');
    expect([await retry.now(), await retry.now()]).toEqual(first);
    expect((await retry.now()).getTime()).toBe(RUN_TIME + HOUR);
  });

  it('holds the next read at a replayed value later than the clock', async () => {
    const journal = new Journal();
    const recorded = await runContext(journal, RUN_TIME_NS).now();
    const resumed = runContext(journal, '1700000000000000000');
    expect(await resumed.now()).toEqual(recorded);
    expect(await resumed.now()).toEqual(recorded);
  });

  it('never goes back when the machine clock is set back', async () => {
    const ctx = runContext(new Journal());
    const first = await ctx.now();
    wall -= HOUR;
    expect(await ctx.now()).toEqual(first);
  });

  it('ignores a wrong machine clock when the runtime sends the time', async () => {
    const ctx = runContext(new Journal(), RUN_TIME_NS);
    wall -= HOUR;
    expect((await ctx.now()).getTime()).toBe(RUN_TIME);
  });

  it.each([undefined, '', 'soon', '-5', '1.5', ' 1800000000000000000', '0x10', '1_8', '9'.repeat(30)])(
    "uses the machine's clock when run_time_ns is %j", async value => {
      const ctx = runContext(new Journal(), value);
      advance(2 * SECOND);
      expect((await ctx.now()).getTime()).toBe(wall);
    });

  it('does not renumber the other steps', async () => {
    const journal = new Journal();
    const ctx = runContext(journal);
    await ctx.now();
    await ctx.step('work', async () => 1);
    const plain = new Journal();
    await runContext(plain).step('work', async () => 1);
    expect(journal.keys.slice(1)).toEqual(plain.keys);
  });

  it('counts reads inside a step under that step', async () => {
    const journal = new Journal();
    let fail = true;
    const inner = step('inner', async (ctx: Context) => {
      const value = await ctx.now();
      if (fail) throw new Error('stop here');
      return value.getTime();
    });
    const run = async () => {
      const ctx = runContext(journal, RUN_TIME_NS);
      const outer = await ctx.now();
      advance(SECOND);
      const inside = await ctx.step(inner, { key: 'inner' });
      const plain = await ctx.step('plain', async () => (await ctx.now()).getTime());
      return [outer.getTime(), inside, plain, (await ctx.now()).getTime()];
    };
    await expect(run()).rejects.toThrow('stop here');
    fail = false;
    advance(HOUR);
    const values = await run();
    // The step runs again on the retry and reads what its first attempt read.
    expect(values[1]).toBe(RUN_TIME + SECOND);
    // Replayed steps skip their bodies, which must not shift the last read.
    expect(await run()).toEqual(values);
  });

  it('reads the first time again when a step is retried in place', async () => {
    const seen: number[] = [];
    const flaky = step('flaky', async ctx => {
      seen.push((await ctx.now()).getTime());
      advance(SECOND);
      if (seen.length === 1) throw new Error('again');
    }, { retries: { maxAttempts: 2, initialIntervalMs: 1 } });
    await runContext(new Journal(), RUN_TIME_NS).step(flaky);
    expect(seen).toEqual([RUN_TIME, RUN_TIME]);
  });

  it('works in a tool, under the tool call', async () => {
    const journal = new Journal();
    const clock = new Tool('clock', 'Read the time.', async (ctx: Context) => (await ctx.now()).getTime());
    const run = async () => clock.invoke(runContext(journal, RUN_TIME_NS), {});
    const first = await run();
    advance(HOUR);
    expect(first).toBe(RUN_TIME);
    expect(await run()).toBe(first);
    expect(journal.keys).toContain('now:clock:0');
  });

  it('records a read with one write when the run takes step writes', async () => {
    const journal = new Journal();
    const ctx = runContext(journal, RUN_TIME_NS, { stepWrites: true });
    const first = [await ctx.now(), await ctx.now()];
    expect(journal.written).toEqual(['now:clock:0', 'now:clock:1']);
    expect(journal.keys).toEqual([]);
    advance(HOUR);
    const retry = runContext(journal, RUN_TIME_NS);
    expect([await retry.now(), await retry.now()]).toEqual(first);
  });

  it('throws when the time cannot be recorded or the run is cancelled', async () => {
    const journal = new Journal();
    journal.error = new Error('lease lost');
    await expect(runContext(journal).now()).rejects.toThrow('lease lost');

    const noClient = new ContextImpl('i', 'r', 0, 'w', { storage: 'memory', metadata: authority });
    await expect(noClient.now()).rejects.toThrow('no activation client');

    const controller = new AbortController();
    controller.abort();
    await expect(runContext(new Journal(), RUN_TIME_NS, { signal: controller.signal }).now())
      .rejects.toThrow(/abort/i);
  });
});

/** The keys the versions before look for, and the notes about steps. */
const withoutReadNotes = (steps: object) => Object.keys(steps).filter(key => !key.startsWith('__agnt5__/read@'));

describe('ctx.now() on the other contexts', () => {
  it("is the machine's time and unrecorded without a worker", async () => {
    const ctx = new ContextImpl('i', 'r', 0, 'w', { storage: 'memory' });
    expect((await ctx.now()).getTime()).toBe(wall);
    advance(SECOND);
    expect((await ctx.now()).getTime()).toBe(wall);
    expect(ctx.checkpointSnapshot()).toEqual({});
  });

  it('gives an entity method the time of each call, not of the first', async () => {
    process.env.AGNT5_STORAGE = 'memory';
    _setEntityStorage(null);
    const Clock = entity('Clock');
    Clock.method('read', async ctx => (await ctx.now()).getTime());
    const read = () => Clock.call('k').invoke<number>('read');
    expect(await read()).toBe(wall);
    advance(SECOND);
    expect(await read()).toBe(wall);

    // Called in a run, the read is the run's.
    const journal = new Journal();
    const ctx = runContext(journal, RUN_TIME_NS);
    expect(await runWithContext({ runId: 'run-1', executionContext: ctx }, read)).toBe(RUN_TIME);
    expect(journal.keys).toEqual(['now:clock:0']);
  });

  it('records an entity method\'s read in the serverless run that called it', async () => {
    process.env.AGNT5_STORAGE = 'memory';
    _setEntityStorage(null);
    const Clock = entity('ServerlessClock');
    Clock.method('read', async ctx => (await ctx.now()).getTime());
    workflow('serverless-entity-clock', async ctx => [
      await Clock.call('k').invoke<number>('read'),
      await ctx.step('inside', () => Clock.call('k').invoke<number>('read')),
      (await ctx.now()).getTime(),
    ]);
    const invoke = async (checkpoint?: unknown) => {
      const response = await serve({ allowUnsigned: true }).fetch(new Request('http://localhost/agnt5/invoke', {
        method: 'POST',
        body: JSON.stringify({
          protocol_version: 'workerless.v1', run_id: 'r', component_type: 'workflow',
          component_name: 'serverless-entity-clock', input: {}, metadata: { run_time_ns: RUN_TIME_NS }, checkpoint,
        }),
      }));
      return await response.json() as { output: number[]; checkpoint: { steps: Record<string, unknown> } };
    };
    const first = await invoke();
    expect(first.output).toEqual([RUN_TIME, RUN_TIME, RUN_TIME]);
    expect(withoutReadNotes(first.checkpoint.steps)).toEqual(['now:clock:0', 'inside/now:clock:0', '__agnt5__/step@inside', 'inside', 'now:clock:1']);
    advance(HOUR);
    expect((await invoke(first.checkpoint)).output).toEqual(first.output);
  });

  it.each(['activations', 'checkpoints'])('does not shift later reads when an entity skips its finished step (%s)', async kind => {
    process.env.AGNT5_STORAGE = 'memory';
    _setEntityStorage(null);
    const Clock = entity('SteppedClock');
    let failures = 1;
    Clock.method('read', ctx => ctx.step('once', async () => {
      const read = (await ctx.now()).getTime();
      advance(SECOND);
      if (failures-- > 0) throw new Error('again');
      return read;
    }));
    const journal = new Journal();
    let checkpoints: Record<string, unknown> = {};
    const run = async () => {
      const ctx = kind === 'activations' ? runContext(journal, RUN_TIME_NS)
        : new WorkerlessContext('i', 'r', 0, 'w', { metadata: { run_time_ns: RUN_TIME_NS }, checkpoints });
      const call = () => runWithContext({ runId: 'run-1', executionContext: ctx }, () => Clock.call('k').invoke<number>('read'));
      try {
        return [await call(), (await ctx.now()).getTime()];
      } finally {
        if (ctx instanceof WorkerlessContext) checkpoints = ctx.checkpointSnapshot();
      }
    };
    await expect(run()).rejects.toThrow('again');
    advance(HOUR);
    // The step that failed runs again and reads its first time.
    const values = await run();
    expect(values[0]).toBe(RUN_TIME);
    expect(values[1]).toBeGreaterThan(RUN_TIME);
    advance(HOUR);
    expect(await run()).toEqual(values);
  });

  it('keeps each read apart in PlatformContext', async () => {
    const ctx = new PlatformContext('i', 'r', 0, 's');
    const first = await ctx.now();
    advance(SECOND);
    const inside = await ctx.step('read', async () => (await ctx.now()).getTime());
    advance(SECOND);
    expect(first.getTime()).toBe(wall - 2 * SECOND);
    expect(inside).toBe(wall - SECOND);
    expect((await ctx.now()).getTime()).toBe(wall);
  });

  it('resumes a serverless invocation with the recorded times', async () => {
    const metadata = { run_time_ns: RUN_TIME_NS };
    const run = async (ctx: WorkerlessContext) => {
      const first = await ctx.now();
      advance(SECOND);
      const inside = await ctx.step('read', async () => (await ctx.now()).getTime());
      advance(SECOND);
      return [first.getTime(), inside, (await ctx.now()).getTime()];
    };
    const ctx = new WorkerlessContext('i', 'r', 0, 'w', { metadata });
    const values = await run(ctx);
    expect(values).toEqual([RUN_TIME, RUN_TIME + SECOND, RUN_TIME + 2 * SECOND]);
    advance(HOUR);
    const resumed = new WorkerlessContext('i', 'r', 0, 'w', { metadata, checkpoints: ctx.checkpointSnapshot() });
    expect(await run(resumed)).toEqual(values);
  });

  it('gives a child workflow the time of the serverless function that called it', async () => {
    const child = workflow('clock-child', async ctx => [
      (await ctx.now()).getTime(),
      await ctx.step('inside', async () => (await ctx.now()).getTime()),
    ]);
    fn('clock-parent').run(async ctx => [
      ...await ctx.step('first', () => executeChildWorkflow<unknown, number[]>(ctx, child, {})),
      ...await executeChildWorkflow<unknown, number[]>(ctx, child, {}),
      (await ctx.now()).getTime(),
    ]);
    const invoke = async (checkpoint?: unknown) => {
      const response = await serve({ allowUnsigned: true }).fetch(new Request('http://localhost/agnt5/invoke', {
        method: 'POST',
        body: JSON.stringify({
          protocol_version: 'workerless.v1', run_id: 'r', component_type: 'function',
          component_name: 'clock-parent', input: {}, metadata: { run_time_ns: RUN_TIME_NS }, checkpoint,
        }),
      }));
      return await response.json() as { output: number[]; checkpoint: { steps: Record<string, unknown> } };
    };
    const first = await invoke();
    expect(first.output).toEqual(Array(5).fill(RUN_TIME));
    expect(withoutReadNotes(first.checkpoint.steps)).toEqual([
      'first/child:0/now:clock:0', 'first/child:0/step:inside/now:clock:0', '__agnt5__/step@first', 'first',
      'child:0/now:clock:0', 'child:0/step:inside/now:clock:0', 'now:clock:0',
    ]);
    advance(HOUR);
    expect((await invoke(first.checkpoint)).output).toEqual(first.output);
  });

  it.each([['order', false], ['order:42', false], ['a/b', true], ['50%', true]] as const)(
    'finds the time that an earlier version read in step %s of a child workflow, nested %s', async (name, nested) => {
      const child = workflow('clock-child-old', ctx => {
        const stamp = () => ctx.step(name, async () => (await ctx.now()).getTime());
        return nested ? ctx.step('x:y', stamp) : stamp();
      });
      fn('clock-parent-old').run(ctx => executeChildWorkflow<unknown, number>(ctx, child, {}));
      const read = `child:0/${nested ? 'step:x:y/' : ''}step:${name}/now:clock:0`;
      const response = await serve({ allowUnsigned: true }).fetch(new Request('http://localhost/agnt5/invoke', {
        method: 'POST',
        body: JSON.stringify({
          protocol_version: 'workerless.v1', run_id: 'r', component_type: 'function', component_name: 'clock-parent-old',
          input: {}, metadata: { run_time_ns: RUN_TIME_NS }, checkpoint: { steps: { [read]: '1700000000000000000' } },
        }),
      }));
      expect((await response.json() as { output: number }).output).toBe(1_700_000_000_000);
    });

  it("does not shift later reads when a child workflow skips its finished step", async () => {
    const saved = new Map<string, unknown>();
    const child = workflow('clock-child-saved', async ctx => {
      // What SQLite storage does: a finished step outlives the invocation.
      const storage = (ctx as any).storage;
      storage.hasCheckpoint = async (key: string) => saved.has(key);
      storage.getCheckpoint = async (key: string) => saved.get(key);
      storage.setCheckpoint = async (key: string, value: unknown) => { saved.set(key, value); };
      return ctx.step('inside', async () => (await ctx.now()).getTime());
    });
    fn('clock-parent-saved').run(async ctx => {
      const inside = await executeChildWorkflow<unknown, number>(ctx, child, {});
      advance(SECOND);
      return [inside, (await ctx.now()).getTime()];
    });
    const invoke = async (checkpoint?: unknown) => {
      const response = await serve({ allowUnsigned: true }).fetch(new Request('http://localhost/agnt5/invoke', {
        method: 'POST',
        body: JSON.stringify({
          protocol_version: 'workerless.v1', run_id: 'r', component_type: 'function',
          component_name: 'clock-parent-saved', input: {}, metadata: { run_time_ns: RUN_TIME_NS }, checkpoint,
        }),
      }));
      return await response.json() as { output: number[]; checkpoint: unknown };
    };
    const first = await invoke();
    expect(first.output).toEqual([RUN_TIME, RUN_TIME + SECOND]);
    advance(HOUR);
    expect((await invoke(first.checkpoint)).output).toEqual(first.output);
  });

  it('counts serverless time from when the request arrived', async () => {
    workflow('serverless-clock', async ctx => (await ctx.now()).getTime());
    const request = new Request('http://localhost/agnt5/invoke', { method: 'POST', body: '{}' });
    vi.spyOn(request, 'text').mockImplementation(async () => {
      advance(3 * SECOND);
      return JSON.stringify({
        protocol_version: 'workerless.v1', run_id: 'r', component_type: 'workflow',
        component_name: 'serverless-clock', input: {}, metadata: { run_time_ns: RUN_TIME_NS },
      });
    });
    const response = await serve({ allowUnsigned: true }).fetch(request);
    expect(((await response.json()) as any).output).toBe(RUN_TIME + 3 * SECOND);
  });

  it('records through the worker on a runtime without durable activations', async () => {
    const emitCheckpoint = vi.fn(async (..._args: any[]) => {});
    const worker = new Worker('clock-test');
    (worker as any).nativeWorker = { emitCheckpoint, queueEvent: vi.fn() };
    workflow('worker-clock', async ctx => {
      const inside = await ctx.step('read', async () => (await ctx.now()).getTime());
      advance(SECOND);
      return [inside, (await ctx.now()).getTime()];
    });
    const response = JSON.parse(await (worker as any).processMessage({
      invocationId: 'i', componentName: 'worker-clock', componentType: 'workflow',
      inputJson: '{}', metadata: { run_id: 'r', run_time_ns: RUN_TIME_NS },
    }));
    expect(JSON.stringify(response)).toContain(String(RUN_TIME + SECOND));
    const steps = emitCheckpoint.mock.calls
      .filter(call => call[1] === 'workflow.step.completed')
      .map(call => JSON.parse(call[2]).step_key);
    expect(steps).toEqual(['step:read:0/now:clock:0', 'step:read:0', 'now:clock:0']);
  });
});

it('keeps the millisecond of a time past Number.MAX_SAFE_INTEGER nanoseconds', () => {
  expect(new RunClock({ run_time_ns: '1800000000999999999' }).read()).toBe(1_800_000_000_999_000_000n);
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fn, FunctionRegistry } from '../function.js';
import { step } from '../step.js';
import { Worker } from '../worker.js';
import { WorkflowRegistry, workflow } from '../workflow.js';
import type { Context } from '../types.js';

// A worker that can't record steps refuses them, and says what to change.

const CAUSE = 'durable steps are turned off for this worker; remove AGNT5_DURABLE_ACTIVATION_MODE=disabled';

async function dispatch(componentType: 'workflow' | 'function', metadata: Record<string, string>) {
  const worker = new Worker('refusal-test');
  (worker as any).nativeWorker = {
    queueEvent: vi.fn(), emitCheckpoint: vi.fn(), emitCheckpointBatch: vi.fn(),
  };
  const response = await (worker as any).processMessage({
    invocationId: 'inv-1', componentName: 'refused', componentType, inputJson: '{}',
    metadata: { run_id: 'run-1', ...metadata },
  });
  return JSON.parse(response) as Record<string, any>;
}

describe('a worker whose own settings keep it from recording steps', () => {
  const ran: string[] = [];
  const declared = step('declared', async () => { ran.push('declared'); return 'done'; });

  beforeEach(() => {
    ran.length = 0;
    FunctionRegistry.clear();
    WorkflowRegistry.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each<[string, (ctx: Context) => Promise<unknown>]>([
    ['a step', ctx => ctx.step('charge', async () => { ran.push('charge'); })],
    ['a declared step', ctx => ctx.step(declared)],
    ['a named pause', ctx => ctx.sleep(1, 'wait')],
    ['an unnamed pause', ctx => ctx.sleep(1)],
    ['the time', ctx => ctx.now()],
  ])('refuses %s', async (_what, call) => {
    workflow('refused', async ctx => { await call(ctx); ran.push('after'); });
    const response = await dispatch('workflow', { durable_activation_unavailable: CAUSE });
    expect(response.eventType).toBe('run.failed');
    expect(response.error).toContain('DURABILITY_UNAVAILABLE');
    expect(response.error).toContain('a restart would run them again');
    expect(response.error).toContain(CAUSE);
    expect(ran).toEqual([]);
  });

  it('refuses to record the time in a function', async () => {
    fn('refused').run(async ctx => (await ctx.now()).getTime());
    const response = await dispatch('function', { durable_activation_unavailable: CAUSE });
    expect(response.eventType).toBe('run.failed');
    expect(response.error).toContain(CAUSE);
  });

  it('runs steps where the runtime offers no durable steps', async () => {
    workflow('refused', async ctx => {
      await ctx.step('charge', async () => { ran.push('charge'); });
      await ctx.sleep(1, 'wait');
      await ctx.now();
      return 'done';
    });
    const response = await dispatch('workflow', {});
    expect(response.eventType).toBe('run.completed');
    expect(ran).toEqual(['charge']);
  });
});

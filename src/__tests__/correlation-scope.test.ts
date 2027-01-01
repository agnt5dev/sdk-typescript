import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activationId } from '../activation.js';
import { agentStarted } from '../events.js';
import { fn, FunctionRegistry } from '../function.js';
import type { Context } from '../types.js';
import { Worker } from '../worker.js';
import { workflow, WorkflowRegistry } from '../workflow.js';

const storages = vi.hoisted(() => ({ created: 0 }));

vi.mock('node:async_hooks', async importOriginal => {
  const actual = await importOriginal<typeof import('node:async_hooks')>();
  return {
    ...actual,
    AsyncLocalStorage: class<T> extends actual.AsyncLocalStorage<T> {
      constructor(...args: ConstructorParameters<typeof actual.AsyncLocalStorage<T>>) {
        super(...args);
        storages.created += 1;
      }
    },
  };
});

/** A worker on a fake runtime, and the parent each of `mark`'s events was recorded under. */
function testWorker() {
  const parents: Record<string, string> = {};
  const record = (eventType: string, eventData: string) => {
    if (eventType !== 'agent.started') return;
    const data = JSON.parse(eventData);
    parents[data.name] = data.parent_correlation_id;
  };
  const worker = new Worker('correlation-scope', { serviceVersion: 'v1' });
  (worker as any).nativeWorker = {
    queueEvent: vi.fn(),
    emitCheckpoint: async (_runId: string, type: string, data: string) => record(type, data),
    emitCheckpointBatch: async (events: any[]) => events.forEach(event => record(event.eventType, event.eventData)),
    beginActivation: async (request: any) => ({
      kind: 'EXECUTE',
      activationId: await activationId(
        request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey,
      ),
      attempt: 1,
      acceptedJournalOffset: 1n,
      fenceToken: new TextEncoder().encode('fence'),
    }),
    completeActivation: async (request: any) => ({
      activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 2n, replayed: false,
    }),
    failActivation: async (request: any) => { throw new Error(request.errorMessage); },
  };
  const run = async (name: string, runId: string = name) => {
    const response = JSON.parse(await (worker as any).processMessage({
      invocationId: runId,
      componentName: name,
      componentType: 'workflow',
      inputJson: '{}',
      metadata: {
        run_id: runId,
        project_id: 'project-1',
        worker_session_id: 'session-1',
        lease_id: `lease-${runId}`,
        run_authority: 'run-authority',
        lease_authority: 'lease-authority',
        durable_activation_v1: 'true',
        activation_artifact_sha256: Buffer.alloc(32, 97).toString('base64'),
        activation_definition_version: 'v1',
        activation_definition_config: '["object",[]]',
      },
    }));
    expect(response).toMatchObject({ eventType: 'run.completed' });
  };
  return { parents, run };
}

/** Emit an event that names no parent, as an agent's events do. */
function mark(ctx: Context, name: string): Promise<void> {
  return ctx.emit(agentStarted(name, name, { agentModel: 'test', toolNames: [], maxIterations: 1 }) as any);
}

const stepId = (ctx: Context) => ctx.activation!.activationId;
const workflowId = (ctx: Context) => (ctx as any).getWorkflowCorrelationId() as string;

/** Resolves once `count` callers wait on it, so their steps really overlap. */
function meeting(count: number): () => Promise<void> {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return () => {
    if (--count === 0) open();
    return opened;
  };
}

describe('the parent of events that name none', () => {
  beforeEach(() => {
    FunctionRegistry.clear();
    WorkflowRegistry.clear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('makes no async storage for a run', async () => {
    const { parents, run } = testWorker();
    let step = '';
    workflow('steps', async ctx => {
      await ctx.step('one', async () => { step = stepId(ctx); await mark(ctx, 'in-step'); });
      await ctx.step('two', async () => 2);
    });
    await run('steps', 'run-0');
    expect(parents['in-step']).toBe(step);
    // The count is only worth checking while the SDK's storages go through it.
    expect(storages.created).toBeGreaterThan(0);

    const before = storages.created;
    for (let i = 1; i <= 5; i++) await run('steps', `run-${i}`);

    expect(storages.created).toBe(before);
  });

  it('is the own step or workflow of a run started inside another run', async () => {
    const { parents, run } = testWorker();
    const ids: Record<string, string> = {};
    workflow('inner', async ctx => {
      ids.innerWorkflow = workflowId(ctx);
      await mark(ctx, 'inner-workflow');
      await ctx.step('inner-step', async () => {
        ids.innerStep = stepId(ctx);
        await mark(ctx, 'inner-step');
      });
      await mark(ctx, 'inner-workflow-after');
    });
    workflow('outer', async ctx => {
      await ctx.step('outer-step', async () => {
        ids.outerStep = stepId(ctx);
        await run('inner');
        await mark(ctx, 'outer-step-after');
      });
      ids.outerWorkflow = workflowId(ctx);
      await mark(ctx, 'outer-workflow-after');
    });

    await run('outer');

    expect(new Set(Object.values(ids)).size).toBe(4);
    expect(parents).toEqual({
      'inner-workflow': ids.innerWorkflow,
      'inner-step': ids.innerStep,
      'inner-workflow-after': ids.innerWorkflow,
      'outer-step-after': ids.outerStep,
      'outer-workflow-after': ids.outerWorkflow,
    });
  });

  it("is the outer run's step when it emits from inside the inner run", async () => {
    const { parents, run } = testWorker();
    const ids: Record<string, string> = {};
    let outer!: Context;
    const nested = fn<void, void>('outer-function').run(async ctx => {
      ids.outerFunction = (ctx as any).getCurrentCorrelationId();
      await mark(ctx, 'outer-in-own-function');
      await mark(inner, 'inner-in-outer-function');
    });
    let inner!: Context;
    workflow('inner', async ctx => {
      inner = ctx;
      await mark(outer, 'outer-in-inner-workflow');
      await ctx.step('inner-step', async () => {
        ids.innerStep = stepId(ctx);
        await mark(outer, 'outer-in-inner-step');
        // The outer run opens a scope of its own in here, then leaves it.
        await nested(outer);
        await mark(outer, 'outer-after-own-function');
        await mark(ctx, 'inner-after-outer-function');
      });
    });
    workflow('outer', async ctx => {
      outer = ctx;
      await ctx.step('outer-step', async () => {
        ids.outerStep = stepId(ctx);
        await run('inner');
      });
    });

    await run('outer');

    expect(new Set(Object.values(ids)).size).toBe(3);
    expect(parents).toMatchObject({
      'outer-in-inner-workflow': ids.outerStep,
      'outer-in-inner-step': ids.outerStep,
      'outer-in-own-function': ids.outerFunction,
      'inner-in-outer-function': ids.innerStep,
      'outer-after-own-function': ids.outerStep,
      'inner-after-outer-function': ids.innerStep,
    });
  });

  it("is the outer run's workflow when it emits from an inner run's step and has none open", async () => {
    const { parents, run } = testWorker();
    const ids: Record<string, string> = {};
    let outer!: Context;
    workflow('inner', async ctx => {
      await ctx.step('inner-step', async () => { await mark(outer, 'outer-event'); });
    });
    workflow('outer', async ctx => {
      outer = ctx;
      ids.outerWorkflow = workflowId(ctx);
      await run('inner');
    });

    await run('outer');

    expect(parents['outer-event']).toBe(ids.outerWorkflow);
  });

  it('is found through three runs, each inside the one before', async () => {
    const { parents, run } = testWorker();
    const contexts: Context[] = [];
    const steps: string[] = [];
    const level = (depth: number) => workflow(`level-${depth}`, async ctx => {
      contexts[depth] = ctx;
      await ctx.step('step', async () => {
        steps[depth] = stepId(ctx);
        if (depth < 2) await run(`level-${depth + 1}`);
        else for (const [i, context] of contexts.entries()) await mark(context, `event-${i}`);
      });
    });
    [0, 1, 2].forEach(level);

    await run('level-0');

    expect(new Set(steps).size).toBe(3);
    expect(parents).toEqual({ 'event-0': steps[0], 'event-1': steps[1], 'event-2': steps[2] });
  });

  it('is the own step for steps that run together, in one run and across runs', async () => {
    const { parents, run } = testWorker();
    const ids: Record<string, string> = {};
    const outers: Record<string, Context> = {};
    const innerMeet = meeting(8);
    const outerMeet = meeting(4);
    // Two outer runs with two steps each; each step starts a run with two steps.
    const both = ['a', 'b'];
    for (const o of both) {
      workflow(`outer-${o}`, async ctx => {
        outers[o] = ctx;
        await Promise.all(both.map(s => ctx.step(`step-${s}`, async () => {
          const key = `${o}${s}`;
          ids[key] = stepId(ctx);
          await outerMeet();
          await mark(ctx, `${key}-before`);
          await run(`inner-${key}`);
          await mark(ctx, `${key}-after`);
        })));
      });
      for (const s of both) {
        workflow(`inner-${o}${s}`, async ctx => {
          await Promise.all(both.map(i => ctx.step(`step-${i}`, async () => {
            const key = `${o}${s}${i}`;
            ids[key] = stepId(ctx);
            await innerMeet();
            await mark(ctx, `${key}-inner`);
            await mark(outers[o], `${key}-outer`);
          })));
        });
      }
    }

    await Promise.all(both.map(o => run(`outer-${o}`)));

    const expected: Record<string, string> = {};
    for (const o of both) for (const s of both) {
      expected[`${o}${s}-before`] = ids[`${o}${s}`];
      expected[`${o}${s}-after`] = ids[`${o}${s}`];
      for (const i of both) {
        expected[`${o}${s}${i}-inner`] = ids[`${o}${s}${i}`];
        expected[`${o}${s}${i}-outer`] = ids[`${o}${s}`];
      }
    }
    expect(new Set(Object.values(ids)).size).toBe(12);
    expect(parents).toEqual(expected);
  });
});

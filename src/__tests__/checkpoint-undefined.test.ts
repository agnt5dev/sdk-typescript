import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextImpl } from '../context.js';
import { ActivationClient, activationId } from '../activation.js';
import { step } from '../step.js';
import { tool, ToolRegistry } from '../tool.js';
import { serve } from '../workerless.js';
import { Worker } from '../worker.js';
import { workflow, WorkflowRegistry } from '../workflow.js';

// A step or tool that returns nothing has still completed. Every surface must
// record that once, hand back undefined on replay without running the body
// again, and close the activation it ran under.

const decoder = new TextDecoder();
// The one encoding of "completed with no value", shared with functions and
// child workflows.
const NO_VALUE = '{"version":1,"kind":"undefined"}';

/** An activation journal: the first begin executes, later begins replay. */
class Journal {
  committed = new Map<string, Uint8Array>();
  completes: any[] = [];
  fails: any[] = [];
  async begin(request: any): Promise<any> {
    const id = await activationId(request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey);
    const output = this.committed.get(id);
    return {
      kind: output ? 'REPLAY' : 'EXECUTE', activationId: id, attempt: 1,
      fenceToken: new Uint8Array([1]), acceptedJournalOffset: 1n, replayOutput: output,
    };
  }
  async complete(request: any) {
    this.completes.push(request);
    this.committed.set(request.activationId, request.output);
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 2n };
  }
  async fail(request: any) {
    this.fails.push(request);
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 2n, status: 'FAILED' };
  }
}

function durableContext(journal: Journal) {
  return new ContextImpl('inv-1', 'run-1', 0, 'agent', {
    activationClient: new ActivationClient(journal),
    metadata: {
      durable_activation_v1: 'true', project_id: 'project-1', component_name: 'agent',
      worker_session_id: 'worker-session-1', run_authority: 'run-authority-1', lease_authority: 'lease-authority-1',
      activation_definition_version: 'v1', activation_artifact_sha256: '00'.repeat(32), activation_definition_config: '["object",[]]',
    },
  });
}

describe('a step or tool that returns undefined', () => {
  beforeEach(() => {
    WorkflowRegistry.clear();
    ToolRegistry.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is checkpointed once in a workerless workflow and replays as undefined', async () => {
    let sends = 0;
    workflow('notify', async (ctx) => {
      const sent = await ctx.step('send', async () => { sends += 1; });
      const answer = await ctx.waitForUser('Anything else?', { inputType: 'text' });
      return { sentIsUndefined: sent === undefined, answer };
    });
    const handler = serve({ allowUnsigned: true });
    const call = (checkpoint?: unknown, metadata?: Record<string, string>) => handler.fetch(new Request('http://localhost:8787/agnt5/invoke', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 'workerless.v1', run_id: 'run-1', component_type: 'workflow',
        component_name: 'notify', input: {}, checkpoint, metadata,
      }),
    }));

    const first = await (await call()).json() as any;
    expect(first.status).toBe('suspended');
    expect(first.checkpoint?.steps).toHaveProperty('send');

    const resumed = await (await call(first.checkpoint, { pause_index: '0', user_response: 'no' })).json() as any;
    expect(resumed).toMatchObject({ status: 'completed', output: { sentIsUndefined: true, answer: 'no' } });
    expect(sends).toBe(1);
  });

  it('is checkpointed once by a standalone context and replays as undefined', async () => {
    let sends = 0;
    const first = new ContextImpl('inv-1', 'run-1', 0, 'notify', { storage: 'memory' });
    await expect(first.step('send', async () => { sends += 1; })).resolves.toBeUndefined();

    const resumed = new ContextImpl('inv-1', 'run-1', 0, 'notify', {
      storage: 'memory', checkpoints: first.checkpointSnapshot(),
    });
    await expect(resumed.step('send', async () => { sends += 1; })).resolves.toBeUndefined();
    expect(sends).toBe(1);
  });

  it('completes a durable step activation and replays it as undefined', async () => {
    const journal = new Journal();
    let sends = 0;
    await expect(durableContext(journal).step('send', async () => { sends += 1; })).resolves.toBeUndefined();
    expect(journal.fails).toHaveLength(0);
    expect(journal.completes).toHaveLength(1);
    expect(decoder.decode(journal.completes[0].output)).toBe(NO_VALUE);

    await expect(durableContext(journal).step('send', async () => { sends += 1; })).resolves.toBeUndefined();
    expect(sends).toBe(1);
  });

  it('completes a declared step activation and replays it as undefined', async () => {
    const journal = new Journal();
    let sends = 0;
    const send = step('send', async () => { sends += 1; });
    await expect(durableContext(journal).step(send)).resolves.toBeUndefined();
    expect(journal.fails).toHaveLength(0);
    expect(journal.completes).toHaveLength(1);
    expect(decoder.decode(journal.completes[0].output)).toBe(NO_VALUE);

    await expect(durableContext(journal).step(send)).resolves.toBeUndefined();
    expect(sends).toBe(1);
  });

  it('completes a durable tool activation and replays it as undefined', async () => {
    const journal = new Journal();
    let sends = 0;
    tool('send_email', { description: 'Send an email', recoveryPolicy: 'idempotent_retry' },
      async () => { sends += 1; });
    const sendEmail = ToolRegistry.get('send_email')!;

    await expect(sendEmail.invoke(durableContext(journal), {}, 'call-1')).resolves.toBeUndefined();
    expect(journal.fails).toHaveLength(0);
    expect(journal.completes).toHaveLength(1);
    expect(decoder.decode(journal.completes[0].output)).toBe(NO_VALUE);

    await expect(sendEmail.invoke(durableContext(journal), {}, 'call-1')).resolves.toBeUndefined();
    expect(sends).toBe(1);
  });

  it('keeps a value shaped like the no-value marker as that value', async () => {
    const journal = new Journal();
    const lookalike = { version: 1, kind: 'undefined' };
    await expect(durableContext(journal).step('echo', async () => lookalike)).resolves.toEqual(lookalike);
    await expect(durableContext(journal).step('echo', async () => 'other')).resolves.toEqual(lookalike);
  });

  it('replays a value recorded before the no-value marker existed', async () => {
    const journal = new Journal();
    const ctx = durableContext(journal);
    const id = await activationId('project-1', 'run-1', '', 1, 'step:legacy:0');
    journal.committed.set(id, new TextEncoder().encode('{"charged":true}'));
    await expect(ctx.step('legacy', async () => ({ charged: false }))).resolves.toEqual({ charged: true });
  });

  it('fails the activation cleanly when a step result cannot be encoded', async () => {
    const journal = new Journal();
    await expect(durableContext(journal).step('bad', async () => 10n)).rejects.toThrow();
    expect(journal.completes).toHaveLength(0);
    expect(journal.fails).toHaveLength(1);
    expect(journal.fails[0].retryable).toBe(false);
  });

  it('fails the activation cleanly when a tool result cannot be encoded', async () => {
    const journal = new Journal();
    tool('make_fn', { description: 'Returns a function', recoveryPolicy: 'idempotent_retry' },
      async () => (() => 1) as unknown as string);
    await expect(ToolRegistry.get('make_fn')!.invoke(durableContext(journal), {}, 'call-1')).rejects.toThrow();
    expect(journal.completes).toHaveLength(0);
    expect(journal.fails).toHaveLength(1);
    expect(journal.fails[0].errorCode).toBe('TOOL_FAILED');
    expect(journal.fails[0].retryable).toBe(false);
  });
});

describe('a managed-worker step that returns undefined', () => {
  beforeEach(() => {
    WorkflowRegistry.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function workerWith(native: Record<string, unknown>) {
    const worker = new Worker('checkpoint-undefined', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = { queueEvent: vi.fn(), emitCheckpoint: vi.fn(), emitCheckpointBatch: vi.fn(), ...native };
    return worker;
  }

  async function dispatch(worker: Worker, metadata: Record<string, string>) {
    const response = await (worker as any).processMessage({
      invocationId: 'inv-1', componentName: 'notify', componentType: 'workflow', inputJson: '{}',
      metadata: { run_id: 'run-1', ...metadata },
    });
    return JSON.parse(response) as Record<string, any>;
  }

  it('completes the step activation and replays it without running again', async () => {
    let sends = 0;
    workflow('notify', async ctx => {
      const sent = await ctx.step('send', async () => { sends += 1; });
      return { sentIsUndefined: sent === undefined };
    });
    const journal = new Journal();
    const native = {
      beginActivation: vi.fn((request: any) => journal.begin(request)),
      completeActivation: vi.fn((request: any) => journal.complete(request)),
      failActivation: vi.fn((request: any) => journal.fail(request)),
    };
    const metadata = {
      project_id: 'project-1', worker_session_id: 'session-1', lease_id: 'lease-1',
      run_authority: 'run-authority-1', lease_authority: 'lease-authority-1', durable_activation_v1: 'true',
      activation_artifact_sha256: btoa(String.fromCharCode(...new Uint8Array(32).fill(97))),
      activation_definition_version: 'v1', activation_definition_config: '["object",[]]',
    };

    const first = await dispatch(workerWith(native), metadata);
    expect(first.eventType).toBe('run.completed');
    expect(journal.fails).toHaveLength(0);
    expect(journal.completes).toHaveLength(1);
    expect(decoder.decode(journal.completes[0].output)).toBe(NO_VALUE);

    const replayed = await dispatch(workerWith(native), metadata);
    expect(replayed.eventType).toBe('run.completed');
    expect(JSON.parse(replayed.outputJson)).toEqual({ sentIsUndefined: true });
    expect(sends).toBe(1);
  });

  it('carries the step across a pause and does not run it again on resume', async () => {
    let sends = 0;
    workflow('notify', async ctx => {
      const sent = await ctx.step('send', async () => { sends += 1; });
      await ctx.waitForSignal('approved');
      return { sentIsUndefined: sent === undefined };
    });
    const emitted: any[] = [];
    const worker = workerWith({ queueEvent: vi.fn((event: any) => emitted.push(event)) });
    const paused = await dispatch(worker, { dispatch_mode: 'pull' });
    const completedSteps = paused.metadata?.completed_steps;
    expect(completedSteps).toBeDefined();

    const resumed = await dispatch(workerWith({}), {
      dispatch_mode: 'pull', completed_steps: completedSteps,
      signal_name: 'approved', signal_payload: 'true', waiting_step: 'approved',
    });
    expect(resumed.eventType).toBe('run.completed');
    expect(JSON.parse(resumed.outputJson)).toEqual({ sentIsUndefined: true });
    expect(sends).toBe(1);
  });
});

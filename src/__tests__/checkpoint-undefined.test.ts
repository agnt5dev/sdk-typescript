import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextImpl, SQLiteStorage } from '../context.js';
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
// The step and tool encoding of "completed with no value". It is not the
// function envelope: earlier releases stored step results unwrapped, so a
// stored result may itself look like that envelope.
const NO_VALUE = '{"$agnt5":"undefined"}';
// Values an earlier release could have recorded for a step or tool as they
// were, shaped like the function envelope.
const LEGACY_LOOKALIKES = [
  { version: 1, kind: 'undefined' },
  { version: 1, kind: 'value', value: 7 },
];
// Values shaped like the step markers themselves.
const MARKER_LOOKALIKES = [
  { $agnt5: 'undefined' },
  { $agnt5: 'value', value: 7 },
];
const encoder = new TextEncoder();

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

  function workerlessCall(handler: ReturnType<typeof serve>, checkpoint?: unknown, metadata?: Record<string, string>) {
    return handler.fetch(new Request('http://localhost:8787/agnt5/invoke', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 'workerless.v1', run_id: 'run-1', component_type: 'workflow',
        component_name: 'echo', input: {}, checkpoint, metadata,
      }),
    }));
  }

  it.each(LEGACY_LOOKALIKES)('replays a workerless checkpoint from an earlier release shaped like the function envelope as that object (%j)', async legacy => {
    workflow('echo', async ctx => ({ echoed: await ctx.step('echo', async () => 'ran again') }));
    const response = await (await workerlessCall(serve({ allowUnsigned: true }), { steps: { echo: legacy } })).json() as any;
    expect(response).toMatchObject({ status: 'completed', output: { echoed: legacy } });
  });

  it.each([...MARKER_LOOKALIKES, ...LEGACY_LOOKALIKES])('carries a value shaped like a marker through a workerless checkpoint (%j)', async lookalike => {
    let runs = 0;
    workflow('echo', async ctx => {
      const echoed = await ctx.step('echo', async () => { runs += 1; return lookalike; });
      await ctx.waitForUser('Continue?', { inputType: 'text' });
      return { echoed };
    });
    const handler = serve({ allowUnsigned: true });
    const first = await (await workerlessCall(handler)).json() as any;
    expect(first.status).toBe('suspended');
    const resumed = await (await workerlessCall(handler, first.checkpoint, { pause_index: '0', user_response: 'yes' })).json() as any;
    expect(resumed).toMatchObject({ status: 'completed', output: { echoed: lookalike } });
    expect(runs).toBe(1);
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

  it.each(MARKER_LOOKALIKES)('keeps a value shaped like a step marker as that value (%j)', async lookalike => {
    const journal = new Journal();
    await expect(durableContext(journal).step('echo', async () => lookalike)).resolves.toEqual(lookalike);
    expect(JSON.parse(decoder.decode(journal.completes[0].output))).toEqual({ $agnt5: 'value', value: lookalike });
    await expect(durableContext(journal).step('echo', async () => 'other')).resolves.toEqual(lookalike);
  });

  it.each(LEGACY_LOOKALIKES)('records a value shaped like the function envelope as it is (%j)', async lookalike => {
    const journal = new Journal();
    await expect(durableContext(journal).step('echo', async () => lookalike)).resolves.toEqual(lookalike);
    expect(decoder.decode(journal.completes[0].output)).toBe(JSON.stringify(lookalike));
    await expect(durableContext(journal).step('echo', async () => 'other')).resolves.toEqual(lookalike);
  });

  it.each([
    { name: 'an undefined extra field', value: { $agnt5: 'undefined', extra: undefined } },
    { name: 'a toJSON method', value: { toJSON: () => ({ $agnt5: 'undefined' }) } },
    { name: 'a toJSON method on a value marker', value: { toJSON: () => ({ $agnt5: 'value', value: 7 }) } },
  ])('keeps a value whose JSON looks like a marker through $name', async ({ value }) => {
    const journal = new Journal();
    const expected = JSON.parse(JSON.stringify(value));
    await expect(durableContext(journal).step('echo', async () => value)).resolves.toBe(value);
    await expect(durableContext(journal).step('echo', async () => 'other')).resolves.toEqual(expected);
  });

  it('replays a value recorded before the no-value marker existed', async () => {
    const journal = new Journal();
    const ctx = durableContext(journal);
    const id = await activationId('project-1', 'run-1', '', 1, 'step:legacy:0');
    journal.committed.set(id, new TextEncoder().encode('{"charged":true}'));
    await expect(ctx.step('legacy', async () => ({ charged: false }))).resolves.toEqual({ charged: true });
  });

  // Earlier releases recorded step and tool results without an envelope, so
  // these records hold the user's own object, not a marker.
  it.each(LEGACY_LOOKALIKES)('replays an earlier release\'s step result shaped like the function envelope as that object (%j)', async legacy => {
    const journal = new Journal();
    const id = await activationId('project-1', 'run-1', '', 1, 'step:legacy:0');
    journal.committed.set(id, encoder.encode(JSON.stringify(legacy)));
    await expect(durableContext(journal).step('legacy', async () => 'ran again')).resolves.toEqual(legacy);
    expect(journal.completes).toHaveLength(0);
  });

  it.each(LEGACY_LOOKALIKES)('replays an earlier release\'s declared step result shaped like the function envelope as that object (%j)', async legacy => {
    const journal = new Journal();
    const echo = step('legacy', async () => 'ran again');
    await expect(durableContext(journal).step(echo)).resolves.toBe('ran again');
    // Overwrite what was recorded with what an earlier release would have.
    journal.committed.set(journal.completes[0].activationId, encoder.encode(JSON.stringify(legacy)));
    await expect(durableContext(journal).step(echo)).resolves.toEqual(legacy);
  });

  it.each(LEGACY_LOOKALIKES)('replays an earlier release\'s tool result shaped like the function envelope as that object (%j)', async legacy => {
    const journal = new Journal();
    let calls = 0;
    tool('lookup', { description: 'Look something up', recoveryPolicy: 'idempotent_retry' },
      async () => { calls += 1; return 'ran again'; });
    const lookup = ToolRegistry.get('lookup')!;
    await expect(lookup.invoke(durableContext(journal), {}, 'call-1')).resolves.toBe('ran again');
    journal.committed.set(journal.completes[0].activationId, encoder.encode(JSON.stringify(legacy)));
    await expect(lookup.invoke(durableContext(journal), {}, 'call-1')).resolves.toEqual(legacy);
    expect(calls).toBe(1);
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

/** A stand-in for better-sqlite3 that stores each row as TEXT, as SQLite does. */
function textTable() {
  const rows = new Map<string, string>();
  return {
    rows,
    exec() {},
    prepare(sql: string) {
      return {
        all: () => [...rows].map(([key, value]) => ({ key, value })),
        get: (key: string) => {
          if (!rows.has(key)) return undefined;
          return sql.startsWith('SELECT 1') ? { 1: 1 } : { value: rows.get(key) };
        },
        run: (key: string, value: unknown) => {
          if (typeof value !== 'string') throw new TypeError('NOT NULL constraint failed: checkpoints.value');
          rows.set(key, value);
          return { changes: 1 };
        },
      };
    },
  };
}

function sqliteAvailable(): boolean {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}

describe('a step that returns undefined with SQLite storage', () => {
  const lookalike = { $agnt5: 'undefined' };

  async function runTwice(storage: () => object) {
    let sends = 0;
    const results: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const ctx = new ContextImpl('inv-1', 'run-1', 0, 'notify', { storage: 'memory' });
      (ctx as any).storage = storage();
      results.push(await ctx.step('send', async () => { sends += 1; }));
      results.push(await ctx.step('echo', async () => lookalike));
      results.push(await ctx.step('total', async () => ({ amount: 42 })));
    }
    return { sends, results };
  }

  it('stores each checkpoint as JSON text and reads it back', async () => {
    const db = textTable();
    const { sends, results } = await runTwice(() => new SQLiteStorage('', db));

    expect(sends).toBe(1);
    expect(results).toEqual([undefined, lookalike, { amount: 42 }, undefined, lookalike, { amount: 42 }]);
    expect(db.rows.get('step:send')).toBe(NO_VALUE);
    expect(JSON.parse(db.rows.get('step:total')!)).toEqual({ amount: 42 });
  });

  it.each(LEGACY_LOOKALIKES)('reads a row written by an earlier release shaped like the function envelope as that object (%j)', async legacy => {
    const db = textTable();
    db.rows.set('step:echo', JSON.stringify(legacy));
    const ctx = new ContextImpl('inv-1', 'run-1', 0, 'notify', { storage: 'memory' });
    (ctx as any).storage = new SQLiteStorage('', db);
    await expect(ctx.step('echo', async () => 'ran again')).resolves.toEqual(legacy);
    expect(db.rows.get('step:echo')).toBe(JSON.stringify(legacy));
  });

  it.skipIf(!sqliteAvailable())('round-trips through a real SQLite database', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'agnt5-sqlite-')), 'state.db');
    const opened: SQLiteStorage[] = [];
    const { sends, results } = await runTwice(() => {
      const storage = new SQLiteStorage(dbPath);
      opened.push(storage);
      return storage;
    });
    for (const storage of opened) storage.close();

    expect(sends).toBe(1);
    expect(results).toEqual([undefined, lookalike, { amount: 42 }, undefined, lookalike, { amount: 42 }]);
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

  function echoAcrossSignal(result: () => unknown) {
    workflow('notify', async ctx => {
      const echoed = await ctx.step('echo', async () => result());
      await ctx.waitForSignal('approved');
      return { echoed };
    });
  }
  const signalled = { signal_name: 'approved', signal_payload: 'true', waiting_step: 'approved' };

  it.each(LEGACY_LOOKALIKES)('resumes a pause from an earlier release whose step result is shaped like the function envelope as that object (%j)', async legacy => {
    echoAcrossSignal(() => 'ran again');
    const resumed = await dispatch(workerWith({}), {
      dispatch_mode: 'pull', completed_steps: JSON.stringify({ 'step:echo:0': legacy }), ...signalled,
    });
    expect(resumed.eventType).toBe('run.completed');
    expect(JSON.parse(resumed.outputJson)).toEqual({ echoed: legacy });
  });

  it.each([...MARKER_LOOKALIKES, ...LEGACY_LOOKALIKES])('carries a value shaped like a marker across a pause (%j)', async lookalike => {
    let runs = 0;
    echoAcrossSignal(() => { runs += 1; return lookalike; });
    const paused = await dispatch(workerWith({}), { dispatch_mode: 'pull' });
    const resumed = await dispatch(workerWith({}), {
      dispatch_mode: 'pull', completed_steps: paused.metadata?.completed_steps, ...signalled,
    });
    expect(resumed.eventType).toBe('run.completed');
    expect(JSON.parse(resumed.outputJson)).toEqual({ echoed: lookalike });
    expect(runs).toBe(1);
  });
});

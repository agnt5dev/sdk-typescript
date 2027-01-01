import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivationKind, activationId } from '../activation.js';
import { FunctionRegistry } from '../function.js';
import { step } from '../step.js';
import { Worker } from '../worker.js';
import { WorkflowRegistry, workflow } from '../workflow.js';

// A session that negotiated resume_state_by_reference_v1 leaves step results
// the runtime already recorded out of the pause: resume replays them through
// BeginActivation instead. Without the capability the pause is unchanged.

const encoder = new TextEncoder();
const BY_REFERENCE = { resume_state_by_reference_v1: 'true' };

function activationMetadata(): Record<string, string> {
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
  };
}

/** A native worker whose activations persist across dispatches, as the runtime's do. */
function durableNative() {
  const committed = new Map<string, Uint8Array>();
  return {
    committed,
    queueEvent: vi.fn(),
    emitCheckpoint: vi.fn(),
    emitCheckpointBatch: vi.fn(),
    beginActivation: vi.fn(async (request: any) => {
      const id = await activationId(
        request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey,
      );
      const output = committed.get(id);
      return {
        kind: output ? 'REPLAY' : 'EXECUTE',
        activationId: id,
        attempt: 1,
        acceptedJournalOffset: 11n,
        fenceToken: encoder.encode('fence-1'),
        replayOutput: output,
      };
    }),
    completeActivation: vi.fn(async (request: any) => {
      committed.set(request.activationId, request.output);
      return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 12n, replayed: false };
    }),
    failActivation: vi.fn(async (request: any) => ({
      activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 12n, status: 'FAILED', replayed: false,
    })),
  };
}

async function dispatch(worker: Worker, metadata: Record<string, string>) {
  const response = await (worker as any).processMessage({
    invocationId: 'inv-1',
    componentName: 'pause-workflow',
    componentType: 'workflow',
    inputJson: '{}',
    metadata,
  });
  return JSON.parse(response) as Record<string, any>;
}

function newWorker(native: ReturnType<typeof durableNative>) {
  const worker = new Worker('pause-by-reference', { serviceVersion: 'v1' });
  (worker as any).nativeWorker = native;
  return worker;
}

/** The metadata of the workflow.paused record a push dispatch journals. */
function pushedPauseMetadata(native: ReturnType<typeof durableNative>): Record<string, string> {
  const direct = native.emitCheckpoint.mock.calls
    .filter(call => call[1] === 'workflow.paused')
    .map(call => call[4] as Record<string, string>);
  const batched = native.emitCheckpointBatch.mock.calls
    .flatMap(call => call[0] as any[])
    .filter(event => event.eventType === 'workflow.paused')
    .map(event => event.metadata as Record<string, string>);
  const queued = native.queueEvent.mock.calls
    .filter(call => call[1] === 'workflow.paused')
    .map(call => call.find((arg: unknown) => arg && typeof arg === 'object' && 'pause_reason' in (arg as object)) as Record<string, string>);
  const all = [...direct, ...batched, ...queued].filter(Boolean);
  expect(all).toHaveLength(1);
  return all[0];
}

function completedSteps(metadata: Record<string, string>): Record<string, unknown> {
  return metadata.completed_steps === undefined ? {} : JSON.parse(metadata.completed_steps);
}

function continuationOf(response: Record<string, any>): Record<string, any> {
  return JSON.parse(Buffer.from(response.workerSuspension.continuation).toString('utf8'));
}

const prepare = step('prepare', async () => ({ query: 'research' }));

describe('pause leaves out step results the runtime recorded', () => {
  beforeEach(() => {
    FunctionRegistry.clear();
    WorkflowRegistry.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each(['push', 'pull'] as const)('waitForUser (%s)', mode => {
    const modeMetadata = mode === 'pull' ? { dispatch_mode: 'pull' } : {};
    const pauseMetadata = (native: ReturnType<typeof durableNative>, response: Record<string, any>) =>
      mode === 'pull' ? response.metadata as Record<string, string> : pushedPauseMetadata(native);

    beforeEach(() => {
      workflow('pause-workflow', async ctx => {
        const fetched = await ctx.step('fetch', async () => 'x'.repeat(1_000));
        const prepared = await ctx.step(prepare);
        const answer = await ctx.waitForUser('Continue?');
        return { fetched: fetched.length, prepared, answer };
      });
    });

    it('sends recorded step results without the capability', async () => {
      const native = durableNative();
      const response = await dispatch(newWorker(native), { ...activationMetadata(), ...modeMetadata });

      expect(response.eventType).toBe('workflow.paused');
      expect(Object.keys(completedSteps(pauseMetadata(native, response))).sort())
        .toEqual(['step:fetch:0', 'step:prepare:1']);
    });

    it('leaves recorded step results out with the capability', async () => {
      const native = durableNative();
      const response = await dispatch(newWorker(native), { ...activationMetadata(), ...modeMetadata, ...BY_REFERENCE });

      expect(response.eventType).toBe('workflow.paused');
      const metadata = pauseMetadata(native, response);
      expect(completedSteps(metadata)).toEqual({});
      expect(metadata.question).toBe('Continue?');
      expect(metadata.pause_index).toBe('0');
    });
  });

  it('keeps the pause small after more than 1 MB of step results', async () => {
    workflow('pause-workflow', async ctx => {
      for (let i = 0; i < 8; i++) await ctx.step(`chunk_${i}`, async () => 'x'.repeat(200_000));
      return ctx.waitForUser('Continue?');
    });
    const native = durableNative();
    const response = await dispatch(newWorker(native), { ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE });

    expect(response.eventType).toBe('workflow.paused');
    expect(JSON.stringify(response.metadata).length).toBeLessThan(10_000);
  });

  it('leaves out a step still running at the pause once it finishes', async () => {
    let slowRuns = 0;
    workflow('pause-workflow', async ctx => {
      let running!: () => void;
      const started = new Promise<void>(resolve => { running = resolve; });
      const slow = ctx.step('slow', async () => {
        slowRuns++;
        running();
        await new Promise(resolve => setTimeout(resolve, 20));
        return 'slow-done';
      });
      // Pause while the step body is running under its activation.
      await Promise.race([started, slow]);
      const answer = await ctx.waitForUser('Continue?');
      return { slow: await slow, answer };
    });
    const native = durableNative();
    const worker = newWorker(native);

    const paused = await dispatch(worker, { ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE });
    expect(paused.eventType).toBe('workflow.paused');
    expect(native.completeActivation).toHaveBeenCalledOnce();
    expect(completedSteps(paused.metadata)).toEqual({});

    const resumed = await dispatch(worker, {
      ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE,
      ...paused.metadata, user_response: 'yes', pause_index: '0',
    });
    expect(JSON.parse(resumed.outputJson)).toEqual({ slow: 'slow-done', answer: 'yes' });
    expect(slowRuns).toBe(1);
  });

  it('replays recorded steps on resume without running them again', async () => {
    const runs = new Map<string, number>();
    const counted = <T>(name: string, value: T) => async () => {
      runs.set(name, (runs.get(name) ?? 0) + 1);
      return value;
    };
    workflow('pause-workflow', async ctx => {
      const values = [
        await ctx.step('null', counted('null', null)),
        await ctx.step('empty_string', counted('empty_string', '')),
        await ctx.step('empty_list', counted('empty_list', [])),
        await ctx.step('empty_object', counted('empty_object', {})),
        await ctx.step('nothing', counted('nothing', undefined)),
        await ctx.step('big', counted('big', 'x'.repeat(200_000))),
      ];
      const answer = await ctx.waitForUser('Continue?');
      return { values: values.map(value => (typeof value === 'string' && value.length > 10 ? value.length : value)), nothing: values[4] === undefined, answer };
    });
    const native = durableNative();
    const worker = newWorker(native);

    const paused = await dispatch(worker, { ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE });
    expect(paused.eventType).toBe('workflow.paused');
    expect(completedSteps(paused.metadata)).toEqual({});

    // The resume carries what the pause saved, plus the answer.
    const resumed = await dispatch(worker, {
      ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE,
      ...paused.metadata, user_response: 'yes', pause_index: '0',
    });

    expect(resumed.eventType).toBe('run.completed');
    expect(JSON.parse(resumed.outputJson)).toEqual({
      values: [null, '', [], {}, null, 200_000], nothing: true, answer: 'yes',
    });
    expect([...runs.values()]).toEqual([1, 1, 1, 1, 1, 1]);
    expect(native.completeActivation).toHaveBeenCalledTimes(6);
  });

  it('leaves recorded steps out of a second pause after a resume', async () => {
    const runs = new Map<string, number>();
    const counted = (name: string) => async () => {
      runs.set(name, (runs.get(name) ?? 0) + 1);
      return `${name}-result`;
    };
    workflow('pause-workflow', async ctx => {
      const first = await ctx.step('first', counted('first'));
      const plan = await ctx.waitForUser('Approve the plan?');
      const second = await ctx.step('second', counted('second'));
      const budget = await ctx.waitForUser('Approve the budget?');
      return { first, second, plan, budget };
    });
    const native = durableNative();
    const worker = newWorker(native);
    const base = { ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE };

    const firstPause = await dispatch(worker, base);
    expect(completedSteps(firstPause.metadata)).toEqual({});

    const secondPause = await dispatch(worker, {
      ...base, ...firstPause.metadata, user_response: 'plan-ok', pause_index: '0',
    });
    expect(secondPause.eventType).toBe('workflow.paused');
    expect(secondPause.metadata.pause_index).toBe('1');
    expect(completedSteps(secondPause.metadata)).toEqual({});
    // The earlier answer still rides the pause in this slice.
    expect(JSON.parse(secondPause.metadata.step_events)).toMatchObject({ 0: 'plan-ok' });

    const done = await dispatch(worker, {
      ...base, ...secondPause.metadata, user_response: 'budget-ok', pause_index: '1',
    });
    expect(JSON.parse(done.outputJson)).toEqual({
      first: 'first-result', second: 'second-result', plan: 'plan-ok', budget: 'budget-ok',
    });
    expect(Object.fromEntries(runs)).toEqual({ first: 1, second: 1 });
  });

  it('resumes without the capability after a by-reference pause', async () => {
    let runs = 0;
    workflow('pause-workflow', async ctx => {
      const fetched = await ctx.step('fetch', async () => { runs++; return 'fetched'; });
      const answer = await ctx.waitForUser('Continue?');
      return { fetched, answer };
    });
    const native = durableNative();
    const worker = newWorker(native);

    const paused = await dispatch(worker, { ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE });
    expect(completedSteps(paused.metadata)).toEqual({});

    // The runtime stopped offering the capability between the pause and the resume.
    const resumed = await dispatch(worker, {
      ...activationMetadata(), dispatch_mode: 'pull',
      ...paused.metadata, user_response: 'yes', pause_index: '0',
    });
    expect(resumed.eventType).toBe('run.completed');
    expect(JSON.parse(resumed.outputJson)).toEqual({ fetched: 'fetched', answer: 'yes' });
    expect(runs).toBe(1);
  });

  it('keeps signal payloads in the pause, which the runtime has not recorded', async () => {
    workflow('pause-workflow', async ctx => {
      await ctx.step('fetch', async () => 'fetched');
      const shipped = await ctx.waitForSignal<{ carrier: string }>('shipped');
      return ctx.waitForUser(`Shipped by ${shipped.carrier}?`);
    });
    const native = durableNative();
    const response = await dispatch(newWorker(native), {
      ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE,
      signal_name: 'shipped', waiting_step: 'shipped', signal_payload: JSON.stringify({ carrier: 'ups' }),
    });

    expect(response.eventType).toBe('workflow.paused');
    expect(completedSteps(response.metadata)).toEqual({ 'signal:shipped:shipped': { carrier: 'ups' } });
  });

  describe('waitForSignal', () => {
    beforeEach(() => {
      workflow('pause-workflow', async ctx => {
        await ctx.step('fetch', async () => 'fetched');
        return ctx.waitForSignal('shipped');
      });
    });

    it('sends recorded step results without the capability', async () => {
      const native = durableNative();
      const response = await dispatch(newWorker(native), { ...activationMetadata(), dispatch_mode: 'pull' });

      expect(response.metadata.pause_reason).toBe('signal');
      expect(completedSteps(response.metadata)).toEqual({ 'step:fetch:0': 'fetched' });
    });

    it('leaves recorded step results out with the capability', async () => {
      const native = durableNative();
      const response = await dispatch(newWorker(native), { ...activationMetadata(), dispatch_mode: 'pull', ...BY_REFERENCE });

      expect(response.metadata.pause_reason).toBe('signal');
      expect(completedSteps(response.metadata)).toEqual({});
    });

    it('leaves recorded step results out of a push pause with the capability', async () => {
      const native = durableNative();
      await dispatch(newWorker(native), { ...activationMetadata(), ...BY_REFERENCE });

      expect(completedSteps(pushedPauseMetadata(native))).toEqual({});
    });
  });

  describe('durable sleep continuation', () => {
    const suspension = { durable_suspension_v1: 'true' };

    beforeEach(() => {
      workflow('pause-workflow', async ctx => {
        await ctx.step('fetch', async () => 'fetched');
        await ctx.sleep(1_000, 'first');
        await ctx.step('summarize', async () => 'summary');
        await ctx.sleep(5_000, 'second');
        return 'done';
      });
    });

    async function suspendAtSecondSleep(native: ReturnType<typeof durableNative>, extra: Record<string, string>) {
      const worker = newWorker(native);
      const first = await dispatch(worker, { ...activationMetadata(), ...suspension, ...extra });
      expect(first.workerSuspension.timerKey).toBe('sleep:first');
      // The runtime fires the first timer and resumes with its continuation.
      const second = await dispatch(worker, {
        ...activationMetadata(), ...suspension, ...extra,
        timer_key: 'sleep:first',
        activation_id: await activationId('project-1', 'run-1', '', ActivationKind.Timer, 'sleep:first'),
        continuation_b64: Buffer.from(first.workerSuspension.continuation).toString('base64url'),
      });
      expect(second.workerSuspension.timerKey).toBe('sleep:second');
      return { first: continuationOf(first), second: continuationOf(second) };
    }

    it('carries recorded steps and timers without the capability', async () => {
      const { first, second } = await suspendAtSecondSleep(durableNative(), {});

      // The note says that this version saved the pause.
      expect(first.completed_steps).toEqual({ 'step:fetch:0': 'fetched', '__agnt5__/step@sleep:first': 0 });
      expect(second.completed_steps).toEqual({
        'step:fetch:0': 'fetched', '__agnt5__/step@sleep:first': 0, 'sleep:first': null, 'step:summarize:2': 'summary', '__agnt5__/step@sleep:second': 0,
      });
    });

    it('leaves recorded steps out with the capability, keeping the fired timer', async () => {
      const native = durableNative();
      const { first, second } = await suspendAtSecondSleep(native, BY_REFERENCE);

      expect(first.completed_steps).toEqual({ '__agnt5__/step@sleep:first': 0 });
      // A fired timer's activation stays suspended in the runtime, which
      // can't replay it, so its entry stays in the continuation.
      expect(second.completed_steps).toEqual({ '__agnt5__/step@sleep:first': 0, 'sleep:first': null, '__agnt5__/step@sleep:second': 0 });
      // On the timer resume, fetch replayed from the runtime instead of running again.
      expect(native.completeActivation.mock.calls.filter(call => (call[0] as any).output !== undefined
        && new TextDecoder().decode((call[0] as any).output) === '"fetched"')).toHaveLength(1);
    });
  });
});

import { step } from '../step.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivationError, ActivationErrorCode } from '../errors.js';
import { ActivationKind, activationId } from '../activation.js';
import { fn, FunctionRegistry } from '../function.js';
import { Worker } from '../worker.js';
import { WorkflowRegistry, workflow } from '../workflow.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function stepCheckpoints(native: ReturnType<typeof activationNative>) {
  return native.emitCheckpoint.mock.calls.filter(call => call[1].startsWith('workflow.step.'));
}

function lifecycleCheckpoints(native: ReturnType<typeof activationNative>) {
  const direct = native.emitCheckpoint.mock.calls.map(call => ({
    eventType: call[1] as string,
    eventData: call[2] as string,
  }));
  const batched = native.emitCheckpointBatch.mock.calls.flatMap(call => call[0]);
  return [...direct, ...batched];
}

function activationMetadata(): Record<string, string> {
  return {
    run_id: 'run-1',
    project_id: 'project-1',
    worker_session_id: 'session-1',
    lease_id: 'lease-1',
    run_authority: 'run-authority-1',
    lease_authority: 'lease-authority-1',
    durable_activation_v1: 'true',
    activation_artifact_sha256: btoa(
      String.fromCharCode(...new Uint8Array(32).fill(97)),
    ),
    activation_definition_version: 'v1',
    activation_definition_config: '["object",[]]',
  };
}

function activationNative(overrides: Record<string, unknown> = {}) {
  return {
    queueEvent: vi.fn(),
    emitCheckpoint: vi.fn(),
    emitCheckpointBatch: vi.fn(),
    beginActivation: vi.fn(async (request: any) => ({
      kind: 'EXECUTE',
      activationId: await activationId(
        request.projectId,
        request.runId,
        request.parentActivationId,
        request.kind,
        request.stableKey,
      ),
      attempt: 1,
      acceptedJournalOffset: 11n,
      fenceToken: encoder.encode('fence-1'),
    })),
    completeActivation: vi.fn(async (request: any) => ({
      activationId: request.activationId,
      attempt: request.attempt,
      acceptedJournalOffset: 12n,
      replayed: false,
    })),
    failActivation: vi.fn(async (request: any) => ({
      activationId: request.activationId,
      attempt: request.attempt,
      acceptedJournalOffset: 12n,
      status: 'FAILED',
      replayed: false,
    })),
    ...overrides,
  };
}

async function dispatch(worker: Worker, metadata = activationMetadata()) {
  const response = await (worker as any).processMessage({
    invocationId: 'inv-1',
    componentName: 'durable-workflow',
    componentType: 'workflow',
    inputJson: '{}',
    metadata,
  });
  return JSON.parse(response) as Record<string, any>;
}

describe('managed worker durable activations', () => {
  it('executes a declared step with two ACKs and no function checkpoints', async () => {
    const prepare = step('prepare', async (ctx, input: { topic: string }) => {
      expect(ctx.activation.activationId).toMatch(/^actv1_/);
      expect(ctx.attempt).toBe(0);
      return { query: input.topic.trim() };
    });
    workflow('durable-workflow', async ctx => ctx.step(prepare, {
      input: { topic: ' research ' }, key: 'query',
    }));
    const native = activationNative();
    const worker = new Worker('declared-steps', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    const response = await dispatch(worker);
    expect(response.eventType).toBe('run.completed');
    expect(native.beginActivation).toHaveBeenCalledOnce();
    expect(native.completeActivation).toHaveBeenCalledOnce();
    expect(native.beginActivation.mock.calls[0][0].stableKey).toBe('step:prepare:query');
    expect(lifecycleCheckpoints(native).filter(event => event.eventType.startsWith('function.'))).toEqual([]);
  });

  it('serializes parallel declared-step state writes and persists them on the workflow context', async () => {
    let activeWrites = 0; let peakWrites = 0;
    const persistWorkflowState = vi.fn(async () => {});
    const native = activationNative({
      persistWorkflowState,
      emitCheckpoint: vi.fn(async (...args: any[]) => {
        if (args[1] !== 'workflow.state.changed') return;
        activeWrites++; peakWrites = Math.max(peakWrites, activeWrites);
        await new Promise(resolve => setTimeout(resolve, 5));
        activeWrites--;
      }),
    });
    const write = step('write-state', async (scope, key: string) => {
      await scope.set(key, 1);
      await scope.set('removed-' + key, true);
      await scope.delete('removed-' + key);
      return scope.get(key);
    });
    workflow('durable-workflow', async ctx => Promise.all(['one', 'two'].map(key =>
      ctx.step(write, { input: key, key }))));
    const worker = new Worker('step-state', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    expect((await dispatch(worker, { ...activationMetadata(), dispatch_mode: 'pull', pull_completion_lifecycle_v1: 'true' })).eventType).toBe('run.completed');
    expect(peakWrites).toBe(1);
    expect(persistWorkflowState).toHaveBeenCalledOnce();
    expect(JSON.parse((persistWorkflowState.mock.calls[0] as any)[0].stateJson)).toEqual({ one: 1, two: 1 });
  });

  beforeEach(() => {
    FunctionRegistry.clear();
    WorkflowRegistry.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses activation admission and completion for ctx.step with an explicit key', async () => {
    let executions = 0;
    let observed: { activationId?: string; correlationId?: string } = {};
    workflow('durable-workflow', async ctx => ctx.step('charge', async () => {
      executions += 1;
      observed = {
        activationId: ctx.activation?.activationId,
        correlationId: (ctx as any).getCurrentCorrelationId(),
      };
      return 'charged';
    }, { key: 'order-42' }));
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker);

    expect(response.eventType).toBe('run.completed');
    expect(executions).toBe(1);
    expect(native.beginActivation).toHaveBeenCalledOnce();
    const begin = native.beginActivation.mock.calls[0][0];
    expect(begin.stableKey).toBe('step:charge:order-42');
    expect(begin.displayName).toBe('charge');
    expect(JSON.parse(decoder.decode(begin.inputData))).toEqual({
      step_name: 'charge',
      step_key: 'step:charge:order-42',
      input: null,
    });
    expect(native.completeActivation).toHaveBeenCalledOnce();
    expect(native.completeActivation.mock.calls[0][0].latencyMs).toBeGreaterThanOrEqual(0);
    // The runtime journals the step boundary from the activation RPCs; the
    // SDK emits no decorative workflow.step.* checkpoint of its own.
    expect(stepCheckpoints(native)).toHaveLength(0);
    // The step body sees the activation as the ambient correlation id so
    // nested function.* events and logs parent to the journal record.
    expect(observed.activationId).toMatch(/^actv1_/);
    expect(observed.correlationId).toBe(observed.activationId);
  });

  it('does not duplicate a durable step boundary around a nested function', async () => {
    const nested = fn<{ value: string }, string>('nested-function').run(
      async (_ctx, input) => input.value.toUpperCase(),
    );
    workflow('durable-workflow', async ctx => ctx.step(
      'nested',
      () => nested(ctx, { value: 'one' }),
      { key: 'one' },
    ));
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker);

    expect(response.eventType).toBe('run.completed');
    expect(stepCheckpoints(native)).toHaveLength(0);
    const functionEvents = lifecycleCheckpoints(native).filter(
      event => event.eventType.startsWith('function.'),
    );
    expect(functionEvents.map(event => event.eventType)).toEqual([
      'function.started',
      'function.completed',
    ]);
    const admitted = await native.beginActivation.mock.results[0].value;
    for (const event of functionEvents) {
      const payload = JSON.parse(event.eventData);
      expect(payload.parent_correlation_id ?? payload.parentCorrelationId)
        .toBe(admitted.activationId);
    }
  });

  it('records a failed step through the activation RPC without a checkpoint', async () => {
    workflow('durable-workflow', async ctx => ctx.step('charge', async () => {
      throw new Error('card declined');
    }));
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker);

    expect(response.eventType).toBe('run.failed');
    expect(native.failActivation).toHaveBeenCalledOnce();
    expect(native.failActivation.mock.calls[0][0]).toMatchObject({
      errorCode: 'STEP_FAILED',
      latencyMs: expect.any(Number),
    });
    expect(native.completeActivation).not.toHaveBeenCalled();
    expect(stepCheckpoints(native)).toHaveLength(0);
  });

  it('yields durable sleep authority without holding a local timer', async () => {
    workflow('durable-workflow', async ctx => {
      await ctx.sleep(2_500, 'backoff');
      return 'resumed';
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker, {
      ...activationMetadata(),
      durable_suspension_v1: 'true',
    });

    expect(response.eventType).toBe('workflow.paused');
    expect(response.workerSuspension).toMatchObject({
      attempt: 1,
      timerKey: 'sleep:backoff',
      readyAtMs: 0,
      delayMs: 2_500,
    });
    expect(response.workerSuspension.fenceToken).toEqual(Array.from(encoder.encode('fence-1')));
    expect(native.beginActivation.mock.calls[0][0].kind).toBe(ActivationKind.Timer);
    expect(native.completeActivation).not.toHaveBeenCalled();
    expect(native.failActivation).not.toHaveBeenCalled();
  });

  it('holds the lease and completes the timer in process while a step is in flight', async () => {
    let releaseStep!: () => void;
    const held = new Promise<void>(resolve => { releaseStep = resolve; });
    workflow('durable-workflow', async ctx => {
      const step = ctx.step('slow', async () => {
        await held;
        return 'done';
      });
      await ctx.sleep(10, 'backoff');
      releaseStep();
      return step;
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker, {
      ...activationMetadata(),
      durable_suspension_v1: 'true',
    });

    expect(response.workerSuspension).toBeUndefined();
    expect(response.eventType).not.toBe('workflow.paused');
    expect(native.completeActivation).toHaveBeenCalledTimes(2);
    expect(native.failActivation).not.toHaveBeenCalled();
  });

  it('suspends for the remainder once in-flight steps finish', async () => {
    workflow('durable-workflow', async ctx => {
      const step = ctx.step('quick', async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        return 'done';
      });
      await Promise.all([step, ctx.sleep(5_000, 'backoff')]);
      return 'resumed';
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker, {
      ...activationMetadata(),
      durable_suspension_v1: 'true',
    });

    expect(response.eventType).toBe('workflow.paused');
    expect(response.workerSuspension.timerKey).toBe('sleep:backoff');
    expect(response.workerSuspension.delayMs).toBeGreaterThan(0);
    expect(response.workerSuspension.delayMs).toBeLessThan(5_000);
    expect(native.completeActivation).toHaveBeenCalledTimes(1);
  });

  it('completes only the matching deterministic timer resume', async () => {
    workflow('durable-workflow', async ctx => {
      await ctx.sleep(2_500, 'backoff');
      return 'resumed';
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    const timerKey = 'sleep:backoff';
    const timerActivationId = await activationId(
      'project-1',
      'run-1',
      '',
      ActivationKind.Timer,
      timerKey,
    );

    const response = await dispatch(worker, {
      ...activationMetadata(),
      durable_suspension_v1: 'true',
      timer_key: timerKey,
      activation_id: timerActivationId,
    });

    expect(response.eventType).toBe('run.completed');
    expect(JSON.parse(response.outputJson)).toBe('resumed');
    expect(native.beginActivation).not.toHaveBeenCalled();
  });

  it('rejects a mismatched timer resume without completing the sleep', async () => {
    workflow('durable-workflow', async ctx => {
      await ctx.sleep(2_500, 'backoff');
      return 'must-not-complete';
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker, {
      ...activationMetadata(),
      durable_suspension_v1: 'true',
      timer_key: 'sleep:backoff',
      activation_id: 'wrong-activation',
    });

    expect(response.eventType).toBe('run.failed');
    expect(response.error).toContain('timer resume authority does not match');
    expect(native.beginActivation).not.toHaveBeenCalled();
  });

  it('skips earlier completed sleeps while resuming a later timer', async () => {
    workflow('durable-workflow', async ctx => {
      await ctx.sleep(1_000, 'first');
      await ctx.sleep(1_000, 'second');
      return 'resumed-both';
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    const secondActivationId = await activationId(
      'project-1',
      'run-1',
      '',
      ActivationKind.Timer,
      'sleep:second',
    );
    const continuation = Buffer.from(JSON.stringify({
      completed_steps: { 'sleep:first': null },
    })).toString('base64url');

    const response = await dispatch(worker, {
      ...activationMetadata(),
      durable_suspension_v1: 'true',
      timer_key: 'sleep:second',
      activation_id: secondActivationId,
      continuation_b64: continuation,
    });

    expect(response.eventType).toBe('run.completed');
    expect(JSON.parse(response.outputJson)).toBe('resumed-both');
    expect(native.beginActivation).not.toHaveBeenCalled();
  });

  it.each(['push', 'pull'])('writes ctx.emit events and workflow.started before the next step (%s)', async (mode) => {
    workflow('durable-workflow', async ctx => {
      await ctx.emit({ eventType: 'crm.progress', data: { done: 0, total: 1000 } });
      await ctx.step('import_rows', async () => 'first 500');
      await ctx.emit({ eventType: 'crm.progress', data: { done: 500, total: 1000 } });
      await ctx.step('import_rows_2', async () => 'last 500');
      return 'imported';
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker, {
      ...activationMetadata(),
      ...(mode === 'pull' ? { dispatch_mode: 'pull' } : {}),
    });
    expect(response.eventType).toBe('run.completed');

    // Every write, with when it happened relative to the activation calls.
    const writes = [
      ...native.emitCheckpoint.mock.calls.map((call, i) => ({
        eventType: call[1] as string,
        at: native.emitCheckpoint.mock.invocationCallOrder[i],
        timestampNs: call[5] as number,
      })),
      ...native.emitCheckpointBatch.mock.calls.flatMap((call, i) =>
        (call[0] as any[]).map(event => ({
          eventType: event.eventType as string,
          at: native.emitCheckpointBatch.mock.invocationCallOrder[i],
          timestampNs: event.sourceTimestampNs as number,
        }))),
      ...native.queueEvent.mock.calls.map((call, i) => ({
        eventType: call[1] as string,
        at: native.queueEvent.mock.invocationCallOrder[i],
        timestampNs: call[6] as number,
      })),
    ];
    const begins = native.beginActivation.mock.invocationCallOrder;
    const progress = writes.filter(write => write.eventType === 'crm.progress');
    expect(progress).toHaveLength(2);
    expect(progress[0].at).toBeLessThan(begins[0]);
    expect(progress[1].at).toBeLessThan(begins[1]);
    // Stamped when emitted, in order, not left for the runtime to stamp on arrival.
    expect(Number.isFinite(progress[0].timestampNs)).toBe(true);
    expect(progress[1].timestampNs).toBeGreaterThan(progress[0].timestampNs);

    const started = writes.find(write => write.eventType === 'workflow.started');
    expect(started).toBeDefined();
    expect(started!.at).toBeLessThan(begins[0]);
  });

  it.each(['push', 'pull'])('journals the question as approval.requested before a %s pause', async (mode) => {
    workflow('durable-workflow', async ctx => ctx.waitForUser('Publish the release notes?', {
      inputType: 'approval',
      options: [{ id: 'publish', label: 'Publish' }, { id: 'hold', label: 'Hold' }],
    }));
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker, {
      ...activationMetadata(),
      ...(mode === 'pull' ? { dispatch_mode: 'pull' } : {}),
    });

    expect(response.eventType).toBe('workflow.paused');
    const events = lifecycleCheckpoints(native);
    const requested = events.find(event => event.eventType === 'approval.requested');
    expect(requested).toBeDefined();
    expect(JSON.parse(requested!.eventData)).toMatchObject({
      question: 'Publish the release notes?',
      input_type: 'approval',
      options: [{ id: 'publish', label: 'Publish' }, { id: 'hold', label: 'Hold' }],
      step_key: 'wait_for_user_0',
      allow_custom: false,
      skippable: false,
    });
    const pausedAt = events.findIndex(event => event.eventType === 'workflow.paused');
    if (pausedAt >= 0) expect(events.indexOf(requested!)).toBeLessThan(pausedAt);
  });

  it('does not ask again once the pause is answered', async () => {
    workflow('durable-workflow', async ctx => ctx.waitForUser('Publish?'));
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker, {
      ...activationMetadata(),
      user_response: 'yes',
      pause_index: '0',
    });

    expect(response.eventType).toBe('run.completed');
    expect(lifecycleCheckpoints(native).some(event => event.eventType === 'approval.requested')).toBe(false);
  });

  it('keeps answers given before a durable sleep when the timer resumes', async () => {
    workflow('durable-workflow', async ctx => {
      const plan = await ctx.waitForUser('Approve the plan?');
      const budget = await ctx.waitForUser('Approve the budget?');
      await ctx.sleep(2_500, 'payout');
      return { plan, budget };
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    // The budget answer arrives with this resume; the plan answer with an earlier one.
    const beforeSleep = await dispatch(worker, {
      ...activationMetadata(),
      durable_suspension_v1: 'true',
      step_events: JSON.stringify({ 0: 'approve' }),
      user_response: 'approve',
      pause_index: '1',
    });
    expect(beforeSleep.workerSuspension.timerKey).toBe('sleep:payout');
    const continuation = Buffer.from(beforeSleep.workerSuspension.continuation).toString('base64url');

    // The timer resume carries only the continuation, not the earlier answers.
    const afterSleep = await dispatch(worker, {
      ...activationMetadata(),
      durable_suspension_v1: 'true',
      timer_key: 'sleep:payout',
      activation_id: await activationId('project-1', 'run-1', '', ActivationKind.Timer, 'sleep:payout'),
      continuation_b64: continuation,
    });

    expect(afterSleep.eventType).toBe('run.completed');
    expect(JSON.parse(afterSleep.outputJson)).toEqual({ plan: 'approve', budget: 'approve' });
  });

  describe('answers across a durable sleep, dispatched as the runtime does', () => {
    /**
     * Drives a run to completion one dispatch at a time. Each pause is
     * answered with the pause's metadata plus `user_response`, as the gateway
     * does. A fired timer resumes with the run's last dispatch metadata, its
     * `user_response` stripped, plus the sleep's continuation, as the runtime does.
     */
    async function driveRun(answerFor: (pauseIndex: string) => string) {
      // Like the runtime, replay a completed activation rather than run it again.
      const journal = new Map<string, Uint8Array>();
      const runtime = activationNative();
      const native = activationNative({
        beginActivation: vi.fn(async (request: any) => {
          const decision: any = await runtime.beginActivation(request);
          const done = journal.get(decision.activationId);
          return done ? { ...decision, kind: 'REPLAY', replayOutput: done } : decision;
        }),
        completeActivation: vi.fn(async (request: any) => {
          journal.set(request.activationId, request.output);
          return runtime.completeActivation(request);
        }),
      });
      const worker = new Worker('durability-test', { serviceVersion: 'v1' });
      (worker as any).nativeWorker = native;
      const base = { ...activationMetadata(), durable_suspension_v1: 'true', dispatch_mode: 'pull' };
      const asked: string[] = [];
      const suspended: string[] = [];
      let metadata: Record<string, string> = base;
      for (let dispatches = 0; dispatches < 20; dispatches++) {
        const response = await dispatch(worker, metadata);
        if (response.eventType === 'run.completed') {
          return { asked, suspended, output: JSON.parse(response.outputJson) };
        }
        if (response.workerSuspension) {
          const { user_response: _answered, ...runMetadata } = metadata;
          const timerKey = response.workerSuspension.timerKey as string;
          suspended.push(timerKey);
          metadata = {
            ...runMetadata,
            timer_key: timerKey,
            activation_id: await activationId('project-1', 'run-1', '', ActivationKind.Timer, timerKey),
            continuation_b64: Buffer.from(response.workerSuspension.continuation).toString('base64url'),
          };
          continue;
        }
        expect(response.metadata?.pause_reason).toBe('user_input_required');
        asked.push(response.metadata.question);
        // The answer's dispatch keeps the run's other metadata, including a
        // sleep's continuation from an earlier timer resume.
        metadata = {
          ...metadata,
          ...response.metadata,
          user_response: answerFor(response.metadata.pause_index),
        };
      }
      throw new Error(`run did not finish; asked ${JSON.stringify(asked)} suspended ${JSON.stringify(suspended)}`);
    }

    it.each([1, 2, 3])('asks each of %i approvals once and returns every answer', async approvals => {
      workflow('durable-workflow', async ctx => {
        const answers: Array<string | null> = [];
        for (let i = 1; i <= approvals; i++) {
          answers.push(await ctx.waitForUser(`Approval ${i} of ${approvals}?`));
        }
        await ctx.sleep(1_000, 'after_approvals');
        await ctx.step('finish', async () => 'finished');
        return answers;
      });

      const { asked, output } = await driveRun(index => `answer-${index}`);

      const questions = Array.from({ length: approvals }, (_, i) => `Approval ${i + 1} of ${approvals}?`);
      expect(asked).toEqual(questions);
      expect(output).toEqual(questions.map((_, i) => `answer-${i}`));
    });

    it('remembers a timer that fired after an answer when a later timer fires', async () => {
      workflow('durable-workflow', async ctx => {
        await ctx.sleep(1_000, 'a');
        const first = await ctx.waitForUser('First?');
        await ctx.sleep(1_000, 'b');
        await ctx.sleep(1_000, 'c');
        return first;
      });
      const result = await driveRun(index => `a-${index}`);
      expect(result.suspended).toEqual(['sleep:a', 'sleep:b', 'sleep:c']);
      expect(result.output).toBe('a-0');
    });

    it('asks a question after two sleeps that follow an answer', async () => {
      workflow('durable-workflow', async ctx => {
        await ctx.sleep(1_000, 'a');
        const first = await ctx.waitForUser('First?');
        await ctx.sleep(1_000, 'b');
        await ctx.sleep(1_000, 'c');
        const second = await ctx.waitForUser('Second?');
        return { first, second };
      });
      const result = await driveRun(index => `a-${index}`);
      expect(result.asked).toEqual(['First?', 'Second?']);
      expect(result.suspended).toEqual(['sleep:a', 'sleep:b', 'sleep:c']);
    });

    it('keeps the fired timer and both answers when a pause follows the sleep', async () => {
      workflow('durable-workflow', async ctx => {
        const first = await ctx.waitForUser('First?');
        await ctx.sleep(1_000, 'nap');
        const second = await ctx.waitForUser('Second?');
        return { first, second };
      });

      const { asked, output } = await driveRun(index => `answer-${index}`);

      expect(asked).toEqual(['First?', 'Second?']);
      expect(output).toEqual({ first: 'answer-0', second: 'answer-1' });
    });

    it('lets the dispatch answers override an older continuation', async () => {
      workflow('durable-workflow', async ctx => {
        const plan = await ctx.waitForUser('Approve the plan?');
        await ctx.sleep(1_000, 'payout');
        return plan;
      });
      const native = activationNative();
      const worker = new Worker('durability-test', { serviceVersion: 'v1' });
      (worker as any).nativeWorker = native;
      const continuation = Buffer.from(JSON.stringify({
        completed_steps: {}, workflow_state: {}, step_events: { 0: 'older' },
      })).toString('base64url');

      const response = await dispatch(worker, {
        ...activationMetadata(),
        durable_suspension_v1: 'true',
        timer_key: 'sleep:payout',
        activation_id: await activationId('project-1', 'run-1', '', ActivationKind.Timer, 'sleep:payout'),
        continuation_b64: continuation,
        step_events: JSON.stringify({ 0: 'newer' }),
      });

      expect(response.eventType).toBe('run.completed');
      expect(JSON.parse(response.outputJson)).toBe('newer');
    });
  });

  it('keeps answers given before a signal wait when the signal arrives', async () => {
    workflow('durable-workflow', async ctx => {
      const plan = await ctx.waitForUser('Approve the plan?');
      const shipped = await ctx.waitForSignal<string>('shipped');
      return { plan, shipped };
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const waiting = await dispatch(worker, {
      ...activationMetadata(),
      dispatch_mode: 'pull',
      user_response: 'approve',
      pause_index: '0',
    });
    expect(waiting.metadata.pause_reason).toBe('signal');
    expect(JSON.parse(waiting.metadata.step_events)).toMatchObject({ 0: 'approve' });
  });

  it('propagates execution authority to lifecycle records without leaking secrets', async () => {
    workflow('durable-workflow', async ctx => ctx.step('authority', async () => 'done'));
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    const authority = {
      ...activationMetadata(),
      dispatch_mode: 'pull',
      worker_id: 'worker-1',
      lease_attempt: '7',
      assignment_commit_offset: '42',
      workerless_signing_secret: 'must-not-leak',
    };

    await dispatch(worker, authority);

    const expectedAuthority = {
      dispatch_mode: 'pull',
      worker_id: 'worker-1',
      worker_session_id: 'session-1',
      lease_id: 'lease-1',
      lease_attempt: '7',
      assignment_commit_offset: '42',
      run_authority: 'run-authority-1',
      lease_authority: 'lease-authority-1',
    };
    const batchedStarted = native.emitCheckpointBatch.mock.calls
      .flatMap(call => call[0])
      .find((event: any) => event.eventType === 'run.started');
    const directStarted = native.emitCheckpoint.mock.calls.find(
      call => call[1] === 'run.started',
    );
    const startedMetadata = batchedStarted?.metadata ?? directStarted?.[4];
    expect(startedMetadata).toMatchObject(expectedAuthority);
    expect(startedMetadata).not.toHaveProperty('workerless_signing_secret');
    expect(stepCheckpoints(native)).toHaveLength(0);
  });

  it('replays accepted output without executing user code', async () => {
    let executions = 0;
    workflow('durable-workflow', async ctx => ctx.step('charge', async () => {
      executions += 1;
      return 'charged-again';
    }));
    const native = activationNative();
    native.beginActivation.mockImplementation(async (request: any) => ({
      kind: 'REPLAY',
      activationId: await activationId(
        request.projectId,
        request.runId,
        request.parentActivationId,
        ActivationKind.Step,
        request.stableKey,
      ),
      attempt: 1,
      acceptedJournalOffset: 12n,
      replayOutput: encoder.encode('"charged"'),
    }));
    const worker = new Worker('durability-test');
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker);

    expect(response.eventType).toBe('run.completed');
    expect(JSON.parse(response.outputJson)).toBe('charged');
    expect(executions).toBe(0);
    expect(native.completeActivation).not.toHaveBeenCalled();
    // A REPLAY begin appends nothing to the journal and the SDK adds nothing.
    expect(stepCheckpoints(native)).toHaveLength(0);
  });

  it('passes the step input to the body and records it', async () => {
    workflow('durable-workflow', async ctx => ctx.step(
      'charge',
      ({ orderId, amount }) => `${orderId}:${amount}`,
      { input: { orderId: 'o-1', amount: 5 } },
    ));
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker);

    expect(response.eventType).toBe('run.completed');
    expect(JSON.parse(response.outputJson)).toBe('o-1:5');
    const begin = native.beginActivation.mock.calls[0][0];
    expect(JSON.parse(decoder.decode(begin.inputData)).input).toEqual({ orderId: 'o-1', amount: 5 });
  });

  it('runs the body on the input snapshot the step hashed', async () => {
    let seen: unknown;
    workflow('durable-workflow', async ctx => {
      const input: { amount: number; note?: string; card: Uint8Array } = {
        amount: 5,
        note: undefined,
        card: new Uint8Array([1, 2]),
      };
      const pending = ctx.step('charge', value => {
        seen = { amount: value.amount, card: [...value.card], keys: Object.keys(value) };
        return value.amount;
      }, { input });
      // Changed while the begin is in flight: neither the hash nor the body sees it.
      input.amount = 9;
      input.card[0] = 9;
      return pending;
    });
    const native = activationNative();
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker);

    expect(JSON.parse(response.outputJson)).toBe(5);
    expect(seen).toEqual({ amount: 5, card: [1, 2], keys: ['amount', 'card'] });
    const begin = native.beginActivation.mock.calls[0][0];
    expect(JSON.parse(decoder.decode(begin.inputData)).input).toEqual({ amount: 5, card: { 0: 1, 1: 2 } });
  });

  it('fails a replay whose step input changed instead of returning the old output', async () => {
    // Like the runtime: keep each step's first input digest, replay a begin
    // with the same one, and answer a different one with CONFLICT.
    const recorded = new Map<string, { digest: string; output?: Uint8Array }>();
    const native = activationNative({
      beginActivation: vi.fn(async (request: any) => {
        const id = await activationId(
          request.projectId,
          request.runId,
          request.parentActivationId,
          request.kind,
          request.stableKey,
        );
        const digest = btoa(String.fromCharCode(...request.inputDigest));
        const seen = recorded.get(id);
        if (!seen) {
          recorded.set(id, { digest });
          return { kind: 'EXECUTE', activationId: id, attempt: 1, acceptedJournalOffset: 11n, fenceToken: encoder.encode('fence-1') };
        }
        if (seen.digest !== digest) {
          return { kind: 'CONFLICT', activationId: id, attempt: 0, acceptedJournalOffset: 0n };
        }
        return { kind: 'REPLAY', activationId: id, attempt: 1, acceptedJournalOffset: 12n, replayOutput: seen.output };
      }),
      completeActivation: vi.fn(async (request: any) => {
        recorded.get(request.activationId)!.output = request.output;
        return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 12n, replayed: false };
      }),
    });
    let amount = 5;
    let executions = 0;
    workflow('durable-workflow', async ctx => ctx.step('charge', input => {
      executions += 1;
      return input.amount;
    }, { input: { orderId: 'o-1', amount } }));
    const worker = new Worker('durability-test', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;

    expect(JSON.parse((await dispatch(worker)).outputJson)).toBe(5);
    // The same input replays the recorded output without running the body.
    expect(JSON.parse((await dispatch(worker)).outputJson)).toBe(5);
    expect(executions).toBe(1);

    amount = 7;
    const changed = await dispatch(worker);
    expect(changed.eventType).toBe('run.failed');
    expect(changed.error).toContain('stable step key was reused with different input');
    expect(executions).toBe(1);
  });

  it('does not complete the run when completion acknowledgement is lost', async () => {
    let executions = 0;
    workflow('durable-workflow', async ctx => ctx.step('charge', async () => {
      executions += 1;
      return 'charged';
    }));
    const native = activationNative({
      completeActivation: vi.fn(async () => {
        throw new ActivationError(
          ActivationErrorCode.UnknownOutcome,
          'completion acknowledgement was lost',
        );
      }),
    });
    const worker = new Worker('durability-test');
    (worker as any).nativeWorker = native;

    const response = await dispatch(worker);

    expect(executions).toBe(1);
    expect(response.eventType).toBe('run.failed');
    expect(response.error).toContain('completion acknowledgement was lost');
  });

  it('fails before user code when negotiated native activation methods are unavailable', async () => {
    let executions = 0;
    workflow('durable-workflow', async ctx => ctx.step('charge', async () => {
      executions += 1;
      return 'charged';
    }));
    const worker = new Worker('durability-test');
    (worker as any).nativeWorker = { queueEvent: vi.fn(), emitCheckpoint: vi.fn() };

    const response = await dispatch(worker);

    expect(executions).toBe(0);
    expect(response.eventType).toBe('run.failed');
    expect(response.error).toContain('native worker method beginActivation is unavailable');
  });
});

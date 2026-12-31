import { describe, expect, it, vi } from 'vitest';
import {
  ActivationClient,
  ActivationDecision,
  ActivationTransport,
  BeginActivationRequest,
  NativeActivationTransport,
  activationId,
} from '../activation.js';
import { runChildWorkflow } from '../child-workflow.js';
import { ContextImpl } from '../context.js';
import {
  ActivationError,
  ActivationErrorCode,
  ConnectionError,
  SagaCompensationError,
  ToolCannotPauseError,
} from '../errors.js';
import { isControlFlow } from '../control-flow.js';
import { step } from '../step.js';
import { Tool } from '../tool.js';
import { saga } from '../workflow-utils.js';

const encoder = new TextEncoder();

type Failure = { errorCode: string; errorData?: Uint8Array };

/** Runs calls and keeps the failures they record. As a replay, it answers each call with its recorded failure. */
class FailureJournal implements ActivationTransport {
  failures = new Map<string, Failure>();
  replaying = false;

  async begin(request: BeginActivationRequest): Promise<ActivationDecision> {
    const id = await activationId(
      request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey,
    );
    const failure = this.failures.get(id) ?? this.failures.get(request.stableKey);
    if (this.replaying && failure) {
      return {
        kind: 'UNKNOWN_OUTCOME', activationId: id, attempt: 0, acceptedJournalOffset: 9n,
        message: failure.errorCode, ...failure,
      };
    }
    return { kind: 'EXECUTE', activationId: id, attempt: 1, acceptedJournalOffset: 7n, fenceToken: encoder.encode('fence') };
  }

  async complete(request: Parameters<ActivationTransport['complete']>[0]) {
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 8n };
  }

  async fail(request: Parameters<ActivationTransport['fail']>[0]) {
    this.failures.set(request.activationId, { errorCode: request.errorCode, errorData: request.errorData });
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 8n, status: 'FAILED' };
  }
}

function context(journal: ActivationTransport): ContextImpl {
  return new ContextImpl('inv-1', 'run-1', 0, 'refunds', {
    storage: 'memory',
    activationClient: new ActivationClient(journal),
    metadata: {
      durable_activation_v1: 'true',
      component_type: 'workflow',
      project_id: 'project-1',
      component_name: 'refunds',
      worker_session_id: 'worker-1',
      run_authority: 'run-authority',
      lease_authority: 'lease-authority',
      activation_definition_version: 'v1',
      activation_artifact_sha256: '00'.repeat(32),
      activation_definition_config: '["object",[]]',
    },
  });
}

async function thrown(work: () => Promise<unknown>): Promise<any> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to fail');
}

class CardDeclined extends Error {}

const decline = () => { throw new CardDeclined('card declined'); };

describe('a recorded failure', () => {
  it.each([
    ['a step', 'STEP_FAILED', (ctx: ContextImpl, body: () => unknown) => ctx.step('charge', body as () => string)],
    ['a declared step', 'STEP_FAILED', (ctx: ContextImpl, body: () => unknown) => ctx.step(step('charge', async () => body()))],
    ['a tool', 'TOOL_FAILED', (ctx: ContextImpl, body: () => unknown) =>
      new Tool('charge', 'Charge a card', async () => body()).invoke(ctx, {}, 'call-1')],
  ])('is raised again by %s, without running it', async (_name, code, call) => {
    const journal = new FailureJournal();
    const body = vi.fn(decline);
    expect(await thrown(() => call(context(journal), body))).toBeInstanceOf(CardDeclined);

    journal.replaying = true;
    const replayed = await thrown(() => call(context(journal), body));
    expect(replayed).toBeInstanceOf(Error);
    expect(replayed).not.toBeInstanceOf(ActivationError);
    expect(replayed).toMatchObject({ name: 'Error', message: 'card declined', code });
    expect(replayed.constructor.name).toBe('CardDeclined');
    expect(isControlFlow(replayed)).toBe(false);
    expect(body).toHaveBeenCalledOnce();
  });

  it('is raised again by a child workflow', async () => {
    const journal = new FailureJournal();
    journal.replaying = true;
    journal.failures.set('child-workflow:settle:0', {
      errorCode: 'CHILD_FAILED',
      errorData: encoder.encode(JSON.stringify({ message: 'ledger closed', type: 'RunError' })),
    });
    const handler = vi.fn();
    expect(await thrown(() => runChildWorkflow(context(journal), 'settle', {}, handler)))
      .toMatchObject({ name: 'RunError', message: 'ledger closed', code: 'CHILD_FAILED' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('takes a workflow that catches it down the same branch', async () => {
    const journal = new FailureJournal();
    const workflow = async (ctx: ContextImpl) => {
      try {
        return await ctx.step('charge', decline);
      } catch (error) {
        if (isControlFlow(error)) throw error;
        return (error as Error).message === 'card declined' ? 'ask for another card' : 'give up';
      }
    };
    const recorded = await workflow(context(journal));
    journal.replaying = true;
    expect(recorded).toBe('ask for another card');
    expect(await workflow(context(journal))).toBe(recorded);
  });

  it('is recorded under its own class when it fails the step around it', async () => {
    const journal = new FailureJournal();
    const charge = vi.fn(decline);
    const run = () => thrown(() => {
      const ctx = context(journal);
      return ctx.step('outer', () => ctx.step('charge', charge));
    });
    const outer = () => JSON.parse(new TextDecoder().decode([...journal.failures.values()].at(-1)!.errorData));
    await run();
    expect(journal.failures.size).toBe(2);
    expect(outer()).toEqual({ message: 'card declined', type: 'CardDeclined', name: 'Error' });

    // The worker stopped before it recorded that the outer step failed.
    journal.failures.delete([...journal.failures.keys()].at(-1)!);
    journal.replaying = true;
    await run();
    expect(charge).toHaveBeenCalledOnce();
    expect(journal.failures.size).toBe(2);
    expect(outer()).toEqual({ message: 'card declined', type: 'CardDeclined', name: 'Error' });
  });

  it('rolls a saga back', async () => {
    const journal = new FailureJournal();
    const refund = vi.fn(async () => {});
    await thrown(() => context(journal).step('ship', decline));
    journal.replaying = true;
    const ctx = context(journal);
    const error = await thrown(() => saga(ctx as any, [
      [async () => 'charged', refund],
      [async () => ctx.step('ship', decline), async () => {}],
    ]));
    expect(error.message).toBe('card declined');
    expect(refund).toHaveBeenCalledOnce();
  });

  it.each([
    ['a built-in error', () => new TypeError('not a number')],
    ['an SDK error', () => new ConnectionError('refused')],
    ['an SDK error whose name is its parent\'s', () => new ToolCannotPauseError('ask', 'cannot pause here')],
    ['an SDK error that holds others', () => new SagaCompensationError(new Error('first'), [new Error('second')])],
    ['a thrown string', () => 'plain text'],
  ])('keeps the class and text of %s', async (_name, make) => {
    const journal = new FailureJournal();
    const run = () => thrown(() => context(journal).step('work', () => { throw make(); }));
    const first = await run();
    journal.replaying = true;
    const replayed = await run();
    expect(String(replayed)).toBe(String(first));
    expect(Object.getPrototypeOf(replayed)).toBe(Object.getPrototypeOf(first));
    if (first instanceof ToolCannotPauseError) expect(replayed.code).toBe(first.code);
    if (first instanceof AggregateError) expect(replayed.errors).toEqual([]);
  });

  it('keeps the name of a step timeout', async () => {
    const journal = new FailureJournal();
    const slow = step('slow', (ctx: any) => new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve())), { timeoutMs: 5 });
    const first = await thrown(() => context(journal).step(slow));
    journal.replaying = true;
    const replayed = await thrown(() => context(journal).step(slow));
    expect(first.name).toBe('TimeoutError');
    expect(replayed.name).toBe(first.name);
    expect(String(replayed)).toBe(String(first));
  });

  const recorded = (journal: FailureJournal) =>
    JSON.parse(new TextDecoder().decode([...journal.failures.values()].at(-1)!.errorData));
  class Named extends Error { override name = 'Named'; }
  class Renamed extends TypeError { override name = 'BadCard'; }

  it.each<[string, () => unknown, object]>([
    ['a class that never sets it', () => new CardDeclined('no'), { message: 'no', type: 'CardDeclined', name: 'Error' }],
    ['a class that sets another one', () => new Renamed('no'), { message: 'no', type: 'Renamed', name: 'BadCard' }],
    ['a built-in error that was given one', () => Object.assign(new TypeError('no'), { name: 'BadCard' }), { message: 'no', type: 'TypeError', name: 'BadCard' }],
    // Nothing to save: the class name says it.
    ['a class that sets its own', () => new Named('no'), { message: 'no', type: 'Named' }],
    ['a built-in error', () => new TypeError('no'), { message: 'no', type: 'TypeError' }],
    ['an SDK error', () => new ConnectionError('no'), { message: 'no', type: 'ConnectionError' }],
    // Not a name to give back.
    ['a name that is empty', () => Object.assign(new Error('no'), { name: '' }), { message: 'no', type: 'Error' }],
    ['a name that is not text', () => Object.assign(new Error('no'), { name: 7 }), { message: 'no', type: 'Error' }],
    ['a thrown string', () => 'no', { message: 'no', type: 'string' }],
  ])('saves the name of %s only when it differs from the class', async (_name, make, saved) => {
    const journal = new FailureJournal();
    const run = () => thrown(() => context(journal).step('work', () => { throw make(); }));
    const first = await run();
    expect(recorded(journal)).toEqual(saved);
    journal.replaying = true;
    const replayed = await run();
    if (typeof first.name === 'string' && first.name) {
      expect(replayed.name).toBe(first.name);
      expect(String(replayed)).toBe(String(first));
    }
  });

  it.each([
    ['CardDeclined', 'CardDeclined'],
    ['Error', 'Error'],
    ['ToolCannotPauseError', 'ConfigurationError'],
  ])('uses the class name for a %s recorded before names were saved', async (type, name) => {
    const journal = new FailureJournal();
    journal.replaying = true;
    journal.failures.set('step:charge:0', {
      errorCode: 'STEP_FAILED', errorData: encoder.encode(JSON.stringify({ message: 'no', type })),
    });
    expect(await thrown(() => context(journal).step('charge', decline))).toMatchObject({ name, message: 'no' });
  });

  it.each<[string, Failure]>([
    ['the worker was lost mid-call', { errorCode: 'WORKER_LOST', errorData: encoder.encode('{"message":"lease expired"}') }],
    ['the runtime sends no error', { errorCode: 'STEP_FAILED' }],
    ['the error has no message', { errorCode: 'STEP_FAILED', errorData: encoder.encode('{"type":"Error"}') }],
    ['the error is null', { errorCode: 'STEP_FAILED', errorData: encoder.encode('null') }],
    ['the error can\'t be read', { errorCode: 'STEP_FAILED', errorData: encoder.encode('{') }],
  ])('stays an unknown outcome when %s', async (_name, failure) => {
    const journal = new FailureJournal();
    journal.replaying = true;
    journal.failures.set('step:charge:0', failure);
    const error = await thrown(() => context(journal).step('charge', decline));
    expect(error).toBeInstanceOf(ActivationError);
    expect(error.code).toBe(ActivationErrorCode.UnknownOutcome);
    expect(error.message).toMatch(new RegExp(`: ${failure.errorCode}$`));
  });

  it('is raised when the runtime decides a step write with it', async () => {
    const journal = new FailureJournal();
    const id = await activationId('project-1', 'run-1', '', 1, 'step:charge:0');
    const transport = Object.assign(journal, {
      write: async () => ({
        outcome: 'DECIDED' as const, activationId: id, attempt: 1, acceptedJournalOffset: 9n, status: 'FAILED',
        decision: {
          kind: 'UNKNOWN_OUTCOME' as const, activationId: id, attempt: 0, acceptedJournalOffset: 9n,
          message: 'STEP_FAILED', errorCode: 'STEP_FAILED',
          errorData: encoder.encode('{"message":"card declined","type":"CardDeclined"}'),
        },
      }),
    });
    const ctx = context(transport);
    ctx.setActivationClient(new ActivationClient(transport, undefined, { stepWrites: true }));
    expect(await thrown(() => ctx.step('charge', () => 'charged')))
      .toMatchObject({ name: 'CardDeclined', message: 'card declined', code: 'STEP_FAILED' });
  });

  it('comes through the native worker, on a begin and on a decided write', async () => {
    const decision = {
      kind: 'UNKNOWN_OUTCOME', activationId: 'actv1_a', attempt: 0, acceptedJournalOffset: '9',
      message: 'STEP_FAILED', errorCode: 'STEP_FAILED', errorData: Buffer.from('{"message":"card declined"}'),
    };
    const transport = new NativeActivationTransport({
      beginActivation: async () => decision,
      completeActivation: async () => ({}),
      failActivation: async () => ({}),
      writeActivation: async () => ({
        outcome: 'DECIDED', activationId: 'actv1_a', attempt: 1, acceptedJournalOffset: '9', status: 'FAILED', decision,
      }),
    } as any);
    const begun = await transport.begin({} as BeginActivationRequest);
    const written = await transport.write!({} as any);
    for (const got of [begun, written.decision!]) {
      expect(got.errorCode).toBe('STEP_FAILED');
      expect(new TextDecoder().decode(got.errorData)).toBe('{"message":"card declined"}');
    }
  });
});

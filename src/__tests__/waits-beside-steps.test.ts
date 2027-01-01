import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '../types.js';
import { WorkflowRegistry } from '../workflow.js';
import { RecordedRun } from './recorded-run.js';

type Ctx = Context & Record<string, any>;
const never = () => new Promise<never>(() => {});

beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  WorkflowRegistry.clear();
});

/** What a worker answers, and whether the step beside the wait had ended by then. */
async function beside(recorded: { mode: 'pull' | 'push'; recovers: boolean }, program: (ctx: Ctx, slow: () => Promise<null>) => Promise<unknown>) {
  let hasEnded = false;
  let end = () => {};
  const slow = async () => {
    await new Promise<void>(resolve => { end = resolve; setTimeout(resolve, 400); });
    hasEnded = true;
    return null;
  };
  const response = await new RecordedRun((_run, ctx) => program(ctx, slow), recorded).dispatch({ canLose: false });
  const before = hasEnded;
  end();
  return [response.eventType, before];
}

const workers = (['pull', 'push'] as const).flatMap(mode => [true, false].map(recovers => ({ mode, recovers })));
describe.each(workers)('beside a step, on a $mode worker (state comes back: $recovers)', worker => {
  it.each<[string, (ctx: Ctx) => Promise<unknown>]>([
    ['a question', ctx => ctx.waitForUser('Go on?')],
    ['a wait for a signal', ctx => ctx.waitForSignal('go')],
  ])('%s goes out at once', async (_name, wait) => {
    expect(await beside(worker, (ctx, slow) => Promise.all([ctx.step('slow', slow), wait(ctx)]))).toEqual(['workflow.paused', false]);
    expect(await beside(worker, ctx => Promise.race([ctx.step('never', never), wait(ctx)]))).toEqual(['workflow.paused', false]);
  });

  it('a long sleep pauses the run after the step, and a short one ends a race here', async () => {
    expect(await beside(worker, (ctx, slow) => Promise.all([ctx.step('slow', slow), ctx.sleep(60_000)]))).toEqual(['workflow.paused', true]);
    expect(await beside(worker, ctx => Promise.race([ctx.step('never', never), ctx.sleep(30)]))).toEqual(['run.completed', false]);
  });
});

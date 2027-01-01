/**
 * What a branch of a workflow called before a step.
 *
 * Without durable steps, a step is known by its name and its number. Branches
 * that call a step of one name can come in another order after a pause, and
 * would then get each other's results. For a step that asked a person a
 * question, that is the answer to another question. So what came before it is
 * saved with its result.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { digestOf } from './digest.js';

/** A step or an agent's run by its name and number, or a question by the answer it got, once it has one. */
export interface Call { label?: string; number?: number }

/** One call, and the one before it in the same branch. */
interface Trail { owner: object; call: Call; before?: Trail }

/** The calls before a step: of steps and agents, how many questions, and which answers those got. */
export interface Before { calls: string; questions: number; answers: number[] }

const trails = new AsyncLocalStorage<Trail>();

/**
 * Note a call of the branch that is running. Must be called before anything is
 * awaited, so that the branch goes on with it. Branches started one after
 * another also see the first calls of those before them, in the same order in
 * every attempt.
 */
export function noteCall(owner: object, call: Call): Call {
  const before = trails.getStore();
  try {
    trails.enterWith({ owner, call, before: before?.owner === owner ? before : undefined });
  } catch {
    // Some edge runtimes can't do this. There, a step is known by its name and number only.
  }
  return call;
}

/** The calls noted before the running one. To be read at once, like {@link noteCall}. */
export function callsBefore(owner: object): Call[] {
  const calls: Call[] = [];
  for (let trail = trails.getStore(); trail?.owner === owner; trail = trail.before) calls.push(trail.call);
  return calls;
}

export async function describeCalls(calls: Call[]): Promise<Before> {
  const questions = calls.filter(call => call.label === undefined);
  return {
    calls: await digestOf(calls.flatMap(call => call.label ?? []).sort()),
    questions: questions.length,
    answers: questions.flatMap(call => call.number ?? []).sort((a, b) => a - b),
  };
}

/**
 * Whether two branches did the same. The order doesn't count, because steps
 * started together can be in any. A question without an answer yet, of a branch
 * beside this one, can be any question.
 */
export function sameCalls(a: Before, b: Before): boolean {
  return a.calls === b.calls && a.questions === b.questions
    && new Set([...a.answers, ...b.answers]).size <= a.questions;
}

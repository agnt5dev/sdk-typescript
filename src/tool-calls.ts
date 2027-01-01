/** Running the tool calls of one model reply together. */

import { AsyncLocalStorage } from 'node:async_hooks';

import { isControlFlow } from './control-flow.js';
import type { ToolCall } from './lm.js';
import type { Tool } from './tool.js';
import type { Context } from './types.js';

/** What an agent used as a tool needs of the calls beside it. */
export interface NestedAgentUse {
  /** False when the agent, or one it can run, holds a tool that must keep its place. */
  canOverlap: boolean;
  /** The sandboxes it brings, each closed when a run of its agent ends. */
  sandboxes: Set<object>;
}

export interface NestedAgent {
  /** @internal */
  nestedUse(seen?: Set<object>): NestedAgentUse;
}

/**
 * The record key a child agent takes instead of counting for one itself.
 * Children of one name are numbered, and those that run together can get there
 * in any order.
 */
interface ChildReservation {
  agent: NestedAgent;
  stableKey?: string;
  taken: boolean;
}

const reservations = new AsyncLocalStorage<ChildReservation>();

export function withChildReservation<T>(
  agent: NestedAgent,
  stableKey: string | undefined,
  run: () => T,
): T {
  return reservations.run({ agent, stableKey, taken: false }, run);
}

/** What was reserved for this run of `agent`, once: an agent nested inside it counts for its own. */
export function takeChildReservation(agent: NestedAgent): { stableKey?: string } | undefined {
  const reservation = reservations.getStore();
  if (!reservation || reservation.taken || reservation.agent !== agent) return undefined;
  reservation.taken = true;
  return reservation;
}

/** One tool call of a reply, from its start to how it ended. */
export interface ToolCallRun {
  index: number;
  call: ToolCall;
  tool?: Tool;
  correlationId: string;
  /** Whether the runtime records the call, so the agent sends no events for it. */
  journaled: boolean;
  /** Runs the call. Unset when there is nothing to run. */
  start?: () => Promise<any>;
  /** The agent this call runs, and what with, when it runs one. */
  child?: { agent: NestedAgent; args: any };
  outcome?: { result: any } | { error: unknown };
}

/**
 * Whether a replay matches this run's work by the order it happened in.
 * Without a record for each tool call, what a tool does is counted along with
 * the rest of the run, so calls that overlap could swap places. That holds for
 * local contexts too: their steps and answers can be given to a later attempt.
 * Only the context an agent makes for itself is done with after the run.
 */
export function replaysByPosition(ctx: Context): boolean {
  return (ctx as any).runsOnce !== true;
}

function canOverlap(
  call: ToolCall,
  tool: Tool | undefined,
  ctx: Context,
  idCounts: Map<string, number>,
  nested: NestedAgentUse | undefined,
  own: Set<object>,
): boolean {
  if (!tool) return true; // Only gives the model an error.
  if (tool.waitsForUser || tool.confirmation || tool.runsInOrder) return false;
  const metadata = ctx.metadata ?? {};
  // An eval places its faults by counting calls.
  if (metadata['agnt5.eval.tool_faults'] || metadata.agnt5_eval_tool_faults) return false;
  const recorded = metadata.durable_activation_v1 === 'true';
  if (!recorded && replaysByPosition(ctx)) return false;
  // The child agent has its own record. One that brings a sandbox the caller
  // uses works in the files the other calls use, and may then close it.
  if (nested) return nested.canOverlap && ![...nested.sandboxes].some(sandbox => own.has(sandbox));
  if (!tool.durable) return false;
  // The id names the record, so two calls that share one share a record.
  return !recorded || (!!call.id && idCounts.get(call.id) === 1);
}

/**
 * Split a reply's calls into groups that run one after another. The calls of a
 * group run together. A call that must keep its place, such as one that asks a
 * person or hands off, is a group of its own, so the calls before it have
 * finished and those after it haven't started. With a `limit` of 1 every call is.
 */
export function groupToolCalls(
  calls: ToolCall[],
  tools: Map<string, Tool>,
  ctx: Context,
  limit?: number,
): Array<Array<{ index: number; call: ToolCall }>> {
  const idCounts = new Map<string, number>();
  for (const { id } of calls) if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);

  // The sandboxes the agent's own tools work in.
  const own = new Set<object>([(ctx as any).sandbox, ...[...tools.values()].map(tool => tool.sandbox)].filter(Boolean));

  const groups: Array<Array<{ index: number; call: ToolCall }>> = [];
  // The sandboxes in use in the last group, unset if nothing may join it.
  let inUse: Set<object> | undefined;
  calls.forEach((call, index) => {
    const tool = tools.get(call.name);
    const nested = tool?.wrappedAgent?.nestedUse();
    const sandboxes = nested?.sandboxes ?? new Set<object>();
    const together = limit !== 1 && canOverlap(call, tool, ctx, idCounts, nested, own);
    if (together && inUse && ![...sandboxes].some(sandbox => inUse!.has(sandbox))) {
      groups[groups.length - 1].push({ index, call });
      for (const sandbox of sandboxes) inUse.add(sandbox);
    } else {
      groups.push([{ index, call }]);
      inUse = together ? new Set(sandboxes) : undefined;
    }
  });
  return groups;
}

function handsOff(run: ToolCallRun): boolean {
  const result = run.outcome && 'result' in run.outcome ? run.outcome.result : undefined;
  return !!(result && typeof result === 'object' && result._handoff);
}

/** Runs what it is given in that order, at most `limit` at once. */
function atMost(limit: number): <T>(start: () => Promise<T>) => Promise<T> {
  let free = limit;
  const waiting: Array<() => void> = [];
  return async start => {
    if (free > 0) free--;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await start();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

/**
 * Run the calls together, at most `limit` at once, and give each as it
 * finishes, or, `inOrder`, once it and every call before it has. One call
 * failing doesn't stop the others: a call cut short may have done its work,
 * and a retry of the run couldn't tell.
 */
export async function* finishedToolCalls(
  runs: ToolCallRun[],
  inOrder: boolean,
  limit = Infinity,
): AsyncGenerator<ToolCallRun, void, undefined> {
  const inSlot = atMost(limit);
  const pending = new Map(runs.map(run => [run, (async () => {
    const { start } = run;
    try {
      run.outcome ??= { result: start && await inSlot(start) };
    } catch (error) {
      run.outcome = { error };
    }
    return run;
  })()]));
  // A handoff ends the run, so it comes after every other call.
  const handoffs: ToolCallRun[] = [];
  while (pending.size > 0) {
    const run = await (inOrder ? pending.values().next().value! : Promise.race(pending.values()));
    pending.delete(run);
    if (handsOff(run)) handoffs.push(run);
    else yield run;
  }
  yield* handoffs.sort((a, b) => a.index - b.index);
}

/**
 * The error that stops the run when some of a group's calls ended in one. A
 * pause outranks a failure: the run comes back to the failure afterwards.
 */
export function firstStop(stops: Map<number, unknown>): unknown {
  const ordered = [...stops].sort(([a], [b]) => a - b).map(([, error]) => error);
  return ordered.find(isControlFlow) ?? ordered[0];
}

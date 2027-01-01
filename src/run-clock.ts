import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ActivationClient,
  ActivationKind,
  ActivationRecoveryPolicy,
  activationRequestFromContext,
  currentActivation,
  nextActivationOrdinal,
} from './activation.js';
import { decodeCheckpointOutput, encodeCheckpointOutput } from './activation-output.js';
import { getCurrentContext } from './async-context.js';
import { throwIfAborted } from './cancellation.js';
import { ActivationError, ActivationErrorCode } from './errors.js';

/** What names a recorded read in the run: its kind and name, before its position. */
const NAMESPACE = 'now:clock';
const NS_PER_MS = 1_000_000n;
const I64_MAX = 2n ** 63n - 1n;

/** The steady clock, which a wrong or changed machine clock doesn't move. */
export const steadyNowMs = (): number => performance.now();

/** The time `ns` nanoseconds after the epoch, to the millisecond. */
export const instant = (ns: bigint): Date => new Date(Number(ns / NS_PER_MS));

function runTimeNs(metadata?: Record<string, string>): bigint | undefined {
  const value = metadata?.run_time_ns;
  // BigInt() also takes signs, spaces, an empty string and hex.
  if (typeof value !== 'string' || !/^[0-9]{1,19}$/.test(value)) return undefined;
  const ns = BigInt(value);
  return ns > I64_MAX ? undefined : ns;
}

/** One dispatch's clock. The run's time never goes back between its reads. */
export class RunClock {
  private readonly runTimeNs?: bigint;
  private lastNs = 0n;
  private reads = 0;

  /** `arrivedMs` is the steady clock when the run's time was handed over. */
  constructor(metadata?: Record<string, string>, private readonly arrivedMs = steadyNowMs()) {
    this.runTimeNs = runTimeNs(metadata);
  }

  /**
   * The run's time now, cut to the millisecond as it is recorded, so the first
   * read returns exactly what a replay of it does.
   */
  read(): bigint {
    const now = this.runTimeNs === undefined
      ? BigInt(Date.now()) * NS_PER_MS
      : this.runTimeNs + BigInt(Math.round((steadyNowMs() - this.arrivedMs) * 1e6));
    this.observe(now - now % NS_PER_MS);
    return this.lastNs;
  }

  /** Take `ns` as read, so no later read is before it. */
  observe(ns: bigint): void {
    if (ns > this.lastNs) this.lastNs = ns;
  }

  nextOrdinal(): number {
    return this.reads++;
  }
}

const enclosingStep = new AsyncLocalStorage<EnclosingStep>();

interface EnclosingStep {
  path: string;
  /** What the versions before had as the path. */
  oldPath: string;
  reads: number;
  activation: unknown;
}

/**
 * Run a step's body with a count of its own for the reads inside it. A replayed
 * step skips its body, which must not shift the reads after it. Only for steps
 * remembered by name, or by an entity: an activation keeps its own count.
 */
export function runCountingReads<T>(path: string, body: () => T, oldPath = path): T {
  return enclosingStep.run({ path, oldPath, reads: 0, activation: currentActivation() }, body);
}

const childCounts = new WeakMap<object, number>();

/**
 * Run a child workflow that has no run of its own, with a count of its own for
 * the reads inside it. Its name counts the children started from the same
 * place, so one inside a step that a replay skips doesn't rename the others.
 */
export function runChildCountingReads<T>(ctx: object, body: () => T): T {
  const step = enclosingStep.getStore();
  // A function's context can be a wrapper, so count on the run's own.
  const run = step ?? getCurrentContext()?.executionContext ?? currentCaller() ?? ctx;
  const child = childCounts.get(run) ?? 0;
  childCounts.set(run, child + 1);
  const under = (path?: string) => `${path === undefined ? '' : `${path}/`}child:${child}`;
  return runCountingReads(under(step?.path), body, under(step?.oldPath));
}

/** Run a step's body as {@link runCountingReads} does, named under what it is inside. */
export function runNestedCountingReads<T>(path: string, body: () => T, oldPath = path): T {
  const step = enclosingStep.getStore();
  return step ? runCountingReads(`${step.path}/${path}`, body, `${step.oldPath}/${oldPath}`)
    : runCountingReads(path, body, oldPath);
}

/** The run a serverless handler is called for. */
interface CallingRun {
  now(): Promise<Date>;
  runId?: string;
  metadata?: Record<string, string>;
}

const callingRun = new AsyncLocalStorage<CallingRun>();

/**
 * Run a serverless handler so that entity methods it calls read its time, and
 * the runs it starts name it as their parent. The
 * propagated context would do, but model calls and the framework integrations
 * act on that one too, and serverless runs don't record those.
 */
export function runAsCaller<T>(run: CallingRun, body: () => T): T {
  return callingRun.run(run, body);
}

/** The serverless run the current code was called in. */
export const currentCaller = () => callingRun.getStore();

/** `ctx.now()` where the runtime records the run's steps, or nothing does. */
export async function readRunTime(
  ctx: {
    invocationId: string;
    runId: string;
    serviceName: string;
    metadata?: Record<string, string>;
    signal?: AbortSignal;
  },
  clock: RunClock,
  client: ActivationClient | undefined,
): Promise<Date> {
  throwIfAborted(ctx.signal);
  if (!client) {
    if (ctx.metadata?.durable_activation_v1 === 'true') {
      throw new ActivationError(
        ActivationErrorCode.DurabilityUnavailable,
        'runtime negotiated durable_activation_v1 but no activation client is available',
      );
    }
    return instant(clock.read());
  }
  // A step that began inside the entity's step has its own activation, and count.
  const step = enclosingStep.getStore();
  const position = step && step.activation === currentActivation()
    ? positionIn(step)
    : `${NAMESPACE}:${nextActivationOrdinal(NAMESPACE) ?? clock.nextOrdinal()}`;
  const request = activationRequestFromContext(ctx, {
    kind: ActivationKind.Step,
    stableKey: position,
    input: null,
    recoveryPolicy: ActivationRecoveryPolicy.DurableSteps,
    displayName: 'now',
  });
  const { result } = await client.run<string>(request, async () => String(clock.read()), {
    runId: ctx.runId,
    encodeOutput: encodeCheckpointOutput,
    decodeOutput: value => decodeCheckpointOutput<string>(value),
    latencyMs: () => 0,
    runsCode: false,
  });
  return observed(clock, result);
}

/**
 * `ctx.now()` where steps are remembered by name, so the name holds the read's
 * position. Inside a step, `record` also gets the name the versions before used.
 */
export async function readRunTimeByName(
  clock: RunClock,
  record: (name: string, read: () => string, oldName?: string) => Promise<string>,
): Promise<Date> {
  const step = enclosingStep.getStore();
  const read = () => String(clock.read());
  if (!step) return observed(clock, await record(`${NAMESPACE}:${clock.nextOrdinal()}`, read));
  const name = positionIn(step);
  return observed(clock, await record(name, read, step.oldPath + name.slice(step.path.length)));
}

/** Whether a name is that of a read inside a step. */
export const isReadInStep = (name: string): boolean => name.includes(`/${NAMESPACE}:`);

const positionIn = (step: EnclosingStep) => `${step.path}/${NAMESPACE}:${step.reads++}`;

/** Recorded as text, because nanoseconds don't fit a number. */
function observed(clock: RunClock, recorded: string): Date {
  const ns = BigInt(recorded);
  clock.observe(ns);
  return instant(ns);
}

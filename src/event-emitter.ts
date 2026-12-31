/**
 * EventEmitter routes events to the platform via NAPI Worker methods.
 *
 * Mirrors Python SDK's EventEmitter (events.py):
 * - Consecutive lifecycle checkpoints → one acknowledged AppendBatch
 * - Terminal/correctness checkpoints → acknowledged append
 * - SSE-only events → JournalEventQueue → flush task
 */

import type { BaseEvent } from './events.js';
import { isCheckpointEvent, progressUpdate } from './events.js';
import { ProgressReporter } from './progress.js';
import type { ProgressReport } from './progress.js';

/** Where a progress report sits in the run's event tree. */
export interface ProgressSource {
  name: string;
  correlationId: string;
  parentCorrelationId: string | null;
}

const EXECUTION_AUTHORITY_METADATA_KEYS = [
  'dispatch_mode',
  'worker_id',
  'worker_session_id',
  'lease_id',
  'lease_attempt',
  'assignment_commit_offset',
] as const;

const TERMINAL_EVENT_TYPES = new Set([
  'run.completed',
  'run.failed',
  'run.cancelled',
  'workflow.completed',
  'workflow.failed',
  'workflow.paused',
]);

// `workflow.step.` stays for the legacy (non-durable) step path; durable
// activations are journaled by the runtime and never emitted by the SDK.
const IMMEDIATE_ACK_PREFIXES = [
  'workflow.step.',
  'workflow.state.',
  'approval.',
];

// Namespaces of the events the SDK itself writes. Anything else came from the
// application through ctx.emit, usually to report progress to someone
// following the run, so it is written when emitted rather than batched until
// the next lifecycle boundary.
const SDK_EVENT_NAMESPACES = new Set([
  'agent', 'approval', 'checkpoint', 'function', 'lm', 'log', 'mcp', 'output',
  'progress', 'run', 'session', 'skill', 'state', 'step', 'stream', 'tool',
  'tool_call', 'workflow',
]);

function isApplicationEvent(eventType: string): boolean {
  return !SDK_EVENT_NAMESPACES.has(eventType.split('.', 1)[0]);
}

function requiresImmediateAcknowledgement(eventType: string): boolean {
  return (
    TERMINAL_EVENT_TYPES.has(eventType) ||
    IMMEDIATE_ACK_PREFIXES.some(prefix => eventType.startsWith(prefix)) ||
    isApplicationEvent(eventType)
  );
}

interface PendingCheckpoint {
  runId: string;
  eventType: string;
  eventData: string;
  sequenceNumber: number;
  metadata: Record<string, string>;
  sourceTimestampNs: number;
}

/**
 * Convert camelCase key to snake_case.
 */
function toSnakeCase(key: string): string {
  return key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
}

/**
 * Serialize a BaseEvent to a full JSON string matching Python SDK's event.to_dict().
 *
 * Python sends ALL fields (event_type, correlation_id, name, etc.) in the event data.
 * The EE/Studio UI needs these fields (especially correlation_id) to link events
 * to the correct run lifecycle. Keys are converted from camelCase to snake_case.
 */
function serializeEvent(event: BaseEvent): string {
  const payload: Record<string, any> = {};

  for (const [key, value] of Object.entries(event)) {
    // Convert BigInt to Number for JSON serialization
    const serializedValue = typeof value === 'bigint' ? Number(value) : value;
    payload[toSnakeCase(key)] = serializedValue;
  }

  return JSON.stringify(payload);
}

export interface EventEmitterOptions {
  /** Validate a terminal after earlier checkpoint writes, before authoring it. */
  beforeTerminal?: (event: BaseEvent) => Promise<void>;
  /**
   * The runtime negotiated `pull_completion_lifecycle_v1` for this pull run:
   * non-terminal lifecycle checkpoints are queued for sdk-core to hold and
   * carry inside CompleteJob instead of being acknowledged one RPC at a time.
   * Immediate-acknowledgement events (terminals, steps, activations,
   * approvals, entity state) keep their own RPC; sdk-core flushes held
   * events before each of them, so journal order still follows execution.
   */
  deferLifecycle?: boolean;
}

export class EventEmitter {
  private runId: string;
  private baseMetadata: Record<string, string>;
  private sequence = 0;
  private lastTimestampNs = 0n;
  private nativeWorker: any = null;
  private pendingCheckpoints: PendingCheckpoint[] = [];
  private hasQueuedTransient = false;
  private emissionChain: Promise<void> = Promise.resolve();
  private readonly deferLifecycle: boolean;
  private readonly beforeTerminal?: EventEmitterOptions['beforeTerminal'];
  private progressReporter?: ProgressReporter<ProgressSource>;
  /** The run ended (terminal, flush or cancel): no more progress. */
  private progressEnded = false;
  /** The run was cancelled elsewhere: no progress record goes out, not even one in flight. */
  private progressDiscarded = false;
  /** This attempt no longer owns the run: none of its events go out. */
  private discarded = false;

  constructor(
    runId: string,
    baseMetadata: Record<string, string> = {},
    options: EventEmitterOptions = {},
  ) {
    this.runId = runId;
    this.baseMetadata = baseMetadata;
    this.deferLifecycle = options.deferLifecycle === true;
    this.beforeTerminal = options.beforeTerminal;
  }

  /** Whether non-terminal lifecycle checkpoints ride in CompleteJob. */
  get defersLifecycle(): boolean {
    return this.deferLifecycle;
  }

  /**
   * Set the NAPI Worker reference for event emission.
   * Must be called before emit() — events are silently dropped without a worker.
   */
  setWorker(nativeWorker: any): void {
    this.nativeWorker = nativeWorker;
  }

  /**
   * Emit an event to the platform.
   *
   * Consecutive lifecycle events are coalesced into one acknowledged batch.
   * Before a transient frame is queued, that batch is persisted so lifecycle
   * boundaries cannot be overtaken. A checkpoint following transient output
   * remains an immediate ordering barrier.
   */
  emit(event: BaseEvent): Promise<void> {
    if (TERMINAL_EVENT_TYPES.has(event.eventType)) {
      // The waiting progress report goes ahead of the record that ends the
      // run; nothing reported after it is sent.
      this.endProgress(true);
    }
    const operation = this.emissionChain.then(() => this.emitOrdered(event));
    // Keep later fire-and-forget log events ordered even if their caller does
    // not observe a rejection. Awaited lifecycle calls still receive it.
    this.emissionChain = operation.catch(() => undefined);
    return operation;
  }

  /**
   * Write the lifecycle events batched so far, in order, without ending the
   * run. Called before each durable activation write: the runtime journals
   * steps from those calls, so anything batched here would otherwise land
   * after the steps that followed it.
   */
  flushLifecycle(): Promise<void> {
    const operation = this.emissionChain.then(() => this.flushPendingCheckpoints());
    this.emissionChain = operation.catch(() => undefined);
    return operation;
  }

  /** Persist any trailing lifecycle batch before the worker returns a result. */
  flush(): Promise<void> {
    // flush() ends the run: the waiting progress report goes ahead of it,
    // and nothing reported after it is sent.
    this.endProgress(true);
    const operation = this.emissionChain.then(() => this.flushPendingCheckpoints());
    this.emissionChain = operation.catch(() => undefined);
    return operation;
  }

  /**
   * Drop any progress report still waiting and take no more: for a run that
   * already has its terminal elsewhere (the gateway wrote run.cancelled).
   */
  discardProgress(): void {
    this.endProgress(false);
  }

  /**
   * Send nothing more for this run: the attempt no longer owns it. sdk-core
   * keeps one event queue per run, so an event queued under a lost lease goes
   * out together with the next attempt's events, and the runtime refuses them
   * all.
   */
  discard(): void {
    this.discarded = true;
    this.pendingCheckpoints = [];
    this.discardProgress();
  }

  /**
   * Stop progress for good, sending what is waiting first or not. Recorded
   * on the emitter, so a report made after the end can't start a reporter.
   */
  private endProgress(sendWaiting: boolean): void {
    this.progressEnded = true;
    if (sendWaiting) {
      this.progressReporter?.drain();
    } else {
      this.progressDiscarded = true;
      this.progressReporter?.close();
    }
  }

  /**
   * `ctx.progress` for this run. Reports are coalesced to at most one a
   * second, the latest, and each is appended to the journal at once (see
   * {@link appendNow}); the last one is appended before the run finishes.
   * `source` is kept only with an accepted report. False when the report was
   * dropped: it went backwards, repeated the last one, the run has finished,
   * or there is no worker to send it.
   *
   * The never-backwards filter is per emitter, one execution of the run; the
   * runtime enforces it across executions (retries, resumed workflows).
   */
  reportProgress(report: ProgressReport, source: ProgressSource): boolean {
    if (!this.nativeWorker || this.progressEnded) return false;
    if (!this.progressReporter) {
      this.progressReporter = new ProgressReporter<ProgressSource>((latest, at) =>
        this.appendNow(progressUpdate(at.name, at.correlationId, at.parentCorrelationId, latest)),
      );
    }
    return this.progressReporter.report(report, source);
  }

  /**
   * Append an event to the run's journal now, whatever its type.
   *
   * For side-band records someone reads while the run is still going
   * (`progress.update`). sdk-core holds the queued events of a non-streaming
   * pull run until it completes, so a queued report would arrive too late.
   * Lifecycle events emitted before it are persisted first.
   */
  appendNow(event: BaseEvent): Promise<void> {
    const operation = this.emissionChain.then(() => this.appendNowOrdered(event));
    this.emissionChain = operation.catch(() => undefined);
    return operation;
  }

  private async appendNowOrdered(event: BaseEvent): Promise<void> {
    if (!this.nativeWorker || this.discarded) return;
    this.sequence++;
    const { eventData, metadata, timestampNs } = this.prepare(event);
    metadata['cid'] = event.correlationId;
    metadata['pcid'] = event.parentCorrelationId || '';
    // Lifecycle records emitted before this one go first. If that batch
    // fails, put it back: whoever flushes next (at the latest, the end of the
    // run) retries it and sees the failure. A progress record's own failure
    // is best effort; a lifecycle record's isn't.
    const batch = this.pendingCheckpoints;
    try {
      await this.flushPendingCheckpoints();
    } catch (error) {
      this.pendingCheckpoints = [...batch, ...this.pendingCheckpoints];
      throw error;
    }
    // The run may have been cancelled while that flush was in flight: its
    // terminal is already written, so this progress record would land after.
    if (this.progressDiscarded) return;
    await this.nativeWorker.emitCheckpoint(
      this.runId,
      event.eventType,
      eventData,
      this.sequence,
      metadata,
      timestampNs,
      5000, // timeout_ms
    );
  }

  /** The event's wire payload, metadata and a strictly increasing timestamp. */
  private prepare(event: BaseEvent): {
    eventData: string;
    metadata: Record<string, string>;
    timestampNs: number;
  } {
    // An event built by hand for ctx.emit may carry no timestamp; without
    // one the runtime stamps its arrival, which can be long after the call.
    if (typeof event.timestampNs !== 'bigint') {
      event.timestampNs = BigInt(Date.now()) * 1_000_000n;
    }
    if (event.timestampNs <= this.lastTimestampNs) {
      // Native transport accepts a JavaScript Number, whose precision at
      // epoch-nanosecond scale is coarser than 1ns. Advance by 1µs so
      // concurrent events remain strictly ordered after Number conversion.
      event.timestampNs = this.lastTimestampNs + 1_000n;
    }
    this.lastTimestampNs = event.timestampNs;

    // Serialize full event with snake_case keys (matches Python SDK's event.to_dict())
    const eventData = serializeEvent(event);
    const metadata: Record<string, string> = { ...this.baseMetadata };

    // Copy string metadata from event (skip non-string values)
    for (const [k, v] of Object.entries(event.metadata || {})) {
      if (typeof v === 'string') {
        metadata[k] = v;
      }
    }
    for (const key of EXECUTION_AUTHORITY_METADATA_KEYS) {
      const value = this.baseMetadata[key];
      if (value !== undefined) metadata[key] = value;
    }
    return { eventData, metadata, timestampNs: Number(event.timestampNs) };
  }

  private async emitOrdered(event: BaseEvent): Promise<void> {
    if (!this.nativeWorker) {
      return; // No worker — running locally or in tests
    }
    if (this.discarded) return;

    // Signal language-runtime admission before any checkpoint I/O or batching.
    // SDK-core gates pull-slot ramp-up on this edge, so a blocked Node event
    // loop cannot cause the worker to claim its entire concurrency budget.
    if (
      event.eventType === 'run.started' &&
      typeof this.nativeWorker.markExecutionStarted === 'function'
    ) {
      this.nativeWorker.markExecutionStarted(this.runId);
    }

    this.sequence++;
    const { eventData, metadata, timestampNs } = this.prepare(event);

    if (isCheckpointEvent(event.eventType)) {
      // Add correlation IDs to metadata (matches Python EventEmitter convention)
      metadata['cid'] = event.correlationId;
      metadata['pcid'] = event.parentCorrelationId || '';

      if (
        this.deferLifecycle &&
        !requiresImmediateAcknowledgement(event.eventType) &&
        typeof this.nativeWorker.queueEvent === 'function'
      ) {
        // Held by sdk-core for the CompleteJob lifecycle bundle. Nothing is
        // pending locally because every deferred checkpoint takes this path.
        this.nativeWorker.queueEvent(
          this.runId,
          event.eventType,
          eventData,
          0, // contentIndex
          this.sequence,
          metadata,
          timestampNs,
          event.correlationId,
          event.parentCorrelationId || '',
        );
        return;
      }

      if (
        requiresImmediateAcknowledgement(event.eventType) ||
        this.hasQueuedTransient ||
        typeof this.nativeWorker.emitCheckpointBatch !== 'function'
      ) {
        await this.flushPendingCheckpoints();
        if (TERMINAL_EVENT_TYPES.has(event.eventType)) await this.beforeTerminal?.(event);
        // The attempt may have been replaced while those were in flight.
        if (this.discarded) return;
        await this.nativeWorker.emitCheckpoint(
          this.runId,
          event.eventType,
          eventData,
          this.sequence,
          metadata,
          timestampNs,
          5000, // timeout_ms
        );
        this.hasQueuedTransient = false;
      } else {
        this.pendingCheckpoints.push({
          runId: this.runId,
          eventType: event.eventType,
          eventData,
          sequenceNumber: this.sequence,
          metadata,
          sourceTimestampNs: timestampNs,
        });
      }
    } else {
      await this.flushPendingCheckpoints();
      if (this.discarded) return;
      this.nativeWorker.queueEvent(
        this.runId,
        event.eventType,
        eventData,
        0, // contentIndex
        this.sequence,
        metadata,
        timestampNs,
        event.correlationId,
        event.parentCorrelationId || '',
      );
      this.hasQueuedTransient = true;
    }
  }

  private async flushPendingCheckpoints(): Promise<void> {
    if (this.pendingCheckpoints.length === 0) return;
    const pending = this.pendingCheckpoints;
    this.pendingCheckpoints = [];
    // A batch put back after a failed write can outlive the discard.
    if (this.discarded) return;

    if (typeof this.nativeWorker.emitCheckpointBatch === 'function') {
      await this.nativeWorker.emitCheckpointBatch(pending);
      return;
    }

    // Older native addons do not expose the batch method. Preserve correctness
    // and compatibility by acknowledging each buffered checkpoint in order.
    for (const event of pending) {
      if (this.discarded) return;
      await this.nativeWorker.emitCheckpoint(
        event.runId,
        event.eventType,
        event.eventData,
        event.sequenceNumber,
        event.metadata,
        event.sourceTimestampNs,
        5000,
      );
    }
  }
}

import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import { activationId } from '../activation.js';
import type { Context } from '../types.js';
import { Worker } from '../worker.js';
import { workflow } from '../workflow.js';

const EVIDENCE = 'workflow_state_changes_v1';
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

export interface RunOptions {
  /** The runtime gives a step's evidence back (`activation_replay_evidence_v1`). */
  recovers?: boolean;
  /** An ordinary step is recorded with one write after it ran. */
  writes?: boolean;
  mode?: 'pull' | 'push';
  /** A pause leaves out the results the runtime has. Without it, every result is in the pause. */
  byReference?: boolean;
}

type Recorded = { output?: Uint8Array; errorCode?: string; errorData?: Uint8Array; evidence: any[]; attempts: number; name: string };

/**
 * The runtime's record of one run, which outlives its workers. It gives the
 * run to a new worker after each pause, and after each lost worker.
 */
export class RecordedRun {
  readonly steps = new Map<string, Recorded>();
  /** The names of the steps that ran, once per try. */
  readonly ran: string[] = [];
  /** Every request that settled a step, as the worker sent it. */
  readonly settled: any[] = [];
  readonly pauses: any[] = [];
  /** `stateJson` of the final state the last worker saved. */
  finalState?: any;
  events: any[][] = [];
  answers: unknown[] = [];
  /** The run row's metadata. Every pause adds to it, and nothing removes a key. */
  row: Record<string, string> = {};
  /** Lets a test hold back the runtime's answers to a begin. */
  beforeAnswer?: (name: string) => Promise<void> | void;
  /** Lets a test hold back the runtime's receipt for what a step recorded. */
  beforeReceipt?: (name: string) => Promise<void> | void;
  private lost?: () => void;

  constructor(
    private readonly body: (run: RecordedRun, ctx: Context & Record<string, any>) => Promise<unknown>,
    readonly options: RunOptions = {},
  ) {}

  /** The worker is gone here, once, and never answers. */
  loseWorker(): Promise<never> | undefined {
    if (!this.lost) return undefined;
    this.lost();
    this.lost = undefined;
    return new Promise<never>(() => {});
  }

  /** Give the run to a worker. Resolves to 'lost', or to the worker's response. */
  async dispatch({ canLose = true, extra = {} as Record<string, string>, mode = this.options.mode ?? 'pull' } = {}): Promise<any> {
    const { recovers = true, writes = false, byReference = true } = this.options;
    let gone = false;
    const lost = new Promise<'lost'>(resolve => { this.lost = canLose ? () => { gone = true; resolve('lost'); } : undefined; });
    const metadata: Record<string, string> = {
      ...this.row, ...extra,
      run_id: 'run-1', project_id: 'project-1', dispatch_mode: mode,
      worker_id: 'worker-1', worker_session_id: 'session-1', lease_id: 'lease-1', lease_attempt: '0',
      run_authority: 'run-authority-1', lease_authority: 'lease-authority-1',
      durable_activation_v1: 'true', durable_suspension_v1: 'true',
      ...(byReference ? { resume_state_by_reference_v1: 'true' } : {}),
      ...(mode === 'pull' ? { pull_completion_lifecycle_v1: 'true' } : {}),
      ...(recovers ? { activation_replay_evidence_v1: 'true' } : {}),
      ...(writes ? { activation_writes_v1: 'true', ...(this.steps.size === 0 ? { activations_recorded: 'none' } : {}) } : {}),
      activation_artifact_sha256: btoa(String.fromCharCode(...new Uint8Array(32).fill(97))),
      activation_definition_version: 'v1', activation_definition_config: '["object",[]]',
    };
    // A worker that is gone gets no answers and records nothing.
    const alive = async <T>(answer: () => T | Promise<T>): Promise<T> => (gone ? new Promise<T>(() => {}) : answer());
    const native = {
      queueEvent: vi.fn(),
      emitCheckpoint: vi.fn(async (...event: any[]) => { this.events.push(event); }),
      emitCheckpointBatch: vi.fn(async () => {}),
      persistWorkflowState: vi.fn(async ({ stateJson }: any) => { this.finalState = JSON.parse(stateJson); }),
      beginActivation: vi.fn((request: any) => alive(async () => {
        const decision = await this.decide(request);
        await this.beforeAnswer?.(request.displayName);
        return decision;
      })),
      completeActivation: vi.fn((request: any) => alive(() => this.receive(request.activationId, request, 'COMPLETED'))),
      failActivation: vi.fn((request: any) => alive(() => this.receive(
        request.activationId, request, request.retryable ? 'RETRY_READY' : 'FAILED',
      ))),
      ...(writes ? {
        writeActivation: vi.fn((write: any) => alive(async () => {
          const decision = await this.decide(write.begin);
          if (decision.kind !== 'EXECUTE') return { outcome: 'DECIDED', activationId: '', attempt: 0, acceptedJournalOffset: '0', status: '', decision };
          const outcome = write.completed ?? write.failed;
          if (!outcome) return { outcome: 'WRITTEN', activationId: decision.activationId, attempt: write.attempt, acceptedJournalOffset: '3', status: 'ACTIVE', fenceToken: new Uint8Array([1]) };
          const status = write.completed ? 'COMPLETED' : write.failed.retryable ? 'RETRY_READY' : 'FAILED';
          await this.receive(decision.activationId, { ...outcome, attempt: write.attempt }, status);
          return { outcome: 'WRITTEN', activationId: decision.activationId, attempt: write.attempt, acceptedJournalOffset: '3', status };
        })),
      } : {}),
    };
    let scope: { disable(): void } | undefined;
    workflow('order', ctx => {
      scope = (ctx as any)._correlationScope;
      return this.body(this, ctx as any);
    });
    const worker = new Worker('recorded-run', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    const response = (worker as any).processMessage({
      invocationId: 'run-1', componentName: 'order', componentType: 'workflow', inputJson: '{}', metadata,
    }).then(JSON.parse);
    // Node up to 22 keeps every storage that was used, and each one makes every
    // later promise slower. With thousands of runs in one file that takes minutes.
    return Promise.race([response, lost]).finally(() => scope?.disable());
  }

  private async decide(request: any): Promise<any> {
    const id = await activationId(request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey);
    const step = this.steps.get(id) ?? { evidence: [], attempts: 0, name: request.displayName };
    this.steps.set(id, step);
    const answer = { activationId: id, attempt: step.attempts, acceptedJournalOffset: '1' };
    // It may come back without the capability too, and the worker must ignore it then.
    const replayEvidence = step.evidence;
    if (step.output) return { ...answer, kind: 'REPLAY', replayOutput: step.output, replayEvidence };
    if (step.errorCode) {
      return { ...answer, kind: 'UNKNOWN_OUTCOME', errorCode: step.errorCode, errorData: step.errorData, replayEvidence };
    }
    return { ...answer, kind: 'EXECUTE', attempt: step.attempts + 1, fenceToken: new Uint8Array([1]) };
  }

  private async receive(id: string, request: any, status: string) {
    const receipt = this.settle(id, request, status);
    await this.beforeReceipt?.(this.steps.get(id)!.name);
    return receipt;
  }

  /** Records an outcome as the runtime does, with its checks on the evidence. */
  private settle(id: string, request: any, status: string) {
    const evidence = request.evidence ?? [];
    let bytes = 0;
    for (const item of evidence) {
      bytes += item.payload.byteLength;
      if (createHash('sha256').update(item.payload).digest('hex') !== Buffer.from(item.sha256).toString('hex')) {
        throw new Error('evidence sha256 does not match its canonical payload');
      }
    }
    if (bytes > 64 * 1024) throw new Error(`evidence is ${bytes} bytes`);
    const step = this.steps.get(id)!;
    this.settled.push({ ...request, name: step.name });
    step.attempts = request.attempt;
    if (status === 'COMPLETED') Object.assign(step, { output: request.output, evidence });
    if (status === 'FAILED') Object.assign(step, { errorCode: request.errorCode, errorData: request.errorData, evidence });
    return { activationId: id, attempt: request.attempt, acceptedJournalOffset: '2', status, replayed: false };
  }

  /** The state changes a step recorded, as sent. */
  changes(name: string): any {
    const item = [...this.steps.values()].filter(step => step.name === name).at(-1)?.evidence
      .find((each: any) => each.evidenceType === EVIDENCE);
    return item && JSON.parse(text(item.payload));
  }

  /** Put a pause on the run row, with what ends it: an answer, a signal or a timer. */
  resume(paused: any, answer: unknown = 'yes'): void {
    const mode = this.options.mode ?? 'pull';
    const pushed = mode === 'push' ? this.events.filter(event => event[1] === 'workflow.paused').at(-1)?.[4] : undefined;
    const metadata: Record<string, string> = pushed ?? paused.metadata ?? {};
    this.pauses.push({ ...paused, metadata });
    delete this.row.user_response;
    Object.assign(this.row, metadata);
    if (paused.workerSuspension) {
      const { continuation, timerKey, activationId: id } = paused.workerSuspension;
      Object.assign(this.row, {
        continuation_b64: Buffer.from(continuation).toString('base64'), timer_key: timerKey, activation_id: id,
      });
    } else if (metadata.pause_reason === 'signal') this.row.signal_payload = JSON.stringify(answer);
    else this.row.user_response = String(answer);
  }

  /** Give the run to workers until it ends. `maxLost` workers may be lost on the way. */
  async finish(maxLost = 1): Promise<any> {
    for (let dispatches = 0; dispatches < 20; dispatches++) {
      const response = await this.dispatch({ canLose: maxLost > 0 });
      if (response === 'lost') maxLost--;
      else if (response.eventType === 'workflow.paused') this.resume(response, this.answers.shift());
      else return response;
    }
    throw new Error('the run never ended');
  }

  async output(maxLost = 1): Promise<any> {
    const response = await this.finish(maxLost);
    if (response.eventType !== 'run.completed') throw new Error(`${response.errorType}: ${response.error}`);
    return JSON.parse(response.outputJson);
  }
}

/** The state a sleep saved, from its continuation. */
export const savedBySleep = (pause: any) => JSON.parse(text(Uint8Array.from(pause.workerSuspension.continuation)));

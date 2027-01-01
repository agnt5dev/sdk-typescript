import { activationId } from '../activation.js';
import type { Context } from '../types.js';
import { Worker } from '../worker.js';
import { workflow } from '../workflow.js';
import { serve } from '../workerless.js';

export type Mode = 'pull' | 'push' | 'serverless';
export type Body = (ctx: Context & Record<string, any>, pass: number) => Promise<unknown>;

/** The parts of an SDK build a run needs, so that a run can move between builds. */
export const currentBuild = { Worker, workflow, serve };
export type Build = typeof currentBuild;

export interface Asked { question: string; number: number; stepName: string; pass: number; inputType?: string }

type Recorded = { output?: Uint8Array; errorCode?: string; errorData?: Uint8Array; attempts: number };

/**
 * The runtime's record of one run, which outlives its workers. A person
 * answers every question with `answer to <question>`, so a question that gets
 * another one's answer shows in the output.
 */
export class QuestionRun {
  readonly asked: Asked[] = [];
  /** The run row's metadata, as the next worker gets it. */
  row: Record<string, string> = {};
  build: Build = currentBuild;
  answer: (asked: Asked) => unknown = asked => `answer to ${asked.question}`;
  /** Called after each pause, before the run is given out again. */
  afterPause?: (pause: number) => void;
  /** Loses the worker at this call to the runtime, once. */
  loseAt?: number;
  /** How many times the run asked the runtime for something. */
  calls = 0;
  /** What the SDK wrote to the console. */
  readonly printed: string[] = [];
  private readonly steps = new Map<string, Recorded>();
  private events: any[][] = [];
  private checkpoint: unknown;
  private pass = 0;
  private lost?: () => void;

  constructor(private readonly body: Body, readonly mode: Mode = 'pull') {}

  /** Runs to the end and gives the output, or throws the error it failed with. */
  async output(maxPasses = 30): Promise<any> {
    while (this.pass < maxPasses) {
      this.pass += 1;
      const result = this.mode === 'serverless' ? await this.invoke() : await this.dispatch();
      if (result === 'lost') continue;
      if ('output' in result) return result.output;
      if (result.error !== undefined) throw new Error(result.error);
      this.afterPause?.(this.pass);
    }
    throw new Error(`the run never ended; it asked: ${this.asked.map(asked => asked.question).join(', ')}`);
  }

  get questions(): string[] { return this.asked.map(asked => asked.question); }
  get numbers(): number[] { return this.asked.map(asked => asked.number); }

  private ask(metadata: Record<string, string>): void {
    const asked = {
      question: metadata.question, number: Number(metadata.pause_index), stepName: metadata.step_name,
      pass: this.pass, inputType: metadata.input_type,
    };
    this.asked.push(asked);
    this.row.user_response = String(this.answer(asked));
  }

  private async dispatch(): Promise<any> {
    let gone = false;
    const lost = new Promise<'lost'>(resolve => { this.lost = () => { gone = true; resolve('lost'); }; });
    const metadata: Record<string, string> = {
      ...this.row,
      run_id: 'run-1', project_id: 'project-1', dispatch_mode: this.mode,
      worker_id: 'worker-1', worker_session_id: 'session-1', lease_id: 'lease-1', lease_attempt: '0',
      run_authority: 'run-authority-1', lease_authority: 'lease-authority-1',
      durable_activation_v1: 'true', durable_suspension_v1: 'true',
      ...(this.mode === 'pull' ? { pull_completion_lifecycle_v1: 'true' } : {}),
      activation_artifact_sha256: btoa(String.fromCharCode(...new Uint8Array(32).fill(97))),
      activation_definition_version: 'v1', activation_definition_config: '["object",[]]',
    };
    // A worker that is gone gets no answers and records nothing.
    const call = async <T>(answer: () => T | Promise<T>): Promise<T> => {
      if (gone) return new Promise<T>(() => {});
      const result = await answer();
      if (this.calls++ === this.loseAt) { this.lost!(); return new Promise<T>(() => {}); }
      return result;
    };
    this.events = [];
    const native = {
      queueEvent: () => {},
      emitCheckpoint: (...event: any[]) => call(() => { this.events.push(event); }),
      emitCheckpointBatch: async () => {},
      persistWorkflowState: async () => {},
      beginActivation: (request: any) => call(() => this.begin(request)),
      completeActivation: (request: any) => call(() => this.settle(request, 'COMPLETED')),
      failActivation: (request: any) => call(() => this.settle(request, request.retryable ? 'RETRY_READY' : 'FAILED')),
    };
    this.build.workflow('questions', ctx => this.body(ctx as any, this.pass));
    const worker = new this.build.Worker('question-run', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = native;
    const response = (worker as any).processMessage({
      invocationId: 'run-1', componentName: 'questions', componentType: 'workflow', inputJson: '{}', metadata,
    }).then(JSON.parse);
    const result = await Promise.race([response, lost]);
    if (result === 'lost') return result;
    if (result.eventType === 'run.completed') return { output: JSON.parse(result.outputJson) };
    if (result.eventType !== 'workflow.paused') return { error: `${result.errorType}: ${result.error}` };
    delete this.row.user_response;
    if (result.workerSuspension) {
      const { continuation, timerKey, activationId: id } = result.workerSuspension;
      Object.assign(this.row, {
        continuation_b64: Buffer.from(continuation).toString('base64'), timer_key: timerKey, activation_id: id,
      });
      return {};
    }
    // The runtime puts the metadata of the pause it journalled on the run row.
    const paused = this.mode === 'push'
      ? this.events.find(event => event[1] === 'workflow.paused')![4]
      : result.metadata;
    Object.assign(this.row, paused);
    if (paused.pause_reason === 'signal') this.row.signal_payload = '"signal"';
    else this.ask(paused);
    return {};
  }

  private async begin(request: any): Promise<any> {
    const id = await activationId(request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey);
    const step = this.steps.get(id) ?? { attempts: 0 };
    this.steps.set(id, step);
    const answer = { activationId: id, attempt: step.attempts, acceptedJournalOffset: '1', replayEvidence: [] };
    if (step.output) return { ...answer, kind: 'REPLAY', replayOutput: step.output };
    if (step.errorCode) return { ...answer, kind: 'UNKNOWN_OUTCOME', errorCode: step.errorCode, errorData: step.errorData };
    return { ...answer, kind: 'EXECUTE', attempt: step.attempts + 1, fenceToken: new Uint8Array([1]) };
  }

  private settle(request: any, status: string): any {
    const step = this.steps.get(request.activationId)!;
    step.attempts = request.attempt;
    if (status === 'COMPLETED') step.output = request.output;
    if (status === 'FAILED') Object.assign(step, { errorCode: request.errorCode, errorData: request.errorData });
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: '2', status, replayed: false };
  }

  private async invoke(): Promise<any> {
    this.build.workflow('questions', ctx => this.body(ctx as any, this.pass));
    const response = await this.build.serve({ allowUnsigned: true }).fetch(new Request('http://localhost:8787/agnt5/invoke', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 'workerless.v1', run_id: 'run-1', component_type: 'workflow', component_name: 'questions',
        input: {}, checkpoint: this.checkpoint, metadata: this.row,
      }),
    }));
    const result = await response.json() as any;
    if (result.status === 'completed') return { output: result.output };
    if (result.status !== 'suspended') return { error: result.error.message };
    this.checkpoint = result.checkpoint;
    delete this.row.user_response;
    for (const key of ['pause_index', 'step_name', 'question', 'input_type', 'options', 'step_events', 'signal_name', 'waiting_step']) {
      if (result[key] !== undefined) this.row[key] = typeof result[key] === 'object' ? JSON.stringify(result[key]) : String(result[key]);
    }
    if (result.reason === 'signal') this.row.signal_payload = '"signal"';
    else if (result.reason === 'user_input_required') this.ask(this.row);
    else if (result.ready_at_ms) await new Promise(resolve => setTimeout(resolve, Math.max(0, result.ready_at_ms - Date.now())));
    return {};
  }
}

export const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

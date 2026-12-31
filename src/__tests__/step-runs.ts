import { vi } from 'vitest';
import { activationId, ActivationKind } from '../activation.js';
import { ContextImpl, SQLiteStorage } from '../context.js';
import { SuspensionRequestedError } from '../errors.js';
import type { Context, StepOptions } from '../types.js';
import { Worker } from '../worker.js';
import { serve } from '../workerless.js';
import { workflow } from '../workflow.js';

// Each class here plays the runtime's part for one place a workflow can run:
// it keeps what was saved, and starts the workflow again after every pause and
// every crash.

export type Body = (run: Run, ctx: Context) => Promise<unknown>;

export abstract class Run {
  /** Results of the steps whose bodies ran, in order. */
  readonly ran: string[] = [];
  readonly paused: string[] = [];
  readonly hour: number = 3_600_000;
  private points = 0;

  constructor(protected readonly body: Body, private readonly crashAfter?: number) {}

  step(ctx: Context, name: string, result: string, options?: StepOptions): Promise<string> {
    return ctx.step(name, async () => { this.ran.push(result); return result; }, options);
  }

  /** The invocation ends here once, when this is the point to crash after. */
  point(ctx: Context): void {
    if (++this.points !== this.crashAfter) return;
    throw new SuspensionRequestedError({
      runId: 'run-1', reason: 'crash', checkpointState: (ctx as any).checkpointSnapshot?.(),
    });
  }

  /** One invocation: the workflow's output, or undefined when it has to go on. */
  abstract invoke(): Promise<{ output: any } | undefined>;

  async finish(): Promise<any> {
    for (let invocations = 0; invocations < 20; invocations++) {
      const done = await this.invoke();
      if (done) return done.output;
    }
    throw new Error('the run never ended');
  }
}

export class ServerlessRun extends Run {
  readonly events: any[] = [];

  constructor(body: Body, crashAfter?: number, public steps: Record<string, unknown> = {}) { super(body, crashAfter); }

  async invoke() {
    workflow('identity', ctx => this.body(this, ctx));
    const response = await serve({ allowUnsigned: true }).fetch(new Request('http://localhost/agnt5/invoke', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 'workerless.v1', run_id: 'run-1', component_type: 'workflow',
        component_name: 'identity', input: { items: ['a', 'b'] }, checkpoint: { steps: this.steps },
      }),
    }));
    const result = await response.json() as any;
    this.events.push(...(result.events ?? []));
    if (result.status === 'failed') throw new Error(result.error.message);
    if (result.status === 'completed') return { output: result.output };
    // The runtime writes the checkpoint again, in an order of its own.
    this.steps = Object.fromEntries(Object.entries(result.checkpoint?.steps ?? {}).reverse());
    if (result.timer_key) this.paused.push(result.timer_key);
    if (result.ready_at_ms) vi.setSystemTime(Math.max(Date.now(), result.ready_at_ms));
    return undefined;
  }
}

/** A context of its own with storage that outlives it. Its pauses wait in the process. */
export class LocalRun extends Run {
  readonly hour = 5;
  readonly rows = new Map<string, string>();

  constructor(body: Body, crashAfter?: number, steps: Record<string, unknown> = {}) {
    super(body, crashAfter);
    for (const [name, value] of Object.entries(steps)) this.rows.set(`step:${name}`, JSON.stringify(value));
  }

  async invoke() {
    const ctx = new ContextImpl('inv-1', 'run-1', 0, 'identity', { storage: 'memory' });
    (ctx as any).storage = new SQLiteStorage('', textTable(this.rows));
    try {
      return { output: await this.body(this, ctx) };
    } catch (error) {
      if (error instanceof SuspensionRequestedError) return undefined;
      throw error;
    }
  }
}

/** The one table SQLiteStorage uses, for machines without better-sqlite3. */
export function textTable(rows = new Map<string, string>()) {
  return {
    rows,
    exec() {},
    prepare(sql: string) {
      return {
        all: () => [...rows].map(([key, value]) => ({ key, value })),
        get: (key: string) => {
          if (!rows.has(key)) return undefined;
          return sql.startsWith('SELECT 1') ? { 1: 1 } : { value: rows.get(key) };
        },
        run: (key: string, value: unknown) => {
          if (typeof value !== 'string') throw new TypeError('NOT NULL constraint failed: checkpoints.value');
          rows.set(key, value);
          return { changes: 1 };
        },
      };
    },
  };
}

const encoder = new TextEncoder();

/** A worker whose runtime keeps steps and pauses itself. */
export class DurableRun extends Run {
  readonly done = new Map<string, Uint8Array>();
  readonly begun: string[] = [];
  dispatch: Record<string, string> = {};
  protected readonly capabilities: Record<string, string> = {
    durable_activation_v1: 'true', durable_suspension_v1: 'true', resume_state_by_reference_v1: 'true',
  };

  async invoke() {
    workflow('identity', ctx => this.body(this, ctx));
    const worker = new Worker('step-identity', { serviceVersion: 'v1' });
    (worker as any).nativeWorker = {
      queueEvent: vi.fn(), emitCheckpoint: vi.fn(), emitCheckpointBatch: vi.fn(),
      beginActivation: async (request: any) => {
        const id = await activationId(request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey);
        this.begun.push(request.stableKey);
        const output = this.done.get(id);
        return {
          kind: output ? 'REPLAY' : 'EXECUTE', activationId: id, attempt: 1, acceptedJournalOffset: 1n,
          fenceToken: encoder.encode('fence'), replayOutput: output,
        };
      },
      completeActivation: async (request: any) => {
        // The same JSON, spelled another way.
        const output = JSON.stringify(JSON.parse(new TextDecoder().decode(request.output)), null, 1);
        this.done.set(request.activationId, encoder.encode(output));
        return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 2n, replayed: false };
      },
      failActivation: async (request: any) => ({
        activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 2n, status: 'FAILED', replayed: false,
      }),
    };
    const response = JSON.parse(await (worker as any).processMessage({
      invocationId: 'inv-1', componentName: 'identity', componentType: 'workflow', inputJson: '{}',
      metadata: {
        run_id: 'run-1', project_id: 'project-1', worker_session_id: 'session-1', lease_id: 'lease-1',
        run_authority: 'run-authority-1', lease_authority: 'lease-authority-1',
        activation_artifact_sha256: btoa(String.fromCharCode(...new Uint8Array(32).fill(97))),
        activation_definition_version: 'v1', activation_definition_config: '["object",[]]',
        ...this.capabilities, ...this.dispatch,
      },
    })) as Record<string, any>;
    if (response.eventType === 'run.completed') return { output: JSON.parse(response.outputJson) };
    if (response.workerSuspension) {
      const { timerKey, continuation } = response.workerSuspension;
      this.paused.push(timerKey);
      this.dispatch = {
        timer_key: timerKey,
        activation_id: await activationId('project-1', 'run-1', '', ActivationKind.Timer, timerKey),
        continuation_b64: Buffer.from(continuation).toString('base64url'),
      };
    } else if (response.error && !String(response.error).includes('crash')) {
      throw new Error(response.error);
    }
    // After a crash the next worker gets the same dispatch again.
    return undefined;
  }
}

export class DurableRunByValue extends DurableRun {
  protected readonly capabilities: Record<string, string> = {
    durable_activation_v1: 'true', durable_suspension_v1: 'true',
  };
}

/** A worker of a runtime that offers no durable steps. */
export class OlderRuntimeRun extends DurableRun {
  readonly hour = 5;
  protected readonly capabilities: Record<string, string> = {};
}

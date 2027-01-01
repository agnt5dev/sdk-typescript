import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Agent, AgentRegistry } from '../agent.js';
import { ActivationClient, activationId, type ActivationDecision, type BeginActivationRequest } from '../activation.js';
import { runWithContext } from '../async-context.js';
import { ContextImpl } from '../context.js';
import { ActivationError, ActivationErrorCode } from '../errors.js';
import { LM } from '../lm.js';
import { sandboxTools } from '../sandbox-tools.js';
import { makeLoadSkillTool, Skill } from '../skills.js';
import { Tool } from '../tool.js';
import { groupToolCalls } from '../tool-calls.js';
import type { ToolOptions } from '../types.js';
import { Worker } from '../worker.js';
import { workflow, WorkflowRegistry } from '../workflow.js';

vi.mock('#native-loader', () => ({
  getLoadedNativeBindings: () => null,
  tryLoadNativeBindings: () => null,
}));

// The optional SQLite package, for machines without it. Its tables stay empty.
vi.mock('node:module', async importOriginal => {
  const original = await importOriginal<typeof import('node:module')>();
  class Database {
    exec() {}
    close() {}
    prepare() { return { all: () => [], get: () => undefined, run: () => ({ changes: 1 }) }; }
  }
  return { ...original, createRequire: (from: string | URL) => {
    const load = original.createRequire(from);
    return Object.assign((id: string) => id === 'better-sqlite3' ? Database : load(id), load);
  } };
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Answers activations as the runtime does: one that finished is replayed. */
class Journal {
  readonly records = new Map<string, { key: string; input: string; output?: Uint8Array; error?: string }>();
  readonly completed: string[] = [];
  /** Asked before each begin and complete; may wait or throw. */
  onBegin: (request: BeginActivationRequest) => Promise<void> | void = () => {};
  onComplete: (key: string) => Promise<void> | void = () => {};

  async begin(request: BeginActivationRequest): Promise<ActivationDecision> {
    await this.onBegin(request);
    const id = await activationId(
      request.projectId, request.runId, request.parentActivationId, request.kind, request.stableKey,
    );
    const input = Buffer.from(request.inputDigest).toString('hex');
    const seen = this.records.get(id);
    const base = { activationId: id, attempt: 1, acceptedJournalOffset: 1n };
    if (seen && seen.input !== input) throw new ActivationError(ActivationErrorCode.NonDeterministicReplay, `${seen.key} has another input`);
    if (seen?.output) return { ...base, kind: 'REPLAY', replayOutput: seen.output } as ActivationDecision;
    this.records.set(id, { key: request.stableKey, input });
    return { ...base, kind: 'EXECUTE', fenceToken: new Uint8Array([1]) };
  }

  async complete(request: { activationId: string; attempt: number; output: Uint8Array }) {
    const record = this.records.get(request.activationId)!;
    await this.onComplete(record.key);
    record.output = request.output;
    this.completed.push(record.key);
    return { activationId: request.activationId, attempt: request.attempt, acceptedJournalOffset: 2n };
  }

  async fail(request: { activationId: string; attempt: number }) {
    return { ...request, acceptedJournalOffset: 2n, status: 'UNKNOWN_OUTCOME' };
  }
}

/** The context of one attempt of the run `journal` keeps. */
function attempt(journal: Journal): ContextImpl {
  return new ContextImpl('invocation', 'run', 0, 'assistant', {
    storage: 'memory',
    metadata: {
      durable_activation_v1: 'true',
      project_id: 'project',
      worker_session_id: 'worker',
      run_authority: 'fixture-run-authority',
      lease_authority: 'fixture-lease-authority',
      activation_definition_version: 'v1',
      activation_artifact_sha256: '00'.repeat(32),
      activation_definition_config: '["object",[]]',
    },
    activationClient: new ActivationClient(journal as any),
  });
}

type Call = [id: string, name: string, args: Record<string, unknown>];

/** Asks for `calls` first, then answers with the results it was sent. */
function modelAskingFor(...calls: Call[]): LM {
  const generate = async (request: any) => {
    const results = request.messages.filter((m: any) => m.toolCallId).map((m: any) => m.content);
    const first = results.length === 0;
    return {
      id: 'response', model: request.model, text: first ? '' : results.join(' '),
      toolCalls: first ? calls.map(([id, name, args]) => ({ id, name, arguments: JSON.stringify(args) })) : [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: first ? 'tool_calls' : 'stop',
    };
  };
  const model = Object.create(LM.prototype) as LM;
  Object.assign(model, { providerName: 'openai', model: {
    generate,
    async stream(request: any, callback: (chunk: unknown) => void) {
      callback({ chunkType: 'completed', response: await generate(request) });
    },
  } });
  return model;
}

function agent(name: string, model: LM, tools: any[], options: Record<string, any> = {}): Agent {
  return new Agent({ name, instructions: 'go', model, modelName: 'openai/fixture', tools, ...options });
}

function run(target: Agent, context: ContextImpl) {
  return runWithContext(
    { runId: context.runId, executionContext: context },
    () => target.run('question', context),
  );
}

/** Settles once `size` calls are waiting in it at the same time. */
function meeting(size: number) {
  let arrived = 0;
  let open!: () => void;
  const everyone = new Promise<void>(resolve => { open = resolve; });
  return async () => {
    if (++arrived === size) open();
    await Promise.race([everyone, sleep(1000).then(() => { throw new Error('the calls did not overlap'); })]);
  };
}

const plain = (name: string, options: Partial<ToolOptions> = {}) =>
  new Tool(name, name, async (_ctx, { x }) => x, options);

/** A skill in a folder of its own, with a script or only its instructions. */
function skill(name: string, script = false): Skill {
  const folder = mkdtempSync(join(tmpdir(), 'agnt5-skill-'));
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\nRun it.`);
  if (script) writeFileSync(join(folder, 'run.sh'), 'echo hello');
  return Skill.fromPath(folder);
}

describe('tool calls of one reply', () => {
  beforeEach(() => AgentRegistry.clear());

  it('run together and reach the model in call order', async () => {
    const together = meeting(3);
    const journal = new Journal();
    const look = new Tool('look', 'Look', async (_ctx, { x }) => {
      await together();
      await sleep({ a: 30, b: 15, c: 0 }[x as 'a']);
      return x;
    });
    const calls = ['a', 'b', 'c'].map((x): Call => [`call-${x}`, 'look', { x }]);

    const result = await run(agent('assistant', modelAskingFor(...calls), [look]), attempt(journal));

    expect(result.output).toBe('"a" "b" "c"');
    expect(journal.completed.filter(key => key.startsWith('tool:'))).toEqual([
      'tool:look:call-c', 'tool:look:call-b', 'tool:look:call-a',
    ]);
  });

  it('are replayed by a replacement worker, which runs only the one that was lost', async () => {
    const journal = new Journal();
    const ran: string[] = [];
    let lost = true;
    const look = new Tool('look', 'Look', async (_ctx, { x }) => { ran.push(x); return x; });
    journal.onComplete = key => {
      if (key === 'tool:look:call-b' && lost) throw new ActivationError(ActivationErrorCode.DurabilityUnavailable, 'worker lost');
    };
    const calls = ['a', 'b', 'c'].map((x): Call => [`call-${x}`, 'look', { x }]);
    const assistant = agent('assistant', modelAskingFor(...calls), [look]);

    await expect(run(assistant, attempt(journal))).rejects.toThrow();
    // The others finished and were recorded before the run failed.
    expect(journal.completed).toEqual(expect.arrayContaining(['tool:look:call-a', 'tool:look:call-c']));
    lost = false;

    expect((await run(assistant, attempt(journal))).output).toBe('"a" "b" "c"');
    expect(ran.slice(0, 3).sort()).toEqual(['a', 'b', 'c']);
    expect(ran.slice(3)).toEqual(['b']);
  });

  it('keep their results when one of them fails', async () => {
    const together = meeting(2);
    const look = new Tool('look', 'Look', async (_ctx, { x }) => {
      await together();
      if (x === 'a') throw new Error('no such page');
      return x;
    });
    const model = modelAskingFor(['1', 'look', { x: 'a' }], ['2', 'look', { x: 'b' }]);
    const result = await run(agent('assistant', model, [look]), attempt(new Journal()));
    expect(result.output).toBe('{"error":"Error: no such page"} "b"');
  });

  it('give two calls to one agent their own answers on replay, whichever starts first', async () => {
    const journal = new Journal();
    const together = meeting(2);
    const ran: string[] = [];
    const answer = new Tool('answer', 'Answer', async () => { ran.push('answer'); await together(); return 'ok'; });
    const specialist = agent('specialist', modelAskingFor(['c', 'answer', {}]), [answer]);
    const model = modelAskingFor(
      ['1', 'specialist', { message: 'cats' }], ['2', 'specialist', { message: 'dogs' }],
    );
    const inputs: Record<string, any> = {};
    let slow = 'cats';
    let crash = true;
    let modelCalls = 0;
    journal.onBegin = async request => {
      const input = request.inputData as any;
      if (request.stableKey.startsWith('child:')) {
        inputs[request.stableKey] ??= JSON.stringify(input);
        if (JSON.stringify(input).includes(slow)) await sleep(20);
      }
      if (request.stableKey.startsWith('model:') && !request.parentActivationId && ++modelCalls === 2 && crash) {
        throw new ActivationError(ActivationErrorCode.DurabilityUnavailable, 'worker lost');
      }
    };
    const parent = agent('parent', model, [specialist]);

    await expect(run(parent, attempt(journal))).rejects.toThrow('worker lost');
    crash = false;
    slow = 'dogs';

    expect((await run(parent, attempt(journal))).output).toBe('"\\"ok\\"" "\\"ok\\""');
    expect(ran).toEqual(['answer', 'answer']);
    expect(Object.keys(inputs).sort()).toEqual(['child:specialist:0', 'child:specialist:1']);
  });

  it('are prepared in call order, and finished in call order when there is an afterTool', async () => {
    const log: string[] = [];
    const look = new Tool('look', 'Look', async (_ctx, { x }) => {
      log.push(`run ${x}`);
      await sleep(x === 'a' ? 20 : 0);
      return x;
    });
    const model = modelAskingFor(
      ['1', 'look', { x: 'a' }], ['2', 'look', { x: 'b' }], ['3', 'look', { x: 'c' }],
    );
    const assistant = agent('assistant', model, [look], { callbacks: {
      beforeTool: async ({ args }: any) => {
        await sleep(args.x === 'a' ? 10 : 0);
        log.push(`before ${args.x}`);
        return args.x === 'b' ? 'blocked' : undefined;
      },
      afterTool: ({ args }: any) => { log.push(`after ${args.x}`); },
    } });
    const result = await assistant.run('question');
    expect(result.output).toBe('"a" "blocked" "c"');
    expect(log.slice(0, 3)).toEqual(['before a', 'before b', 'before c']);
    expect(log.slice(3, 5).sort()).toEqual(['run a', 'run c']);
    expect(log.slice(5)).toEqual(['after a', 'after c']);
  });

  it('leave the callbacks after one that pauses the run to its next attempt', async () => {
    const journal = new Journal();
    const ran: string[] = [];
    const look = new Tool('look', 'Look', async (_ctx, { x }) => { ran.push(x); return x; });
    let audit: string[] = [];
    const assistant = agent('assistant', modelAskingFor(['1', 'look', { x: 'a' }], ['2', 'look', { x: 'b' }]), [look], {
      callbacks: { afterTool: async ({ args, context }: any) => {
        audit.push(await context.step('audit', async () => `${args.x} asks`));
        await context.waitForUser(`Keep ${args.x}?`);
        audit.push(await context.step('audit', async () => `${args.x} kept`));
      } },
    });
    const next = async (...answers: string[]) => {
      audit = [];
      const context = attempt(journal);
      for (const [index, answer] of answers.entries()) await context.setUserResponse(index, answer);
      return run(assistant, context);
    };

    await expect(next()).rejects.toMatchObject({ question: 'Keep a?', pauseIndex: 0 });
    expect(audit).toEqual(['a asks']);
    // The other call was under way, so it finished and isn't run again.
    expect(journal.completed).toContain('tool:look:2');
    await expect(next('yes')).rejects.toMatchObject({ question: 'Keep b?', pauseIndex: 1 });
    expect((await next('yes', 'yes')).output).toBe('"a" "b"');
    expect(audit).toEqual(['a asks', 'a kept', 'b asks', 'b kept']);
    expect(ran.sort()).toEqual(['a', 'b']);
  });

  it.each([undefined, 2])('are all recorded before a callback pauses the run on a worker, with a limit of %s', async maxParallelTools => {
    const journal = new Journal();
    const log: string[] = [];
    let pausing!: () => void;
    const asked = new Promise<void>(resolve => { pausing = resolve; });
    // Naming the second call's record takes until the first one's callback pauses.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      const text = Buffer.from(data as Uint8Array).toString('latin1');
      if (text.includes('"look"') && text.includes('"b"')) {
        await asked;
        await new Promise(resolve => setImmediate(resolve));
      }
      return digest(algorithm, data);
    });
    const assistant = agent('assistant', modelAskingFor(
      ['1', 'look', { x: 'a' }], ['2', 'look', { x: 'b' }], ['3', 'look', { x: 'c' }],
    ), [plain('look')], {
      maxParallelTools,
      callbacks: { afterTool: ({ context }: any) => { pausing(); return context.waitForUser('Keep it?'); } },
    });
    workflow('ask', async ctx => (await assistant.run('question', ctx)).output);
    const worker = new Worker('assistants', { containProcessErrors: false });
    (worker as any).nativeWorker = {
      queueEvent: () => {},
      emitCheckpoint: async (_run: string, eventType: string) => { log.push(eventType); },
      beginActivation: (request: any) => journal.begin(request),
      completeActivation: async (request: any) => {
        const done = await journal.complete(request);
        log.push(journal.completed.at(-1)!);
        return done;
      },
      failActivation: (request: any) => journal.fail(request),
    };
    try {
      const paused = JSON.parse(await (worker as any).processMessage({
        invocationId: 'run', componentName: 'ask', componentType: 'workflow', inputJson: '{}',
        metadata: {
          run_id: 'run', project_id: 'project', dispatch_mode: 'push', worker_id: 'worker', worker_session_id: 'session',
          lease_id: 'lease', lease_attempt: '1', durable_activation_v1: 'true',
          activation_artifact_sha256: Buffer.alloc(32, 1).toString('base64'), activation_definition_version: 'v1',
        },
      }));
      expect(paused.eventType).toBe('workflow.paused');
      // The pause gives up the lease, so no record may begin or end after it.
      expect(log.slice(0, log.indexOf('workflow.paused')).filter(entry => entry.startsWith('tool:')).sort()).toEqual([
        'tool:look:1', 'tool:look:2', 'tool:look:3',
      ]);
    } finally {
      vi.restoreAllMocks();
      WorkflowRegistry.clear();
    }
  });

  it('leave the callbacks after a call that stops the run to its next attempt', async () => {
    const journal = new Journal();
    let lost = true;
    journal.onComplete = key => {
      if (key === 'tool:look:1' && lost) throw new ActivationError(ActivationErrorCode.DurabilityUnavailable, 'worker lost');
    };
    const after: string[] = [];
    const assistant = agent('assistant', modelAskingFor(['1', 'look', { x: 'a' }], ['2', 'look', { x: 'b' }]), [plain('look')], {
      callbacks: { afterTool: ({ args }: any) => { after.push(args.x); } },
    });
    await expect(run(assistant, attempt(journal))).rejects.toThrow('worker lost');
    expect(after).toEqual([]);
    lost = false;
    await run(assistant, attempt(journal));
    expect(after).toEqual(['a', 'b']);
  });

  it('do not start once a beforeTool of theirs pauses the run', async () => {
    const journal = new Journal();
    const assistant = agent('assistant', modelAskingFor(['1', 'look', { x: 'a' }], ['2', 'look', { x: 'b' }]), [plain('look')], {
      callbacks: { beforeTool: async ({ args, context }: any) => {
        if (args.x === 'b') await context.waitForUser('Look at b?');
      } },
    });
    await expect(run(assistant, attempt(journal))).rejects.toMatchObject({ question: 'Look at b?' });
    // A call begun after the pause would hold a record its lease can't finish.
    expect([...journal.records.values()].map(record => record.key)).toEqual(['model:openai/fixture:0']);

    const resumed = attempt(journal);
    await resumed.setUserResponse(0, 'yes');
    expect((await run(assistant, resumed)).output).toBe('"a" "b"');
  });

  it("keep the model's private reasoning out of their events", async () => {
    const model = modelAskingFor(['1', 'look', { x: 'a' }], ['2', 'look', { x: 'b' }], ['3', 'missing', {}]);
    const provider = (model as any).model;
    const { generate } = provider;
    const requests: any[] = [];
    provider.stream = async (request: any, callback: (chunk: unknown) => void) => {
      requests.push(request);
      const response = await generate(request);
      for (const call of response.toolCalls) call.providerData = { note: 'private reasoning' };
      callback({ chunkType: 'completed', response });
    };
    const events: any[] = [];
    for await (const event of agent('assistant', model, [plain('look')]).stream('question')) {
      events.push('eventType' in event ? event : event.toolCalls);
    }
    expect(events.filter(event => event.eventType?.includes('tool_call'))).toHaveLength(6);
    expect(inspect(events, { depth: null })).not.toContain('private reasoning');
    // The model gets it back.
    expect(JSON.stringify(requests[1])).toContain('private reasoning');
  });

  it('wait for a handoff to be reached, and stop at it', async () => {
    const ran: string[] = [];
    const look = new Tool('look', 'Look', async (_ctx, { x }) => { await sleep(5); ran.push(x); return x; });
    const writer = agent('writer', modelAskingFor(['c', 'look', { x: 'inner' }]), [look]);
    const model = modelAskingFor(
      ['1', 'look', { x: 'a' }], ['2', 'transfer_to_writer', { message: 'go' }], ['3', 'look', { x: 'b' }],
    );
    const result = await agent('router', model, [look], { handoffs: [writer] }).run('question');
    expect(result.handoffTo).toBe('writer');
    expect(ran).toEqual(['a', 'inner']);
  });

  it('give each agent its own sandbox', async () => {
    const together = meeting(2);
    const used: Record<string, string> = {};
    const which = new Tool('which', 'Which', async (ctx: any, { me }) => {
      await together();
      used[me] = ctx.sandbox.name;
      return ctx.sandbox.name;
    });
    const child = (name: string) => agent(name, modelAskingFor(['c', 'which', { me: name }]), [which], {
      sandbox: { name: `box-${name}`, close: async () => {} },
    });
    const model = modelAskingFor(['1', 'left', { message: 'go' }], ['2', 'right', { message: 'go' }]);
    await agent('parent', model, [child('left'), child('right')]).run('question');
    expect(used).toEqual({ left: 'box-left', right: 'box-right' });
  });

  it('read the files a skill loaded before them brought', async () => {
    const files = new Map<string, string>();
    const sandbox = {
      writeFile: async (path: string, content: Buffer) => {
        await new Promise(resolve => setImmediate(resolve));
        files.set(path, content.toString());
      },
      readFile: async (path: string) => ({ content: Buffer.from(files.get(path) ?? 'no such file') }),
      close: async () => {},
    };
    const model = modelAskingFor(
      ['1', 'load_skill', { skill_name: 'greet' }], ['2', 'sandbox_read_file', { path: 'skills/greet/run.sh' }],
    );
    const result = await agent('assistant', model, [], { sandbox, skills: [skill('greet', true)] }).run('question');
    expect(result.output).toContain('echo hello');
  });

  it('stop when the caller stops reading', async () => {
    let stopped = false;
    const look = new Tool('look', 'Look', async (ctx, { x }) => {
      if (x === 'quick') return x;
      await new Promise<void>(resolve => ctx.signal!.addEventListener('abort', () => { stopped = true; resolve(); }));
      return x;
    });
    const model = modelAskingFor(['1', 'look', { x: 'quick' }], ['2', 'look', { x: 'slow' }]);
    for await (const event of agent('assistant', model, [look]).stream('question')) {
      if ((event as any).eventType === 'agent.tool_call.completed' || (event as any).eventType === 'tool_call.completed') break;
    }
    await sleep(5);
    expect(stopped).toBe(true);
  });

  it.each(['a tool', 'an agent'])('stop a ctx.sleep in %s when the caller stops reading', async where => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let asleep!: () => void;
      const waiting = new Promise<void>(resolve => { asleep = resolve; });
      const outcome: string[] = [];
      const quick = new Tool('quick', 'Quick', async () => { await waiting; return 'done'; });
      const slow = new Tool('slow', 'Slow', async ctx => {
        const nap = ctx.sleep(60_000);
        asleep();
        await nap.then(() => outcome.push('went on'), () => outcome.push('stopped'));
      });
      const child = agent('child', modelAskingFor(['c', 'slow', {}]), [slow]);
      const other = where === 'a tool' ? 'slow' : 'child';
      const model = modelAskingFor(['1', 'quick', {}], ['2', other, { message: 'go' }]);
      for await (const event of agent('assistant', model, [quick, slow, child]).stream('question')) {
        if ((event as any).eventType === 'agent.tool_call.completed' || (event as any).eventType === 'tool_call.completed') break;
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(outcome).toEqual(['stopped']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('tool calls of a run that can be resumed by the order of its work', () => {
  /** Lets everything else that can run go first. */
  const yieldToOthers = async () => { for (let n = 0; n < 50; n++) await new Promise(resolve => setImmediate(resolve)); };
  /** Two calls of the tool, in which `slow.call` gets to `work` last if they overlap. */
  const lookups = (slow: { call: string }, work: (ctx: any, x: string) => Promise<unknown>) => agent(
    'assistant',
    modelAskingFor(['1', 'look', { x: 'a' }], ['2', 'look', { x: 'b' }]),
    [new Tool('look', 'Look', async (ctx: any, { x }) => {
      if (x === slow.call) await yieldToOthers();
      return `${x}: ${await work(ctx, x)}`;
    })],
  );

  it("keep their steps' results when a local context is restored", async () => {
    const slow = { call: 'b' };
    let steps = 0;
    const assistant = lookups(slow, (ctx, x) => ctx.step('fetch', async () => { steps++; return x; }));
    const first = new ContextImpl('i', 'r', 0, 's', { storage: 'memory' });
    expect((await run(assistant, first)).output).toBe('"a: a" "b: b"');

    slow.call = 'a';
    const resumed = new ContextImpl('i', 'r', 1, 's', { storage: 'memory', checkpoints: first.checkpointSnapshot() });
    expect((await run(assistant, resumed)).output).toBe('"a: a" "b: b"');
    expect(steps).toBe(2);
  });

  it('get the answers to their own questions in a local context', async () => {
    const slow = { call: 'a' };
    const assistant = lookups(slow, (ctx, x) => ctx.waitForUser(`What is ${x}?`));
    const answers: Array<[number, string]> = [];
    const next = async () => {
      const context = new ContextImpl('i', 'r', answers.length, 's', { storage: 'memory' });
      for (const [pause, answer] of answers) await context.setUserResponse(pause, answer);
      return run(assistant, context);
    };
    for (slow.call of ['a', 'b']) {
      const pause = await next().catch(error => error);
      answers.push([pause.pauseIndex, `answer to ${pause.question}`]);
    }
    expect((await next()).output).toBe('"a: answer to What is a?" "b: answer to What is b?"');
  });

  it('keep their model calls when the agent is not given the context of the hosted run', async () => {
    const slow = { call: 'b' };
    const model = modelAskingFor();
    const assistant = lookups(slow, async (_ctx, x) => {
      await model.generate({ model: 'openai/fixture', messages: [{ role: 'user', content: x }] } as any);
      return x;
    });
    const journal = new Journal();
    const next = () => runWithContext({ runId: 'run', executionContext: attempt(journal) }, () => assistant.run('question'));
    expect((await next()).output).toBe('"a: a" "b: b"');
    const recorded = journal.completed.length;

    slow.call = 'a';
    expect((await next()).output).toBe('"a: a" "b: b"');
    expect(journal.completed).toHaveLength(recorded);
  });
});

describe('maxParallelTools', () => {
  beforeEach(() => AgentRegistry.clear());

  const calls = (name: string, ...xs: string[]) => xs.map((x): Call => [`call-${x}`, name, { x, message: x }]);
  const turn = () => new Promise(resolve => setImmediate(resolve));

  it.each([[1, 1], [2, 2], [undefined, 4]])('of %s runs %s of four calls at once, in call order', async (limit, expected) => {
    const rounds = [0, 1, 2, 3].map(() => meeting(expected));
    const starts: string[] = [];
    let active = 0;
    let most = 0;
    const look = new Tool('look', 'Look', async (_ctx, { x }) => {
      const round = Math.floor(starts.length / expected);
      starts.push(x);
      most = Math.max(most, ++active);
      await rounds[round]();
      await turn(); // One call too many would have started by now.
      active--;
      return x;
    });
    const assistant = agent('assistant', modelAskingFor(...calls('look', 'a', 'b', 'c', 'd')), [look], { maxParallelTools: limit });
    expect((await assistant.run('question')).output).toBe('"a" "b" "c" "d"');
    expect(starts).toEqual(['a', 'b', 'c', 'd']);
    expect(most).toBe(expected);
  });

  it.each([[1, ['a']], [2, ['a', 'b', 'c']]])('of %s runs %s when the first call stops the run', async (limit, expected) => {
    const journal = new Journal();
    const ran: string[] = [];
    let lose!: () => void;
    const lost = new Promise<void>(resolve => { lose = resolve; });
    const look = new Tool('look', 'Look', async (_ctx, { x }) => {
      ran.push(x);
      if (x === 'b') await lost.then(turn);
      return x;
    });
    journal.onComplete = key => {
      if (key !== 'tool:look:call-a') return;
      lose();
      throw new ActivationError(ActivationErrorCode.DurabilityUnavailable, 'worker lost');
    };
    const assistant = agent('assistant', modelAskingFor(...calls('look', 'a', 'b', 'c')), [look], { maxParallelTools: limit });
    await expect(run(assistant, attempt(journal))).rejects.toThrow('worker lost');
    // Calls that start together can get to their tool in any order.
    expect([...ran].sort()).toEqual(expected);
    // The others of its group finished before the run ended.
    expect(journal.completed.filter(key => key.startsWith('tool:')).sort()).toEqual(expected.slice(1).map(x => `tool:look:call-${x}`));
  });

  it.each([[1, undefined], [undefined, 1], [2, 1], [1, 2], [2, undefined]])(
    'can change from %s to %s between attempts and keep every record',
    async (first, second) => {
      const journal = new Journal();
      const ran: string[] = [];
      let modelCalls = 0;
      journal.onBegin = request => {
        // Fails once every call of the reply is recorded.
        if (request.stableKey.startsWith('model:') && !request.parentActivationId?.length && ++modelCalls === 2) {
          throw new ActivationError(ActivationErrorCode.DurabilityUnavailable, 'worker lost');
        }
      };
      const look = new Tool('look', 'Look', async (_ctx, { x }) => { ran.push(x); return x; });
      const answer = new Tool('answer', 'Answer', async () => { ran.push('answer'); return 'ok'; });
      const model = modelAskingFor(...calls('specialist', 'cats'), ...calls('look', 'a'), ...calls('specialist', 'dogs', 'birds'));
      const attemptWith = (maxParallelTools?: number) => {
        AgentRegistry.clear();
        const specialist = agent('specialist', modelAskingFor(['c', 'answer', {}]), [answer]);
        return run(agent('assistant', model, [look, specialist], { maxParallelTools }), attempt(journal));
      };
      await expect(attemptWith(first)).rejects.toThrow('worker lost');
      const recorded = [...journal.records.keys()];
      const once = ['a', 'answer', 'answer', 'answer'];
      expect([...ran].sort()).toEqual(once);

      expect((await attemptWith(second)).output).toBe('"\\"ok\\"" "a" "\\"ok\\"" "\\"ok\\""');
      expect([...ran].sort()).toEqual(once);
      // Only the model call that failed is new.
      expect(journal.records.size).toBe(recorded.length + 1);
    },
  );

  it('numbers child agents in the order they run one at a time, also when beforeTool runs the same agent', async () => {
    const journal = new Journal();
    let modelCalls = 0;
    journal.onBegin = request => {
      if (request.stableKey.startsWith('model:') && !request.parentActivationId && ++modelCalls === 2) {
        throw new ActivationError(ActivationErrorCode.DurabilityUnavailable, 'worker lost');
      }
    };
    const answer = new Tool('answer', 'Answer', async () => 'ok');
    const specialistModel = modelAskingFor(['c', 'answer', {}]);
    const specialist = agent('specialist', specialistModel, [answer]);
    const ask = (agent('asker', specialistModel, [specialist]) as any).tools.get('specialist') as Tool;
    const callbacks = {
      beforeTool: async ({ args, context }: any) => {
        await ask.invoke(context, { message: `check ${args.message}` });
      },
    };
    const attemptWith = (maxParallelTools?: number) => run(
      agent(
        'parent',
        modelAskingFor(['1', 'specialist', { message: 'cats' }], ['2', 'specialist', { message: 'dogs' }]),
        [specialist],
        { maxParallelTools, callbacks },
      ),
      attempt(journal),
    );
    await expect(attemptWith(1)).rejects.toThrow('worker lost');
    const children = () => [...journal.records.values()].filter(({ key }) => key.startsWith('child:specialist:')).length;
    const recorded = children();
    expect(recorded).toBe(4);

    expect((await attemptWith()).output).toBe('"\\"ok\\"" "\\"ok\\""');
    expect(children()).toBe(recorded);
  });

  // Before calls ran together, each had both its callbacks before the next.
  it('keeps the place of what both callbacks record, also in a run that began before calls ran together', async () => {
    const journal = new Journal();
    let modelCalls = 0;
    journal.onBegin = request => {
      if (request.stableKey.startsWith('model:') && ++modelCalls === 2) {
        throw new ActivationError(ActivationErrorCode.DurabilityUnavailable, 'worker lost');
      }
    };
    const audit = (when: string) => async ({ args, context }: any) => {
      await context.step('audit', async () => when, { input: { at: `${when} ${args.x}` } });
    };
    const callbacks = { beforeTool: audit('before'), afterTool: audit('after') };
    const attemptWith = (maxParallelTools?: number) => run(
      agent('assistant', modelAskingFor(...calls('look', 'a', 'b')), [plain('look')], { maxParallelTools, callbacks }),
      attempt(journal),
    );
    await expect(attemptWith(1)).rejects.toThrow('worker lost');
    expect((await attemptWith()).output).toBe('"a" "b"');
  });

  it('of 1 finishes each call, with its callbacks, before the next', async () => {
    const log: string[] = [];
    const look = new Tool('look', 'Look', async (_ctx, { x }) => { log.push(`run ${x}`); return x; });
    const assistant = agent('assistant', modelAskingFor(...calls('look', 'a', 'b')), [look], {
      maxParallelTools: 1,
      callbacks: {
        beforeTool: ({ args }: any) => { log.push(`before ${args.x}`); },
        afterTool: ({ args }: any) => { log.push(`after ${args.x}`); },
      },
    });
    await run(assistant, attempt(new Journal()));
    expect(log).toEqual(['before a', 'run a', 'after a', 'before b', 'run b', 'after b']);
  });

  it("leaves the calls of an agent it calls to that agent's own limit", async () => {
    const together = meeting(2);
    const look = new Tool('look', 'Look', async () => { await together(); return 'ok'; });
    const child = agent('child', modelAskingFor(...calls('look', 'a', 'b')), [look]);
    const parent = agent('parent', modelAskingFor(...calls('child', 'go')), [child], { maxParallelTools: 1 });
    expect((await run(parent, attempt(new Journal()))).output).toContain('ok');
  });

  it.each([0, -1, 1.5, NaN, '2', true, null])('refuses %s', maxParallelTools => {
    expect(() => agent('assistant', modelAskingFor(), [], { maxParallelTools })).toThrow(RangeError);
  });
});

describe('groupToolCalls', () => {
  /** As an agent makes for itself when it is given none. */
  const ownContext = () => new ContextImpl('i', 'r', 0, 's', { runsOnce: true });
  const names = (tools: any[], context = ownContext(), ids?: string[]) => {
    const caller = agent('caller', modelAskingFor(), tools);
    const map = (caller as any).tools as Map<string, Tool>;
    const calls = [...map.keys()].map((name, n) => ({ id: ids?.[n] ?? name, name, arguments: '{}' }));
    return groupToolCalls(calls, map, context).map(group => group.map(({ call }) => call.name));
  };
  const child = (name: string, tools: any[] = [], options = {}) => agent(name, modelAskingFor(), tools, options);
  const box = () => ({ close: async () => {} });

  it.each([
    ['plain tools', () => [plain('a'), plain('b')], [['a', 'b']]],
    ['a tool a person approves', () => [plain('a'), plain('b', { confirmation: true })], [['a'], ['b']]],
    ['an unrecorded tool', () => [plain('a'), plain('b', { durable: false })], [['a'], ['b']]],
    ['agents', () => [child('a'), child('b')], [['a', 'b']]],
    ['an agent that can pause', () => [child('a'), child('b', [plain('c', { confirmation: true })])], [['a'], ['b']]],
    ['an agent working in the caller\'s sandbox', () => [child('a'), child('b', sandboxTools())], [['a'], ['b']]],
    ['an agent with its own sandbox', () => [child('a'), child('b', [], { sandbox: box() })], [['a', 'b']]],
    ['sandbox tools', () => sandboxTools(), [
      ['sandbox_execute_code'], ['sandbox_write_file'], ['sandbox_read_file', 'sandbox_list_files'],
    ]],
  ])('%s', (_name, tools, expected) => {
    AgentRegistry.clear();
    expect(names(tools())).toEqual(expected);
  });

  it('keeps a skill apart only if it comes with files', () => {
    const groups = (...skills: Skill[]) => names([
      child('a', [], { skills }), child('b', [], { skills }),
      ...(agent('caller', modelAskingFor(), [], { skills }) as any).tools.values(),
    ]);
    expect(groups(skill('words'))).toEqual([['a', 'b', 'load_skill']]);
    expect(groups(skill('words'), skill('script', true))).toEqual([['a'], ['b'], ['load_skill']]);
  });

  it('keeps two calls to an agent with a sandbox apart', () => {
    const shared = box();
    expect(names([child('a', [], { sandbox: shared }), child('b', [], { sandbox: shared })])).toEqual([['a'], ['b']]);
  });

  it("keeps an agent that brings the caller's sandbox apart", () => {
    const shared = box();
    const context = Object.assign(ownContext(), { sandbox: shared });
    expect(names([plain('a'), child('b', [], { sandbox: shared })], context)).toEqual([['a'], ['b']]);
  });

  it('keeps an agent apart that uses the sandbox some tools were made with', () => {
    const shared = box() as any;
    const readers = sandboxTools({ sandbox: shared }).filter(tool => tool.name === 'sandbox_read_file');
    expect(names([...readers, child('a', [], { sandbox: shared })])).toEqual([['sandbox_read_file'], ['a']]);
    expect(names([...readers, child('a', [], { sandbox: box() })])).toEqual([['sandbox_read_file', 'a']]);
    // Each has a sandbox of its own, and tools for the same other one.
    const both = ['b', 'c'].map(name => child(name, sandboxTools({ sandbox: shared }), { sandbox: box() }));
    expect(names(both)).toEqual([['b'], ['c']]);
    // So has an agent that loads its skills' files into the shared one, or calls one that does.
    const loader = child('d', [makeLoadSkillTool(new Map([['s', skill('s', true)]]), shared)], { sandbox: box() });
    expect(names([...readers, loader])).toEqual([['sandbox_read_file'], ['d']]);
    expect(names([...readers, child('e', [loader])])).toEqual([['sandbox_read_file'], ['e']]);
  });

  it('keeps recorded calls apart when their ids are missing or repeated', () => {
    const context = attempt(new Journal());
    expect(names([plain('a'), plain('b')], context)).toEqual([['a', 'b']]);
    expect(names([plain('a'), plain('b')], context, ['same', 'same'])).toEqual([['a'], ['b']]);
    expect(names([plain('a'), plain('b')], context, ['', '1'])).toEqual([['a'], ['b']]);
  });

  it.each([
    ['a hosted run that records none of them', { metadata: { project_id: 'p' } }],
    ['a local context', {}],
    ['a restored local context', { checkpoints: { 'step:fetch': 'a' } }],
    ['a context that saves to a file', { storage: 'sqlite', dbPath: join(tmpdir(), 'state.db'), runsOnce: true }],
  ] as const)('keeps calls in order in %s', (_name, options) => {
    const context = new ContextImpl('i', 'r', 0, 's', options);
    expect(names([plain('a'), plain('b')], context)).toEqual([['a'], ['b']]);
  });
});

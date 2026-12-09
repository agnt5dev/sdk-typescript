import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../agent.js';
import { Worker } from '../worker.js';

// A direct agent invocation reads the session's history, runs the agent and
// writes the history back with the new turn. A read that failed must not be
// taken for an empty history, or the write replaces the stored conversation
// with this one turn.

function echoAgent(calls: string[]): Agent {
  return {
    name: 'echo',
    async *stream(message: string) {
      calls.push(message);
      yield { output: `echo: ${message}`, toolCalls: [], context: {} };
    },
  } as unknown as Agent;
}

function stubGateway(onGet: () => Response | Promise<Response>) {
  const sets: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/get')) return onGet();
    if (url.endsWith('/set')) {
      sets.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 200 });
    }
    throw new Error(`unexpected request ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { sets };
}

async function dispatch() {
  const calls: string[] = [];
  const worker = new Worker('session-history', { containProcessErrors: false });
  worker.registerAgents([echoAgent(calls)]);
  const result = JSON.parse(await (worker as any).processMessage({
    invocationId: 'run',
    componentName: 'echo',
    componentType: 'agent',
    inputJson: JSON.stringify({ message: 'hello', session_id: 'session-1' }),
    metadata: { run_id: 'run', dispatch_mode: 'pull' },
  }));
  return { result, calls };
}

describe('agent session history', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    { name: 'the gateway fails', onGet: () => new Response('{"error":"unavailable"}', { status: 503 }) },
    { name: 'the request fails', onGet: () => { throw new TypeError('fetch failed'); } },
    { name: 'the body is not JSON', onGet: () => new Response('<html>', { status: 200 }) },
    // The gateway answers 200 with a null state when the stored bytes aren't JSON.
    { name: 'the stored state is unreadable', onGet: () => new Response('{"state":null,"version":4}', { status: 200 }) },
    { name: 'the stored state is not an object', onGet: () => new Response('{"state":"oops","version":4}', { status: 200 }) },
    { name: 'the response has no state', onGet: () => new Response('{"version":4}', { status: 200 }) },
  ])('fails the run and keeps the stored history when $name', async ({ onGet }) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sets } = stubGateway(onGet);

    const { result, calls } = await dispatch();

    expect(result.eventType).toBe('run.failed');
    expect(calls).toEqual([]);
    expect(sets).toEqual([]);
  });

  it('raises a retryable state load error', async () => {
    stubGateway(() => new Response('{}', { status: 503 }));
    const worker = new Worker('session-history');

    await expect((worker as any)._loadSessionHistory('session-1', 'echo')).rejects.toMatchObject({
      name: 'StateLoadError',
      retryable: true,
      entityType: 'AgentSession',
      entityKey: 'agent:echo:session-1',
      scope: 'session',
      scopeId: 'session-1',
    });
  });

  it('starts an empty history when the session has none yet', async () => {
    const { sets } = stubGateway(() => new Response('{"error":"entity not found"}', { status: 404 }));

    const { result, calls } = await dispatch();

    expect(result.eventType).not.toBe('run.failed');
    expect(calls).toEqual(['hello']);
    expect((sets[0] as any).input.messages.map((m: any) => m.content)).toEqual(['hello', 'echo: hello']);
  });

  it('appends the turn to the stored history', async () => {
    const { sets } = stubGateway(() => new Response(JSON.stringify({
      state: { messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }] },
      version: 3,
    }), { status: 200 }));

    const { result } = await dispatch();

    expect(result.eventType).not.toBe('run.failed');
    expect((sets[0] as any).input.messages.map((m: any) => m.content))
      .toEqual(['earlier', 'reply', 'hello', 'echo: hello']);
  });
});

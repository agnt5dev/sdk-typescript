import { afterEach, describe, expect, it, vi } from 'vitest';
import { runChildWorkflow } from '../child-workflow.js';
import { Client } from '../client.js';
import { ContextImpl } from '../context.js';

const COMPLETED = { run_id: 'run-1', status: 'completed', status_code: 200, output: 'done' };
const STORED = { run_id: 'run-1', status: 'completed', status_code: 200, output_ref: { ref: 's3://outputs/run-1.json' } };

/** Answers each path from its list, then repeats the list's last answer. A number is an HTTP error. */
function gateway(answers: { status?: unknown[]; result?: unknown[]; output?: unknown[] }) {
  const lists: Record<string, unknown[]> = {
    status: [...(answers.status ?? [COMPLETED])],
    result: [...(answers.result ?? [COMPLETED])],
    output: [...(answers.output ?? [{ output: 'large' }])],
    submit: [{ run_id: 'run-1', status: 'enqueued' }],
  };
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const kind = /\/(submit|output)$/.exec(url)?.[1] ?? /\/v1\/(status|result)\//.exec(url)![1];
    calls.push(kind);
    const list = lists[kind];
    const answer = list.length > 1 ? list.shift() : list[0];
    return typeof answer === 'number'
      ? new Response('{"error":"restarting"}', { status: answer })
      : new Response(JSON.stringify(answer), { status: 200 });
  }));
  return calls;
}

const client = () => new Client({ gatewayUrl: 'http://gateway.test', apiKey: 'agnt5_sk_test' });

describe('a 503 while a client waits for a run', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('is thrown by getResult', async () => {
    gateway({ result: [503] });
    await expect(client().getResult('run-1')).rejects.toThrow('HTTP 503: Failed to get result');
  });

  it('does not end waitForResult', async () => {
    gateway({ status: [503, { ...COMPLETED, status: 'running' }, 503, COMPLETED], result: [503, COMPLETED] });
    expect((await client().waitForResult('run-1', 5000, 1)).output).toBe('done');
  });

  it('is named by waitForResult when it lasts until the timeout', async () => {
    const calls = gateway({ status: [503] });
    await expect(client().waitForResult('run-1', 30, 5))
      .rejects.toThrow('Timeout waiting for run to complete after 30ms; the server last answered 503');
    expect(calls.length).toBeGreaterThan(1);
  });

  it('does not end waitForOutput', async () => {
    gateway({ status: [503, COMPLETED], result: [STORED], output: [503, 503, { output: 'large' }] });
    expect(await client().waitForOutput('run-1', 5000, 1)).toBe('large');
  });

  it('is thrown by waitForOutput when it lasts until the timeout', async () => {
    const calls = gateway({ result: [STORED], output: [503] });
    await expect(client().waitForOutput('run-1', 30, 5)).rejects.toMatchObject({ statusCode: 503 });
    expect(calls.filter(kind => kind === 'output').length).toBeGreaterThan(1);
  });

  it('does not make waitForOutput try again past its timeout', async () => {
    const calls = gateway({ result: [STORED], output: [503, { output: 'late' }] });
    await expect(client().waitForOutput('run-1', 100, 300)).rejects.toMatchObject({ statusCode: 503 });
    expect(calls.filter(kind => kind === 'output')).toHaveLength(1);
  });

  it('does not fail a child workflow', async () => {
    vi.stubEnv('AGNT5_GATEWAY_URL', 'http://gateway.test');
    vi.stubEnv('AGNT5_API_KEY', 'agnt5_sk_test');
    try {
      gateway({ status: [503, COMPLETED], result: [503, STORED], output: [503, { output: 'large' }] });
      const parent = new ContextImpl('inv', 'parent', 0, 'parent', { storage: 'memory', metadata: { component_type: 'workflow' } });
      expect(await runChildWorkflow(parent, 'child', {}, async () => 'local')).toBe('large');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves other errors to end the wait at once', async () => {
    const calls = gateway({ status: [401] });
    await expect(client().waitForResult('run-1', 5000, 1)).rejects.toThrow('HTTP 401');
    expect(calls).toEqual(['status']);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWithContext } from '../async-context.js';
import { Client } from '../client.js';
import { runAsCaller } from '../run-clock.js';

afterEach(() => vi.unstubAllGlobals());

function stubGateway(): Headers[] {
  const seen: Headers[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, request: RequestInit) => {
    seen.push(new Headers(request.headers));
    if (url.endsWith('/stream')) {
      return new Response('event: run.completed\nid: done\ndata: {"output_data": "ok"}\n\n', { status: 200 });
    }
    return new Response(JSON.stringify({ run_id: 'run-2', batch_id: 'batch-1', status: 'completed', output: 'ok' }), { status: 200 });
  }));
  return seen;
}

async function startRuns(): Promise<void> {
  const client = new Client({ gatewayUrl: 'http://gateway.test' });
  await client.run('report');
  await client.submit('report');
  for await (const _ of client.events('report')) { /* read to the end */ }
  await client.batch('report', [{ input: {} }]);
  await client.workflow('report').submit({});
}

const named = (seen: Headers[]) => seen.map(headers => [headers.get('x-parent-run-id'), headers.get('x-root-run-id')]);

describe('a run started from inside a run', () => {
  it('names it and its root in every call', async () => {
    const seen = stubGateway();
    await runWithContext({ runId: 'run-1', metadata: { root_run_id: 'run-0' } }, startRuns);
    expect(named(seen)).toEqual(Array(5).fill(['run-1', 'run-0']));
  });

  it('names it from a serverless handler too, as its own root when none is known', async () => {
    const seen = stubGateway();
    await runAsCaller({ now: async () => new Date(), runId: 'run-1' }, startRuns);
    expect(named(seen)).toEqual(Array(5).fill(['run-1', 'run-1']));
  });

  it('names none from outside a run', async () => {
    const seen = stubGateway();
    await startRuns();
    expect(named(seen)).toEqual(Array(5).fill([null, null]));
  });

  it('keeps the parent the caller names, without this run\'s root', async () => {
    const seen = stubGateway();
    const client = new Client({ gatewayUrl: 'http://gateway.test' });
    await runWithContext({ runId: 'run-1' }, async () => {
      await client.submit('report', {}, { parentRunId: 'run-9', rootRunId: 'run-8' });
      await client.submit('report', {}, { parentRunId: 'run-9' });
      await client.run('report', {}, { parentRunId: 'run-9' });
    });
    expect(named(seen)).toEqual([['run-9', 'run-8'], ['run-9', null], ['run-9', null]]);

    seen.length = 0;
    const metadata = { parent_run_id: 'run-9' };
    await runWithContext({ runId: 'run-1' }, async () => {
      await client.batch('report', [{}], { metadata });
      await client.batch('report', [{ input: {} }, { input: {}, metadata }]);
    });
    expect(named(seen)).toEqual([[null, null], [null, null]]);
  });

  it('gives a batch\'s other items the calling run when one names its own parent', async () => {
    const seen = stubGateway();
    const client = new Client({ gatewayUrl: 'http://gateway.test' });
    const kept = { input: {}, metadata: { tag: 'a' } };
    await runWithContext({ runId: 'run-1', metadata: { root_run_id: 'run-0' } }, () =>
      client.batch('report', [{ input: {}, metadata: { parent_run_id: 'run-9' } }, kept, { plain: true }]));
    expect(named(seen)).toEqual([[null, null]]);
    const { items } = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
    const calling = { parent_run_id: 'run-1', root_run_id: 'run-0' };
    expect(items.map((item: any) => item.metadata)).toEqual([
      { parent_run_id: 'run-9' }, { ...calling, tag: 'a' }, calling,
    ]);
    expect(kept.metadata).toEqual({ tag: 'a' });
  });
});

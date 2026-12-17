import { describe, expect, it } from 'vitest';
import { agentJudge, getToolCallNames, getToolCalls, getTotalTokens, toolTrajectoryMatches } from '../scorer.js';
import type { ScorerRequest } from '../scorer.js';

// What the platform sends a deployed scorer for an agent run, cut to the fields
// read here. An unset field is "" or 0. There is no `trace`.
const step = (kind: string, tool_name: string, fields = {}) => ({
  kind, tool_name, name: tool_name || kind, arguments_hash: '', error_code: '', duration_ms: 0,
  run_id: 'run-1', span_id: '', started_at: 0, ended_at: 0, status: 'completed', ...fields,
});
const context = {
  schema_version: 'agnt5.eval.trace_eval_context.v1',
  execution_steps: [
    step('span', '', { status: 'running' }),
    step('llm_call', '', { tokens: 190 }),
    step('tool_call', 'lookup_order', {
      span_id: 'span-a', started_at: 1797445061926, ended_at: 1797445061934, duration_ms: 9,
    }),
    step('tool_call', 'issue_refund', { status: 'failed', error_code: 'TIMEOUT' }),
  ],
  features: { total_tokens: 1368, tool_call_count: 2 },
};
const deployed = (extra: Partial<ScorerRequest> = {}): ScorerRequest => ({ output: 'done', trace_eval_context: context, ...extra });

describe('scorer helpers in a deployed scorer', () => {
  it('read tool calls from trace_eval_context, in order', () => {
    expect(getToolCallNames(deployed())).toEqual(['lookup_order', 'issue_refund']);
    expect(toolTrajectoryMatches(getToolCallNames(deployed()), ['lookup_order', 'issue_refund'])).toBe(true);
    const [lookup, refund] = getToolCalls(deployed());
    expect(lookup).toEqual({
      name: 'lookup_order', spanId: 'span-a', status: 'completed',
      startedAt: 1797445061926, endedAt: 1797445061934, timestampNs: 1797445061926 * 1_000_000,
      metadata: { run_id: 'run-1', duration_ms: 9 },
    });
    expect(refund).toMatchObject({ status: 'failed', metadata: { error_code: 'TIMEOUT' } });
    expect(refund.startedAt).toBeUndefined();
  });

  it('read total tokens from trace_eval_context', () => {
    expect(getTotalTokens(deployed())).toBe(1368);
  });

  it('prefer the trace when it has calls, because its events carry arguments', () => {
    const event = (eventType: string, data: Record<string, any>) =>
      ({ eventType, eventId: eventType, correlationId: eventType, timestampNs: 1, data });
    const request = deployed({
      trace: [
        event('lm.completed', { total_tokens: 12 }),
        event('tool_call.completed', { tool_name: 'search', arguments: { q: 'x' } }),
      ],
    });
    expect(getToolCalls(request)).toMatchObject([{ name: 'search', arguments: { q: 'x' } }]);
    expect(getTotalTokens(request)).toBe(12);
  });

  it.each([undefined, null, 'text', {}, { execution_steps: 'x', features: null }, { execution_steps: [null, 'x', {}] }])(
    'see nothing in a missing or malformed context: %j',
    trace_eval_context => {
      const request = { output: 'done', trace: [], trace_eval_context };
      expect(getToolCalls(request)).toEqual([]);
      expect(getTotalTokens(request)).toBe(0);
    },
  );

  it('leave agentJudge evidence listing each tool call once', async () => {
    let prompt = '';
    const generate = async ({ messages }: any) => {
      prompt = messages[1].content;
      return { text: '{"score":1,"passed":true,"label":"pass","explanation":"ok"}' };
    };
    const result = await agentJudge(
      deployed({ input: 'Refund my order', config: { model: 'gpt-test' } }),
      { runId: 'run-1', correlationId: 'c', attempt: 0, log: () => {}, llmJudgeLm: { generate } } as any,
    );
    expect(result.metadata?.evidence_sources).toEqual(['trace_eval_context']);
    expect(prompt.split('"tool_name":"lookup_order"').length + prompt.split('"tool_name": "lookup_order"').length - 2).toBe(1);
  });
});

import { describe, expect, it } from 'vitest';
import { llmJudge } from '../scorer.js';

// A step as the platform sends it: every field, most of them empty.
const step = (index: number, tool_name: string, fields = {}) => ({
  role: '', summary_safe: '', error_code: '', result_hash: '', arguments_ref: '', tokens: null, flags: [],
  index, kind: 'tool', tool_name, status: 'completed', duration_ms: 0, ...fields,
});
const trace = (...steps: any[]) => ({
  schema_version: 'v1',
  root_run_id: 'run-1',
  evidence_refs: Array(50).fill('ref'),
  redaction_policy_snapshot: { blocked_keys: ['arguments'] },
  plan: { steps: [] },
  execution_steps: steps,
  features: { tool_call_count: steps.length, error_count: 0 },
});
const RUN = trace(
  step(0, 'lookup_order', { arguments_ref: 's3://bucket/args', arguments_hash: 'h1' }),
  step(1, 'refund', { status: 'failed', error_code: 'TIMEOUT' }),
);

async function promptFor(config: Record<string, any>, trace_eval_context: any = RUN): Promise<string> {
  let prompt = '';
  const generate = async ({ messages }: any) => {
    prompt = messages[1].content;
    return { text: '{"label":"Pass","explanation":"ok"}' };
  };
  await llmJudge(
    {
      output: 'refunded', input: 'refund O-1', trace_eval_context,
      config: { model: 'gpt-test', choice_scores: { Pass: 1, Fail: 0 }, ...config },
    },
    { llmJudgeLm: { generate } } as any,
  );
  return prompt;
}
const contextIn = (prompt: string) => JSON.parse(prompt.split('TRACE:')[1].split('\n\n## Output')[0]);
const prompt_template = 'TRACE:{{context}}';

describe('{{context}} in an llm_judge prompt template', () => {
  it("holds the run's steps, without empty fields", async () => {
    expect(contextIn(await promptFor({ prompt_template }))).toEqual({
      execution_steps: [
        { index: 0, kind: 'tool', tool_name: 'lookup_order', status: 'completed', duration_ms: 0, arguments_hash: 'h1' },
        { index: 1, kind: 'tool', tool_name: 'refund', status: 'failed', duration_ms: 0, error_code: 'TIMEOUT' },
      ],
      features: { tool_call_count: 2, error_count: 0 },
    });
  });

  it.each(['context', 'context_data'])('holds a configured %s first', async key => {
    const prompt = await promptFor({ prompt_template: 'TRACE:{{ context }}', [key]: { policy: '30 days' } });
    expect(contextIn(prompt)).toEqual({ policy: '30 days' });
  });

  it('holds the trace when the configured context is empty', async () => {
    expect(contextIn(await promptFor({ prompt_template, context: '' })).execution_steps).toHaveLength(2);
  });

  it.each([{ prompt_template: 'Judge {{output}}' }, { criteria: 'Judge the output' }])(
    'is the only way a judge is sent the trace: %j',
    async config => {
      expect(await promptFor(config)).toBe(await promptFor(config, null));
    },
  );

  it('lets a template pick one field', async () => {
    expect(await promptFor({ prompt_template: 'TRACE:{{context.execution_steps.1.error_code}}.' })).toContain('TRACE:TIMEOUT.');
  });

  it('is cut for a long run', async () => {
    const long = trace(...Array.from({ length: 2000 }, (_, i) => step(i, 'search')));
    const context = contextIn(await promptFor({ prompt_template }, long));
    expect(context.truncated).toBe(true);
    expect(context.evidence_excerpt).toHaveLength(20000);
  });

  it('is the same when the template also picks a field', async () => {
    const long = trace(...Array.from({ length: 2000 }, (_, i) => step(i, 'search', { arguments_ref: `s3://bucket/${i}` })));
    for (const run of [RUN, long]) {
      const both = await promptFor({ prompt_template: `{{context.features.tool_call_count}} ${prompt_template}` }, run);
      expect(both).toBe(`${run.execution_steps.length} ${await promptFor({ prompt_template }, run)}`);
      expect(both).not.toContain('s3://');
    }
  });

  it('is cut when the template picks a long field', async () => {
    const long = trace(...Array.from({ length: 2000 }, (_, i) => step(i, 'search')));
    const prompt = await promptFor({
      prompt_template: '{{context.execution_steps.1999.index}} TRACE:{{context.execution_steps}}',
      max_evidence_chars: 5000,
    }, long);
    expect(prompt.startsWith('1999 ')).toBe(true);
    expect(contextIn(prompt).truncated).toBe(true);
    expect(contextIn(prompt).evidence_excerpt).toHaveLength(5000);
  });

  it('is a configuration error when the picked field is missing', async () => {
    await expect(promptFor({ prompt_template: '{{context}} {{context.nope}}' }))
      .rejects.toThrow(/variable not found.*context\.nope/);
  });

  it.each([null, 'text', []])('is null for a run without a trace: %j', async missing => {
    expect(contextIn(await promptFor({ prompt_template }, missing))).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { agentJudge, faithfulness, goalSuccess, llmJudge } from '../scorer.js';

type Judge = typeof agentJudge;

/** Runs a judge on a scripted reply. Returns the result and the system prompt. */
async function judge(reply: object, config: Record<string, any> = {}, run: Judge = agentJudge) {
  let systemPrompt = '';
  const llmJudgeLm = {
    generate: async (req: any) => {
      systemPrompt = req.messages[0].content;
      return { text: JSON.stringify(reply) };
    },
  };
  const result = await run(
    { input: { context: 'A refund.' }, output: 'Refunded.', config: { model: 'gpt-5-mini', ...config } },
    { llmJudgeLm } as any,
  );
  return { result, systemPrompt };
}

describe('agentJudge verdict', () => {
  it('names the fields and the scale in the prompt', async () => {
    const { result, systemPrompt } = await judge({
      score: 0.2, passed: false, explanation: 'Only one charge exists.',
    });
    expect(systemPrompt).toContain('"score": a number between 0.0 and 1.0');
    expect(systemPrompt).toContain('"passed"');
    expect(systemPrompt).toContain('"explanation"');
    expect(result).toMatchObject({ score: 0.2, passed: false, explanation: 'Only one charge exists.' });
  });

  for (const score of [2, 1.01, -1, 85]) {
    for (const extra of [{}, { passed: true }, { passed: false }]) {
      it(`refuses a score of ${score} with ${JSON.stringify(extra)}`, async () => {
        await expect(judge({ score, verdict: 'fail', ...extra }))
          .rejects.toThrow(`between 0 and 1, got ${score}`);
      });
    }
  }

  it.each([[0, false], [0.7, true], [1, true]])('still counts a score of %s', async (score, passed) => {
    const { result } = await judge({ score });
    expect(result).toMatchObject({ score, passed });
  });

  it('uses a custom system prompt as written', async () => {
    const { systemPrompt } = await judge({ score: 1 }, { system_prompt: 'Judge refunds only.' });
    expect(systemPrompt).toBe('Judge refunds only.');
  });

  it('asks for a label only when choice_scores is set', async () => {
    const { result, systemPrompt } = await judge(
      { label: 'Bad', score: 4 }, { choice_scores: { Bad: 0, Good: 1 } },
    );
    expect(systemPrompt).not.toContain('"score"');
    expect(systemPrompt).toContain('"label"');
    expect(result).toMatchObject({ score: 0, label: 'Bad' });
  });

  it('can still read a label from passed', async () => {
    const { result } = await judge({ passed: false, score: 4 }, { choice_scores: { Bad: 0, Good: 1 } });
    expect(result).toMatchObject({ score: 0, label: 'Bad', passed: false });
  });

  it.each<[string, Judge]>([
    ['llmJudge', llmJudge], ['goalSuccess', goalSuccess], ['faithfulness', faithfulness],
  ])('leaves %s capping the score', async (_name, run) => {
    const { result } = await judge(
      { score: 4 }, { criteria: 'Is it right?', context_fields: ['input.context'] }, run,
    );
    expect(result).toMatchObject({ score: 1, passed: true });
  });
});

import { describe, expect, it } from 'vitest';
import { TraceAssertion, traceScorer } from '../eval.js';

const limits = [
  TraceAssertion.maxTokens(1),
  TraceAssertion.maxLmCalls(0),
  TraceAssertion.noErrors(),
  TraceAssertion.durationUnder(1),
];

describe('traceScorer', () => {
  // Every limit holds when there are no events, so a scorer that received none
  // passed whatever the agent did.
  it.each([
    ['empty', []],
    ['undefined', undefined],
    ['null', null],
  ])('fails an %s trace', (_name, trace) => {
    for (const assertions of [limits, []]) {
      expect(traceScorer(trace, assertions)).toEqual({
        score: 0,
        passed: false,
        label: 'error',
        explanation: 'No trace provided for glassbox scoring',
      });
    }
  });

  it('checks a trace that has events', () => {
    const trace = [{ eventType: 'run.started', eventId: '1', correlationId: 'a', timestampNs: 0, data: {} }] as any;
    expect(traceScorer(trace, [TraceAssertion.noErrors()]).passed).toBe(true);
  });
});

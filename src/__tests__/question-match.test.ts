import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ContextImpl } from '../context.js';
import { AskUserTool, RequestApprovalTool, tool, ToolRegistry } from '../tool.js';
import { WorkflowRegistry } from '../workflow.js';
import { QuestionRun, wait } from './question-run.js';
import type { Body, Mode } from './question-run.js';

const MODES: Mode[] = ['pull', 'push', 'serverless'];
const to = (question: string) => `answer to ${question}`;

beforeEach(() => {
  ToolRegistry.clear();
  WorkflowRegistry.clear();
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A branch that does a step, which takes `ms` the first time, and then asks. */
const branch = (ctx: any, name: string, ms: number, question: string) =>
  ctx.step(name, () => wait(ms)).then(() => ctx.waitForUser(question));

/**
 * An agent's own model, which is called again after each pause. `reply` gets
 * what its tools returned. Its calls keep their ids: on a worker, a call with a
 * new id is a new call, and runs again.
 */
function agent(name: string, tools: any[], reply: (results: string[]) => any): Agent {
  return new Agent({
    name, instructions: 'Ask.', tools,
    model: {
      generate: async (request: any) => {
        const results = request.messages.filter((message: any) => message.toolCallId).map((message: any) => message.content);
        const done = results.length;
        const answer = reply(results);
        return typeof answer === 'string'
          ? { text: answer, finishReason: 'stop' }
          : { text: '', finishReason: 'tool_calls', toolCalls: answer.map((call: any, index: number) => ({
            id: `call-${done + index}`, name: call[0], arguments: JSON.stringify(call[1]),
          })) };
      },
    } as any,
  });
}

/** What a version that kept no questions leaves on the run row: only the answers by number. */
function keepOnlyAnswers(run: QuestionRun): void {
  const saved = JSON.parse(run.row.step_events ?? '{}');
  run.row.step_events = JSON.stringify(Object.fromEntries(Object.entries(saved).filter(([key]) => /^\d/.test(key))));
}

describe.each(MODES)('whose answer it is, %s', mode => {
  const start = (body: Body) => new QuestionRun(body, mode);

  it('gives each of two parallel branches the answer to its own question', async () => {
    const run = start(ctx => Promise.all([
      branch(ctx, 'refund', 80, 'Refund order 1?'),
      branch(ctx, 'delete', 5, 'Delete account 2?'),
    ]));

    expect(await run.output()).toEqual([to('Refund order 1?'), to('Delete account 2?')]);
    expect([...run.questions].sort()).toEqual(['Delete account 2?', 'Refund order 1?']);
  });

  it('asks a question that took the place of a skipped one', async () => {
    let skip = false;
    const run = start(async ctx => {
      const page = skip ? 'skipped' : await ctx.waitForUser('Page 0 ok?');
      skip = true;
      await ctx.sleep(10);
      return [page, await ctx.waitForUser('Refund 500?')];
    });

    expect(await run.output()).toEqual(['skipped', to('Refund 500?')]);
    expect(run.questions).toEqual(['Page 0 ok?', 'Refund 500?']);
  });

  it('asks every question of a loop that goes on where it was', async () => {
    let next = 0;
    const answers: unknown[] = [];
    const run = start(async ctx => {
      while (next < 4) {
        answers[next] = await ctx.waitForUser(`Page ${next} ok?`);
        next += 1;
        await ctx.sleep(5, `after page ${next}`);
      }
      return answers;
    });

    const pages = [0, 1, 2, 3].map(page => `Page ${page} ok?`);
    expect(await run.output()).toEqual(pages.map(to));
    expect(run.questions).toEqual(pages);
  });

  it.each([[5, 50, 100], [100, 50, 5], [50, 100, 5], [5, 100, 50]])(
    'keeps three parallel branches apart when their steps take %i, %i and %i ms', async (a, b, c) => {
      const run = start(ctx => Promise.all([
        branch(ctx, 'a', a, 'Approve A?'), branch(ctx, 'b', b, 'Approve B?'), branch(ctx, 'c', c, 'Approve C?'),
      ]));

      expect(await run.output()).toEqual(['Approve A?', 'Approve B?', 'Approve C?'].map(to));
      expect([...run.questions].sort()).toEqual(['Approve A?', 'Approve B?', 'Approve C?']);
    });

  it('keeps branches apart that ask in another order in every pass', async () => {
    const run = start(async (ctx, pass) => {
      const names = ['A', 'B', 'C'];
      const turned = names.map((_, index) => names[(index + pass) % 3]);
      const answers = Object.fromEntries(await Promise.all(
        turned.map(async name => [name, await ctx.waitForUser(`Approve ${name}?`)]),
      ));
      return names.map(name => answers[name]);
    });

    expect(await run.output()).toEqual(['Approve A?', 'Approve B?', 'Approve C?'].map(to));
    expect(run.questions).toHaveLength(3);
  });

  it('goes on with two loops side by side that keep where they were', async () => {
    const next: Record<string, number> = { left: 0, right: 0 };
    const answers: Record<string, unknown> = {};
    const loop = async (ctx: any, name: string) => {
      while (next[name] < 3) {
        const question = `${name} ${next[name]}?`;
        answers[question] = await ctx.waitForUser(question);
        next[name] += 1;
      }
    };
    const run = start(async ctx => {
      await ctx.waitForUser('Start?');
      await Promise.all([loop(ctx, 'left'), loop(ctx, 'right')]);
      return answers;
    });

    const output = await run.output();

    expect(Object.keys(output)).toHaveLength(6);
    for (const [question, answer] of Object.entries(output)) expect(answer).toBe(to(question));
    expect(new Set(run.questions).size).toBe(7);
  });

  it('asks the questions of a plain workflow as before, with the same numbers', async () => {
    const run = start(async ctx => {
      const plan = await ctx.waitForUser('Plan ok?', { inputType: 'approval' });
      await ctx.step('draft', () => 'draft');
      const text = await ctx.waitForUser('Text ok?');
      await ctx.sleep(5);
      return [plan, text, await ctx.waitForUser('Send it?')];
    });

    expect(await run.output()).toEqual(['Plan ok?', 'Text ok?', 'Send it?'].map(to));
    expect(run.asked.map(asked => [asked.question, asked.number, asked.stepName])).toEqual([
      ['Plan ok?', 0, 'wait_for_user_0'], ['Text ok?', 1, 'wait_for_user_1'], ['Send it?', 2, 'wait_for_user_2'],
    ]);
  });

  it('asks the same text again where the workflow asks it again', async () => {
    let count = 0;
    const run = start(async ctx => [await ctx.waitForUser('Continue?'), await ctx.waitForUser('Continue?')]);
    run.answer = () => `answer ${++count}`;

    expect(await run.output()).toEqual(['answer 1', 'answer 2']);
  });

  it('asks a question with a time in it once more, and then goes on', async () => {
    const run = start(async (ctx, pass) => {
      const first = await ctx.waitForUser(`Pay 20 EUR at 12:0${pass}?`);
      return [first, await ctx.waitForUser('Send the receipt?')];
    });

    expect(await run.output()).toEqual([to('Pay 20 EUR at 12:02?'), to('Send the receipt?')]);
    expect(run.questions).toEqual(['Pay 20 EUR at 12:01?', 'Pay 20 EUR at 12:02?', 'Send the receipt?']);
    expect(run.numbers).toEqual([0, 1_000_000, 1]);
  });

  it.each([
    ['whose words change', async (ctx: any, pass: number) => ctx.waitForUser(`Ask ${['Ann', 'Bob', 'Cid'][pass - 1]} to pay?`)],
    ['with a time in it beside a step', async (ctx: any, pass: number) => Promise.all([
      ctx.step('other', () => wait(20)), ctx.waitForUser(`Pay at 12:0${pass}?`),
    ])],
  ])('stops, and shows no text, at a question %s', async (_name, body) => {
    const run = start(body as Body);

    const error = await run.output().then(() => undefined, caught => caught as Error);

    expect(error?.message).toContain('the question at place 0');
    expect(error?.message).toContain("a text and options that don't change");
    expect(run.asked).toHaveLength(2);
    for (const { question } of run.asked) expect(error?.message).not.toContain(question);
    expect(error?.message).not.toMatch(/answer to|Ann|Bob|Cid|12:0/);
  });

  const APPROVAL = { inputType: 'approval', options: [{ id: 'approve', label: 'Approve' }] };
  const AMOUNTS = ['Pay $10?', 'Pay $20?', 'Pay $999999?'];
  it.each([
    ['the amount of an approval', AMOUNTS, APPROVAL],
    ['the amount of a text question', AMOUNTS, { inputType: 'text' }],
    ['the amount of a select question', AMOUNTS, { inputType: 'select', options: [{ id: 'yes', label: 'Yes' }] }],
    ['the amount', AMOUNTS, undefined],
    ['a date', ['Close 2027-01-01?', 'Close 2027-01-02?', 'Close 2027-01-03?'], undefined],
    ['a date before a time', ['Close 2027-01-01 14:05?', 'Close 2027-01-02 14:05?', 'Close 2027-01-03 14:05?'], undefined],
    ['the date of a timestamp', ['Close 2027-01-01T14:05:03Z?', 'Close 2027-01-02T14:05:03Z?', 'Close 2035-12-31T14:05:03Z?'], undefined],
    ['the zone of a timestamp', ['Close 2027-01-01T14:05Z?', 'Close 2027-01-01T14:05+01:00?', 'Close 2027-01-01T14:05-08:00?'], undefined],
    ['an ID', ['Delete user 17?', 'Delete user 18?', 'Delete user 19?'], undefined],
    ['an ID that looks like a time', ['Delete A14:05?', 'Delete A14:06?', 'Delete A14:07?'], undefined],
    ['the amount beside a time', ['Pay $10 at 14:05?', 'Pay $20 at 14:06?', 'Pay $30 at 14:07?'], undefined],
    ['the time of an approval', ['Pay $10 at 14:05?', 'Pay $10 at 14:06?', 'Pay $10 at 14:07?'], APPROVAL],
  ])('stops when a question changes %s', async (_name, texts, options) => {
    const run = start(async (ctx, pass) => ctx.waitForUser(texts[pass - 1], options as any));
    run.answer = () => 'approve';

    await expect(run.output()).rejects.toThrow('compute them in a step');
    expect(run.questions).toEqual(texts.slice(0, 2));
  });

  it.each([
    ['14:05', '14:06', '14:07'],
    ['14:05:03', '14:05:09', '14:06:00'],
    ['3:05', '3:59', '4:00'],
    ['3:05 PM', '3:06 PM', '3:07 PM'],
    ['2:05pm', '2:06pm', '2:07pm'],
    ['2027-01-01T14:05:03Z', '2027-01-01T14:05:09.120Z', '2027-01-01T15:00:00Z'],
    // Answered the next day, and the second time on the same day.
    ['2027-01-01T23:59:58Z', '2027-01-02T09:00:00Z', '2027-01-02T09:04:10Z'],
    ['2027-01-01 23:59', '2027-01-02 09:00', '2027-01-02 09:04'],
  ])('goes on when only the time of day changes: %s, %s, %s', async (...times) => {
    const run = start(async (ctx, pass) => ctx.waitForUser(`How many at ${times[pass - 1]}?`));

    expect(await run.output()).toBe(to(`How many at ${times[1]}?`));
    expect(run.asked).toHaveLength(2);
  });

  it('asks once when the changing value comes from a step', async () => {
    const run = start(async (ctx, pass) => {
      const amount = await ctx.step('amount', () => pass * 10);
      return ctx.waitForUser(`Pay ${amount} EUR?`, APPROVAL as any);
    });

    expect(await run.output()).toBe(to('Pay 10 EUR?'));
    expect(run.asked).toHaveLength(1);
  });

  it('never uses an old approval for a question with other words', async () => {
    let skip = false;
    const run = start(async (ctx, pass) => {
      if (!skip) await ctx.waitForUser(`Pay at 12:0${pass}?`);
      skip ||= pass > 2;
      await ctx.sleep(5);
      return ctx.waitForUser('Delete everything?');
    });

    await expect(run.output()).rejects.toThrow('the question at place 0');
  });

  it('keeps the questions of two tools apart, side by side', async () => {
    const asks = (name: string, ms: number) => tool(name, { description: name, durable: false }, async (ctx: any) => {
      await ctx.step(name, () => wait(ms));
      try {
        return [name, await ctx.waitForUser('Approve?')];
      } catch (error: any) {
        if (error.pauseIndex !== undefined) askers.set(`answer ${error.pauseIndex}`, name);
        throw error;
      }
    });
    const askers = new Map<string, string>();
    const first = asks('first', 60) as any;
    const second = asks('second', 5) as any;
    const run = start(ctx => Promise.all([first(ctx, {}), second(ctx, {})]));
    run.answer = asked => `answer ${asked.number}`;

    for (const [name, answer] of await run.output()) expect(askers.get(answer)).toBe(name);
    expect(run.asked).toHaveLength(2);
  });

  const DAY = Date.UTC(2027, 0, 1, 10);
  it.each<[string, () => unknown, (value: any) => string]>([
    ['a date', () => new Date(DAY), value => `Close ${value}?`],
    ['a date with milliseconds in a row', () => ({ at: new Date(DAY + 123) }), value => `Close on ${value.at}.`],
    ['a list', () => [1, 2], value => `Close ${value}?`],
    ['a row as JSON', () => ({ id: 1, at: new Date(DAY), note: undefined }), value => `Close ${JSON.stringify(value)}?`],
  ])('asks once when a step gives %s as it is first and as JSON after the pause', async (_name, load, text) => {
    const run = start(async ctx => {
      const question = text(await ctx.step('load', load));
      return [await ctx.waitForUser(question, APPROVAL as any), await ctx.waitForUser('Ready?'), await ctx.waitForUser('Sure?')];
    });
    run.answer = asked => `answer ${asked.number}`;

    expect(await run.output()).toEqual(['answer 0', 'answer 1', 'answer 2']);
    expect(run.asked).toHaveLength(3);
  });

  it('asks a question with a printed date that is none', async () => {
    const run = start(ctx => ctx.waitForUser('Close Fri Jan 01 2027 99:00:00 GMT+0000?'));

    await run.output();
    expect(run.asked).toHaveLength(1);
  });

  it('asks again when what follows a date in parentheses changes', async () => {
    const at = 'Fri Jan 01 2027 10:00:00 GMT+0000';
    const [first, later] = [`Pay out ${at} (order 1, $20)?`, `Pay out ${at} (order 2, $99999)?`];
    const run = start(async (ctx, pass) => ctx.waitForUser(pass === 1 ? first : later, APPROVAL as any));

    expect(await run.output()).toBe(to(later));
    expect(run.questions).toEqual([first, later]);
  });

  it('asks with an option that JSON can\'t carry in full', async () => {
    const run = start(ctx => ctx.waitForUser('Which?', {
      inputType: 'select', options: [{ id: 'a', label: 'A', run: () => 1 }] as any,
    }));
    run.answer = () => 'a';

    expect(await run.output()).toBe('a');
    expect(run.asked).toHaveLength(1);
  });

  it('asks a question without a text', async () => {
    const run = start(ctx => ctx.waitForUser(undefined as any));
    run.answer = () => 'yes';

    expect(await run.output()).toBe('yes');
    expect(run.asked).toHaveLength(1);
  });

  it.each<[string, (id: number) => unknown]>([
    ['itself', id => ({ id, toJSON() { return this; } })],
    ['an object that leads back to it', id => {
      const order = { id, toJSON: (): unknown => ({ toJSON: () => order }) };
      return order;
    }],
  ])('asks for each call when toJSON of its argument returns %s', async (_name, order) => {
    const run = start(async (ctx, pass) => {
      const ok = tool('ok', { description: 'Ask', durable: false }, async () => ctx.waitForUser('Approve?')) as any;
      if (pass === 1) await ok(ctx, order(1));
      return ok(ctx, order(2));
    });
    run.answer = asked => `answer ${asked.number}`;

    await run.output().catch(() => {});
    expect(run.asked.length).toBeGreaterThan(1);
  });

  it.each<[string, (ctx: any, pay: any) => Array<Promise<unknown>>, boolean?]>([
    ['a question', (ctx, pay) => [pay(ctx, { to: 1 }), ctx.waitForUser('B?')]],
    ['a question before it', (ctx, pay) => [ctx.waitForUser('B?'), pay(ctx, { to: 1 })]],
    // Its result is then saved under the number of the approval, not of the call.
    ['another approved call of a tool that isn\'t durable', (ctx, pay) => [pay(ctx, { to: 1 }), pay(ctx, { to: 2 })], false],
    ['two questions', (ctx, pay) => [pay(ctx, { to: 1 }), ctx.waitForUser('B?').then(() => ctx.waitForUser('C?'))]],
  ])('runs an approved call once beside %s', async (_name, calls, durable = true) => {
    for (let time = 0; time < 3; time++) {
      ToolRegistry.clear();
      WorkflowRegistry.clear();
      const ran: number[] = [];
      const pay = tool('pay', { description: 'Pay', confirmation: true, durable }, async (_ctx: any, args: any) => {
        ran.push(args.to);
        await wait(10);
        return 'paid';
      });
      const run = start(ctx => Promise.all(calls(ctx, pay)));
      run.answer = () => 'approve';

      await run.output();
      await wait(15);
      expect(ran).toEqual([...new Set(ran)]);
      expect(ran).not.toHaveLength(0);
    }
  });

  it('asks an agent\'s approval again when the agent was asked to do something else', async () => {
    let first = true;
    const run = start(async ctx => {
      const refund = (order: number) => agent('refunder', [new RequestApprovalTool(ctx)], results => (
        results.length === 0 ? [['request_approval', { action: 'issue this refund' }]] : results[0]!
      )).run(`Handle the refund of order ${order}`, ctx as any);
      if (first) await refund(1);
      first = false;
      await ctx.sleep(5);
      return (await refund(2)).output;
    });
    run.answer = asked => (asked.number === 0 ? 'approve' : 'reject');

    expect(await run.output()).toContain('reject');
    expect(run.asked).toHaveLength(2);
  });

  it.each([
    ['the punctuation', 'Close {"id":"a:b"}?', 'Close {"id":"a,b"}?'],
    ['the spacing', 'Close 1 2?', 'Close 1,2?'],
    ['the sign', 'Pay -5?', 'Pay 5?'],
    ['the decimal point', 'Pay 1.5?', 'Pay 15?'],
    ['the order', 'Move 1, 2?', 'Move 2, 1?'],
    ['the day of a date', 'Close Fri Jan 01 2027 10:00:00 GMT+0000 (Coordinated Universal Time)?', 'Close 2027-01-02T10:00:00.000Z?'],
    ['the second of a date', 'Close Fri Jan 01 2027 10:00:00 GMT+0000 (Coordinated Universal Time)?', 'Close 2027-01-01T10:00:01.000Z?'],
    ['the offset of a date', 'Close Fri Jan 01 2027 10:00:00 GMT+0100 (Central European Standard Time)?', 'Close 2027-01-01T10:00:00.000Z?'],
  ])('asks again when %s of a question changes', async (_name, first, later) => {
    const run = start(async (ctx, pass) => ctx.waitForUser(pass === 1 ? first : later, APPROVAL as any));

    expect(await run.output()).toBe(to(later));
    expect(run.questions).toEqual([first, later]);
  });

  it.each([['a:b', 'a,b'], ['1,2', '1 2'], ['(a)', '[a]']])('never runs a changed call on the approval of another: %s, %s', async (first, later) => {
    const ran: string[] = [];
    const run = start(async (ctx, pass) => {
      const close = tool('close', { description: 'Close', confirmation: true }, async (_ctx: any, { id }: any) => { ran.push(id); return 'closed'; }) as any;
      const id = pass === 1 ? first : later;
      return JSON.parse((await agent('closer', [close], results => (results.length === 0 ? [['close', { id }]] : results[0])).run('Close', ctx as any)).output);
    });
    run.answer = () => 'approve';

    expect(await run.output()).toContain('This call is a different one, so it did not run.');
    expect(ran).toEqual([]);
  });

  it.each([['a:b', 'a,b'], ['1,2', '1 2']])('tells a model which question was answered: %s, not %s', async (first, later) => {
    const run = start(async (ctx, pass) => JSON.parse((await agent('closer', [new RequestApprovalTool(ctx)], results => (
      results.length === 0 ? [['request_approval', { action: `close ${pass === 1 ? first : later}` }]] : results[0]
    )).run('Close', ctx as any)).output));
    run.answer = () => 'approve';

    const told = await run.output();
    expect(told).toContain(`Action: close ${first}`);
    expect(told).toContain('and answered "approve".');
    expect(run.asked).toHaveLength(1);
  });

  it('never uses an answer with changed options for another text', async () => {
    const run = start(async (ctx, pass) => ctx.waitForUser(pass === 1 ? 'Close "a:b"?' : 'Close "a,b"?', {
      inputType: 'select', options: choices('a', `c${pass}`) }));
    run.answer = asked => (asked.number === 0 ? 'a' : 'c2');

    await expect(run.output()).rejects.toThrow('the question at place 0');
    expect(run.questions).toEqual(['Close "a:b"?', 'Close "a,b"?']);
  });

  const choices = (...ids: string[]) => ids.map(id => ({ id, label: id.toUpperCase() }));
  const choose = (chosen: unknown, options: (pass: number) => any[], inputType = 'select', beside?: (ctx: any) => Promise<unknown>) => {
    const run = start(async (ctx, pass) => {
      const ask = ctx.waitForUser('Which?', { inputType: inputType as any, options: options(pass) });
      const [answer] = await Promise.all([ask, beside?.(ctx)]);
      await ctx.waitForUser('Ready?');
      return [answer, await ctx.waitForUser('Sure?')];
    });
    run.answer = asked => (asked.question === 'Which?' ? chosen : to(asked.question));
    return run;
  };
  it.each<[string, unknown, (pass: number) => any[], string?]>([
    ['come in another order', 'a', pass => (pass % 2 ? choices('a', 'b') : choices('b', 'a'))],
    ['change and the chosen one stays', 'a', pass => choices('a', `c${pass}`)],
    ['change and all the chosen ones stay', '["a","b"]', pass => choices(`c${pass}`, 'b', 'a'), 'multiselect'],
  ])('asks once when the options %s', async (_name, chosen, options, inputType) => {
    const run = choose(chosen, options, inputType);

    expect(await run.output()).toEqual([chosen, to('Sure?')]);
    expect(run.asked).toHaveLength(3);
  });

  it('asks once when the options change beside a step', async () => {
    const run = choose('a', pass => choices('a', `c${pass}`), 'select', ctx => ctx.step('slow', () => wait(20)));

    expect((await run.output())[0]).toBe('a');
    expect(run.questions.filter(question => question === 'Which?')).toHaveLength(1);
  });

  it('never uses an answer with changed options for one of two calls that look alike', async () => {
    const run = start((ctx, pass) => Promise.all((pass % 2 ? [1, 2] : [2, 1]).map(item =>
      ctx.waitForUser('Which?', { inputType: 'select', options: choices('a', `item${item}`, `c${pass}`) }))));
    run.answer = () => 'a';

    await expect(run.output()).rejects.toThrow('options');
  });

  it.each<[string, unknown, (pass: number) => any[], string?]>([
    ['the chosen option is another one now', 'a', pass => [{ id: 'a', label: `Pay ${pass} EUR` }]],
    ['the chosen option is gone', 'c1', pass => choices('a', `c${pass}`)],
    ['one of the chosen options is gone', '["a","c1"]', pass => choices('a', `c${pass}`), 'multiselect'],
    ['the user typed an answer', '__custom__:mine', pass => choices('a', `c${pass}`)],
  ])('asks once more and then stops, and names the options, when %s', async (_name, chosen, options, inputType) => {
    const run = choose(chosen, options, inputType);

    await expect(run.output()).rejects.toThrow("a text and options that don't change");
    expect(run.questions).toEqual(['Which?', 'Which?']);
  });

  it('tells each of two agents beside each other about its own question, in any order', async () => {
    const run = start(async (ctx, pass) => Promise.all((pass % 2 ? [1, 2] : [2, 1]).map(async item => [item, JSON.parse((
      await agent('helper', [new AskUserTool(ctx)], results => (
        results.length === 0 ? [['ask_user', { question: `Item ${item} ok, in pass ${'abcdefgh'[pass]}?` }]] : results[0]
      )).run(`Check item ${item}`, ctx as any)).output)])));

    for (const [item, told] of await run.output()) expect(told).toMatch(new RegExp(`asked "Item ${item} ok.*answered "answer to Item ${item} ok`));
    expect(run.asked).toHaveLength(2);
  });

  it('keeps the same words of two runs of an agent with other input apart', async () => {
    const askers = new Map<string, number>();
    const run = start(async (ctx, pass) => Promise.all((pass === 1 ? [1, 2] : [2, 1]).map(async item => {
      const gate = tool('gate', { description: 'Gate', durable: false }, async (inner: any) => {
        try {
          return await inner.waitForUser('Approve?');
        } catch (error: any) {
          if (error.pauseIndex !== undefined) askers.set(`answer ${error.pauseIndex}`, item);
          throw error;
        }
      });
      const { output } = await agent('gater', [gate], results => (results.length === 0 ? [['gate', {}]] : results[0]))
        .run(`Check item ${item}`, ctx as any);
      return [item, JSON.parse(output)];
    })));
    run.answer = asked => `answer ${asked.number}`;

    for (const [item, answer] of await run.output()) expect(askers.get(answer)).toBe(item);
    expect(run.asked).toHaveLength(2);
  });

  it.each(['an agent', 'the workflow'])('runs an approved call of %s once when its arguments come in another order', async caller => {
    const paid: unknown[] = [];
    const run = start(async (ctx, pass) => {
      const pay = tool('pay', { description: 'Pay', confirmation: true }, async (_ctx: any, args: any) => { paid.push(args); return 'paid'; }) as any;
      const args = pass % 2 ? { to: 'Ann', amount: { value: 1, unit: 'EUR' } } : { amount: { unit: 'EUR', value: 1 }, to: 'Ann' };
      if (caller === 'the workflow') return pay(ctx, args);
      return JSON.parse((await agent('payer', [pay], results => (results.length === 0 ? [['pay', args]] : results[0])).run('Pay', ctx as any)).output);
    });
    run.answer = () => 'approve';

    expect(await run.output()).toBe('paid');
    expect(paid).toHaveLength(1);
    expect(run.asked).toHaveLength(1);
  });

  it('asks a question that a step started after it waits for', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    let ended = false;
    const outcome = start(async ctx => {
      const answer = ctx.waitForUser('Ready?');
      return Promise.all([answer, ctx.step('after', () => answer)]);
    }).output().finally(() => { ended = true; });
    for (let turn = 0; turn < 500 && !ended; turn++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise(resolve => setImmediate(resolve));
    }

    expect(ended).toBe(true);
    expect(await outcome).toEqual([to('Ready?'), to('Ready?')]);
  });

  it('saves and prints nothing readable of a question, its options or its arguments', async () => {
    const printed: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.mocked(console[method]).mockImplementation((...line) => { printed.push(line); });
    const saved: string[] = [];
    const run = start(async (ctx, pass) => {
      const gate = tool('gate', { description: 'Gate', durable: false }, async (inner: any, _args: any) =>
        inner.waitForUser(`SECRET text${pass > 2 ? ' anew' : ''}?`, { inputType: 'select', options: [{ id: 'SECRET-id', label: 'SECRET label' }] })) as any;
      await gate(ctx, { account: 'SECRET argument' });
      // An agent logs what its model calls a tool with, so that is left out here.
      await agent('helper', [gate], results => (results.length === 0 ? [['gate', {}]] : 'done')).run('SECRET input', ctx as any);
      return ctx.waitForUser('Sure?');
    });
    run.answer = () => 'fine';
    run.afterPause = () => { saved.push(run.row.step_events ?? ''); };

    const error = await run.output().then(() => undefined, caught => caught as Error);

    expect(saved.join()).toContain('"q0"');
    expect(saved.join()).not.toContain('SECRET');
    expect(JSON.stringify(printed)).not.toContain('SECRET');
    expect(String(error?.message)).not.toContain('SECRET');
  });

  /** Two calls of one tool side by side. The second asks first, and after a pause the first does. */
  const twoCalls = (argumentsOf: (order: number) => any) => {
    const askers = new Map<string, number>();
    const approve = tool('approve', { description: 'Approve', durable: false }, async (ctx: any, args: any) => {
      try {
        return [args.order, await ctx.waitForUser('Approve?')];
      } catch (error: any) {
        if (error.pauseIndex !== undefined) askers.set(`answer ${error.pauseIndex}`, args.order);
        throw error;
      }
    }) as any;
    // The tool knows the order from a field that isn't compared, so only `value` can tell the calls apart.
    const call = (ctx: any, order: number) => approve(ctx, Object.defineProperty({ value: argumentsOf(order) }, 'order', { value: order, enumerable: false }));
    const run = start((ctx, pass) => Promise.all((pass === 1 ? [2, 1] : [1, 2]).map(order => call(ctx, order))));
    run.answer = asked => `answer ${asked.number}`;
    return { run, askers };
  };

  const loop = (order: number) => {
    const value: any = { order };
    value.self = value;
    return value;
  };
  class Order {
    constructor(readonly id: number) {}
  }
  it.each<[string, (order: number) => unknown]>([
    ['an unset option', order => ({ order, region: undefined })],
    ['an unset item', order => [order, undefined]],
    ['a value that holds itself', loop],
    ['a BigInt', order => BigInt(order)],
    ['a Map', order => new Map([['order', order]])],
    ['a Set', order => new Set([order])],
    ['NaN', order => (order === 1 ? NaN : Infinity)],
    ['NaN in place of nothing', order => (order === 1 ? NaN : null)],
    ['a date', order => new Date(Date.UTC(2027, 0, order))],
    ['a date that is none', order => (order === 1 ? new Date(NaN) : null)],
    ['an object of a class', order => new Order(order)],
    ['bytes', order => new Uint8Array([order])],
    ['a buffer', order => new Uint8Array([order]).buffer],
    ['an error', order => new Error(`order ${order}`)],
    ['a pattern', order => new RegExp(`order ${order}`)],
    ['a URL', order => new URL(`https://example.com/${order}`)],
  ])('tells two calls of a tool apart by %s', async (_name, argumentsOf) => {
    const { run, askers } = twoCalls(argumentsOf);

    for (const [order, answer] of await run.output()) expect(askers.get(answer)).toBe(order);
    expect(run.asked).toHaveLength(2);
  });

  it.each<[string, (order: number) => unknown]>([
    ['a function', order => () => order],
    ['a symbol', () => Symbol('order')],
    ['a promise', order => Promise.resolve(order)],
    ['private fields', order => new (class { #order = order; get() { return this.#order; } })()],
    ['a getter that throws', order => ({ get order() { throw new Error(`${order}`); } })],
  ])('never gives a call the answer to another when it cannot compare %s', async (_name, argumentsOf) => {
    const { run } = twoCalls(argumentsOf);

    await expect(run.output()).rejects.toThrow("Call the tool with plain data");
  });

  it.each([['12:34', '13:35', '14:36'], ['2027-01-01T12:34Z', '2027-01-01T13:35Z', '2027-01-01T14:36Z']])(
    'stops when a tool is called with another argument that looks like a time: %s, %s, %s', async (...ids) => {
      const remove = tool('remove', { description: 'Remove', durable: false },
        async (ctx: any, _args: any) => ctx.waitForUser('Remove it?')) as any;
      const run = start((ctx, pass) => remove(ctx, { id: ids[pass - 1] }));

      await expect(run.output()).rejects.toThrow('the question at place 0');
      expect(run.asked).toHaveLength(2);
    });

  it('knows a call again when a step gives its argument as JSON after the pause', async () => {
    const approve = tool('approve', { description: 'Approve', durable: false },
      async (ctx: any, _args: any) => ctx.waitForUser('Approve?')) as any;
    const run = start(async ctx => approve(ctx, { order: await ctx.step('load', () => ({ at: new Date(0), region: undefined })) }));

    expect(await run.output()).toBe(to('Approve?'));
    expect(run.asked).toHaveLength(1);
  });

  it('asks for each call of one tool, by what it was called with', async () => {
    let next = 0;
    const approve = tool('approve', { description: 'Approve', durable: false },
      async (ctx: any, _args: any) => ctx.waitForUser('Approve?')) as any;
    const answers: unknown[] = [];
    const run = start(async ctx => {
      while (next < 3) {
        answers[next] = await approve(ctx, { order: next });
        next += 1;
        await ctx.sleep(5, `after ${next}`);
      }
      return answers;
    });
    let count = 0;
    run.answer = () => `answer ${++count}`;

    expect(await run.output()).toEqual(['answer 1', 'answer 2', 'answer 3']);
  });

  it('asks for each of two tool calls of an agent', async () => {
    for (const name of ['first', 'second']) {
      tool(name, { description: name, durable: false }, async (ctx: any) => `${name}: ${await ctx.waitForUser('Approve?')}`);
    }
    let count = 0;
    const run = start(async ctx => (await agent('helper', [ToolRegistry.get('first')!, ToolRegistry.get('second')!],
      results => (results.length === 0 ? [['first', {}], ['second', {}]] : results.join(', '))).run('Go', ctx as any)).output);
    run.answer = () => `answer ${++count}`;

    expect(await run.output()).toBe('"first: answer 1", "second: answer 2"');
    expect(run.asked).toHaveLength(2);
  });

  it('tells an agent what the person was asked when its model words the question anew', async () => {
    let calls = 0;
    const run = start(async ctx => (await agent('helper', [new AskUserTool(ctx)], results => (
      results.length === 0 ? [['ask_user', { question: `Which region, ${['please', 'then', 'now'][calls++ % 3]}?` }]] : results[0]
    )).run('Go', ctx as any)).output);

    const output = await run.output();

    expect(run.questions).toEqual(['Which region, please?']);
    expect(JSON.parse(output)).toBe('The user was asked "Which region, please?" and answered "answer to Which region, please?".');
  });

  it('tells an agent again when its model repeats its question first and words it anew later', async () => {
    const run = start(async (ctx, pass) => {
      const question = pass < 3 ? 'Which region?' : `Which region, in pass ${'abcdef'[pass]}?`;
      const { output } = await agent('helper', [new AskUserTool(ctx)], results => (
        results.length === 0 ? [['ask_user', { question }]] : results[0]
      )).run('Go', ctx as any);
      return [output, await ctx.waitForUser('Ready?'), await ctx.waitForUser('Sure?')];
    });

    const [output] = await run.output();

    expect(run.questions).toEqual(['Which region?', 'Ready?', 'Sure?']);
    expect(JSON.parse(output)).toBe('The user was asked "Which region?" and answered "answer to Which region?".');
  });

  it('asks the second question of an agent, whatever its model called the first', async () => {
    const run = start(async (ctx, pass) => (await agent('helper', [new AskUserTool(ctx)], results => [
      [['ask_user', { question: `Which region, ${['please', 'then', 'now'][pass - 1]}?` }]],
      [['ask_user', { question: 'Which size?' }]],
      results[1],
    ][results.length]).run('Go', ctx as any)).output);

    expect(JSON.parse(await run.output())).toBe(to('Which size?'));
    expect(run.questions).toEqual(['Which region, please?', 'Which size?']);
  });

  it('lets an agent ask another question in the place of its first one', async () => {
    const told: string[] = [];
    const run = start(async (ctx, pass) => (await agent('helper', [new AskUserTool(ctx)], results => {
      const last = results.at(-1);
      if (last?.includes('The user was asked')) told.push(last);
      if (last && !last.includes('The user was asked')) return last;
      return [['ask_user', { question: pass === 1 ? 'Which region?' : 'Which size?' }]];
    }).run('Go', ctx as any)).output);

    expect(JSON.parse(await run.output())).toBe(to('Which size?'));
    expect(run.questions).toEqual(['Which region?', 'Which size?']);
    expect(told).toHaveLength(1);
  });

  it('asks the question of each run of an agent in a loop', async () => {
    let next = 0;
    const answers: unknown[] = [];
    const run = start(async ctx => {
      while (next < 3) {
        answers[next] = JSON.parse((await agent('helper', [new AskUserTool(ctx)], results => (
          results.length === 0 ? [['ask_user', { question: `Page ${next} ok?` }]] : results[0]
        )).run(`Check page ${next}`, ctx as any)).output);
        next += 1;
        await ctx.sleep(5, `after ${next}`);
      }
      return answers;
    });

    expect(await run.output()).toEqual([0, 1, 2].map(page => to(`Page ${page} ok?`)));
    expect(run.asked).toHaveLength(3);
  });

  it("never tells an agent about another item's question when its input names the item", async () => {
    let next = 0;
    const told: string[] = [];
    const run = start(async (ctx, pass) => {
      while (next < 3) {
        const page = next;
        const { output } = await agent('helper', [new AskUserTool(ctx)], results => (
          results.length === 0 ? [['ask_user', { question: `Page ${page} ok, in pass ${'abcdefghijklmnop'[pass]}?` }]] : results[0]
        )).run(`Check page ${page}`, ctx as any);
        told.push(`${page}: ${JSON.parse(output)}`);
        next += 1;
        await ctx.sleep(5, `after ${next}`);
      }
      return 'done';
    });

    expect(await run.output()).toBe('done');
    expect(told).toHaveLength(3);
    for (const line of told) expect(line).toContain(`asked "Page ${line[0]} ok`);
  });

  it('gives an agent the plain answer when its model asks the same question again', async () => {
    const run = start(async ctx => (await agent('helper', [new AskUserTool(ctx)], results => (
      results.length === 0 ? [['ask_user', { question: 'Which region?' }]] : results[0]
    )).run('Go', ctx as any)).output);

    expect(JSON.parse(await run.output())).toBe(to('Which region?'));
    expect(run.asked).toHaveLength(1);
  });

  it('never gives code another approval than the one it asked for', async () => {
    const actions = ['archive Ann', 'delete Bob', 'delete Cid'];
    const run = start(async (ctx, pass) =>
      new RequestApprovalTool(ctx).invoke(ctx as any, { action: actions[pass - 1] }));
    run.answer = () => 'approve';

    await expect(run.output()).rejects.toThrow('the question at place 0');
    expect(run.asked).toHaveLength(2);
  });

  it('runs approved calls of parallel branches at most once, each on its own approval', async () => {
    const paid: string[] = [];
    const pay = tool('pay', { description: 'Pay', confirmation: true }, async (_ctx: any, args: any) => {
      paid.push(args.order);
      return `paid ${args.order}`;
    }) as any;
    const run = start(ctx => Promise.all([['refund', 60], ['bonus', 5]].map(async ([order, ms]) => {
      await ctx.step(order as string, () => wait(ms as number));
      return pay(ctx, { order });
    })));
    run.answer = asked => (asked.question.includes('refund') ? 'reject' : 'approve');

    const [refund] = await run.output();

    expect(refund).toContain('did not run');
    expect(paid.filter(order => order === 'refund')).toEqual([]);
    expect(paid.length).toBeLessThanOrEqual(1);
  });

  /** Pays what the model asks for, one list of calls per pass, and says what the model was told. */
  const payer = (calls: string[][], body?: (ctx: any, result: string) => Promise<unknown>) => {
    const paid: string[] = [];
    tool('pay', { description: 'Pay', confirmation: true }, async (_ctx: any, args: any) => {
      paid.push(args.order);
      return `paid ${args.order}`;
    });
    const run = start(async (ctx, pass) => {
      const orders = calls[Math.min(pass, calls.length) - 1];
      const { output } = await agent('payer', [ToolRegistry.get('pay')!], results => (
        results.length < orders.length ? [['pay', { order: orders[results.length] }]] : results.join(' | ')
      )).run('Go', ctx as any);
      return body ? body(ctx, output) : output;
    });
    run.answer = () => 'approve';
    return { run, paid };
  };

  it('never runs an agent\'s call on the approval of another one, and asks once', async () => {
    const { run, paid } = payer([['one'], ['two'], ['three']]);

    const output = await run.output();

    expect(output).toMatch(/^"The user was asked .*one.* and answered .*approve.*\. This call is a different one, so it did not run\."$/);
    expect(run.asked).toHaveLength(1);
    expect(paid).toEqual([]);
  });

  it('runs an approved call once when the model goes back to it', async () => {
    const { run, paid } = payer([['one'], ['two'], ['one'], ['one']],
      async (ctx, result) => [result, await ctx.waitForUser('Ready?'), await ctx.waitForUser('Sure?')]);

    const [result] = await run.output();

    expect(result).toContain('paid one');
    expect(paid).toEqual(['one']);
    expect(run.asked.map(asked => asked.question.split('\n')[0])).toEqual(['Allow `pay` to run?', 'Ready?', 'Sure?']);
  });

  it('never runs a changed call after the approved one ran, and asks once', async () => {
    const { run, paid } = payer([['one'], ['one'], ['two'], ['two']],
      async (ctx, result) => [result, await ctx.waitForUser('Ready?'), await ctx.waitForUser('Sure?')]);

    const [result] = await run.output();

    expect(result).toContain('This call is a different one, so it did not run.');
    expect(paid).toEqual(['one']);
    expect(run.asked).toHaveLength(3);
  });

  it('asks for a later call of the same pass by itself', async () => {
    const { run, paid } = payer([['one'], ['two', 'three']]);

    const output = await run.output();

    expect(output).toContain('This call is a different one');
    expect(output).toContain('paid three');
    expect(paid).toEqual(['three']);
    expect(run.asked).toHaveLength(2);
    expect(run.asked[1].question).toContain('three');
  });

  it('stops when the workflow\'s own code changes what it asks approval for', async () => {
    const paid: string[] = [];
    const pay = tool('pay', { description: 'Pay', confirmation: true }, async (_ctx: any, args: any) => { paid.push(args.to); }) as any;
    const run = start(async (ctx, pass) => pay(ctx, { to: ['Ann', 'Bob', 'Cid'][pass - 1] }));
    run.answer = () => 'approve';

    await expect(run.output()).rejects.toThrow('the question at place 0');
    expect(paid).toEqual([]);
  });

  it('asks again when a tool of your own, called by an agent, asks with other words', async () => {
    const gated: unknown[] = [];
    let calls = 0;
    tool('gate', { description: 'Gate', durable: false }, async (ctx: any) => {
      gated.push(await ctx.waitForUser(`Let ${['Ann', 'Bob', 'Bob'][calls++]} in?`));
      return 'done';
    });
    const run = start(async ctx => (await agent('helper', [ToolRegistry.get('gate')!],
      results => (results.length === 0 ? [['gate', {}]] : 'done')).run('Go', ctx as any)).output);

    await run.output();

    expect(run.questions).toEqual(['Let Ann in?', 'Let Bob in?']);
    expect(gated).toEqual([to('Let Bob in?')]);
  });

  it('goes on with a run that paused on a version that saved no questions', async () => {
    const run = start(async ctx => [await ctx.waitForUser('Plan ok?'), await ctx.waitForUser('Text ok?'), await ctx.waitForUser('Send it?')]);
    run.afterPause = pause => { if (pause <= 2) keepOnlyAnswers(run); };

    expect(await run.output()).toEqual(['Plan ok?', 'Text ok?', 'Send it?'].map(to));
    expect(run.numbers).toEqual([0, 1, 2]);
  });

  it('leaves answers that an earlier version can read', async () => {
    let next = 0;
    const run = start(async ctx => {
      while (next < 2) {
        await ctx.waitForUser(`Page ${next} ok?`);
        next += 1;
        await ctx.sleep(5, `after ${next}`);
      }
      return ctx.waitForUser('Done?');
    });
    await run.output();

    const saved = JSON.parse(run.row.step_events);
    // 0.14.0 reads each key with parseInt and skips what isn't a number.
    const read = Object.entries(saved).filter(([key]) => !Number.isNaN(Number.parseInt(key, 10)));
    expect(Object.fromEntries(read)).toEqual({ 0: to('Page 0 ok?'), 1_000_000: to('Page 1 ok?') });
    for (const value of Object.values(saved)) expect(typeof value).toBe('string');
  });

  it('saves no question beside the answers, only what it takes to know it again', async () => {
    const run = start(async ctx => [await ctx.waitForUser('Salary of Ann?'), await ctx.waitForUser('Ok?')]);
    await run.output();

    expect(run.row.step_events.replace(to('Salary of Ann?'), '')).not.toContain('Salary');
  });
});

describe.each(['pull', 'push'] as Mode[])('a worker lost on the way, %s', mode => {
  it('never mixes up answers, whichever call it is lost at', async () => {
    const body: Body = ctx => Promise.all([
      branch(ctx, 'refund', 12, 'Refund order 1?'),
      branch(ctx, 'delete', 2, 'Delete account 2?'),
    ]);
    const whole = new QuestionRun(body, mode);
    await whole.output();
    expect(whole.calls).toBeGreaterThan(8);

    for (let loseAt = 0; loseAt < whole.calls; loseAt++) {
      const run = new QuestionRun(body, mode);
      run.loseAt = loseAt;
      expect(await run.output(), `lost at call ${loseAt}`).toEqual([to('Refund order 1?'), to('Delete account 2?')]);
    }
  }, 30_000);
});

describe('a local context', () => {
  const resume = async (body: (ctx: ContextImpl) => Promise<unknown>) => {
    const storage = new ContextImpl('invocation', 'run-local', 0, 'test', { storage: 'memory' });
    const asked: string[] = [];
    for (let pass = 0; pass < 10; pass++) {
      const ctx = new ContextImpl('invocation', 'run-local', 0, 'test', { storage: 'memory' });
      (ctx as any).storage = (storage as any).storage;
      try {
        return { output: await body(ctx), asked };
      } catch (error: any) {
        if (error.name !== 'WaitingForUserInputError') throw error;
        asked.push(error.question);
        await ctx.setUserResponse(error.pauseIndex, `answer ${asked.length}`);
      }
    }
    throw new Error('never ended');
  };

  it('asks the workflow\'s own question after the same one in a finished step', async () => {
    const { output, asked } = await resume(async ctx => [
      await ctx.step('ask', () => ctx.waitForUser('Continue?')), await ctx.waitForUser('Continue?'), await ctx.waitForUser('Continue?'),
    ]);

    expect(output).toEqual(['answer 1', 'answer 2', 'answer 3']);
    expect(asked).toHaveLength(3);
  });

  it('goes on with a changing question inside a step, which doesn\'t run beside it', async () => {
    let pass = 0;
    const { output, asked } = await resume(ctx => {
      pass += 1;
      return ctx.step('outer', () => ctx.step('ask', () => ctx.waitForUser(`How many at 12:0${pass}?`)));
    });

    expect(output).toBe('answer 2');
    expect(asked).toHaveLength(2);
  });

  /** Each item has a step of its own and then the same-named one, which asks. Item 2 gets there first. */
  const items = (own: (ctx: ContextImpl, item: number) => Promise<unknown>) => (ctx: ContextImpl) => Promise.all([1, 2].map(async item => {
    await own(ctx, item);
    return [item, await ctx.step('approve', () => ctx.waitForUser(`Item ${item}?`))];
  }));

  it.each<[string, (ctx: ContextImpl, item: number) => Promise<unknown>]>([
    ['steps', (ctx, item) => ctx.step(`load ${item}`, () => wait(item === 1 ? 40 : 2))],
    ['same-named steps', (ctx, item) => ctx.step('load', () => wait(item === 1 ? 40 : 2))],
  ])('stops instead of giving a step the answer that a same-named one got after other %s', async (_name, own) => {
    await expect(resume(items(own))).rejects.toThrow("step 'approve' asked a question");
  });

  it('stops too when a tool inside the step asks', async () => {
    const ask = tool('ask', { description: 'Ask', durable: false }, async (ctx: any, { item }: any) => ctx.waitForUser(`Item ${item}?`)) as any;

    await expect(resume(ctx => Promise.all([1, 2].map(async item => {
      await ctx.step(`load ${item}`, () => wait(item === 1 ? 40 : 2));
      return [item, await ctx.step('approve', () => ask(ctx, { item }))];
    })))).rejects.toThrow("step 'approve' asked a question");
  });

  it.each(['alone', 'with a step of its own inside'])('goes on after a step that asked %s when an earlier step is skipped', async inside => {
    let notified = false;
    const { output, asked } = await resume(async ctx => {
      if (!notified) await ctx.step('notify', () => wait(2));
      const approved = await ctx.step('approve', async () => {
        if (inside !== 'alone') await Promise.all([ctx.step('load', () => wait(2)), ctx.step('check', () => wait(5))]);
        return ctx.waitForUser('Go?');
      });
      notified = true;
      return [approved, await ctx.waitForUser('Ready?'), await ctx.waitForUser('Sure?')];
    });

    expect(output).toEqual(['answer 1', 'answer 2', 'answer 3']);
    expect(asked).toEqual(['Go?', 'Ready?', 'Sure?']);
  });

  it('stops when an earlier step is skipped in a branch beside another', async () => {
    let notified = false;
    const outcome = resume(ctx => Promise.all([
      (async () => {
        if (!notified) await ctx.step('notify', () => wait(2));
        const approved = await ctx.step('approve', () => ctx.waitForUser('Go?'));
        notified = true;
        return [approved, await ctx.waitForUser('Ready?')];
      })(),
      ctx.step('slow', () => wait(60)),
    ]));

    await expect(outcome).rejects.toThrow("step 'approve' asked a question");
  });

  it('gives same-named steps side by side their own answers', async () => {
    const { output, asked } = await resume(async ctx => {
      const answers = await items(async () => {})(ctx);
      return [answers, await ctx.waitForUser('Sure?')];
    });

    expect(output).toEqual([[[1, 'answer 1'], [2, 'answer 2']], 'answer 3']);
    expect(asked).toEqual(['Item 1?', 'Item 2?', 'Sure?']);
  });

  it('hands out a step that asked when what came before it is the same in other words', async () => {
    let pass = 0;
    const { output, asked } = await resume(async ctx => {
      pass += 1;
      await Promise.all([ctx.step('a', () => wait(pass * 5)), ctx.step('b', () => wait(20 - pass * 5))]);
      await ctx.waitForUser(`How many at 12:0${Math.min(pass, 3)}?`);
      const inner = await ctx.step('outer', () => ctx.step('approve', () => ctx.waitForUser('Go?')));
      return [inner, await ctx.waitForUser('Sure?')];
    });

    expect(output).toEqual(['answer 3', 'answer 4']);
    expect(asked).toHaveLength(4);
  });

  it('gives a branch that is still at work after the pause no answer to a later question', async () => {
    const { output, asked } = await resume(async ctx => {
      const answers = await Promise.all([
        (async () => [await ctx.waitForUser('A?'), await ctx.waitForUser('B?')])(),
        wait(60).then(() => ctx.step('approve', () => ctx.waitForUser('C?'))),
      ]);
      return [...answers.flat(), await ctx.waitForUser('D?'), await ctx.waitForUser('E?')];
    });

    expect(output).toEqual(['A?', 'B?', 'C?', 'D?', 'E?'].map(question => `answer ${asked.indexOf(question) + 1}`));
    expect(asked).toHaveLength(5);
  });

  it('goes on with a step that asked on an earlier version', async () => {
    const storage = new ContextImpl('invocation', 'run-local', 0, 'test', { storage: 'memory' }) as any;
    await storage.storage.setCheckpoint('step:approve', 'yes');
    const ctx = new ContextImpl('invocation', 'run-local', 0, 'test', { storage: 'memory' }) as any;
    ctx.storage = storage.storage;

    expect(await ctx.step('approve', () => 'no')).toBe('yes');
  });

  it('asks without a global Web Crypto, as on Node 18', async () => {
    vi.stubGlobal('crypto', undefined);

    const { output } = await resume(async ctx => [await ctx.waitForUser('A?'), await ctx.waitForUser('B?')]);

    expect(output).toEqual(['answer 1', 'answer 2']);
  });

  it('stops instead of waiting for a step that waits for the answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    let pass = 0;
    let ended = false;
    const outcome = resume(ctx => {
      const answer = ctx.waitForUser(`Let ${['Ann', 'Bob', 'Cid'][pass++]} in?`);
      return Promise.all([answer, ctx.step('after', () => answer)]);
    }).then(() => undefined, error => error).finally(() => { ended = true; });
    for (let turn = 0; turn < 500 && !ended; turn++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise(resolve => setImmediate(resolve));
    }

    expect(ended).toBe(true);
    expect((await outcome).message).toContain('the question at place 0');
  });

  it('asks the questions of two parallel branches', async () => {
    let pass = 0;
    const { output } = await resume(async ctx => {
      const names = pass++ % 2 ? ['B', 'A'] : ['A', 'B'];
      const answers = Object.fromEntries(await Promise.all(names.map(async name => [name, await ctx.waitForUser(`${name}?`)])));
      return [answers.A, answers.B];
    });

    expect(output).toEqual(['answer 1', 'answer 2']);
  });
});

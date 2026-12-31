import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionError, SuspensionRequestedError } from '../errors.js';
import { FunctionRegistry } from '../function.js';
import { WorkflowRegistry } from '../workflow.js';
import type { Context } from '../types.js';
import { redactText, restoreFailure, saveFailure } from '../step-failure.js';
import { SavedSteps } from '../step-identity.js';
import { LocalRun, Run, ServerlessRun } from './step-runs.js';

// A resumed run gets a step's failure again. JavaScript can't find a class by
// its name, so an `instanceof` check on it may not match any more. The run must
// then not take a branch it didn't take before, or run finished work again.

class RateLimitError extends Error {
  constructor(message: string, readonly status = 429) { super(message); this.name = 'RateLimitError'; }
}

let warned: string[];
beforeEach(() => {
  FunctionRegistry.clear();
  WorkflowRegistry.clear();
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
  warned = [];
  for (const method of ['log', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation((...args) => {
    // The others say that the test handler takes unsigned requests.
    if (String(args[0]).startsWith('[WARN]')) warned.push(args.map(String).join(' '));
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** A step that fails with each error in turn, and then succeeds. */
function failing(run: Run, ctx: Context, name: string, failures: unknown[], result = `${name} done`) {
  return ctx.step(name, async () => {
    if (failures.length > 0) { run.ran.push(`${name} failed`); throw failures.shift(); }
    run.ran.push(result);
    return result;
  });
}

/** Retries a charge while `goesOn` matches. Any other error is refunded and ends the run. */
async function chargeOrRefund(run: Run, ctx: Context, failures: unknown[], goesOn: (error: any) => boolean) {
  for (;;) {
    try {
      return await failing(run, ctx, 'charge', failures);
    } catch (error) {
      if (goesOn(error)) continue;
      await run.step(ctx, 'refund', 'refund');
      throw error;
    }
  }
}

const rateLimited = (error: unknown) => error instanceof RateLimitError;

describe.each([['serverless', ServerlessRun], ['local context', LocalRun]] as const)('a failed step in a resumed run (%s)', (_name, Surface) => {
  it.each<[string, () => unknown, (error: any) => boolean]>([
    ['a built-in error', () => new TypeError('bad'), error => error instanceof TypeError],
    ['an error with a code', () => Object.assign(new Error('reset'), { code: 'ECONNRESET', errno: -104 }), error => error.code === 'ECONNRESET' && error.errno === -104],
    ['a DOMException with a field', () => Object.assign(new DOMException('retry later', 'TimeoutError'), { retryable: true }),
      error => error instanceof DOMException && error.name === 'TimeoutError' && error.retryable],
    ['an error with a name', () => Object.assign(new Error('busy'), { name: 'Busy' }), error => error.name === 'Busy' && error.message === 'busy'],
    ['a timeout', () => new DOMException('too slow', 'TimeoutError'), error => error instanceof DOMException && error.name === 'TimeoutError'],
    ['an SDK error', () => new ConnectionError('down', 'host', 503), error => error instanceof ConnectionError && error.statusCode === 503],
    ['a text', () => 'busy', error => error === 'busy'],
    ['nothing', () => undefined, error => error === undefined],
  ])('gets %s again as it was', async (_what, failure, goesOn) => {
    const failures = [failure()];
    const seen: unknown[] = [];
    const run = new Surface(async (r, ctx) => {
      const charged = await chargeOrRefund(r, ctx, failures, error => { seen.push(error); return goesOn(error); });
      r.point(ctx);
      return [charged, await failing(r, ctx, 'charge', [], 'second order')];
    }, 1);
    expect(await run.finish()).toEqual(['charge done', 'second order']);
    expect(run.ran).toEqual(['charge failed', 'charge done', 'second order']);
    expect(seen).toHaveLength(2);
    expect(warned).toEqual([]);
  });

  it.each<[string, () => unknown, (error: any) => boolean]>([
    ["a user's own class", () => new RateLimitError('secret-order'), rateLimited],
    ['a cause', () => new TypeError('secret-order', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) }), error => error.cause?.code === 'ECONNRESET'],
    ['headers', () => Object.assign(new Error('secret-order'), { headers: { 'retry-after': '1' } }), error => Boolean(error.headers?.['retry-after'])],
    ['a long text', () => Object.assign(new Error('secret-order'), { detail: 'é'.repeat(513) }), error => error.detail?.length === 513],
    ['errors in it', () => new AggregateError([new Error('x')], 'secret-order'), error => error.errors?.length === 1],
['a getter', () => Object.defineProperty(new Error('secret-order'), 'detail', { enumerable: true, get() { return 'x'; } }), error => error.detail === 'x'],
  ])('does not refund a charge that succeeded after an error with %s', async (_what, failure, goesOn) => {
    const failures = [failure()];
    const run = new Surface(async (r, ctx) => {
      const charged = await chargeOrRefund(r, ctx, failures, goesOn);
      r.point(ctx);
      return [charged, await r.step(ctx, 'ship', 'ship')];
    }, 1);
    expect(await run.finish()).toEqual(['charge done', 'ship']);
    expect(run.ran).toEqual(['charge failed', 'charge done', 'ship']);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/'charge'.*own `key`/);
    expect(warned[0]).not.toContain('secret-order');
  });

  it('does not run an item again that finished after one was given up', async () => {
    const run = new Surface(async (r, ctx) => {
      const results: string[] = [];
      for (const item of ['a', 'b']) {
        let result = `${item} given up`;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            result = await ctx.step('charge', async () => {
              r.ran.push(item);
              if (item === 'a') throw new RateLimitError('slow down');
              return `charged ${item}`;
            });
            break;
          } catch (error) {
            if (!(error instanceof RateLimitError)) throw error;
          }
        }
        results.push(result);
      }
      r.point(ctx);
      return [results, await r.step(ctx, 'ship', 'ship')];
    }, 1);
    // Item a gets b's result, as it always did here. Nothing runs again.
    expect(await run.finish()).toEqual([['charged b', 'charged b'], 'ship']);
    expect(run.ran).toEqual(['a', 'a', 'a', 'b', 'ship']);
  });

  it('gives finished results in order, and then the last one again', async () => {
    const failures = [new RateLimitError('slow down')];
    const run = new Surface(async (r, ctx) => {
      const first = await failing(r, ctx, 'charge', [], 'first');
      const second = await failing(r, ctx, 'charge', failures, 'second').catch(() => failing(r, ctx, 'charge', [], 'second'));
      const third = await failing(r, ctx, 'charge', [], 'third');
      r.point(ctx);
      const fourth = await failing(r, ctx, 'charge', [], 'fourth');
      r.point(ctx);
      return [first, second, third, fourth];
    }, 1);
    // The fourth call is the case that stays as it was: it gets a finished
    // result and doesn't run.
    expect(await run.finish()).toEqual(['first', 'second', 'third', 'third']);
    expect(run.ran).toEqual(['first', 'charge failed', 'second', 'third']);
    expect(warned).toHaveLength(1);
  });

  it('decides the same way on every resume', async () => {
    const failures = [new RateLimitError('slow down')];
    let invocations = 0;
    const answers: string[][] = [];
    const run = new Surface(async (r, ctx) => {
      invocations++;
      const seen = [await chargeOrRefund(r, ctx, failures, rateLimited)];
      if (invocations === 1) r.point(ctx);
      seen.push(await failing(r, ctx, 'charge', [], 'second order'));
      answers.push(seen);
      if (invocations < 4) throw new (await import('../errors.js')).SuspensionRequestedError({
        runId: 'run-1', reason: 'crash', checkpointState: (ctx as any).checkpointSnapshot?.(),
      });
      return seen;
    }, 1);
    await run.finish();
    expect(answers).toEqual(Array(3).fill(['charge done', 'charge done']));
    expect(warned).toHaveLength(1);
  });

  it('keeps calls with keys of their own apart', async () => {
    const failures = [new RateLimitError('slow down')];
    const run = new Surface(async (r, ctx) => {
      const charge = (order: string) => ctx.step('charge', async () => {
        if (failures.length > 0) throw failures.shift();
        r.ran.push(order);
        return order;
      }, { key: order });
      const first = await charge('first').catch(() => charge('first'));
      r.point(ctx);
      return [first, await charge('second')];
    }, 1);
    expect(await run.finish()).toEqual(['first', 'second']);
    expect(run.ran).toEqual(['first', 'second']);
    expect(warned.join()).not.toContain("can't be restored");
  });

  it('tries a failure again that nothing finished after', async () => {
    const failures = [new RateLimitError('slow down')];
    const run = new Surface(async (r, ctx) => {
      try { return await failing(r, ctx, 'charge', failures); } catch { r.point(ctx); return 'not resumed'; }
    }, 1);
    expect(await run.finish()).toBe('charge done');
    expect(run.ran).toEqual(['charge failed', 'charge done']);
  });

  it.each([1, 10])('goes on with a retry stopped inside its step, after %i failures', async failures => {
    const tries: number[] = [];
    const run = new Surface(async (r, ctx) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await ctx.step('ord#er', async () => {
            tries.push(attempt);
            if (tries.length <= failures) throw new Error('busy');
            const charged = [await r.step(ctx, 'charge', 'first'), await r.step(ctx, 'charge', 'second')];
            r.point(ctx);
            return [attempt, ...charged];
          });
        } catch (error) {
          if ((error as Error).message !== 'busy') throw error;
        }
      }
    }, 1);
    expect(await run.finish()).toEqual([failures, 'first', 'second']);
    expect(run.ran).toEqual(['first', 'second']);
    // The failures, the stopped try, and the same try again.
    expect(tries).toEqual([...Array(failures + 1).keys(), failures]);
  });

  it('gives a stopped retry its own result after an error that cannot be restored', async () => {
    let bodies = 0;
    let refunds = 0;
    const run = new Surface(async (r, ctx) => {
      for (;;) {
        try {
          return await ctx.step('order', async () => {
            if (++bodies === 1) throw new RateLimitError('slow down');
            const charged = await r.step(ctx, 'charge', 'charged');
            r.point(ctx);
            return charged;
          });
        } catch (error) {
          if (error instanceof RateLimitError) continue;
          // The crash itself passes here too.
          if (!(error instanceof SuspensionRequestedError)) refunds++;
          throw error;
        }
      }
    }, 1);
    expect(await run.finish()).toBe('charged');
    expect(run.ran).toEqual(['charged']);
    expect(refunds).toBe(0);
  });

  it('goes on with the same stopped retry when it fails again', async () => {
    let bodies = 0;
    const run = new Surface(async (r, ctx) => {
      for (;;) {
        try {
          return await ctx.step('order', async () => {
            const body = ++bodies;
            if (body === 1) throw new RateLimitError('slow down');
            const charged = await r.step(ctx, 'charge', `charged by ${body}`);
            r.point(ctx);
            if (body === 3) throw new RateLimitError('slow down');
            return charged;
          });
        } catch (error) {
          if (!(error instanceof RateLimitError)) throw error;
        }
      }
    }, 1);
    expect(await run.finish()).toBe('charged by 2');
    expect(run.ran).toEqual(['charged by 2']);
    expect(bodies).toBe(4);
    expect(warned.filter(text => text.includes("can't be restored"))).toHaveLength(1);
  });

  it('does not charge the next item again when its step was stopped', async () => {
    const run = new Surface(async (r, ctx) => {
      const orders: string[] = [];
      for (const item of ['a', 'b']) {
        orders.push(await ctx.step('order', async () => {
          if (item === 'a' && run.ran.length === 0) throw new RateLimitError('slow down');
          const charged = await r.step(ctx, 'charge', item);
          r.point(ctx);
          return charged;
        }).catch(error => {
          if (error instanceof SuspensionRequestedError) throw error;
          return 'given up';
        }));
      }
      return orders;
    }, 1);
    // Which item the stopped call was for isn't saved, so the first one gets it.
    expect(await run.finish()).toEqual(['b', 'b']);
    expect(run.ran).toEqual(['b']);
    expect(warned[0]).toContain('give each its own `key`');
  });

  it('reads a step of an earlier version whose name looks like a saved failure', async () => {
    const run = new Surface(async (r, ctx) => [
      await r.step(ctx, '__agnt5__/fail#0:charge', 'new'), await r.step(ctx, 'charge', 'charge'),
    ], undefined, { '__agnt5__/fail#0:charge': 'text', '__agnt5__/fail#1:charge': null, '__agnt5__/fail#': 7 });
    expect(await run.finish()).toEqual(['new', 'charge']);
  });

  it('leaves credentials out of the checkpoint', async () => {
    const leak = 'sk-leaked';
    const errors: Array<[string, unknown]> = [
      ...['api_key', 'apiKey', 'APIKey', 'key', 'accessToken', 'clientSECRET', 'PASSWORD', 'authorization', 'set_cookie', 'credentials', '_note']
        .map((field): [string, unknown] => [field, Object.assign(new Error('status 429'), { status: 429, [field]: leak })]),
      ['headers', Object.assign(new Error('status 429'), { status: 429, headers: { Authorization: `Bearer ${leak}` } })],
      ['tags', Object.assign(new Error('status 429'), { tags: [leak] })],
      ['cause', new Error('status 429', { cause: new Error(leak) })],
      ['class', new RateLimitError(leak)],
    ];
    const kept = Object.assign(new Error('status 429'), { status: 429, retryable: true, keyboard: 'en', monkey: 'no' });
    const run = new Surface(async (r, ctx) => {
      for (const [name, error] of errors) await failing(r, ctx, name, [error]).catch(() => {});
      await failing(r, ctx, 'kept', [kept]).catch(() => {});
      r.point(ctx);
      return 'done';
    }, 1);
    await run.invoke();
    const saved: Record<string, any> = run instanceof ServerlessRun ? run.steps
      : Object.fromEntries([...(run as LocalRun).rows].map(([key, value]) => [key, JSON.parse(value)]));
    expect(JSON.stringify(saved)).not.toContain(leak);
    const failed = Object.entries(saved).filter(([key]) => key.includes('__agnt5__/fail#'));
    expect(failed).toHaveLength(errors.length + 1);
    expect(failed.filter(([, value]) => value.lost)).toHaveLength(errors.length);
    expect(failed.find(([key]) => key.endsWith(':kept'))![1].fields).toEqual({ status: 429, retryable: true, keyboard: 'en', monkey: 'no' });
  });
});

describe('a result that JSON cannot hold', () => {
  it('is a failure in a local context, and the step does not run again', async () => {
    let tries = 0;
    const seen: unknown[] = [];
    const run = new LocalRun(async (r, ctx) => {
      for (;;) {
        try {
          const total = await ctx.step<unknown>('total', async () => (++tries === 1 ? 10n : 10));
          r.point(ctx);
          return total;
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          seen.push(error);
        }
      }
    }, 1);
    expect(await run.finish()).toBe(10);
    expect(tries).toBe(2);
    expect(seen).toHaveLength(2);
  });
});

// These cases are the same in every AGNT5 SDK.
const REDACTED = [
  ['Get "https://api.example.com/v1?api_key=s3cret&model=x": EOF', 'Get "https://api.example.com/v1?api_key=REDACTED&model=x": EOF'],
  ['https://x.example/?model=x&Access-Token=a&APIKey=c', 'https://x.example/?model=x&Access-Token=REDACTED&APIKey=REDACTED'],
  ['https://x.example/?api%5Fkey=s3cret', 'https://x.example/?api%5Fkey=REDACTED'],
  ['https://x.example/cb#access_token=s3cret&state=1', 'https://x.example/cb#access_token=REDACTED&state=1'],
  ['https://x.example/?monkey=1&keyboard=en&token=', 'https://x.example/?monkey=1&keyboard=en&token='],
  ['https://x.example/f?se=1&sig=s3cret&design=x', 'https://x.example/f?se=1&sig=REDACTED&design=x'],
  ['https://x.example/f?X-Amz-Signature=s3cret', 'https://x.example/f?X-Amz-Signature=REDACTED'],
  ['dial host=x;Password=s3cret;db=y', 'dial host=x;Password=REDACTED;db=y'],
  ['postgres://user:p@ss@db.example.com/x failed', 'postgres://REDACTED@db.example.com/x failed'],
  ['https://x.example/@name?x=1', 'https://x.example/@name?x=1'],
  ['401 for Authorization: Bearer abc.def-123', '401 for Authorization: REDACTED'],
  ['bearer a1 and BASIC dXNlcjpwYXNz rejected', 'bearer REDACTED and BASIC REDACTED rejected'],
  ['https://x.example/?authorization=Bearer s3cret', 'https://x.example/?authorization=REDACTED REDACTED'],
  ['missing bearer token', 'missing bearer token'],
  ['X-Api-Key: s3cret one\nstatus 401', 'X-Api-Key: REDACTED\nstatus 401'],
  ['sent Authorization: ApiKey s3cret, got 401', 'sent Authorization: REDACTED'],
  ['request failed: X-Api-Key: s3cret', 'request failed: X-Api-Key: REDACTED'],
  ['https://x.example/?next=https://y.example/?token=s3cret', 'https://x.example/?next=https://y.example/?token=REDACTED'],
  ['proxy-authorization:s3cret', 'proxy-authorization:REDACTED'],
  ['Set-Cookie: sid=s3cret; Path=/', 'Set-Cookie: REDACTED'],
  ['{"x-auth-token": "s3\\"cret", "id": 7}', '{"x-auth-token": "REDACTED", "id": 7}'],
  ["{'Cookie': 'sid=s3cret', 'id': 7}", "{'Cookie': 'REDACTED', 'id': 7}"],
  ['map[Cookie:[a=s3cret; b=c] Id:[7] X-Api-Key:[s3cret]]', 'map[Cookie:[REDACTED] Id:[7] X-Api-Key:[REDACTED]]'],
  ['"Set-Cookie": [\n"a=s3cret",\n"b=c"\n], 7', '"Set-Cookie": [REDACTED], 7'],
  ['X-Api-Key: "s3cret', 'X-Api-Key: "REDACTED'],
  ['map[Cookie:[] X-Request-Id:[7]]', 'map[Cookie:[] X-Request-Id:[7]]'],
  ['missing cookie: ', 'missing cookie: '],
  ['unexpected token: x', 'unexpected token: x'],
  ['invalid api key: check the settings', 'invalid api key: check the settings'],
  ['Basic authentication failed: é', 'Basic authentication failed: é'],
  ['', ''],
] as const;

describe('secrets in the text of an error', () => {
  it.each(REDACTED)('are found in %s', (text, redacted) => {
    expect(redactText(text)).toBe(redacted);
    expect(redactText(redacted)).toBe(redacted);
  });

  it.each<[string, unknown]>([
    ['the message', new TypeError('no answer from https://x.example/?api_key=s3cret')],
    ['a field', Object.assign(new Error('refused'), { url: 'https://user:s3cret@x.example/' })],
    ['a thrown text', 'refused Bearer s3cret'],
    ['a header', new Error('refused X-Api-Key: s3cret')],
    ['a message over 4 KB', new Error('é'.repeat(2049))],
    // The runtime refuses a checkpoint with half of a surrogate pair in it.
    ['a message that is not Unicode', new Error('bad \ud800 text')],
    ['a field that is not Unicode', Object.assign(new Error('bad'), { text: '\udc00' })],
  ])('keep an error from being saved, in %s', (_where, error) => {
    const saved = saveFailure(error);
    expect(saved).toMatchObject({ lost: true });
    expect(JSON.stringify(saved)).not.toContain('s3cret');
    expect(restoreFailure(saved)).toBeUndefined();
  });
});

/** Counts how often its entries are looked at. */
class CountedMap extends Map<string, unknown> {
  looks = 0;
  get(key: string) { this.looks++; return super.get(key); }
  has(key: string) { this.looks++; return super.has(key); }
  * [Symbol.iterator]() { for (const entry of super.entries()) { this.looks++; yield entry; } return undefined; }
  * keys() { for (const key of super.keys()) { this.looks++; yield key; } return undefined; }
}

it.each(['restored', 'lost'])('replays many %s failures without going through all of them for each', async kind => {
  const looks = async (failures: number) => {
    const values = new CountedMap();
    for (let number = 0; number < failures; number++) {
      values.set(`step:__agnt5__/fail#${number}:order`, saveFailure(kind === 'lost' ? new RateLimitError('busy') : new Error('busy')));
    }
    values.set(`step:__agnt5__/step#${failures}:order`, 'ordered');
    values.looks = 0;
    const steps = new SavedSteps(values, 'step:', () => {});
    for (let number = 0; number < failures; number++) {
      const result = steps.result(steps.next('order'));
      if (kind === 'lost') expect(await result).toMatchObject({ value: 'ordered' });
      else await expect(result).rejects.toThrow('busy');
    }
    expect(await steps.result(steps.next('order'))).toMatchObject({ value: 'ordered' });
    return values.looks;
  };
  expect(await looks(200)).toBeLessThan(2.5 * await looks(100));
});

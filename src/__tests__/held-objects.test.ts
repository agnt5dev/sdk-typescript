/**
 * What code that holds a list or object of the state has after a finished step
 * is skipped. The `edits` and `runs` of `fixtures/step_state_v1.json`, which
 * the Python SDK passes too, and what only JavaScript has.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StateLoadError } from '../errors.js';
import { StepStateRecovery } from '../step-state.js';
import type { StepStateRun } from '../step-state.js';

type Path = Array<string | number>;
interface Edit { name: string; before: unknown; after: unknown; edited: Array<[Path, Path | null]> }
interface Act {
  do: string; step?: string; inside?: string; key: string; value?: unknown; held?: string; path?: Path; as: string;
  in: string; at: string | number; late?: string[]; unless_set?: string[]; changes?: any[];
}
interface Run {
  name: string; saved?: { state: Record<string, unknown>; through?: unknown }; records?: Record<string, unknown>; acts: Act[];
  values: Record<string, unknown>; absent: string[]; unreadable: string[]; through?: unknown;
}

const shared = JSON.parse(readFileSync(new URL('./fixtures/step_state_v1.json', import.meta.url), 'utf8'), (_key, value) => {
  if (!value || typeof value !== 'object') return value;
  if ('$text' in value) return 'x'.repeat(value.$text);
  if (!('$rows' in value)) return value;
  const [from, to] = value.$rows;
  return Array.from({ length: to - from + 1 }, (_, index) => ({ id: from + index }));
}) as { edits: Edit[]; runs: Run[] };

const at = (value: any, path: Path) => path.reduce((item, key) => item?.[key], value);
const bytes = (record: unknown) => new TextEncoder().encode(JSON.stringify(record));
const read = (record: Uint8Array | undefined) => record && JSON.parse(new TextDecoder().decode(record));

class Worker {
  readonly state: Map<string, unknown>;
  readonly recovery: StepStateRecovery;
  readonly warnings: string[] = [];

  constructor(saved?: Run['saved']) {
    this.state = new Map(Object.entries(structuredClone(saved?.state ?? {})));
    this.recovery = new StepStateRecovery(this.state, async change => change(), () => {}, message => { this.warnings.push(message); });
    if (saved) this.recovery.load(JSON.stringify(saved.state), saved.through && JSON.stringify(saved.through));
  }

  get(key: string): any {
    this.recovery.checkReadable(key);
    this.recovery.noteRead(key);
    return this.state.get(key);
  }

  set(key: string, value: unknown): void {
    this.recovery.set(key, value, this.recovery.currentScope());
  }

  /** Run one whole step. Returns its record. */
  async step(name: string, body: () => void): Promise<Uint8Array | undefined> {
    const step = this.recovery.start(name);
    await step.execute(body);
    step.end();
    return step.changes;
  }

  async reach(name: string, record: Uint8Array | undefined): Promise<void> {
    const step = this.recovery.start(name);
    step.asking();
    await step.apply(record);
    step.end();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('the edits shared with the Python SDK', () => {
  /** A value with `$was` in it, where `held` has the lists and objects that it names. */
  const built = (tree: any, held: any): any => {
    if (tree === null || typeof tree !== 'object') return tree;
    const kept = '$was' in tree ? at(held, tree.$was) : undefined;
    const contents = '$was' in tree ? tree.$now : tree;
    if (contents === undefined) return kept;
    const items = Array.isArray(contents)
      ? contents.map(item => built(item, held))
      : Object.fromEntries(Object.entries(contents).map(([key, item]) => [key, built(item, held)]));
    if (!kept) return items;
    if (Array.isArray(kept)) kept.splice(0, kept.length, ...items);
    else {
      for (const key of Object.keys(kept)) delete kept[key];
      Object.assign(kept, items);
    }
    return kept;
  };
  /** `before` itself, whose second places point into it. */
  const start = (before: any) => {
    const value = structuredClone(before);
    const link = (item: any): any => {
      if (item === null || typeof item !== 'object') return item;
      if ('$was' in item) return at(value, item.$was);
      for (const key of Object.keys(item)) item[key] = link(item[key]);
      return item;
    };
    return link(value);
  };
  const objectsIn = (value: any): unknown[] => value === null || typeof value !== 'object' ? []
    : [value, ...Object.values(value).flatMap(objectsIn)];
  /** Every `$was` in a tree. */
  const wasIn = (tree: any): Path[] => tree === null || typeof tree !== 'object' ? []
    : ['$was' in tree ? [tree.$was] : [], ...Object.values('$was' in tree ? tree.$now ?? {} : tree).map(wasIn)].flat();
  /** Check that `value` has the very lists and objects that the tree says, and no other one of `old`. */
  const checkKept = (tree: any, value: any, before: (path: Path) => unknown, old: unknown[]) => {
    if (tree === null || typeof tree !== 'object') return;
    const contents = '$was' in tree ? tree.$now : tree;
    if ('$was' in tree) expect(value === before(tree.$was), `the one from ${JSON.stringify(tree.$was)}`).toBe(true);
    else expect(old.includes(value), `${JSON.stringify(value)} is new`).toBe(false);
    // Without new contents, all that is in it stayed.
    for (const key of Object.keys(contents ?? {})) checkKept(contents[key], value[key], before, old);
  };

  it.each(shared.edits.map(each => [each.name, each] as const))('%s', async (_name, { before, after, edited }) => {
    const first = new Worker();
    first.set('rows', start(before));
    let expected: unknown;
    const record = await first.step('edit', () => {
      const rows = first.get('rows');
      const held = structuredClone(rows);
      expected = structuredClone(built(after, rows));
      expect(rows).toEqual(expected);
      expect(held).toEqual(start(before));
    });
    const [change] = read(record).changes;
    expect(change).toEqual({ key: 'rows', at: expect.any(Number), value: expected, edited: expect.any(Array) });
    const sorted = (all: unknown[]) => all.map(each => JSON.stringify(each)).sort();
    expect(sorted(change.edited)).toEqual(sorted(edited));

    const next = new Worker();
    const own = start(before);
    const old = objectsIn(own);
    const byPath = new Map(wasIn(after).map(path => [JSON.stringify(path), at(own, path)]));
    next.set('rows', own);
    await next.reach('edit', record);
    expect(next.get('rows')).toEqual(expected);
    checkKept(after, next.get('rows'), path => byPath.get(JSON.stringify(path)), old);
  });
});

describe('the runs shared with the Python SDK', () => {
  it.each(shared.runs.map(each => [each.name, each] as const))('%s', async (_name, run) => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now += 1);
    let worker = new Worker(run.saved);
    const records = new Map(Object.entries(run.records ?? {}).map(([name, record]) => [name, bytes(record) as Uint8Array | undefined]));
    const steps = new Map<string, { step: StepStateRun; endTry?: () => Promise<void> }>();
    const held = new Map<string, any>();
    /** A copy of a value, with the very lists and objects that it names. */
    const withHeld = (value: any): any => {
      if (value === null || typeof value !== 'object') return value;
      if ('$held' in value) return held.get(value.$held);
      if ('$copy' in value) return [...held.get(value.$copy), ...value.and];
      return Array.isArray(value) ? value.map(withHeld) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withHeld(item)]));
    };
    const within = <T>(name: string | undefined, act: () => T): T => {
      if (!name) return act();
      let result!: T;
      steps.get(name)!.step.within(() => { result = act(); });
      return result;
    };
    const tryStep = (name: string, step: StepStateRun) => {
      let finish = () => {};
      const finished = new Promise<void>(resolve => { finish = resolve; });
      const ran = step.execute(() => finished);
      steps.set(name, { step, endTry: async () => { finish(); await ran; } });
    };
    const acts: Record<string, (act: Act) => unknown> = {
      call: ({ step, inside }) => { steps.set(step!, { step: within(inside, () => worker.recovery.start(step!)) }); },
      start: ({ step, inside }) => {
        const called = steps.get(step!);
        tryStep(step!, called && !called.endTry ? called.step : within(inside, () => worker.recovery.start(step!)));
      },
      try_again: async ({ step }) => {
        const each = steps.get(step!)!;
        await each.endTry!();
        tryStep(step!, each.step);
      },
      finish: async ({ step, changes }) => {
        const each = steps.get(step!)!;
        await each.endTry!();
        records.set(step!, each.step.changes);
        each.step.end();
        if (!changes) return;
        const recorded = (read(each.step.changes)?.changes ?? []).map(({ at: _at, ...change }: any) =>
          'sha256' in change ? { ...change, sha256: /^[0-9a-f]{64}$/.test(change.sha256) } : change);
        expect(recorded).toEqual(changes);
      },
      reach: ({ step, inside }) => within(inside, () => worker.reach(step!, records.get(step!))),
      set: ({ step, key, value, held: name }) => within(step, () => worker.set(key, name ? held.get(name) : withHeld(value))),
      get: ({ step, key, path, as }) => { held.set(as, within(step, () => at(worker.get(key), path ?? []))); },
      put: ({ in: name, at: key, value }) => { held.get(name)[key] = structuredClone(value); },
      append: ({ in: name, value }) => { held.get(name).push(structuredClone(value)); },
      insert: ({ in: name, at: key, value }) => { held.get(name).splice(key, 0, structuredClone(value)); },
      remove: ({ in: name, at: key }) => { held.get(name).splice(key, 1); },
      pause: ({ late, unless_set: unlessSet = [] }) => {
        const through = JSON.parse(JSON.stringify(worker.recovery.through()));
        expect(Object.keys(through.late ?? {})).toEqual(late);
        expect(Object.keys(through.late_unless_set ?? {})).toEqual(unlessSet);
        worker = new Worker({ state: JSON.parse(JSON.stringify(Object.fromEntries(worker.state))), through });
        held.clear();
        steps.clear();
      },
      lose_worker: () => {
        worker = new Worker();
        held.clear();
        steps.clear();
      },
    };
    for (const act of run.acts) await acts[act.do]!(act);
    for (const [key, value] of Object.entries(run.values)) expect(worker.get(key)).toEqual(value);
    for (const key of run.absent) expect(worker.state.has(key) || worker.get(key) !== undefined).toBe(false);
    for (const key of run.unreadable) expect(() => worker.get(key)).toThrow(StateLoadError);
    if (run.through) expect(worker.recovery.through()).toEqual(run.through);
  });
});

describe('steps side by side', () => {
  /** A step whose code goes on for as long as the test says. */
  const begin = (worker: Worker, name: string) => {
    const step = worker.recovery.start(name);
    let finish = () => {};
    const ran = step.execute(() => new Promise<void>(resolve => { finish = resolve; }));
    const end = async () => { finish(); await ran; step.end(); return step.changes; };
    return { within: <T>(act: () => T): T => { let result!: T; step.within(() => { result = act(); }); return result; }, end };
  };
  const marked = (worker: Worker) => Object.keys(worker.recovery.through().late_unless_set ?? {});
  const clear = (worker: Worker) => worker.recovery.clear(worker.recovery.currentScope());

  it.each<[string, (worker: Worker) => unknown]>([
    ['the step itself', worker => clear(worker)],
    ['a step inside it', worker => worker.step('inner', () => clear(worker))],
    ['a finished step inside it', worker => worker.reach('inner', bytes({ cleared_at: 10, changes: [] }))],
  ])('record a list that is set after a clear by %s', async (_who, clears) => {
    const first = new Worker();
    first.set('rows', ['old']);
    const [a, b] = [begin(first, 'a'), begin(first, 'b')];
    a.within(() => first.set('rows', ['one']));
    await a.within(() => clears(first));
    a.within(() => first.set('rows', ['two']));
    const record = await a.end();
    await b.end();
    expect(read(record).changes).toEqual([{ key: 'rows', at: expect.any(Number), value: ['two'] }]);
    const next = new Worker();
    next.set('rows', ['old']);
    await next.reach('a', record);
    expect(next.get('rows')).toEqual(['two']);
  });

  it("don't record an edit of a list that another one set after the step's clear", async () => {
    const worker = new Worker();
    worker.set('rows', ['old']);
    const [a, b] = [begin(worker, 'a'), begin(worker, 'b')];
    a.within(() => { worker.set('rows', ['one']); clear(worker); });
    b.within(() => worker.set('rows', ['b']));
    a.within(() => worker.get('rows').push('a'));
    expect(read(await a.end()).changes).toEqual([]);
    expect(read(await b.end()).changes).toEqual([expect.objectContaining({ key: 'rows', value: ['b', 'a'] })]);
  });

  it('mark the copy that one of them set, when another that edited the list before ends later', async () => {
    const worker = new Worker();
    await worker.step('make', () => worker.set('rows', []));
    const [a, b] = [begin(worker, 'a'), begin(worker, 'b')];
    await a.within(() => worker.step('inner', () => worker.get('rows').push('a')));
    b.within(() => worker.set('rows', [...worker.get('rows'), 'b']));
    await b.end();
    await a.end();
    expect(worker.state.get('rows')).toEqual(['a', 'b']);
    expect(marked(worker)).toEqual(['rows']);
  });

  it('mark it when another that had set a text before ends later', async () => {
    const worker = new Worker();
    worker.set('rows', ['old']);
    const [a, b, c] = [begin(worker, 'a'), begin(worker, 'b'), begin(worker, 'c')];
    a.within(() => worker.set('rows', 'busy'));
    b.within(() => worker.set('rows', ['b']));
    c.within(() => worker.set('rows', [...worker.get('rows'), 'c']));
    expect(await c.end()).toBeUndefined();
    await b.end();
    await a.end();
    expect(marked(worker)).toEqual(['rows']);
  });

  /** After every change that these tests make. */
  const LATER = Date.now() * 1000 + 60_000_000;
  it.each<[string, Uint8Array | undefined]>([
    ['its value was too large to record', bytes({ cleared_at: null, changes: [{ key: 'rows', at: LATER, too_large: true }] })],
    ["that step's changes didn't fit at all", bytes({ all_too_large_at: LATER })],
  ])('leave a key lost when a finished step beside them lost it, as %s, also after a pause marks it', async (_why, lost) => {
    const make = bytes({ cleared_at: null, changes: [{ key: 'rows', at: 5, value: ['first'] }] });
    let worker = new Worker();
    await worker.reach('make', make);
    const [a, b] = [begin(worker, 'a'), begin(worker, 'b')];
    a.within(() => worker.get('rows').push('a'));
    const records = [make, await a.end(), lost, undefined];
    await worker.reach('large', lost);
    await b.end();
    expect(marked(worker)).toEqual(['rows']);
    expect(() => worker.get('rows')).toThrow(StateLoadError);
    for (let pauses = 0; pauses < 2; pauses += 1) {
      const through = JSON.parse(JSON.stringify(worker.recovery.through()));
      worker = new Worker({ state: JSON.parse(JSON.stringify(Object.fromEntries(worker.state))), through });
      expect(() => worker.get('rows')).toThrow(StateLoadError);
      for (const [index, name] of ['make', 'a', 'large', 'b'].entries()) {
        await worker.reach(name, records[index]);
        expect(() => worker.get('rows')).toThrow(StateLoadError);
      }
    }
  });

  it("don't mark a list that one of them recorded, when another that edited the one before ends later", async () => {
    const worker = new Worker();
    worker.set('rows', ['old']);
    const [a, b, c] = [begin(worker, 'a'), begin(worker, 'b'), begin(worker, 'c')];
    await a.within(() => worker.step('inner', () => worker.get('rows').push('a')));
    b.within(() => worker.set('rows', 'busy'));
    c.within(() => worker.set('rows', ['c']));
    await c.end();
    await b.end();
    await a.end();
    expect(marked(worker)).toEqual([]);
  });
});

describe('values that only JavaScript has', () => {
  /** What the workflow's own value becomes when the next worker skips a step that edited one like it. */
  const afterSkipping = async (make: () => any, edit: (value: any) => void) => {
    const first = new Worker();
    first.set('log', make());
    const record = await first.step('edit', () => edit(first.get('log')));
    const next = new Worker();
    const own = make();
    next.set('log', own);
    await next.reach('edit', record);
    return { own, value: next.get('log'), change: read(record).changes[0] };
  };

  it("keeps the workflow's own class instance, with its methods, private fields and dates", async () => {
    class Report {
      items: string[] = [];
      at = new Date(0);
      sent: string | undefined = undefined;
      #author = 'me';
      add(item: string) { this.items.push(item); }
      get author() { return this.#author; }
    }
    const { own, value } = await afterSkipping(() => new Report(), report => report.add('fetched'));
    expect(value).toBe(own);
    value.add('more');
    expect(value).toMatchObject({ items: ['fetched', 'more'], author: 'me' });
    expect(value.at).toBeInstanceOf(Date);
    expect(Object.keys(value)).toEqual(['items', 'at', 'sent']);
  });

  it.each([
    ['an accessor', () => Object.defineProperty({ items: [] as string[] }, 'total', { enumerable: true, get: () => 1, set: () => { throw new Error('called'); } })],
    ['a read-only key', () => Object.defineProperty({ items: [] as string[] }, 'total', { enumerable: true, value: 1 })],
    ['no room for changes', () => Object.freeze({ items: [] as string[], total: 1 })],
  ])('replaces an object with %s, never calls its code, and keeps the list in it', async (_name, make) => {
    const { own, value, change } = await afterSkipping(make, log => { log.items.push('fetched'); });
    expect(change.edited).toEqual([[['items'], ['items']]]);
    expect(value).toEqual({ items: ['fetched'], total: 1 });
    expect(value).not.toBe(own);
    expect(value.items).toBe(own.items);
  });

  it('replaces a list whose length is read-only', async () => {
    const make = () => Object.defineProperty([1], 'length', { writable: false });
    const { own, value } = await afterSkipping(make, log => { log[0] = 2; });
    expect(value).toEqual([2]);
    expect(own).toEqual([1]);
  });

  it('gives a date that a step changed in place the new time', async () => {
    const { value, change } = await afterSkipping(() => new Date(0), date => { date.setTime(1000); });
    expect(change).toEqual({ key: 'log', at: expect.any(Number), value: '1970-01-01T00:00:01.000Z' });
    expect(value).toEqual(new Date(1000));
  });

  it.each<[string, (job: any, set: (value: unknown) => void) => void]>([
    ['edits the object around it', job => { job.due = new Date(1000); }],
    ['sets a copy of that object', (job, set) => set({ ...job, due: new Date(1000) })],
    ['sets a new object', (_job, set) => set({ due: new Date(1000), list: [{ at: new Date(2000) }], text: 'none' })],
  ])('has a date where the held value has one, when a step %s', async (_name, change) => {
    const make = () => ({ due: new Date(0), list: [{ at: new Date(2000) }], text: 'none' });
    const first = new Worker();
    first.set('job', make());
    const record = await first.step('edit', () => change(first.get('job'), value => first.set('job', value)));
    const next = new Worker();
    next.set('job', make());
    await next.reach('edit', record);
    expect(next.get('job')).toEqual({ due: new Date(1000), list: [{ at: new Date(2000) }], text: 'none' });
  });

  it('leaves a text that a step put in the place of a date', async () => {
    const { value } = await afterSkipping(() => ({ due: new Date(0) as unknown }), job => { job.due = '1970-01-01'; });
    expect(value).toEqual({ due: '1970-01-01' });
  });

  it.each<[string, () => unknown, (value: any) => unknown]>([
    ['a Map', () => new Map([['a', 1]]), value => new Map(value)],
    ['an object with a Set in it', () => ({ seen: new Set([1]) }), value => ({ ...value, more: true })],
    ['an object with a function in it', () => ({ format: () => 'x' }), value => ({ ...value, more: true })],
  ])("keeps the workflow's own %s that it set again, and warns", async (_name, make, change) => {
    const first = new Worker();
    first.set('log', make());
    const record = await first.step('edit', () => first.set('log', change(first.get('log'))));
    const through = JSON.parse(JSON.stringify(first.recovery.through()));
    for (const saved of [undefined, { state: JSON.parse(JSON.stringify(Object.fromEntries(first.state))), through }]) {
      const next = new Worker(saved);
      const own = make();
      next.set('log', own);
      await next.reach('edit', record);
      expect(next.get('log')).toBe(own);
      expect(next.warnings).toEqual([expect.stringContaining('JSON can\'t hold')]);
      expect(next.warnings[0]).not.toContain('log');
    }
  });

  it("can't bring back such a value when the workflow didn't set it again", async () => {
    const first = new Worker();
    const record = await first.step('edit', () => first.set('log', new Map()));
    const next = new Worker();
    await next.reach('edit', record);
    expect(() => next.get('log')).toThrow(StateLoadError);
  });

  it.each<[string, () => any]>([
    ['a getter', () => Object.defineProperty({ n: 0 }, 'total', { enumerable: true, get: () => { throw new Error('no total'); } })],
    ['a nested getter', () => ({ n: 0, inside: [Object.defineProperty({}, 'total', { enumerable: true, get: () => { throw new Error('no total'); } })] })],
    ['a proxy', () => new Proxy({ n: 0 }, { ownKeys: () => { throw new Error('no keys'); } })],
  ])("goes on when %s in a value throws, and warns once", async (_name, make) => {
    const worker = new Worker();
    const value = make();
    worker.set('log', value);
    worker.set('ok', { n: 0 });
    for (const name of ['one', 'two']) {
      const record = await worker.step(name, () => { worker.get('log').n += 1; worker.get('ok').n += 1; });
      expect(read(record).changes.map((change: any) => change.key)).toEqual(['ok']);
    }
    expect(worker.get('log')).toBe(value);
    expect(worker.warnings).toEqual([expect.stringContaining('can\'t be compared')]);
    const next = new Worker();
    next.set('log', value);
    await next.reach('edit', bytes({ cleared_at: null, changes: [{ key: 'log', at: 5, value: { n: 2 }, edited: [[[], []]] }] }));
    expect(next.get('log')).toEqual({ n: 2 });
  });

  it('keeps a list inside an object that it has to replace', async () => {
    const { own, value } = await afterSkipping(
      () => ({ config: Object.freeze({ tags: [] as string[] }), n: 0 }), log => { log.config.tags.push('a'); log.n = 1; });
    expect(value).toBe(own);
    expect(value).toEqual({ config: { tags: ['a'] }, n: 1 });
  });

  it('gives an object a key that would otherwise change its prototype', async () => {
    const { own, value } = await afterSkipping(() => ({}), log => {
      Object.defineProperty(log, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true });
    });
    expect(value).toBe(own);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(value.polluted).toBeUndefined();
  });

  it.each<[string, unknown]>([
    ['a RegExp', /a/], ['an ArrayBuffer', new ArrayBuffer(2)], ['a typed array', new Uint8Array(2)], ['a Buffer', Buffer.from('a')],
    ['an invalid Date', new Date('no')], ['a Map', new Map([[1, 2]])],
  ])('records %s as too large, on its own or inside another value', async (_name, value) => {
    const worker = new Worker();
    const record = await worker.step('set', () => { worker.set('own', value); worker.set('inside', { list: [value] }); });
    expect(read(record).changes).toEqual(['own', 'inside'].map(key => ({ key, at: expect.any(Number), too_large: true })));
    expect(worker.warnings).toHaveLength(1);
  });

  it('records a date as its text, and undefined in a list as null, as a pause does', async () => {
    const worker = new Worker();
    const record = await worker.step('set', () => worker.set('own', { at: new Date(0), list: [undefined] }));
    expect(read(record).changes[0].value).toEqual({ at: '1970-01-01T00:00:00.000Z', list: [null] });
  });
});

describe('what one step around another finds', () => {
  it('records an edit of a finished inner step as an edit of its own', async () => {
    const make = () => ({ items: [] as string[] });
    const first = new Worker();
    first.set('log', make());
    const inner = await first.step('inner', () => { first.get('log').items.push('inner'); });

    const second = new Worker();
    second.set('log', make());
    const step = second.recovery.start('outer');
    let reached: Promise<void> | undefined;
    await step.execute(async () => {
      reached = second.reach('inner', inner);
      await reached;
      second.get('log').items.push('outer');
    });
    step.end();
    expect(read(step.changes).changes[0]).toMatchObject({ value: { items: ['inner', 'outer'] }, edited: [[[], []], [['items'], ['items']]] });
  });

  it("doesn't take its own change for one of a finished inner step with the same time", async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const worker = new Worker();
    const inner = bytes({ cleared_at: null, changes: [{ key: 'list', at: 1_000_000, value: ['inner'], edited: [[[], []]] }] });
    let reached: Promise<void> | undefined;
    await worker.step('outer', () => {
      worker.set('list', []);
      reached = worker.reach('inner', inner);
    });
    await reached;
    expect(worker.get('list')).toEqual(['inner']);
  });

  it('compares steps with the same time by the outermost steps that differ', async () => {
    const record = (value: string) => bytes({ cleared_at: null, changes: [{ key: 'k', at: 10, value }] });
    // `b` inside `a-outer` is not greater than `a` inside `b-outer`.
    for (const order of [['a-outer', 'b-outer'], ['b-outer', 'a-outer']]) {
      const worker = new Worker();
      const steps = order.map(name => [name, worker.recovery.start(name)] as const);
      const running = steps.map(([name, step]) => step.execute(async () => {
        await worker.reach(name === 'a-outer' ? 'b' : 'a', record(name));
        await new Promise(resolve => { setTimeout(resolve, 5); });
      }));
      await Promise.all(running);
      expect(worker.get('k')).toBe('b-outer');
    }
  });
});

/**
 * What code that holds a list or object of the state has after a finished step
 * is skipped. The `edits` and `runs` of `fixtures/step_state_v1.json`, which
 * the Python SDK passes too, and what only JavaScript has.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StateLoadError } from '../errors.js';
import { HeldObjects } from '../held-objects.js';
import { StepStateRecovery } from '../step-state.js';
import type { StepStateRun } from '../step-state.js';

type Path = Array<string | number>;
interface Edit { name: string; before: unknown; after: unknown; edited: Array<[Path, Path | null]> }
interface Act {
  do: string; step?: string; inside?: string; key: string; value?: unknown; held?: string; path?: Path; as: string;
  in: string; at: string | number; not_recorded?: true; changes?: any[]; last?: Record<string, string>;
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
    this.recovery.set(key, value, this.recovery.moment());
  }

  /** A step is called. */
  call(name: string): StepStateRun {
    const step = this.recovery.start();
    step.identify(name, name);
    return step;
  }

  /** Run one whole step. Returns its record. */
  async step(name: string, body: () => void | Promise<void>): Promise<Uint8Array | undefined> {
    const step = this.call(name);
    await step.execute(body);
    const { changes } = step;
    step.end();
    return changes;
  }

  /** Skip a step that finished before, whose outcome has the place `endedAt` in the journal. */
  async reach(record: Uint8Array | undefined, endedAt = 1, step = this.call('edit')): Promise<void> {
    await step.apply(record, BigInt(endedAt));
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
    expect(change).toMatchObject({ key: 'rows', value: expected, edited: expect.any(Array) });
    const sorted = (all: unknown[]) => all.map(each => JSON.stringify(each)).sort();
    expect(sorted(change.edited)).toEqual(sorted(edited));

    const next = new Worker();
    const own = start(before);
    const old = objectsIn(own);
    const byPath = new Map(wasIn(after).map(path => [JSON.stringify(path), at(own, path)]));
    next.set('rows', own);
    await next.reach(record);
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
    /** The place of each outcome in the journal. */
    const ended = new Map([...records.keys()].map((name, index) => [name, index + 1]));
    const steps = new Map<string, { step: StepStateRun; endTry?: () => Promise<void> }>();
    const waits = new Map<string | undefined, () => void>();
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
    const moveOn = (next: Worker) => {
      worker = next;
      for (const each of [held, steps, waits]) each.clear();
    };
    const acts: Record<string, (act: Act) => unknown> = {
      call: ({ step, inside }) => { steps.set(step!, { step: within(inside, () => worker.call(step!)) }); },
      start: ({ step, inside }) => {
        const called = steps.get(step!);
        tryStep(step!, called && !called.endTry ? called.step : within(inside, () => worker.call(step!)));
      },
      try_again: async ({ step }) => {
        const each = steps.get(step!)!;
        await each.endTry!();
        tryStep(step!, each.step);
      },
      finish: async ({ step, changes, not_recorded: notRecorded }) => {
        const each = steps.get(step!)!;
        await each.endTry!();
        const record = each.step.changes;
        records.set(step!, record);
        ended.set(step!, ended.size + 1);
        each.step.end();
        expect(read(record)?.not_recorded).toBe(notRecorded);
        if (!changes) return;
        expect((read(record)?.changes ?? []).map(({ at: _at, before: _before, ...change }: any) => change)).toEqual(changes);
      },
      reach: async ({ step, inside }) => {
        const called = steps.get(step!);
        const call = called && !called.endTry ? called.step : within(inside, () => worker.call(step!));
        await worker.reach(records.get(step!), ended.get(step!), call);
      },
      wait: ({ step }) => { waits.set(step, within(step, () => worker.recovery.startWait())); },
      waited: ({ step }) => { waits.get(step)!(); },
      set: ({ step, key, value, held: name }) => within(step, () => worker.set(key, name ? held.get(name) : withHeld(value))),
      delete: ({ step, key }) => within(step, () => worker.recovery.delete(key, worker.recovery.moment())),
      clear: ({ step }) => within(step, () => worker.recovery.clear(worker.recovery.moment())),
      expect: ({ key, value }) => { expect(worker.get(key)).toEqual(value); },
      get: ({ step, key, path, as }) => { held.set(as, within(step, () => at(worker.get(key), path ?? []))); },
      put: ({ in: name, at: key, value }) => { held.get(name)[key] = structuredClone(value); },
      append: ({ in: name, value }) => { held.get(name).push(structuredClone(value)); },
      insert: ({ in: name, at: key, value }) => { held.get(name).splice(key, 0, structuredClone(value)); },
      remove: ({ in: name, at: key }) => { held.get(name).splice(key, 1); },
      pause: ({ last }) => {
        const through = JSON.parse(JSON.stringify(worker.recovery.through()));
        const recordedAt = (key: string, step: string) => {
          const record = read(records.get(step));
          return record.all_too_large_at ?? record.changes.find((each: any) => each.key === key)?.at ?? record.cleared_at;
        };
        expect(through.last).toEqual(last && Object.fromEntries(Object.entries(last).map(([key, step]) => [key, recordedAt(key, step)])));
        moveOn(new Worker({ state: JSON.parse(JSON.stringify(Object.fromEntries(worker.state))), through }));
      },
      lose_worker: () => moveOn(new Worker()),
    };
    for (const act of run.acts) await acts[act.do]!(act);
    for (const [key, value] of Object.entries(run.values)) expect(worker.get(key)).toEqual(value);
    for (const key of run.absent) expect(worker.state.has(key) || worker.get(key) !== undefined, key).toBe(false);
    for (const key of run.unreadable) expect(() => worker.get(key)).toThrow(StateLoadError);
    if (run.through) expect(worker.recovery.through()).toEqual(run.through);
  });
});

describe('a list that a step sets after a clear', () => {
  const clear = (worker: Worker) => worker.recovery.clear(worker.recovery.moment());

  it.each<[string, (worker: Worker) => unknown]>([
    ['the step itself', worker => clear(worker)],
    ['a step inside it', worker => worker.step('inner', () => clear(worker))],
    ['a finished step inside it', worker => worker.reach(bytes({ cleared_at: 10, changes: [] }))],
  ])('is no edit of the one from before it: %s', async (_who, clears) => {
    const first = new Worker();
    first.set('rows', ['old']);
    const record = await first.step('a', async () => {
      first.set('rows', ['one']);
      await clears(first);
      first.set('rows', ['two']);
    });
    expect(read(record).changes).toEqual([{ key: 'rows', at: expect.any(Number), value: ['two'] }]);
    const next = new Worker();
    next.set('rows', ['old']);
    await next.reach(record);
    expect(next.get('rows')).toEqual(['two']);
  });
});

describe('a step that only recorded that it changed something', () => {
  const marker = (at: number) => bytes({ not_recorded: true, at });
  const shape = () => ({ rows: [{ id: 1, due: new Date(0) }], more: { tags: ['a'] } });

  it('gives back what the lists, objects and dates had before, in the ones that the workflow holds', async () => {
    const first = new Worker();
    first.set('doc', shape());
    const record = await first.step('edit', () => {
      const doc = first.get('doc');
      doc.rows[0].due.setTime(1000);
      doc.rows.push({ id: 2 });
      doc.more.tags.length = 0;
      delete doc.more;
    });
    const next = new Worker();
    const own = shape();
    const [rows, [row], { more }, { more: { tags } }] = [own.rows, own.rows, own, own];
    next.set('doc', own);
    await next.reach(record, 1);
    expect(next.get('doc')).toEqual({ rows: [{ id: 1, due: new Date(1000) }, { id: 2 }] });
    await next.reach(marker(read(record).changes[0].at + 1), 2, next.call('beside'));
    const doc = next.get('doc');
    expect(doc).toEqual(shape());
    expect([doc === own, doc.rows === rows, doc.rows[0] === row, doc.more === more, doc.more.tags === tags]).toEqual(Array(5).fill(true));
  });

  it('gives a list that the workflow took from the recorded value what the one before had', async () => {
    const worker = new Worker();
    worker.set('doc', { notes: ['first'], rows: [{ id: 1 }] });
    await worker.reach(bytes({ cleared_at: null, changes: [{ key: 'doc', at: 10, value: { notes: ['step'], rows: [] } }] }));
    const { notes } = worker.get('doc');
    await worker.reach(marker(11), 2, worker.call('beside'));
    notes.push('workflow');
    expect(worker.get('doc')).toEqual({ notes: ['first', 'workflow'], rows: [{ id: 1 }] });
  });

  it('leaves the lists, objects and dates alone that the workflow changed after they were replaced', async () => {
    const worker = new Worker();
    const own = { notes: ['first'], row: { id: 1, tags: ['a'] }, due: new Date(0), list: [1] };
    const { notes, row, due, list } = own;
    worker.set('doc', own);
    worker.set('log', list);
    const changes = (at: number) => [
      { key: 'doc', at, value: { notes: ['step'], row: { id: 2, tags: [] }, due: new Date(5).toJSON(), list: [] } },
      { key: 'log', at, value: ['step'] },
    ];
    await worker.reach(bytes({ cleared_at: null, changes: changes(10) }));
    notes.push('workflow');
    list.push(2);
    await worker.reach(bytes({ cleared_at: null, changes: changes(11) }), 2, worker.call('later'));
    row.id = 3;
    due.setTime(7);
    await worker.reach(marker(12), 3, worker.call('beside'));
    expect(worker.get('doc')).toEqual({ notes: ['first', 'workflow'], row: { id: 3, tags: ['a'] }, due: new Date(7), list: [1, 2] });
    expect([worker.get('doc').notes === notes, worker.get('log') === list, list]).toEqual([true, true, [1, 2]]);
  });

  it('goes on with the list that the workflow got last, with what it did to the one before', async () => {
    const worker = new Worker();
    const first = { notes: ['first'], more: [0] };
    const { more } = first;
    worker.set('doc', first);
    await worker.reach(bytes({ cleared_at: null, changes: [{ key: 'doc', at: 10, value: { notes: ['step'], more: [] } }] }));
    first.notes.push('before');
    more.push(1);
    const doc = worker.get('doc');
    await worker.reach(marker(11), 2, worker.call('beside'));
    doc.notes.push('after');
    doc.more.push(2);
    expect(worker.get('doc')).toBe(doc);
    expect(doc).toEqual({ notes: ['first', 'before', 'after'], more: [0, 1, 2] });
  });

  it('gives a date that the workflow took from the recorded value the time before', async () => {
    const worker = new Worker();
    worker.set('doc', { due: new Date(0) });
    worker.set('at', new Date(0));
    await worker.reach(bytes({ cleared_at: null, changes: ['doc', 'at'].map(key => (
      { key, at: 10, value: key === 'at' ? new Date(5).toJSON() : { due: new Date(5).toJSON() } })) }));
    const [{ due }, whole] = [worker.get('doc'), worker.get('at')];
    await worker.reach(marker(11), 2, worker.call('beside'));
    expect([due, whole]).toEqual([new Date(0), new Date(0)]);
    expect([worker.get('doc').due === due, worker.get('at') === whole]).toEqual([true, true]);
  });

  it("gives back a key that was deleted or lost, and one that wasn't there", async () => {
    const worker = new Worker({ state: { kept: 1 }, through: { at: 5, lost: ['gone'] } });
    await worker.reach(bytes({ cleared_at: null, changes: [
      { key: 'kept', at: 10, deleted: true }, { key: 'gone', at: 11, value: 'set' }, { key: 'new', at: 12, value: 'set' },
    ] }));
    expect([worker.state.has('kept'), worker.get('gone'), worker.get('new')]).toEqual([false, 'set', 'set']);
    await worker.reach(marker(13), 2, worker.call('beside'));
    expect(Object.fromEntries(worker.state)).toEqual({ kept: 1 });
    expect(() => worker.get('gone')).toThrow(StateLoadError);
    expect(worker.recovery.through()).toEqual({ at: expect.any(Number), lost: ['gone'] });
  });

  it('warns once, with its name and no key or value', async () => {
    const worker = new Worker();
    worker.set('secret-key', ['secret value']);
    await worker.reach(marker(10), 1, worker.call('vote'));
    await worker.reach(marker(11), 2, worker.call('vote again'));
    expect(worker.warnings).toEqual([expect.stringContaining('"vote"')]);
    expect(worker.warnings[0]).not.toContain('secret');
  });

  it('does nothing when the last pause saved what it changed', async () => {
    const worker = new Worker({ state: { k: 'saved' }, through: { at: 20 } });
    await worker.reach(bytes({ cleared_at: null, changes: [{ key: 'k', at: 30, value: 'later' }] }), 2);
    await worker.reach(marker(10), 1, worker.call('beside'));
    expect(worker.get('k')).toBe('later');
    expect(worker.warnings).toEqual([]);
  });
});

describe('a step that leaves changes without a record', () => {
  const isMarker = { not_recorded: true, at: expect.any(Number) };

  it('goes on from a failed try, and records what both did', async () => {
    const worker = new Worker();
    const failed = worker.call('write');
    await failed.execute(() => worker.set('a', 1));
    failed.keepForRetry();
    failed.end();
    expect(read(await worker.step('write', () => worker.set('b', 2))).changes).toMatchObject([{ key: 'a', value: 1 }, { key: 'b', value: 2 }]);
    expect(read(await worker.step('next', () => worker.set('c', 3))).changes).toHaveLength(1);
  });

  it('records nothing when other code changed the key between its tries', async () => {
    const worker = new Worker();
    const failed = worker.call('write');
    await failed.execute(() => worker.set('a', 1));
    failed.keepForRetry();
    failed.end();
    worker.set('a', 'workflow');
    expect(read(await worker.step('write', () => worker.set('b', 2)))).toEqual(isMarker);
  });

  it('stops the records of later steps when its outcome was never sent', async () => {
    const worker = new Worker();
    const cancelled = worker.call('cancelled');
    await cancelled.execute(() => worker.set('a', 1));
    cancelled.end();
    expect(read(await worker.step('next', () => worker.set('b', 2)))).toEqual(isMarker);
    // `a` has no record, and a pause says which step's record was the last one of a key.
    expect(Object.keys(worker.recovery.through().last ?? {})).toEqual([]);
  });

  it('stops them when work that it left running changes the state', async () => {
    const worker = new Worker();
    let change = () => {};
    const isTime = new Promise<void>(resolve => { change = resolve; });
    let work: Promise<void> | undefined;
    const record = await worker.step('starts work', () => { work = isTime.then(() => worker.set('a', 1)); });
    expect(record).toBeUndefined();
    change();
    await work;
    expect(read(await worker.step('next', () => worker.set('b', 2)))).toEqual(isMarker);
  });

  it("isn't one that runs no code of the user's, whatever the workflow edits meanwhile", async () => {
    const worker = new Worker();
    worker.set('log', []);
    const call = worker.recovery.start({ runsCode: false });
    call.identify('model', 'model');
    await call.execute(async () => { worker.get('log').push('meanwhile'); });
    expect(call.changes).toBeUndefined();
    call.end();
    expect(read(await worker.step('next', () => worker.set('b', 2))).changes).toHaveLength(1);
  });
});

describe('a finished step that the runtime gives no place in the journal', () => {
  const record = bytes({ cleared_at: null, changes: [{ key: 'k', at: 10, value: 'recorded' }] });
  it('leaves a key alone that the workflow set after any other result', async () => {
    const worker = new Worker();
    await worker.reach(undefined, 1, worker.call('other'));
    worker.set('k', 'workflow');
    await worker.reach(record, 0);
    expect(worker.get('k')).toBe('workflow');
  });

  it('still changes a key that the workflow set before the first result', async () => {
    const worker = new Worker();
    worker.set('k', 'workflow');
    await worker.reach(record, 0);
    expect(worker.get('k')).toBe('recorded');
  });

  it('still changes a key that only finished steps changed', async () => {
    const worker = new Worker();
    await worker.reach(bytes({ cleared_at: null, changes: [{ key: 'k', at: 5, value: 'first' }] }), 0, worker.call('first'));
    await worker.reach(record, 0);
    expect(worker.get('k')).toBe('recorded');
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
    await next.reach(record);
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
    await next.reach(record);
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
      await next.reach(record);
      expect(next.get('log')).toBe(own);
      expect(next.warnings).toEqual([expect.stringContaining('JSON can\'t hold')]);
      expect(next.warnings[0]).not.toContain('log');
    }
  });

  it("can't bring back such a value when the workflow didn't set it again", async () => {
    const first = new Worker();
    const record = await first.step('edit', () => first.set('log', new Map()));
    const next = new Worker();
    await next.reach(record);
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
    await next.reach(bytes({ cleared_at: null, changes: [{ key: 'log', at: 5, value: { n: 2 }, edited: [[[], []]] }] }));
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
    const record = await second.step('outer', async () => {
      await second.reach(inner);
      second.get('log').items.push('outer');
    });
    expect(read(record).changes[0]).toMatchObject({ value: { items: ['inner', 'outer'] }, edited: [[[], []], [['items'], ['items']]] });
  });

  it("doesn't take its own change for one of a finished inner step with the same time", async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const worker = new Worker();
    const inner = bytes({ cleared_at: null, changes: [{ key: 'list', at: 1_000_000, value: ['inner'], edited: [[[], []]] }] });
    await worker.step('outer', async () => {
      worker.set('list', []);
      await worker.reach(inner);
    });
    expect(worker.get('list')).toEqual(['inner']);
  });
});

describe('the digest of what a step kept', () => {
  const digest = (value: object, path: Array<string | number> = [0]) => new HeldObjects(value).digestOf([[[], []], [path, path]]);

  it('is the same for the same keys and plain values, in any order', () => {
    expect(digest([{ id: 1, at: new Date(0), none: undefined }])).toBe(digest([{ at: new Date(0).toJSON(), id: 1 }]));
    expect(digest([{ id: 1 }])).toMatch(/^[0-9a-f]{16}$/);
  });

  it('is another one for other values, and for a list in place of an object', () => {
    const all = [[{ id: 1 }], [{ id: 2 }], [{ id: '1' }], [{ id: null }], [{}], [[]], [{ id: [] }], [{ id: {} }], []].map(value => digest(value));
    expect(new Set(all).size).toBe(all.length);
  });

  it('leaves out what is inside a list or object in it, and the value itself', () => {
    expect(digest([{ id: [1] }, 'a'])).toBe(digest([{ id: [2] }]));
    expect(new HeldObjects([1]).digestOf([[[], []], [[0], null], null])).toBeUndefined();
  });
});

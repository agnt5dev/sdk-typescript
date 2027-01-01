/**
 * Lists and objects that code holds while the state they are in changes.
 *
 * A step that edits a list in place edits it for everyone who holds it. When
 * another worker skips that step, the list its code holds has to get the same
 * edits, or what the code does to it next is lost. A record says which lists
 * and objects a step kept, by where they were and are. Nothing here pairs them
 * by position or likeness: an edit on the wrong item is worse than a lost one.
 */
import { createHash } from 'node:crypto';

/** Object keys and list indexes, from the value down. `[]` is the value itself. */
type Path = Array<string | number>;
/** Where a list or object is now, and where it was before the step. Null for a new one where another one was. */
type Kept = [now: Path, before: Path | null];
/**
 * What a step kept. One that isn't listed stayed where it was, unless it is
 * inside a new one. When a plain null ends the list, all that aren't listed are new.
 */
export type Edited = Array<Kept | null>;
/** For a step that kept the value itself, when all the others don't fit in its record. */
export const KEPT_AS_A_WHOLE: Edited = [[[], []], null];

/** Whether the step kept the value itself, and only edited it in place. */
export const isEditInPlace = (edited: Edited | undefined): boolean => edited?.some(each => each?.[0].length === 0) ?? false;

/** What was there stays the one in the state only as far as the value itself goes. */
export const onlyItself = (edited: Edited): Edited => [...edited.filter(each => each?.[0].length === 0), null];

/** A list, or an object that JSON writes as its keys. That includes a class's. */
type Container = unknown[] | Record<string, unknown>;

export function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

export function isContainer(value: unknown): value is Container {
  if (!isObject(value)) return false;
  if (Array.isArray(value)) return true;
  // The first check is only the faster one, for most objects.
  return (Object.getPrototypeOf(value) === Object.prototype || Object.prototype.toString.call(value) === '[object Object]')
    && typeof (value as { toJSON?: unknown }).toJSON !== 'function';
}

/** Whether both are lists, or both are objects. */
export function sameKind(left: unknown, right: unknown): boolean {
  return isContainer(left) && isContainer(right) && Array.isArray(left) === Array.isArray(right);
}

/** A value as a pause's JSON holds it, or undefined when JSON can't hold it. */
export function toJson(
  value: unknown, replacer?: (this: Record<string, unknown>, key: string, value: unknown) => unknown,
): string | undefined {
  try {
    return JSON.stringify(value, replacer);
  } catch {
    return undefined;
  }
}

/** A value that came from JSON, copied. */
export function copyOf<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Whether a list's JSON would be the same with either in it. */
const sameJson = (left: unknown, right: unknown) => toJson([left]) === toJson([right]);
const samePath = (left: Path, right: Path) => left.length === right.length && left.every((key, index) => key === right[index]);
const has = (container: Container, key: string | number) => Object.prototype.hasOwnProperty.call(container, key);
const itemOf = (container: Container, key: string | number) => (container as Record<string | number, unknown>)[key];
const keysOf = (container: Container): Path => Array.isArray(container) ? [...container.keys()] : Object.keys(container);

function itemAt(value: unknown, path: Path): unknown {
  let item = value;
  for (const key of path) {
    if (!isContainer(item) || !has(item, key)) return undefined;
    item = itemOf(item, key);
  }
  return item;
}

const isDate = (value: object) => Object.prototype.toString.call(value) === '[object Date]';

/** Whether it is what a date's JSON says. */
function isDateText(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toJSON() === value;
}

/** Whether giving it other contents only does that. An accessor would run code, and a frozen object refuses. */
function canBeEdited(container: Container): boolean {
  // A list's length isn't among its keys.
  return Object.isExtensible(container)
    && (!Array.isArray(container) || Object.getOwnPropertyDescriptor(container, 'length')!.writable === true)
    && Object.keys(container).every(key => Object.getOwnPropertyDescriptor(container, key)?.writable);
}

/** What a list or object holds, as it is compared. A date can change in place too, so it counts by its JSON. */
const compared = (item: unknown) => isObject(item) && !isContainer(item) ? toJson(item) : item;

/** A list's items, or an object's keys, each with what is under it. `onOther` is told about dates and the like. */
function contentsOf(container: Container, onOther?: (item: object, index: number, contents: unknown[]) => void): unknown[] {
  const contents: unknown[] = [];
  const note = (item: unknown) => {
    if (isObject(item) && !isContainer(item)) onOther?.(item, contents.length, contents);
    contents.push(compared(item));
  };
  if (Array.isArray(container)) for (const item of container) note(item);
  else {
    for (const key of Object.keys(container)) {
      contents.push(key);
      note(itemOf(container, key));
    }
  }
  return contents;
}

/** Undoes what finished steps' records do to a value, and what they replace it with. */
export interface Undo {
  /** Around each of the records. */
  beforeRecord(): void;
  afterRecord(): void;
  /**
   * Give the lists and objects in the value what they held, and return the value.
   *
   * `taken` is the value there now, when code got it since, and can hold the
   * lists and objects of. Then that one gets what the value held, and so does
   * each one in it that is where another one was. The code goes on with these.
   */
  putBack(taken?: object): object;
}

/** The lists and objects in a value, and what each of them held when this was made. */
export class HeldObjects {
  /** A list's items, or an object's keys, each with what is under it. A large state has many of them, so they are kept flat. */
  private readonly held = new Map<object, unknown[]>();
  private places?: Map<object, Place>;
  /** What the objects held by key, for the ones that were asked for. */
  private readonly byKey = new Map<object, Map<unknown, unknown>>();
  /** The JSON of a value that isn't a list or an object of keys, such as a date. */
  private json?: string;
  /** Code in the value, such as a getter, threw while it was compared. It then counts as unchanged. */
  private isBroken = false;
  /** The dates and the like, which `held` has as JSON, by where it has them. */
  private readonly others = new Map<unknown[], Array<{ index: number; item: object }>>();

  /** `onBroken` is told once when the value can't be compared. */
  constructor(readonly value: object, private readonly onBroken: () => void = () => {}) {
    this.unlessBroken(() => this.look(value), undefined);
  }

  private unlessBroken<T>(compare: () => T, otherwise: T): T {
    if (this.isBroken) return otherwise;
    try {
      return compare();
    } catch {
      this.isBroken = true;
      this.onBroken();
      return otherwise;
    }
  }

  private look(value: object): void {
    if (!isContainer(value)) this.json = toJson(value);
    const found: Container[] = isContainer(value) ? [value] : [];
    for (const container of found) {
      if (this.held.has(container)) continue;
      const contents = contentsOf(container, (item, index, all) => {
        const others = this.others.get(all) ?? [];
        others.push({ index, item });
        this.others.set(all, others);
      });
      this.held.set(container, contents);
      for (const item of contents) if (isContainer(item)) found.push(item);
    }
  }

  /**
   * Call before a finished step's record changes the value, or replaces it. What
   * this returns can make that undone, except in the lists, objects and dates
   * that other code changed meanwhile.
   */
  startUndo(): Undo {
    /** What others than code made of the ones that changed. */
    const made = new Map<object, unknown[]>();
    const byCode = new Set<object>();
    const noteCode = () => {
      for (const [container, contents] of this.held) {
        if (!byCode.has(container) && !holds(container as Container, made.get(container) ?? contents)) byCode.add(container);
      }
    };
    return {
      beforeRecord: () => this.unlessBroken(noteCode, undefined),
      afterRecord: () => this.unlessBroken(() => {
        for (const [container, contents] of this.held) {
          if (holds(container as Container, contents)) made.delete(container);
          else made.set(container, contentsOf(container as Container));
        }
      }, undefined),
      putBack: taken => this.unlessBroken(() => {
        noteCode();
        return this.putBack(byCode, taken);
      }, this.value),
    };
  }

  /** `byCode` keep what they have, and `taken` is as in `Undo`. */
  private putBack(byCode: Set<object>, taken?: object): object {
    const fills: Array<() => void> = [];
    const itemsIn = (container: Container) => {
      const contents = byCode.has(container) ? undefined : this.held.get(container);
      return contents ? this.itemsOf(container, contents) : new Map(keysOf(container).map(key => [key, itemOf(container, key)]));
    };
    /** What to have for `was`, when code can hold `now`, which is in its place. */
    const choose = (was: unknown, now: unknown): unknown => {
      if (now === was || !isObject(was) || !isObject(now) || this.held.has(now)) return was;
      if (isDate(was) && isDate(now)) {
        (now as Date).setTime(Number(was));
        return now;
      }
      if (!sameKind(now, was) || !canBeEdited(now as Container)) return was;
      put(now as Container, itemsIn(was as Container), now as Container);
      return now;
    };
    const put = (target: Container, items: Map<string | number, unknown>, taken?: Container) => {
      if (!canBeEdited(target)) return;
      if (taken) for (const [key, was] of items) if (has(taken, key)) items.set(key, choose(was, itemOf(taken, key)));
      fills.push(() => fill(target, items));
    };
    const value = choose(this.value, taken) as object;
    for (const container of this.held.keys()) {
      if (!byCode.has(container)) put(container as Container, itemsIn(container as Container), container === taken ? container as Container : undefined);
    }
    for (const each of fills) each();
    return value;
  }

  private itemsOf(container: Container, contents: unknown[]): Map<string | number, unknown> {
    const own = new Map(this.others.get(contents)?.map(({ index, item }) => [index, item]));
    const at = (index: number) => own.get(index) ?? contents[index];
    return new Map<string | number, unknown>(Array.isArray(container)
      ? contents.map((_, index) => [index, at(index)])
      : contents.flatMap((key, index) => index % 2 === 0 ? [[key as string, at(index + 1)]] : []));
  }

  /** Whether anything in the value was edited since. */
  hasChanged(): boolean {
    return this.unlessBroken(() => {
      if (!isContainer(this.value)) return toJson(this.value) !== this.json;
      for (const [container, contents] of this.held) if (!holds(container as Container, contents)) return true;
      return false;
    }, false);
  }

  /**
   * What the step kept in `now`, the value after it, which JSON can hold. That
   * is this value when the step edited it in place, or another one that the step
   * gave the key, such as a copy with the same lists in it.
   *
   * One is listed when its place or anything in it changed, and when it is
   * inside a new one. One that is in several places is listed at each, and the
   * value itself always.
   */
  keptIn(now: object): Edited {
    return this.unlessBroken(() => this.findKept(now), []);
  }

  private findKept(now: object): Edited {
    const places = this.places ??= this.findPlaces();
    const found: Array<Kept | undefined> = [];
    /** Where the visit is. */
    const path: Path = [];
    /** Returns whether it is listed, or anything in it. */
    const visit = (item: Container, around: Container | undefined, state: 'stayed' | 'moved' | 'new'): boolean => {
      const isRoot = path.length === 0;
      const before = places.get(item);
      const isInPlace = isRoot ? item === this.value
        : before !== undefined && state === 'stayed' && before.around === around && before.key === path[path.length - 1];
      const isKept = before !== undefined && canBeEdited(item);
      const index = found.push(undefined) - 1;
      let isListed = isKept && (isRoot || !isInPlace || !holds(item, this.held.get(item)!));
      const inside = !isKept ? 'new' : isInPlace ? 'stayed' : 'moved';
      for (const key of keysOf(item)) {
        const each = itemOf(item, key);
        if (!isContainer(each)) continue;
        path.push(key);
        if (visit(each, item, inside)) isListed ||= isKept;
        path.pop();
      }
      if (isListed) found[index] = [[...path], pathOf(before!)];
      else if (!isKept && !isRoot && state !== 'new' && !isInPlace && this.hadOneAt(path)) found[index] = [[...path], null];
      else if (found.length === index + 1) found.pop();
      return found.length > index;
    };
    if (isContainer(now)) visit(now, undefined, 'stayed');
    return found.filter((each): each is Kept => each !== undefined);
  }

  /** Where each one was, in the order of the value, and the first place for one that was in several. */
  private findPlaces(): Map<object, Place> {
    const places = new Map<object, Place>();
    const visit = (item: unknown, place: Place) => {
      const contents = this.held.get(item as object);
      if (!contents || places.has(item as object)) return;
      places.set(item as object, place);
      const isList = Array.isArray(item);
      for (let index = 0; index < contents.length; index += isList ? 1 : 2) {
        const each = isList ? contents[index] : contents[index + 1];
        if (isObject(each)) visit(each, { around: item as Container, inside: place, key: isList ? index : contents[index] as string });
      }
    };
    visit(this.value, {});
    return places;
  }

  private hadOneAt(path: Path): boolean {
    return this.heldAt(path) !== undefined;
  }

  /** The list or object that was at `path`. */
  private heldAt(path: Path): Container | undefined {
    let item: unknown = this.value;
    for (const key of path) {
      const contents = this.held.get(item as object);
      if (!contents) return undefined;
      if (Array.isArray(item)) item = contents[key as number];
      else {
        const byKey = this.byKey.get(item as object) ?? new Map(pairsOf(contents));
        this.byKey.set(item as object, byKey);
        item = byKey.get(key);
      }
    }
    return this.held.has(item as object) ? item as Container : undefined;
  }

  /** What one held of its own, as JSON. Of a list or object in it, that is only which of the two it is. */
  private ownContent(container: Container | undefined): string | undefined {
    const contents = container && this.held.get(container);
    if (!contents) return undefined;
    const dates = new Set(this.others.get(contents)?.map(({ index }) => index));
    const plain = contents.map((item, index) => {
      if (isContainer(item)) return Array.isArray(item) ? [] : {};
      return dates.has(index) && item !== undefined ? JSON.parse(item as string) as unknown : item;
    });
    if (Array.isArray(container)) return toJson(plain);
    // JSON leaves out a key that holds `undefined`, and the order of the keys doesn't matter.
    const left = pairsOf(plain).filter(([, item]) => item !== undefined);
    return `{${toJson(left.sort(([one], [other]) => ((one as string) < (other as string) ? -1 : 1)))}}`;
  }

  /**
   * A digest of what the lists and objects that a step kept held before it,
   * without the value itself. Undefined when it kept no others.
   */
  digestOf(edited: Edited): string | undefined {
    const places = edited.flatMap(each => (each?.[1]?.length ? [each[1]] : []));
    if (places.length === 0) return undefined;
    return this.unlessBroken(() => createHash('sha256')
      .update(JSON.stringify(places.map(path => this.ownContent(this.heldAt(path)) ?? null))).digest('hex').slice(0, 16), undefined);
  }

  /**
   * Whether this is what the step saw that left `saved` and recorded `edited`
   * and `before`. What the step didn't list, it didn't change, so that must
   * hold the same as in `saved`.
   */
  isBefore(saved: unknown, edited: Edited, before: string | undefined): boolean {
    if (this.digestOf(edited) !== before) return false;
    const kept = new Map(edited.flatMap(each => (each ? [[JSON.stringify(each[0]), each[1] !== null] as const] : [])));
    const after = new HeldObjects(saved as object);
    // What is in a new one is new too, unless it is listed.
    const visit = (item: unknown, path: Path, isInNew: boolean): boolean => {
      if (!isContainer(item)) return true;
      const isKept = kept.get(JSON.stringify(path)) ?? (isInNew ? false : undefined);
      const held = isKept === undefined ? this.heldAt(path) : undefined;
      if (held && this.ownContent(held) !== after.ownContent(item)) return false;
      return keysOf(item).every(key => visit(itemOf(item, key), [...path, key], isKept === false));
    };
    return edited[edited.length - 1] === null || !kept.get('[]') || this.unlessBroken(() => visit(saved, [], false), false);
  }
}

/** Where a list or object was: under a key of the one around it, or nowhere for the value itself. */
interface Place { around?: Container; inside?: Place; key?: string | number }

function pathOf(place: Place): Path {
  const path: Path = [];
  for (let each = place; each.inside; each = each.inside) path.unshift(each.key!);
  return path;
}

/** An object's keys with what was under them, from its flat contents. */
const pairsOf = (contents: unknown[]): Array<[unknown, unknown]> =>
  contents.flatMap((key, index) => (index % 2 === 0 ? [[key, contents[index + 1]] as [unknown, unknown]] : []));

/** Whether a list or object holds the same as before. */
function holds(container: Container, contents: unknown[]): boolean {
  if (Array.isArray(container)) {
    if (container.length !== contents.length) return false;
    for (let index = 0; index < contents.length; index += 1) {
      if (!Object.is(container[index], contents[index]) && !Object.is(compared(container[index]), contents[index])) return false;
    }
    return true;
  }
  const keys = Object.keys(container);
  if (keys.length * 2 !== contents.length) return false;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (key !== contents[index * 2]) return false;
    const item = container[key];
    if (!Object.is(item, contents[index * 2 + 1]) && !Object.is(compared(item), contents[index * 2 + 1])) return false;
  }
  return true;
}

/**
 * The value that `value`, read from JSON, stands for, with the lists and objects
 * of the held one that a step kept. Each of them gets what `value` has in its
 * place. Returns `held` when the step kept the value itself, and else a new one.
 * JSON makes a text of a date, so a text that is one becomes a date again where
 * the held value has a date.
 */
export function editInPlace(held: unknown, value: unknown, edited: Edited): unknown {
  // All of them first, because the edits move them.
  const named = new Map<string, unknown>();
  for (const each of edited) if (each) named.set(JSON.stringify(each[0]), each[1] === null ? undefined : itemAt(held, each[1]));
  const othersAreNew = edited[edited.length - 1] === null;
  const edits: Array<() => void> = [];

  const partOf = (value: unknown, key: string | number) => isContainer(value) && has(value, key) ? itemOf(value, key) : undefined;
  /** `was` is what the held list or object around it had there, and `beside` what the held value has at the same path. */
  const build = (item: unknown, path: Path, was: unknown, beside: unknown, isInNew: boolean): unknown => {
    if (!isContainer(item)) {
      if (!isObject(was) || isContainer(was)) return item;
      return sameJson(was, item) ? was : isDate(was) && isDateText(item) ? new Date(item) : item;
    }
    const name = JSON.stringify(path);
    const same = named.has(name) ? named.get(name) : isInNew || othersAreNew ? undefined : beside;
    let own = sameKind(same, item) ? same as Container : undefined;
    if (own && !canBeEdited(own)) {
      if (sameJson(own, item)) return own;
      own = undefined;
    }
    const target: Container = own ?? (Array.isArray(item) ? [] : {});
    const contents = new Map(keysOf(item).map(key => {
      const now = partOf(beside, key);
      // A new one had nothing before, so what is in it goes by its path.
      return [key, build(itemOf(item, key), [...path, key], own ? partOf(own, key) : now, now, !own)];
    }));
    edits.push(() => fill(target, contents));
    return target;
  };

  const built = build(value, [], held, held, true);
  for (const edit of edits) edit();
  return built;
}

function fill(target: Container, contents: Map<string | number, unknown>): void {
  if (Array.isArray(target)) target.length = contents.size;
  else {
    for (const key of Object.keys(target)) {
      // JSON leaves out a key that holds `undefined`, so the record can't say whether it is still there.
      if (!contents.has(key) && target[key] !== undefined) delete target[key];
    }
  }
  for (const [key, item] of contents) {
    if (has(target, key)) (target as Record<string | number, unknown>)[key] = item;
    // Not by assignment, which would change the prototype for the key `__proto__`.
    else Object.defineProperty(target, key, { value: item, writable: true, enumerable: true, configurable: true });
  }
}

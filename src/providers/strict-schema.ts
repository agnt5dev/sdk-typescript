/**
 * Make a JSON schema acceptable to OpenAI's strict structured outputs.
 *
 * A port of sdk-core's `strict_schema` module, so the edge adapter sends the
 * same schema the native path does. Keep the two in step.
 *
 * With `strict: true`, OpenAI accepts only a subset of JSON Schema: every
 * object sets `additionalProperties: false` and lists all of its properties in
 * `required`, `allOf` isn't allowed, and a `$ref` can't have sibling keywords.
 * zod-to-json-schema output and hand-written schemas rarely meet all of that,
 * so a strict request with them fails with a 400 before the model runs.
 *
 * The rewrite keeps what a schema means, so an answer validates against the
 * caller's schema, with one exception noted below:
 *
 * - An object that declares `properties` is closed, and all of them are listed
 *   in `required`. An optional property keeps its own type, so the model fills
 *   it in; with a default, the default says what empty looks like. The
 *   exception is where `null`, OpenAI's way of writing optional, is the only
 *   honest way to leave a value out, so it's allowed too: an optional scalar
 *   with no default, where the model would otherwise make a value up, and an
 *   optional property that refers back into a recursive definition, where the
 *   recursion could otherwise never end. Arrays and objects can be empty
 *   instead. A property that a `$ref` points at keeps its type, since the
 *   fields that refer to it may be required.
 * - A one-entry `allOf`, and a `$ref` with sibling keywords, become a one-entry
 *   `anyOf`, which means the same thing. An `allOf` that a `$ref` points
 *   inside stays, for OpenAI to report: renaming it would leave that reference
 *   pointing nowhere.
 * - A `$ref` at the root, which zod-to-json-schema emits for every model, is
 *   replaced by the definition it points to, since OpenAI wants an object
 *   there.
 *
 * Free-form objects such as records have no strict form, so they are left for
 * OpenAI to reject rather than narrowed to `{}`. `oneOf` is walked like
 * `anyOf` and left for OpenAI to accept or reject.
 *
 * OpenAI holds a strict tool's parameters to the same rules, so those are
 * rewritten the same way.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonMap = { [key: string]: Json };

/** Keywords that describe a schema without constraining what it accepts. */
const ANNOTATIONS = new Set([
  'title',
  'description',
  'default',
  'examples',
  '$comment',
  'deprecated',
  'readOnly',
  'writeOnly',
]);

/** Keywords OpenAI accepts next to a `$ref`. */
const REF_SIBLINGS = new Set(['$defs', 'definitions', '$schema']);

const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean']);

/** Rewrites `schema` into the subset OpenAI accepts with `strict: true`. */
export function toStrictJsonSchema<T>(schema: T): T {
  const original = schema as unknown as Json;
  const strict = clone(original);
  if (isMap(strict)) inlineRootRef(strict, original);
  return makeStrict(strict, '', Refs.of(original)) as unknown as T;
}

/** What the rewrite needs to know about the caller's local `$ref`s. */
class Refs {
  private constructor(
    /** The JSON pointers they point at, such as `/$defs/City`. */
    private readonly targets: Set<string>,
    /** The targets on a reference cycle: following the refs inside one leads back to it. */
    private readonly recursive: Set<string>,
  ) {}

  static of(schema: Json): Refs {
    const targets = new Set<string>();
    collectRefTargets(schema, targets);
    const recursive = new Set(
      [...targets].filter(target => leadsBack(schema, target, target, new Set())),
    );
    return new Refs(targets, recursive);
  }

  /** Whether a `$ref` points at the schema at `path`, or inside it. */
  pointInto(path: string): boolean {
    for (const target of this.targets) {
      if (target === path || target.startsWith(`${path}/`)) return true;
    }
    return false;
  }

  isRecursive(reference: string): boolean {
    return reference.startsWith('#') && this.recursive.has(reference.slice(1));
  }
}

/** Whether following the `$ref`s inside the schema at `from` leads to `target`. */
function leadsBack(schema: Json, from: string, target: string, seen: Set<string>): boolean {
  const node = resolvePointer(schema, from);
  if (node === undefined) return false;
  const next = new Set<string>();
  collectRefTargets(node, next);
  for (const pointer of next) {
    if (pointer === target) return true;
    if (!seen.has(pointer)) {
      seen.add(pointer);
      if (leadsBack(schema, pointer, target, seen)) return true;
    }
  }
  return false;
}

/**
 * Replaces a root `$ref` with the definition it points to. Only annotations,
 * the definitions themselves and keywords the definition repeats may sit next
 * to it, so nothing that constrains the answer is lost. The definition stays
 * in place for any recursive refs to it.
 */
function inlineRootRef(root: JsonMap, schema: Json): void {
  // A ref can point at another ref; follow a short chain.
  for (let hop = 0; hop < 8; hop++) {
    const reference = root.$ref;
    if (typeof reference !== 'string' || !reference.startsWith('#')) return;
    const target = resolvePointer(schema, reference.slice(1));
    if (!isMap(target)) return;
    const nothingLost = Object.entries(root).every(([key, value]) =>
      key === '$ref'
      || REF_SIBLINGS.has(key)
      || ANNOTATIONS.has(key)
      || (hasOwn(target, key) && deepEqual(target[key], value)),
    );
    if (!nothingLost) return;
    delete root.$ref;
    for (const [key, value] of Object.entries(clone(target) as JsonMap)) {
      if (!REF_SIBLINGS.has(key) && !hasOwn(root, key)) root[key] = value;
    }
  }
}

/** `path` is the node's JSON pointer in the caller's schema. Returns the rewritten node. */
function makeStrict(node: Json, path: string, refs: Refs): Json {
  if (!isMap(node)) return node;
  const schema = node;
  wrapInAnyOf(schema, path, refs);

  const originallyRequired: Json[] = Array.isArray(schema.required) ? [...schema.required] : [];
  const properties = schema.properties;
  if (isMap(properties)) {
    // A required name with no property of its own has no strict form: closing
    // the object would forbid it. Leave the object as it is.
    const closable = originallyRequired.every(
      name => typeof name === 'string' && hasOwn(properties, name),
    );
    for (const name of Object.keys(properties)) {
      const propertyPath = `${path}/properties/${escapePointer(name)}`;
      const optional = !originallyRequired.includes(name);
      let property = properties[name];
      // A `$ref` elsewhere may need this schema without `null`.
      if (closable && optional && !refs.pointInto(propertyPath)) {
        property = allowNullForOptionalScalar(property);
        property = allowNullForOptionalRecursion(property, refs);
      }
      properties[name] = makeStrict(property, propertyPath, refs);
    }
    if (closable) {
      schema.required = Object.keys(properties);
      if (!hasOwn(schema, 'additionalProperties')) schema.additionalProperties = false;
    }
  }

  for (const keyword of ['items', 'prefixItems', 'anyOf', 'oneOf', 'allOf']) {
    const entry = schema[keyword];
    if (Array.isArray(entry)) {
      entry.forEach((item, index) => {
        entry[index] = makeStrict(item, `${path}/${keyword}/${index}`, refs);
      });
    } else if (isMap(entry)) {
      schema[keyword] = makeStrict(entry, `${path}/${keyword}`, refs);
    }
  }
  for (const keyword of ['$defs', 'definitions']) {
    const definitions = schema[keyword];
    if (!isMap(definitions)) continue;
    for (const name of Object.keys(definitions)) {
      definitions[name] = makeStrict(
        definitions[name],
        `${path}/${keyword}/${escapePointer(name)}`,
        refs,
      );
    }
  }
  return schema;
}

/** The JSON pointers that local `$ref`s point at, such as `/$defs/City`. */
function collectRefTargets(node: Json, targets: Set<string>): void {
  if (Array.isArray(node)) {
    for (const entry of node) collectRefTargets(entry, targets);
  } else if (isMap(node)) {
    const reference = node.$ref;
    if (typeof reference === 'string' && reference.startsWith('#')) {
      targets.add(reference.slice(1));
    }
    for (const value of Object.values(node)) collectRefTargets(value, targets);
  }
}

/** Lets an optional scalar with no default answer `null`. See the module docs. */
function allowNullForOptionalScalar(property: Json): Json {
  if (!isMap(property)) return property;
  const type = property.type;
  const types: string[] = typeof type === 'string'
    ? [type]
    : Array.isArray(type)
      ? type.filter((name): name is string => typeof name === 'string')
      : [];
  // The values an `enum` or `const` allows.
  const values: Json[] = Array.isArray(property.enum)
    ? property.enum
    : hasOwn(property, 'const')
      ? [property.const]
      : [];
  const listed = values.length > 0;
  const scalar = types.length === 0
    // Without a `type`, the values say what kind of value it is.
    ? listed && values.every(value =>
      typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    : types.every(name => SCALAR_TYPES.has(name));
  if (!scalar || hasOwn(property, 'default')) return property;
  if (listed) {
    // `null` has to get past the enum too.
    return { anyOf: [property, { type: 'null' }] };
  }
  property.type = [...types, 'null'];
  return property;
}

/**
 * Lets an optional property that refers back into a recursive definition,
 * directly or through a one-entry `allOf` or `anyOf`, answer `null`. Once the
 * property is required, `null` is the only way the recursion can end.
 */
function allowNullForOptionalRecursion(property: Json, refs: Refs): Json {
  const reference = soleRef(property);
  if (reference === undefined || !refs.isRecursive(reference) || !isMap(property)) return property;
  // Annotations describe the property, so they stay outside.
  const nullable: JsonMap = {};
  const inner: JsonMap = {};
  for (const [key, value] of Object.entries(property)) {
    if (ANNOTATIONS.has(key)) nullable[key] = value;
    else inner[key] = value;
  }
  nullable.anyOf = [inner, { type: 'null' }];
  return nullable;
}

/** The `$ref` a schema comes down to: its own, or the one inside a one-entry `allOf` or `anyOf`. */
function soleRef(schema: Json): string | undefined {
  if (!isMap(schema)) return undefined;
  if (typeof schema.$ref === 'string') return schema.$ref;
  for (const keyword of ['allOf', 'anyOf']) {
    const entries = schema[keyword];
    if (Array.isArray(entries) && entries.length === 1) {
      const reference = soleRef(entries[0]);
      if (reference !== undefined) return reference;
    }
  }
  return undefined;
}

/**
 * Turns a one-entry `allOf`, or a `$ref` with sibling keywords, into a
 * one-entry `anyOf`. The siblings stay where they are, so every constraint
 * still applies.
 */
function wrapInAnyOf(schema: JsonMap, path: string, refs: Refs): void {
  if (hasOwn(schema, 'anyOf')) return;
  const allOf = schema.allOf;
  if (Array.isArray(allOf) && allOf.length === 1 && !refs.pointInto(`${path}/allOf`)) {
    delete schema.allOf;
    schema.anyOf = allOf;
  } else if (
    hasOwn(schema, '$ref')
    && Object.keys(schema).some(key => key !== '$ref' && !REF_SIBLINGS.has(key))
  ) {
    const reference = schema.$ref;
    delete schema.$ref;
    schema.anyOf = [{ $ref: reference }];
  }
}

/** Escapes a key for use in a JSON pointer. */
function escapePointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** The value at a JSON pointer such as `/$defs/City`; `''` is the whole document. */
function resolvePointer(document: Json, pointer: string): Json | undefined {
  if (pointer === '') return document;
  if (!pointer.startsWith('/')) return undefined;
  let node: Json | undefined = document;
  for (const raw of pointer.slice(1).split('/')) {
    const token = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/.test(token)) return undefined;
      node = node[Number(token)];
    } else if (isMap(node) && hasOwn(node, token)) {
      node = node[token];
    } else {
      return undefined;
    }
    if (node === undefined) return undefined;
  }
  return node;
}

function isMap(value: Json | undefined): value is JsonMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function clone<T extends Json>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((entry, index) => deepEqual(entry, b[index]));
  }
  if (isMap(a) && isMap(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length
      && keys.every(key => hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

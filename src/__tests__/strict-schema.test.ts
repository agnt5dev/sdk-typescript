import { describe, expect, it } from 'vitest';

import { toStrictJsonSchema } from '../providers/strict-schema.js';

// The cases mirror sdk-core's `strict_schema` tests, so the edge path and the
// native path rewrite a strict schema the same way. sdk-core lists `required`
// in key order (its JSON maps are sorted); here it follows the properties.

/** Pydantic's output for a model with nested, optional, defaulted and `default_factory` fields. */
function pydanticPerson(): any {
  return {
    $defs: {
      City: {
        description: 'A city.',
        properties: {
          name: { title: 'Name', type: 'string' },
          country: { title: 'Country', type: 'string' },
        },
        required: ['name', 'country'],
        title: 'City',
        type: 'object',
      },
    },
    properties: {
      name: { title: 'Name', type: 'string' },
      age: { default: 0, title: 'Age', type: 'integer' },
      email: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null, title: 'Email' },
      tags: { items: { type: 'string' }, title: 'Tags', type: 'array' },
      home: { $ref: '#/$defs/City', description: 'Where they live' },
      previous: { anyOf: [{ $ref: '#/$defs/City' }, { type: 'null' }], default: null },
    },
    required: ['name', 'home'],
    title: 'Person',
    type: 'object',
  };
}

describe('toStrictJsonSchema', () => {
  it('lists every property and closes the object', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        age: { type: 'number' },
        email: { type: 'string', format: 'email' },
      },
      required: ['name', 'age'],
    };

    expect(toStrictJsonSchema(schema)).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string' },
        age: { type: 'number' },
        email: { type: ['string', 'null'], format: 'email' },
      },
      required: ['name', 'age', 'email'],
      additionalProperties: false,
    });
  });

  it('does not change the schema it is given', () => {
    const schema = pydanticPerson();
    toStrictJsonSchema(schema);
    expect(schema).toEqual(pydanticPerson());
  });

  it('rewrites a model with nested and optional fields', () => {
    const person = pydanticPerson();
    const strict = toStrictJsonSchema(person);

    expect(strict.additionalProperties).toBe(false);
    expect(strict.required).toEqual(['name', 'age', 'email', 'tags', 'home', 'previous']);
    expect(strict.$defs.City.additionalProperties).toBe(false);
    expect(strict.$defs.City.required).toEqual(['name', 'country']);
    // Optional fields keep their own type, defaults included.
    for (const name of ['age', 'tags', 'email', 'previous']) {
      expect(strict.properties[name], name).toEqual(person.properties[name]);
    }
    // A `$ref` with a description moves into a one-entry `anyOf`.
    expect(strict.properties.home).toEqual({
      anyOf: [{ $ref: '#/$defs/City' }],
      description: 'Where they live',
    });
  });

  it('lets optional scalars without a default be null', () => {
    const schema = {
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email' },
        score: { type: ['integer', 'number'] },
        tier: { enum: ['gold', 'silver'] },
        nickname: { type: 'string', default: '' },
        tags: { type: 'array', items: { type: 'string' } },
        address: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        name: { type: 'string' },
      },
      required: ['name'],
    };

    const properties = toStrictJsonSchema(schema).properties as any;

    expect(properties.email).toEqual({ type: ['string', 'null'], format: 'email' });
    expect(properties.score.type).toEqual(['integer', 'number', 'null']);
    expect(properties.tier).toEqual({ anyOf: [{ enum: ['gold', 'silver'] }, { type: 'null' }] });
    // A default, an array, an object or a required field keeps its type.
    for (const name of ['nickname', 'tags', 'name'] as const) {
      expect(properties[name], name).toEqual(schema.properties[name]);
    }
    expect(properties.address).toEqual({
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
      additionalProperties: false,
    });
  });

  it('leaves a root ref with a conflicting sibling for OpenAI', () => {
    const strict: any = toStrictJsonSchema({
      $ref: '#/$defs/A',
      $defs: { A: { type: 'object', properties: { a: { type: 'string' } } } },
      type: 'array',
    });

    expect(strict.anyOf).toEqual([{ $ref: '#/$defs/A' }]);
    expect(strict.type).toBe('array');
  });

  it('keeps constraints next to allOf and $ref', () => {
    const schema = {
      type: 'object',
      properties: {
        status: { allOf: [{ type: 'string', enum: ['approved'] }], enum: ['approved', 'other'] },
        children: { type: 'array', items: { $ref: '#/$defs/Node', minItems: 1 } },
        home: { allOf: [{ $ref: '#/$defs/Node' }], description: 'Where they live' },
      },
      required: ['status', 'children', 'home'],
      $defs: { Node: { type: ['array', 'null'] } },
    };

    const properties = toStrictJsonSchema(schema).properties as any;

    expect(properties.status).toEqual({
      anyOf: [{ type: 'string', enum: ['approved'] }],
      enum: ['approved', 'other'],
    });
    expect(properties.children.items).toEqual({ anyOf: [{ $ref: '#/$defs/Node' }], minItems: 1 });
    expect(properties.home).toEqual({ anyOf: [{ $ref: '#/$defs/Node' }], description: 'Where they live' });
  });

  it('leaves an allOf that a $ref points inside alone', () => {
    const schema = {
      type: 'object',
      properties: {
        a: { allOf: [{ type: 'string' }] },
        b: { $ref: '#/properties/a/allOf/0' },
      },
      required: ['a', 'b'],
    };

    const strict: any = toStrictJsonSchema(schema);

    expect(strict.properties.a).toEqual(schema.properties.a);
    expect(strict.properties.b).toEqual({ $ref: '#/properties/a/allOf/0' });
  });

  it('replaces a root $ref with its definition', () => {
    // zod-to-json-schema's default output.
    const schema = {
      $ref: '#/definitions/Answer',
      definitions: {
        Answer: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
      $schema: 'http://json-schema.org/draft-07/schema#',
    };

    const strict: any = toStrictJsonSchema(schema);

    expect(strict.$ref).toBeUndefined();
    expect(strict.type).toBe('object');
    expect(strict.required).toEqual(['city']);
    expect(strict.additionalProperties).toBe(false);
    expect(strict.$schema).toBe(schema.$schema);
    expect(strict.definitions.Answer.additionalProperties).toBe(false);
  });

  it('keeps a recursive definition for the recursion', () => {
    const schema = {
      $defs: {
        Node: {
          description: 'A person and their reports.',
          properties: {
            name: { title: 'Name', type: 'string' },
            reports: {
              description: 'Direct reports',
              items: { $ref: '#/$defs/Node' },
              title: 'Reports',
              type: 'array',
            },
          },
          required: ['name'],
          title: 'Node',
          type: 'object',
        },
      },
      $ref: '#/$defs/Node',
      type: 'object',
    };

    const strict: any = toStrictJsonSchema(schema);

    expect(strict.$ref).toBeUndefined();
    expect(strict.type).toBe('object');
    expect(strict.required).toEqual(['name', 'reports']);
    expect(strict.properties.reports.items).toEqual({ $ref: '#/$defs/Node' });
    expect(strict.$defs.Node.additionalProperties).toBe(false);
    expect(strict.$defs.Node.required).toEqual(['name', 'reports']);
  });

  it('walks arrays, tuples and unions', () => {
    const strict: any = toStrictJsonSchema({
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'object', properties: { sku: { type: 'string' } } } },
        pair: { type: 'array', prefixItems: [{ type: 'object', properties: { a: { type: 'string' } } }] },
        contact: {
          anyOf: [{ type: 'object', properties: { email: { type: 'string' } } }, { type: 'null' }],
        },
        choice: {
          oneOf: [{ type: 'object', properties: { b: { type: 'string' } } }, { type: 'string' }],
        },
      },
    });
    const properties = strict.properties;

    for (const object of [
      properties.items.items,
      properties.pair.prefixItems[0],
      properties.contact.anyOf[0],
      properties.choice.oneOf[0],
    ]) {
      expect(object.additionalProperties).toBe(false);
      expect(object.required).toHaveLength(1);
    }
    expect(properties.contact.anyOf[1]).toEqual({ type: 'null' });
    // `oneOf` itself stays: strict mode rejects it, and sdk-core leaves that to OpenAI.
    expect(properties.choice.oneOf[1]).toEqual({ type: 'string' });
  });

  it('leaves strict schemas unchanged, and is idempotent', () => {
    const schema = {
      type: 'object',
      properties: { city: { type: 'string' }, country: { type: ['string', 'null'] } },
      required: ['city', 'country'],
      additionalProperties: false,
    };
    expect(toStrictJsonSchema(schema)).toEqual(schema);

    const once = toStrictJsonSchema(pydanticPerson());
    expect(toStrictJsonSchema(once)).toEqual(once);
  });

  it('keeps the type of a property that a $ref points at', () => {
    // zod-to-json-schema refers back to a reused schema this way.
    const properties: any = toStrictJsonSchema({
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { $ref: '#/properties/a' },
        c: { type: 'string' },
      },
      required: ['b'],
    }).properties;

    expect(properties.a).toEqual({ type: 'string' });
    expect(properties.b).toEqual({ $ref: '#/properties/a' });
    expect(properties.c).toEqual({ type: ['string', 'null'] });
  });

  it('lets an optional recursive reference end with null', () => {
    let strict: any = toStrictJsonSchema({
      type: 'object',
      properties: { name: { type: 'string' }, child: { $ref: '#' } },
      required: ['name'],
    });
    expect(strict.required).toEqual(['name', 'child']);
    expect(strict.properties.child).toEqual({ anyOf: [{ $ref: '#' }, { type: 'null' }] });

    // Two definitions that refer to each other.
    strict = toStrictJsonSchema({
      type: 'object',
      properties: { a: { $ref: '#/$defs/A' } },
      required: ['a'],
      $defs: {
        A: { type: 'object', properties: { b: { $ref: '#/$defs/B' } } },
        B: { type: 'object', properties: { a: { $ref: '#/$defs/A' } } },
      },
    });
    expect(strict.properties.a).toEqual({ $ref: '#/$defs/A' });
    expect(strict.$defs.A.properties.b).toEqual({ anyOf: [{ $ref: '#/$defs/B' }, { type: 'null' }] });
    expect(strict.$defs.B.properties.a).toEqual({ anyOf: [{ $ref: '#/$defs/A' }, { type: 'null' }] });
  });

  it('lets an optional recursive reference inside a wrapper end with null', () => {
    const strict: any = toStrictJsonSchema({
      type: 'object',
      properties: {
        name: { type: 'string' },
        child: { allOf: [{ $ref: '#' }], description: 'The next one' },
      },
      required: ['name'],
    });
    const child = strict.properties.child;

    expect(strict.required).toEqual(['name', 'child']);
    expect(child.description).toBe('The next one');
    expect(child.anyOf[0]).toEqual({ anyOf: [{ $ref: '#' }] });
    expect(child.anyOf[1]).toEqual({ type: 'null' });
  });

  it('keeps the type of an optional enum of objects', () => {
    const schema = {
      type: 'object',
      properties: {
        plan: { enum: [{ kind: 'fixed' }] },
        fixed: { const: { kind: 'fixed' } },
        tier: { const: 'gold' },
      },
    };

    const properties: any = toStrictJsonSchema(schema).properties;

    expect(properties.plan).toEqual(schema.properties.plan);
    expect(properties.fixed).toEqual(schema.properties.fixed);
    expect(properties.tier).toEqual({ anyOf: [{ const: 'gold' }, { type: 'null' }] });
  });

  it('keeps the type of an optional reference to a plain definition', () => {
    const strict: any = toStrictJsonSchema({
      type: 'object',
      properties: { home: { $ref: '#/$defs/City' } },
      $defs: {
        City: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      },
    });

    expect(strict.properties.home).toEqual({ $ref: '#/$defs/City' });
    expect(strict.required).toEqual(['home']);
  });

  it('leaves an object alone when a required name has no property', () => {
    const strict: any = toStrictJsonSchema({
      type: 'object',
      properties: {
        name: { type: 'string' },
        home: { type: 'object', properties: { city: { type: 'string' } } },
      },
      required: ['name', 'id'],
    });

    expect(strict.required).toEqual(['name', 'id']);
    expect(strict.additionalProperties).toBeUndefined();
    expect(strict.properties.name).toEqual({ type: 'string' });
    // Nested objects are still rewritten.
    expect(strict.properties.home.additionalProperties).toBe(false);
  });

  it('leaves free-form objects alone', () => {
    const schema = {
      type: 'object',
      properties: {
        meta: { type: 'object', additionalProperties: true },
        counts: { type: 'object', additionalProperties: { type: 'integer' } },
        anything: { type: 'object' },
      },
      required: ['meta', 'counts', 'anything'],
    };

    const strict: any = toStrictJsonSchema(schema);

    for (const name of ['meta', 'counts', 'anything'] as const) {
      expect(strict.properties[name], name).toEqual(schema.properties[name]);
    }
  });

  it('keeps shared and recursive refs as references', () => {
    // Each layer refers to the one before it twice, with a description.
    const definitions: Record<string, unknown> = {
      L0: { type: 'object', properties: { v: { type: 'string' } } },
    };
    for (let layer = 1; layer < 12; layer++) {
      const previous = `#/$defs/L${layer - 1}`;
      definitions[`L${layer}`] = {
        type: 'object',
        properties: {
          left: { $ref: previous, description: 'left' },
          right: { $ref: previous, description: 'right' },
          self: { $ref: `#/$defs/L${layer}`, description: 'itself' },
        },
      };
    }
    const schema = { $ref: '#/$defs/L11', $defs: definitions };

    const strict: any = toStrictJsonSchema(schema);

    expect(JSON.stringify(strict).length).toBeLessThan(2 * JSON.stringify(schema).length);
    // Optional and recursive, so it may also end with `null`.
    expect(strict.$defs.L11.properties.self).toEqual({
      anyOf: [{ $ref: '#/$defs/L11' }, { type: 'null' }],
      description: 'itself',
    });
  });

  it('passes non-object schemas through', () => {
    expect(toStrictJsonSchema(true)).toBe(true);
    expect(toStrictJsonSchema({})).toEqual({});
  });
});

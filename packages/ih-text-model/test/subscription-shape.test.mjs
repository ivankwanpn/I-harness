import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  captureSubscriptionShape as capture,
  replaySubscriptionShape as replay,
} from '../src/subscription-shape.ts'

const string = { type: 'string' }
const object = (properties, required = []) => ({ type: 'object', properties, required })
const tool = (properties, required) => ({
  name: 'synthetic_lookup',
  description: 'Inspect synthetic data',
  inputSchema: object(properties, required),
})
const call = (args) => ({
  id: 'synthetic_call',
  name: 'synthetic_lookup',
  argumentsJson: JSON.stringify(args),
})
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Recompute both hashes so invalid projections cannot pass merely by supplying
// an internally consistent receipt.
function receipt(definition, request, original, slots) {
  const schema = hash(definition)
  const digest = hash([request.id, request.name, request.argumentsJson, original, schema, slots])
  return { version: 1, schema, digest, slots }
}

function roundTrip(definition, wire, args) {
  const original = JSON.stringify(wire)
  const request = call(args)
  const before = JSON.stringify([definition, request])
  const shape = capture(definition, request, original)
  expect(shape).toBeDefined()
  expect(shape).toStrictEqual(receipt(definition, request, original, shape.slots))
  expect(replay(definition, request, shape)).toBe(original)
  const saved = JSON.stringify([definition, request, shape])
  const reopened = JSON.parse(saved)
  expect(replay(...reopened)).toBe(original)
  expect(JSON.stringify(reopened)).toBe(saved)
  expect(JSON.stringify([definition, request])).toBe(before)
  return shape
}

it('only reuses a deeply frozen definition, and always revalidates the call and receipt', () => {
  const mutable = Object.freeze(tool({ distance: { type: 'number', minimum: 0 } }))
  const request = call({})
  const raw = '{"distance":null}'
  const earlier = capture(mutable, request, raw)
  expect(earlier).toBeDefined()
  mutable.inputSchema.properties.distance.minimum = 1
  expect(replay(mutable, request, earlier)).toBeUndefined()
  for (const item of [
    mutable.inputSchema.properties.distance,
    mutable.inputSchema.properties,
    mutable.inputSchema.required,
    mutable.inputSchema,
  ])
    Object.freeze(item)
  const current = capture(mutable, request, raw)
  expect(replay(mutable, request, current)).toBe(raw)
  expect(replay(mutable, { ...request, name: 'other' }, current)).toBeUndefined()
  expect(replay(mutable, { ...request, id: 'other' }, current)).toBeUndefined()
  expect(replay(mutable, call({ distance: 1 }), current)).toBeUndefined()
  expect(replay(mutable, request, earlier)).toBeUndefined()
  current.slots[0][0] = 1
  expect(replay(mutable, request, current)).toBeUndefined()
})

it('retains unknown, required and already nullable fields, and all falsy values, in wire order', () => {
  const definition = tool(
    {
      first: string,
      required: string,
      nullable: { type: ['string', 'null'] },
      union: { type: ['number', 'string'] },
      mode: { type: 'string', enum: ['brief', 'full'] },
      any: { anyOf: [string, { type: 'null' }] },
      fixed: { type: 'string', const: 'fixed' },
      untyped: {},
      zero: { type: 'integer' },
      flag: { type: 'boolean' },
      empty: string,
    },
    ['required'],
  )
  const args = {
    zero: 0,
    extra: null,
    nullable: null,
    flag: false,
    required: null,
    any: null,
    fixed: null,
    untyped: null,
    empty: '',
  }
  const wire = { mode: null, ...args, union: null, first: null }
  const shape = roundTrip(definition, wire, args)
  expect(shape.slots).toStrictEqual([
    [0, 4],
    [10, 3],
    [11, 0],
  ])
  expect(capture(definition, call(args), JSON.stringify(args))).toBeUndefined()
})

it('persists only hashes and numeric positions, including reversed and partial omissions', () => {
  const definition = tool({ field_alpha: string, field_beta: string, absent: string, category: string })
  const args = { category: 'synthetic-資料/entry.txt' }
  const shape = roundTrip(definition, { field_beta: null, ...args, field_alpha: null }, args)
  expect(shape).toStrictEqual({
    version: 1,
    schema: expect.stringMatching(/^[a-f0-9]{64}$/),
    digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    slots: [
      [0, 1],
      [2, 0],
    ],
  })
  const alternate = roundTrip(definition, { ...args, field_alpha: null }, args)
  expect(alternate.digest).not.toBe(shape.digest)
  expect(replay(definition, call(args), { ...shape, slots: alternate.slots })).toBeUndefined()
  roundTrip(definition, { field_beta: null, field_alpha: null }, {})
})

it('preserves numeric keys, empty keys and ordinary JSON fields named like prototype members', () => {
  const definition = tool({
    10: string,
    2: string,
    '01': string,
    ['__proto__']: object({ constructor: string }),
    '': string,
    toString: string,
  })
  const wire = {
    10: null,
    4: false,
    2: null,
    '': null,
    ['__proto__']: { constructor: null, 1: 0 },
    toString: null,
    '01': null,
  }
  roundTrip(definition, wire, { 4: false, ['__proto__']: { 1: 0 } })
  roundTrip(tool({ ['__proto__']: string }), { ['__proto__']: null }, {})
})

it('distinguishes the same names across objects and arrays, even after earlier insertions', () => {
  const row = object({ note: string, detail: object({ note: string, label: string }) })
  const definition = tool({
    note: string,
    left: row,
    rows: { type: 'array', items: { type: 'array', items: row } },
    right: object({ note: string }, ['note']),
  })
  const wire = {
    note: null,
    left: { detail: null, note: null },
    rows: [
      [{ note: null, detail: { note: null, label: 'kept' } }, {}, null],
      [],
      [
        { detail: { label: null, note: '' }, note: 'kept' },
        { detail: {}, note: null },
      ],
    ],
    right: { note: null },
    unknown: { note: null },
  }
  const args = {
    left: {},
    rows: [
      [{ detail: { label: 'kept' } }, {}, null],
      [],
      [{ detail: { note: '' }, note: 'kept' }, { detail: {} }],
    ],
    right: { note: null },
    unknown: { note: null },
  }
  roundTrip(definition, wire, args)
})

it('rejects any change in identity, schema, public JSON bytes or retained argument order', () => {
  const definition = tool({ missing: string, count: { type: 'number' }, flag: { type: 'boolean' } })
  const args = { count: 0, flag: false }
  const request = call(args)
  const original = JSON.stringify({ count: 0, missing: null, flag: false })
  const shape = capture(definition, request, original)
  expect(shape).toBeDefined()
  for (const changed of [
    call({ ...args, count: 1 }),
    call({ flag: false, count: 0 }),
    call({ count: 0 }),
    call({ ...args, unknown: null }),
    { ...request, argumentsJson: ' ' + request.argumentsJson },
  ]) {
    expect(capture(definition, changed, original)).toBeUndefined()
    expect(replay(definition, changed, shape)).toBeUndefined()
  }
  expect(replay(definition, { ...request, id: 'other' }, shape)).toBeUndefined()
  const renamed = { ...definition, name: 'other' }
  expect(capture(renamed, request, original)).toBeUndefined()
  expect(replay(renamed, request, shape)).toBeUndefined()
  expect(replay(renamed, { ...request, name: 'other' }, shape)).toBeUndefined()
  for (const changed of [
    tool({ flag: { type: 'boolean' }, count: { type: 'number' }, missing: string }),
    tool(definition.inputSchema.properties, ['missing']),
    { ...definition, inputSchema: { ...definition.inputSchema, description: 'changed' } },
  ]) {
    expect(replay(changed, request, shape)).toBeUndefined()
    expect(replay(changed, request, { ...shape, schema: hash(changed) })).toBeUndefined()
  }
})

it('skips replay when only the tool description changes from kilometres to miles', () => {
  const kilometres = { ...tool({ distance: { type: 'number' } }), description: 'Distance in kilometres' }
  const miles = { ...kilometres, description: 'Distance in miles' }
  const shape = roundTrip(kilometres, { distance: null }, {})
  expect(replay(miles, call({}), shape)).toBeUndefined()
})

it('rechecks omissions against the real decoder even when all hashes match', () => {
  for (const definition of [
    tool({ target: string }, ['target']),
    tool({ target: { type: ['string', 'null'] } }),
    tool({ target: { type: 'string', oneOf: [string] } }),
    tool({ target: { type: 'string', $ref: '#/example' } }),
    tool({ target: {} }),
    tool({}),
  ]) {
    const request = call({})
    const original = '{"target":null}'
    expect(capture(definition, request, original)).toBeUndefined()
    expect(replay(definition, request, receipt(definition, request, original, [[0, 0]]))).toBeUndefined()
  }
  const definition = tool({ 1: string, extra: string })
  const request = call({ keep: 1 })
  const original = '{"1":null,"keep":1}'
  // Numeric keys sort first regardless of insertion position. Only the canonical slot is valid.
  expect(replay(definition, request, receipt(definition, request, original, [[1, 0]]))).toBeUndefined()
})

it('bypasses invalid, non-compact or unchanged JSON and malformed definitions without throwing', () => {
  const definition = tool({ omit: string })
  const shape = roundTrip(definition, { omit: null }, {})
  for (const json of [
    undefined,
    null,
    {},
    'null',
    '42',
    '[]',
    '{',
    '{}',
    ' {"omit":null}',
    '{"omit":null,"omit":null}',
    '{"x":1e400,"omit":null}',
    '{"omit":"value"}',
  ])
    expect(capture(definition, call({}), json)).toBeUndefined()
  for (const invalid of [
    null,
    {},
    { ...call({}), id: ' ' },
    { ...call({}), name: '' },
    ...['not JSON', 'null', '[]', '1', '{"omit":null}'].map((argumentsJson) => ({
      ...call({}),
      argumentsJson,
    })),
  ]) {
    expect(capture(definition, invalid, '{"omit":null}')).toBeUndefined()
    expect(replay(definition, invalid, shape)).toBeUndefined()
  }
  const cycle = object({})
  cycle.properties.self = cycle
  for (const description of [undefined, null, 1]) {
    const invalid = { ...definition, description }
    expect(capture(invalid, call({}), '{"omit":null}')).toBeUndefined()
    expect(replay(invalid, call({}), shape)).toBeUndefined()
  }
  for (const inputSchema of [null, [], cycle, { ...definition.inputSchema, extra: undefined }]) {
    const invalid = { ...definition, inputSchema }
    expect(capture(invalid, call({}), '{"omit":null}')).toBeUndefined()
    expect(replay(invalid, call({}), shape)).toBeUndefined()
  }
})

it('rejects damaged receipts, out-of-range paths and extra data without throwing', () => {
  const definition = tool({ x: string, y: string, kept: string })
  const request = call({ kept: '' })
  const shape = roundTrip(definition, { x: null, kept: '', y: null }, { kept: '' })
  const badPositions = [
    '0',
    -1,
    -0,
    0.5,
    Infinity,
    NaN,
    0n,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MAX_SAFE_INTEGER,
  ]
  const damagedSlots = [
    null,
    [],
    {},
    [null],
    [[]],
    [[0]],
    ...badPositions.map((position) => [[position, 0]]),
    [[0, 3]],
    [[0, 2]],
    [[0, 0, 0]],
    [
      [0, 0],
      [0, 0],
    ],
    shape.slots.toReversed(),
    [Array(2)],
    Array(129).fill([0, 0]),
    [Array(33).fill(0)],
    Object.assign([...shape.slots], { extra: 'unexpected' }),
  ]
  for (const invalid of [
    undefined,
    null,
    'json',
    {},
    [],
    { ...shape, version: 2 },
    { ...shape, extra: 'unexpected' },
    { ...shape, digest: shape.digest.toUpperCase() },
    { ...shape, digest: '0'.repeat(64) },
    { ...shape, schema: '0'.repeat(63) },
    { ...shape, schema: '0'.repeat(64) },
    ...damagedSlots.map((slots) => ({ ...shape, slots })),
  ])
    expect(replay(definition, request, invalid)).toBeUndefined()
})

it('rejects accessors without running them', () => {
  const definition = tool({ omit: string })
  const shape = roundTrip(definition, { omit: null }, {})
  let reads = 0
  const invalid = {
    ...shape,
    get slots() {
      reads++
      return shape.slots
    },
  }
  expect(replay(definition, call({}), invalid)).toBeUndefined()
  const accessor = {
    ...definition,
    get description() {
      reads++
      return definition.description
    },
  }
  expect(capture(accessor, call({}), '{"omit":null}')).toBeUndefined()
  expect(replay(accessor, call({}), shape)).toBeUndefined()
  expect(reads).toBe(0)
})

it('accepts 128 omissions and bypasses 129', () => {
  for (const count of [128, 129]) {
    const names = Array.from({ length: count }, (_, index) => 'item_' + index)
    const definition = tool(Object.fromEntries(names.map((name) => [name, string])))
    const wire = Object.fromEntries(names.map((name) => [name, null]))
    if (count === 128) {
      expect(roundTrip(definition, wire, {}).slots).toHaveLength(count)
    } else {
      const original = JSON.stringify(wire)
      const slots = names.map((_, index) => [index, index])
      expect(capture(definition, call({}), original)).toBeUndefined()
      expect(replay(definition, call({}), receipt(definition, call({}), original, slots))).toBeUndefined()
    }
  }
})

function nested(layers, count = 1, wide = 0) {
  const retained = Object.fromEntries(Array.from({ length: 10 }, (_, index) => ['keep_' + index, index]))
  let args = Array.from({ length: count }, (_, index) => (index < wide ? retained : {}))
  let wire = args.map((item) => ({ ...item, omit: null }))
  let schema = object({ omit: string })
  for (let i = 0; i < layers; i++) {
    schema = { type: 'array', items: schema }
    if (i > 0) {
      args = [args]
      wire = [wire]
    }
  }
  return [tool({ rows: schema }), { rows: wire }, { rows: args }]
}

it('bounds each slot at 32 numbers and skips unrelated deeply nested data', () => {
  expect(roundTrip(...nested(29)).slots[0]).toHaveLength(32)
  const [definition, wire, args] = nested(30)
  const original = JSON.stringify(wire)
  const oversized = receipt(definition, call(args), original, [Array(33).fill(0)])
  expect(capture(definition, call(args), original)).toBeUndefined()
  expect(replay(definition, call(args), oversized)).toBeUndefined()
  const deep = '['.repeat(5000) + '0' + ']'.repeat(5000)
  const shallow = tool({ x: string })
  const request = { ...call({}), argumentsJson: '{"deep":' + deep + '}' }
  expect(capture(shallow, request, '{"x":null,"deep":' + deep + '}')).toBeUndefined()
  expect(replay(shallow, request, roundTrip(shallow, { x: null }, {}))).toBeUndefined()
})

it('enforces 8192 UTF-8 bytes independently of both slot limits', () => {
  // Each wider row moves the insertion from position 0 to 10, adding one byte.
  const exact = roundTrip(...nested(29, 119, 35))
  expect(Buffer.byteLength(JSON.stringify(exact))).toBe(8192)
  const [definition, wire, args] = nested(29, 119, 36)
  const request = call(args)
  const original = JSON.stringify(wire)
  const slots = structuredClone(exact.slots)
  slots[35][30] = 10
  const oversized = receipt(definition, request, original, slots)
  expect(Buffer.byteLength(JSON.stringify(oversized))).toBe(8193)
  expect(capture(definition, request, original)).toBeUndefined()
  expect(replay(definition, request, oversized)).toBeUndefined()
})

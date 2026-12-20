import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  generateGuestSdk,
  isCanonicalParameterName,
  isCanonicalToolName,
  parseJsonSchema,
  parseToolDescriptor,
  parseToolDescriptors,
  validateToolArguments,
  validateToolOutput,
} from '../src/index.ts'
import { canonicalTools, expectCode, plain, readFileTool, writeFileTool, echoTool } from './fixtures.mjs'

test('read-only opt-in omits typed optional nulls without weakening required or unknown fields', () => {
  const args = Object.freeze({ path: 'a.txt', limit: null })
  const d = parseToolDescriptor({ ...readFileTool, omitNullOptionals: true })
  assert.deepEqual(plain(validateToolArguments(d, args)), { path: 'a.txt' })
  assert.equal(args.limit, null)
  assert.throws(() => validateToolArguments(parseToolDescriptor(readFileTool), args))
  assert.throws(() => validateToolArguments(d, { path: null }))
  assert.throws(() => validateToolArguments(d, { path: 'a', unknown: null }))
  assert.throws(() => validateToolArguments(d, { path: 'a', limit: 0 }))
  assert.throws(() => parseToolDescriptor({ ...writeFileTool, omitNullOptionals: true }))
})

test('keeps enum and explicit null semantics through TypeScript and native validation', () => {
  const action = { type: 'string', enum: ['claim', 'edit'] }
  const details = { anyOf: [{ type: 'null' }, { type: 'string', minLength: 1 }] }
  const descriptor = parseToolDescriptor({
    ...readFileTool, omitNullOptionals: true,
    inputSchema: { type: 'object', properties: { action, details }, required: ['action'] },
  })
  action.enum[0] = 'unknown'
  assert.deepEqual(plain(validateToolArguments(descriptor, { action: 'claim', details: null })),
    { action: 'claim', details: null })
  const sdk = generateGuestSdk([descriptor]).typescript
  assert.match(sdk, /"claim" \| "edit"/u)
  assert.match(sdk, /null \| string/u)
  assert.throws(() => validateToolArguments(descriptor, { action: 'unknown' }))
  assert.throws(() => validateToolArguments(descriptor, { action: 'edit', details: 42 }))
  for (const invalid of [{ anyOf: [] }, { anyOf: [null] }, { type: 'string', enum: [1] },
    { type: 'string', enum: ['x', 'x'] }, { anyOf: [{ type: 'string' }], other: 1 }])
    expectCode(() => parseJsonSchema(invalid), 'INVALID_SCHEMA')
  const cyclic = { anyOf: [] }
  cyclic.anyOf.push(cyclic)
  expectCode(() => parseJsonSchema(cyclic), 'INVALID_SCHEMA')
})

test('descriptors are validated strictly and normalize objects to closed by default', () => {
  const descriptor = parseToolDescriptor(readFileTool)
  assert.equal(descriptor.name, 'read_file')
  assert.equal(descriptor.effect, 'read')
  assert.equal(descriptor.concurrencySafe, true)
  assert.equal(descriptor.inputSchema.additionalProperties, false)
  assert.deepEqual(plain(descriptor.inputSchema.required), ['path'])
  assert.equal(descriptor.outputSchema.type, 'object')
  assert.equal(descriptor.outputSchema.additionalProperties, false)
  assert.ok(Object.isFrozen(descriptor))
  const parsed = parseToolDescriptors(canonicalTools)
  assert.equal(parsed.length, 2)
  assert.ok(Object.isFrozen(parsed))

  assert.equal(isCanonicalToolName('read_file'), true)
  assert.equal(isCanonicalToolName('a0_b'), true)
  for (const bad of ['Read_file', 'read-file', 'read.file', '', '_read', 'a'.repeat(65), 'constructor', 'prototype', '__proto__']) {
    assert.equal(isCanonicalToolName(bad), false, bad)
    expectCode(() => parseToolDescriptor({ ...readFileTool, name: bad }), bad.startsWith('Read') || bad.includes('-') || bad.includes('.') || bad.length > 64 || bad.startsWith('_') ? 'INVALID_NAME' : 'INVALID_NAME')
  }
  assert.equal(isCanonicalParameterName('snake_case'), true)
  assert.equal(isCanonicalParameterName('_private2'), true)
  for (const bad of ['constructor', 'prototype', '__proto__', 'hyphen-name', '1st', '', 'a'.repeat(65)]) {
    assert.equal(isCanonicalParameterName(bad), false, bad)
  }
})

test('descriptor metadata must be explicit and unknown fields or effects are rejected', () => {
  const withoutConcurrency = { ...readFileTool }
  delete withoutConcurrency.concurrencySafe
  expectCode(() => parseToolDescriptor(withoutConcurrency), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, concurrencySafe: 'yes' }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, effect: 'readonly' }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, effect: 'allow' }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, effect: undefined }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, approval: 'always' }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, description: '' }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, description: 'bad\uD800' }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, description: 'x'.repeat(4097) }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor(null), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptor({ ...readFileTool, inputSchema: { type: 'string' } }), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptors({}), 'INVALID_DESCRIPTOR')
  expectCode(() => parseToolDescriptors([readFileTool, readFileTool]), 'INVALID_DESCRIPTOR')
  for (const effect of ['write', 'execute', 'unclassified']) {
    assert.equal(parseToolDescriptor({ ...readFileTool, effect }).effect, effect)
  }
})

test('JSON Schema subset rejects unsupported keywords, malformed bounds and dangerous parameter names', () => {
  const withSchema = (inputSchema) => ({ ...readFileTool, inputSchema })
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', patternProperties: {} })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { path: { type: 'string', format: 'uri' } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { path: { type: 'string', pattern: '.*' } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { path: { type: ['string', 'null'] } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { path: {} } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { path: { type: 'string', minLength: 3, maxLength: 2 } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { limit: { type: 'integer', minimum: 5, maximum: 2 } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { limit: { type: 'integer', minimum: Number.NaN } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { list: { type: 'array' } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { list: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 1 } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { path: { type: 'string' } }, required: ['missing'] })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { path: { type: 'string' } }, required: ['path', 'path'] })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { path: { type: 'string' } }, additionalProperties: { type: 'string' } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { constructor: { type: 'string' } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { ['__proto__']: { type: 'string' } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { prototype: { type: 'string' } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { 'bad-name': { type: 'string' } } })), 'INVALID_SCHEMA')
  expectCode(() => parseToolDescriptor(withSchema({ type: 'object', properties: { good: null } })), 'INVALID_SCHEMA')
  const cyclic = { type: 'object', properties: {} }
  cyclic.properties.self = cyclic
  expectCode(() => parseJsonSchema(cyclic), 'INVALID_SCHEMA')
  assert.deepEqual(plain(parseJsonSchema({ type: 'null' })), { type: 'null' })
  assert.deepEqual(plain(parseJsonSchema({ type: 'boolean' })), { type: 'boolean' })
  assert.deepEqual(plain(parseToolDescriptor(echoTool).inputSchema.properties.value), {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: true,
  })
})

test('arguments are validated per descriptor with closed objects and exact bounds', () => {
  const read = parseToolDescriptor(readFileTool)
  assert.deepEqual(plain(validateToolArguments(read, { path: 'a.txt' })), { path: 'a.txt' })
  assert.deepEqual(plain(validateToolArguments(read, { path: 'a.txt', limit: 10 })), { path: 'a.txt', limit: 10 })
  expectCode(() => validateToolArguments(read, {}), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, { path: 'a.txt', extra: true }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, { path: '' }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, { path: 'x'.repeat(129) }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, { path: 7 }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, { path: 'a', limit: 1.5 }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, { path: 'a', limit: 0 }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, { path: 'a', limit: 11 }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, { path: 'a', limit: '2' }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(read, []), 'INVALID_VALUE')
  expectCode(() => validateToolArguments(read, null), 'INVALID_VALUE')
  expectCode(() => validateToolArguments(read, { path: 'ok', bad: Number.NaN }), 'INVALID_VALUE')
  expectCode(() => validateToolArguments(read, { path: 'ok', bad: undefined }), 'INVALID_VALUE')
  expectCode(() => validateToolArguments(read, { path: 'x'.repeat(20) }, { maxOutputBytes: 10 }), 'LIMIT_EXCEEDED')
  const echo = parseToolDescriptor(echoTool)
  assert.deepEqual(plain(validateToolArguments(echo, { value: { anything: [1, 2, { deep: true }] } })), {
    value: { anything: [1, 2, { deep: true }] },
  })
  const open = parseToolDescriptor({
    ...readFileTool,
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: true },
  })
  assert.deepEqual(plain(validateToolArguments(open, { path: 'a', anything: [1, 2] })), { path: 'a', anything: [1, 2] })
  const nested = parseToolDescriptor({
    name: 'configure',
    description: 'Nested closed object.',
    effect: 'write',
    concurrencySafe: false,
    inputSchema: {
      type: 'object',
      properties: {
        options: {
          type: 'object',
          properties: { enabled: { type: 'boolean' }, mode: { type: 'string', minLength: 1, maxLength: 3 } },
          required: ['enabled'],
        },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2 },
        nullable: { type: 'null' },
        ratio: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['options'],
    },
  })
  assert.doesNotThrow(() => validateToolArguments(nested, { options: { enabled: true, mode: 'on' }, tags: ['a'], nullable: null, ratio: 0.5 }))
  expectCode(() => validateToolArguments(nested, { options: { enabled: true, surprise: 1 } }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(nested, { options: {} }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(nested, { options: { enabled: true }, tags: [] }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(nested, { options: { enabled: true }, tags: ['a', 'b', 'c'] }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(nested, { options: { enabled: true }, tags: [1] }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(nested, { options: { enabled: true }, ratio: 1.1 }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(nested, { options: { enabled: 'true' } }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolArguments(nested, { options: { enabled: true }, nullable: 0 }), 'SCHEMA_MISMATCH')
})

test('output schemas are enforced and outputs are deep-copied JSON', () => {
  const read = parseToolDescriptor(readFileTool)
  const value = { content: 'hello', lines: 1 }
  const validated = validateToolOutput(read, value)
  assert.deepEqual(plain(validated), value)
  assert.notEqual(validated, value)
  assert.equal(Object.getPrototypeOf(validated), null)
  assert.deepEqual(plain(validateToolOutput(read, { content: 'x' })), { content: 'x' })
  expectCode(() => validateToolOutput(read, { content: 'x', extra: true }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolOutput(read, {}), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolOutput(read, { content: 4 }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolOutput(read, { content: 'x', lines: -1 }), 'SCHEMA_MISMATCH')
  expectCode(() => validateToolOutput(read, { content: 'x', bad: Number.NaN }), 'INVALID_VALUE')
  const cyclic = {}
  cyclic.self = cyclic
  expectCode(() => validateToolOutput(read, cyclic), 'INVALID_VALUE')
  expectCode(() => validateToolOutput(read, { content: 'x'.repeat(50) }, { maxOutputBytes: 20 }), 'LIMIT_EXCEEDED')
  const write = parseToolDescriptor(writeFileTool)
  assert.equal(write.outputSchema, undefined)
  assert.deepEqual(plain(validateToolOutput(write, { paths: ['a', 'b'], nested: { ok: true } })), { paths: ['a', 'b'], nested: { ok: true } })
  expectCode(() => validateToolOutput(write, undefined), 'INVALID_VALUE')
})

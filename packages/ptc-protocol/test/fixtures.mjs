import assert from 'node:assert/strict'
import { PtcValidationError } from '../src/index.ts'

export const readFileTool = {
  name: 'read_file',
  description: 'Read a UTF-8 text file from the workspace.',
  effect: 'read',
  concurrencySafe: true,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1, maxLength: 128 },
      limit: { type: 'integer', minimum: 1, maximum: 10 },
    },
    required: ['path'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      content: { type: 'string' },
      lines: { type: 'integer', minimum: 0 },
    },
    required: ['content'],
  },
}

export const writeFileTool = {
  name: 'write_file',
  description: 'Write text to a workspace file.',
  effect: 'write',
  concurrencySafe: false,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
      text: { type: 'string' },
    },
    required: ['path', 'text'],
  },
}

export const echoTool = {
  name: 'echo',
  description: 'Return a structured value copied from args.value.',
  effect: 'unclassified',
  concurrencySafe: false,
  inputSchema: {
    type: 'object',
    properties: { value: { type: 'object', additionalProperties: true } },
    required: ['value'],
  },
}

export const canonicalTools = [readFileTool, writeFileTool]

export function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

export function expectCode(fn, code) {
  let error
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof PtcValidationError, `expected PtcValidationError(${code}), got ${error}`)
  assert.equal(error.code, code, error.message)
  return error
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function flush() {
  return new Promise((resolve) => setImmediate(resolve))
}

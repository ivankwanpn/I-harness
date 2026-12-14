import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { CodeModeError, createCodeMode } from '@ih-neo/code-mode'

const listing = { id: 'files', tool: 'find_files', args: { query: 'notes' } }
const file = { $ref: 'files', path: ['items', 0, 'path'] }
const open = { id: 'open', tool: 'read_file', args: { path: file } }
const plan = { steps: [listing, open] }
const names = ['notes.txt', 'run.ts']

function find({ args }) {
  const items = names.filter((path) => path.includes(args.query)).map((path) => ({ path }))
  return { content: JSON.stringify({ items }) }
}

function setup(search = find) {
  const activity = []
  const options = {
    tools: [
      { name: 'find_files', effect: 'read', execute: search },
      {
        name: 'read_file',
        effect: 'read',
        execute({ args }) {
          activity.push(args.path)
          return { content: 'File not granted', errorCode: 'ACCESS_DENIED' }
        },
      },
    ],
    authorize({ id }) {
      activity.push(id)
      return 'allow'
    },
  }
  return { mode: createCodeMode(options), options, activity }
}

describe('closed host grants', () => {
  it('has no fallback for an absent approver or executor, wrong effect, duplicate or unknown grant', () => {
    const { options } = setup()
    const read = options.tools[1]
    const invalid = [
      { tools: options.tools },
      { ...options, authorize: true },
      { ...options, tools: [read, read] },
      { ...options, tools: [{ ...read, effect: 'write' }] },
      { ...options, tools: [{ ...read, effect: 'execute' }] },
      { ...options, tools: [{ ...read, effect: undefined }] },
      { ...options, tools: [{ ...read, execute: null }] },
      { ...options, tools: [{ ...read, name: 'run_command' }] },
      { ...options, tools: [{ ...read, name: 'edit_file' }] },
      { ...options, tools: [{ ...read, name: 'code_mode' }] },
      { ...options, tools: [{ ...read, name: 'toString' }] },
      { ...options, tools: [{ ...read, confirmEachCall: false }] },
      { ...options, tools: new Array(1) },
    ]
    for (const config of invalid) {
      expect(() => createCodeMode(config)).toThrowError(expect.objectContaining({ code: 'INVALID_HOST' }))
    }
    const empty = createCodeMode({ ...options, tools: [] })
    expect(() => empty.preview(plan)).toThrowError(expect.objectContaining({ code: 'TOOL_NOT_ALLOWED' }))
  })

  it('rejects the entire declaration before approval on any invalid step', async () => {
    const { mode, activity } = setup()
    const wrong = [
      [{ ...open, tool: 'review_read', args: { id: 'test' } }, 'TOOL_NOT_ALLOWED'],
      [{ ...open, tool: 'READ_FILE' }, 'TOOL_NOT_ALLOWED'],
      [{ ...open, tool: file }, 'TOOL_NOT_ALLOWED'],
      [{ ...open, tool: 'run_command' }, 'TOOL_NOT_ALLOWED'],
      [{ ...open, tool: '__proto__' }, 'TOOL_NOT_ALLOWED'],
      [{ ...open, id: listing.id }, 'INVALID_PLAN'],
      [{ ...open, id: 'constructor' }, 'INVALID_PLAN'],
      [{ ...open, id: 'read()' }, 'INVALID_PLAN'],
      [{ ...open, id: 'x'.repeat(65) }, 'INVALID_PLAN'],
      [{ ...open, approved: true }, 'INVALID_PLAN'],
      [{ ...open, args: {} }, 'INVALID_ARGUMENTS'],
      [{ ...open, args: { path: file, command: 'unexpected' } }, 'INVALID_ARGUMENTS'],
      [{ ...open, args: { path: file, inline: 'yes' } }, 'INVALID_ARGUMENTS'],
      [{ ...open, args: { path: file, offset: Number.MAX_SAFE_INTEGER + 1 } }, 'INVALID_ARGUMENTS'],
      [{ ...open, args: { path: file, offset: -0 } }, 'INVALID_ARGUMENTS'],
      [{ ...open, args: { path: null } }, 'INVALID_ARGUMENTS'],
      [{ ...open, args: { path: '\udfff' } }, 'INVALID_ARGUMENTS'],
      [{ ...open, args: { path: { $ref: 'open', path: ['path'] } } }, 'INVALID_REFERENCE'],
      [{ ...open, args: { path: { $ref: 'later', path: ['path'] } } }, 'INVALID_REFERENCE'],
      [{ ...open, args: { path: { ...file, extra: 'fallback' } } }, 'INVALID_REFERENCE'],
    ]
    for (const [bad, code] of wrong) {
      const input = { steps: [listing, bad, { ...listing, id: 'later' }] }
      expect(() => mode.preview(input)).toThrowError(CodeModeError)
      await expect(mode.run(input)).rejects.toMatchObject({ code, stepIndex: 1, message: code })
    }
    expect(activity).toEqual([])
  })

  it('rejects program text, sparse lists, overrides and arguments outside the plan budget', async () => {
    const { mode, activity } = setup()
    const inputs = [
      'return files()',
      { code: 'return files()' },
      { ...plan, tools: [] },
      { ...plan, maxSteps: 99 },
      { ...plan, results: { files: find(listing) } },
      { steps: [] },
      { steps: new Array(1) },
      { steps: new Array(2 ** 32 - 1) },
      { steps: Object.assign([listing], { extra: true }) },
      { steps: [{ ...listing, args: { query: '漢'.repeat(22_000) } }] },
      { steps: [{ ...listing, args: { query: '\n'.repeat(33_000) } }] },
      { steps: [open, listing] },
    ]
    for (const input of inputs) await expect(mode.run(input)).rejects.toBeInstanceOf(CodeModeError)
    await expect(mode.run(plan, {})).rejects.toMatchObject({ code: 'INVALID_SIGNAL' })
    expect(activity).toHaveLength(0)
  })

  it('accepts exactly the input byte budget and refuses one extra byte before any call', async () => {
    const { mode, activity } = setup()
    const steps = Array.from({ length: 32 }, (_, i) => ({ ...listing, id: 'file' + i }))
    const input = { steps }
    const last = steps.at(-1)
    last.args = { query: '漢\n' }
    last.args.query += 'x'.repeat(65_536 - Buffer.byteLength(JSON.stringify(input)))
    expect(mode.preview(input).steps).toHaveLength(32)
    last.args.query += 'x'
    await expect(mode.run(input)).rejects.toMatchObject({ code: 'INVALID_PLAN', stepIndex: 31 })
    expect(activity).toEqual([])
  })

  it('requires a positive safe integer when a host opts in to a step limit', () => {
    const { options } = setup()
    for (const maxSteps of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, '16', true]) {
      expect(() => createCodeMode({ ...options, maxSteps })).toThrowError(
        expect.objectContaining({ code: 'INVALID_HOST' }),
      )
    }
  })

  it('never calls getters, proxy traps, callbacks or custom serialization in a declaration', () => {
    const { mode, activity } = setup()
    let touched = 0
    const touch = () => { touched++; throw Error('unexpected execution') }
    const getter = Object.defineProperty({}, 'path', { enumerable: true, get: touch })
    const proxy = new Proxy(file, { get: touch, getOwnPropertyDescriptor: touch, ownKeys: touch })
    const cycle = {}
    cycle.path = cycle
    const args = [
      getter,
      { path: proxy },
      { path: touch },
      { path: { toJSON: touch } },
      { path: 'notes', [Symbol('hidden')]: 'extra' },
      Object.create({ path: 'notes' }),
      Object.defineProperty({ path: 'notes' }, 'offset', { value: 0 }),
      cycle,
    ]
    for (const value of args)
      expect(() => mode.preview({ steps: [listing, { ...open, args: value }] })).toThrow(CodeModeError)
    const sparse = Object.defineProperty([listing], 0, { get: touch })
    expect(() => mode.preview({ steps: sparse })).toThrow(CodeModeError)
    expect(() => mode.preview(new Proxy(plan, { getPrototypeOf: touch }))).toThrow(CodeModeError)
    expect(touched).toBe(0)
    expect(activity).toEqual([])
  })
})

describe('original field boundaries', () => {
  it('rejects expressions, prototype properties and ambiguous array indexes before execution', async () => {
    const { mode, activity } = setup()
    for (const path of [
      [], 'items[0].path', ['items.0.path'], ['items', '0', 'path'], ['items', -1], ['items', 0.5],
      ['items', -0], ['items', null], ['__proto__'], ['prototype'], ['constructor'], ['hasOwnProperty'],
      new Array(1), Array(17).fill('a'),
    ]) {
      const args = { path: { ...file, path } }
      await expect(mode.run({ steps: [listing, { ...open, args }] })).rejects.toMatchObject({
        code: 'INVALID_REFERENCE', stepIndex: 1,
      })
    }
    expect(activity).toEqual([])
  })

  it('requires an own field with the destination type, never array metadata or a second reference', async () => {
    for (const [path, code] of [
      [['items', 'length'], 'REFERENCE_UNAVAILABLE'],
      [['items', 3], 'REFERENCE_UNAVAILABLE'],
      [[0], 'REFERENCE_UNAVAILABLE'],
      [['items', 0, 'path', 0], 'REFERENCE_UNAVAILABLE'],
      [['items', 0], 'INVALID_ARGUMENTS'],
    ]) {
      const { mode, activity } = setup()
      const report = await mode.run({ steps: [listing, { ...open, args: { path: { ...file, path } } }] })
      expect(report.steps[1]).toMatchObject({ code, status: 'failed', dispatched: false })
      expect(activity).toEqual(['files'])
    }
    for (const path of [file, null, 9, 'a'.repeat(65_537)]) {
      const { mode, activity } = setup(() => ({ content: JSON.stringify({ items: [{ path }] }) }))
      const report = await mode.run(plan)
      expect(report.steps[1]).toMatchObject({ code: 'INVALID_ARGUMENTS', dispatched: false })
      expect(activity).toEqual(['files'])
    }
  })

  it('validates expanded size even for individually valid referenced strings', async () => {
    const path = 'a'.repeat(35_000)
    const { mode, activity } = setup(() => ({ content: JSON.stringify({ items: [{ path }] }) }))
    const report = await mode.run({ steps: [listing, { ...open, args: { path: file, version: file } }] })
    expect(report.steps[1]).toMatchObject({ status: 'failed', code: 'INVALID_ARGUMENTS', dispatched: false })
    expect(activity).toEqual(['files'])
  })

  it('rejects malformed replies and never promotes a thenable to a trusted reply', async () => {
    let touched = false
    const touch = () => { touched = true; throw Error('unexpected invocation') }
    for (const raw of [
      null, 'notes', {}, { content: 3 }, { content: '\ud800' }, { content: 'x'.repeat(1_048_577) },
      { content: '{}', errorCode: '' }, { content: '{}', errorCode: 'bad code' }, { content: '{}', ok: false },
      { content: '{}', then: touch }, new Proxy({ content: '{}' }, { get: touch }),
      Object.defineProperty({}, 'content', { enumerable: true, get: touch }),
    ]) {
      const { mode, activity } = setup(() => raw)
      const report = await mode.run(plan)
      expect(report.status).toBe('failed')
      expect(report.steps[0]).toMatchObject({ status: 'failed', dispatched: true, code: 'INVALID_RESULT' })
      expect(report.steps[1].status).toBe('skipped')
      expect(Object.keys(report.results)).toEqual([])
      expect(activity).toEqual(['files'])
    }
    expect(touched).toBe(false)
  })
})

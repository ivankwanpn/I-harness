import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createCodeMode, previewCodeModeRun } from '@ih-neo/code-mode'

const path = 'src/example.ts'
const source = '試閱\nexport const hours = 24\n'
const bytes = Buffer.from(source)
const version = createHash('sha256').update(bytes).digest('hex')
const offset = bytes.indexOf('export')
const query = { id: 'hit', tool: 'search_text', args: { pattern: 'export', limit: 1 } }
function hit(field) {
  return { $ref: 'hit', path: ['matches', 0, field] }
}
const read = {
  id: 'page',
  tool: 'read_file',
  args: { path: hit('path'), version: hit('version'), offset: hit('offset'), maxBytes: 6 },
}
const next = {
  id: 'rest',
  tool: 'read_file',
  args: {
    path: { $ref: 'page', path: ['path'] },
    version: hit('version'),
    offset: { $ref: 'page', path: ['nextOffset'] },
  },
}
const plan = { steps: [query, read, next] }

// A standalone host over one in-memory file. All offsets refer to the actual
// UTF-8 bytes. A stale version or a bad path causes an ordinary tool refusal.
function search({ args }) {
  const at = bytes.indexOf(args.pattern)
  const matches = at < 0 ? [] : [{ path, version, offset: at }]
  return { content: JSON.stringify({ matches }, null, 2) }
}

function page({ args }) {
  if (args.path !== path || args.version !== version) return { content: 'Stale file', errorCode: 'FILE_CHANGED' }
  const start = args.offset ?? 0
  const end = Math.min(bytes.length, start + (args.maxBytes ?? bytes.length))
  return {
    content: JSON.stringify({
      path,
      version,
      offset: start,
      content: bytes.toString('utf8', start, end),
      ...(end < bytes.length && { nextOffset: end }),
    }),
  }
}

function host(decide = () => 'allow', searchText = search, readFile = page) {
  const approvals = []
  const dispatches = []
  const tool = (name, run) => ({
    name,
    effect: 'read',
    execute(call, signal) {
      dispatches.push(call)
      return run(call, signal)
    },
  })
  const options = {
    tools: [tool('search_text', searchText), tool('read_file', readFile)],
    authorize(call, signal) {
      approvals.push(call)
      return decide(call, signal)
    },
  }
  return { mode: createCodeMode(options), options, approvals, dispatches }
}

describe('long plans and host-selected limits', () => {
  function windows() {
    const reads = Array.from({ length: bytes.length - offset }, (_, i) => ({
      ...read, id: 'page' + i, args: { ...read.args, offset: offset + i },
    }))
    return { steps: [query, ...reads] }
  }

  it('runs every step by default and decodes one large shared source only once per run', async () => {
    const input = windows()
    const original = JSON.parse(search(query).content)
    const content = JSON.stringify({ ...original, preview: 'x'.repeat(800_000) })
    const { mode, approvals, dispatches } = host(undefined, () => ({ content }))
    const checked = mode.preview(input)
    expect(checked.steps.length).toBeGreaterThan(16)
    expect(checked.steps).toEqual(input.steps)
    const parse = vi.spyOn(JSON, 'parse')
    let report
    try {
      report = await mode.run(checked)
      expect(parse.mock.calls.filter(([raw]) => raw === content)).toHaveLength(1)
    } finally {
      parse.mockRestore()
    }
    expect(report.status).toBe('completed')
    expect(report.results.hit.content).toBe(content)
    expect(approvals).toHaveLength(input.steps.length)
    expect(dispatches).toEqual(approvals)
    expect(report.steps.map((s) => s.id)).toEqual(input.steps.map((s) => s.id))
    const rows = previewCodeModeRun(report, 8)
    expect(rows).toHaveLength(input.steps.length)
    expect(rows[0].output).toEqual({ bytes: Buffer.byteLength(content), text: content.slice(0, 8), truncated: true })
    expect(rows.at(-1).output.text).toBe(report.results[rows.at(-1).id].content.slice(0, 8))
    for (const [i, step] of input.steps.slice(1).entries()) {
      expect(JSON.parse(report.results[step.id].content)).toMatchObject({
        path, version, offset: offset + i, content: bytes.toString('utf8', offset + i, offset + i + 6),
      })
    }
  })

  it('reports a late bad selection only at its own step and marks the whole remaining tail skipped', async () => {
    const { mode, approvals, dispatches } = host()
    const input = windows()
    input.steps[18].args.path = { $ref: 'hit', path: ['matches', 1, 'path'] }
    const report = await mode.run(input)
    expect(report.status).toBe('failed')
    expect(report.steps).toHaveLength(input.steps.length)
    expect(report.steps.slice(0, 18).every((s) => s.status === 'completed')).toBe(true)
    expect(report.steps[18]).toMatchObject({ status: 'failed', code: 'REFERENCE_UNAVAILABLE', dispatched: false })
    expect(report.steps.slice(19).every((s) => s.status === 'skipped' && !s.dispatched)).toBe(true)
    expect(Object.keys(report.results)).toEqual(input.steps.slice(0, 18).map((s) => s.id))
    expect(approvals).toHaveLength(18)
    expect(dispatches).toHaveLength(18)
  })

  it('stops on revocation after more than sixteen reads without granting the rest of the plan', async () => {
    const input = windows()
    const { mode, approvals, dispatches } = host((call) => call.id === 'page18' ? 'deny' : 'allow')
    const report = await mode.run(input)
    expect(report.status).toBe('denied')
    expect(approvals.at(-1).id).toBe('page18')
    expect(dispatches.at(-1).id).toBe('page17')
    expect(report.results.page17).toEqual(page(dispatches.at(-1)))
    expect(report.results).not.toHaveProperty('page18')
    expect(report.steps[19]).toMatchObject({ status: 'denied', dispatched: false, code: 'APPROVAL_DENIED' })
    expect(report.steps.slice(20).every((s) => s.status === 'skipped')).toBe(true)
  })

  it('rejects an over-limit plan in full and accepts exactly the configured count on every run', async () => {
    const { options, approvals, dispatches } = host()
    const settings = { ...options, maxSteps: 17 }
    const mode = createCodeMode(settings)
    settings.maxSteps = 100
    const input = windows()
    const failure = { code: 'STEP_LIMIT_EXCEEDED', stepIndex: 17 }
    expect(() => mode.preview(input)).toThrowError(expect.objectContaining(failure))
    await expect(mode.run(input)).rejects.toMatchObject(failure)
    expect(approvals).toHaveLength(0)
    expect(dispatches).toHaveLength(0)
    const checked = mode.preview({ steps: input.steps.slice(0, 17) })
    for (let i = 0; i < 2; i++) {
      const report = await mode.run(checked)
      expect(report.status).toBe('completed')
      expect(report.steps).toHaveLength(17)
    }
    expect(dispatches).toHaveLength(34)
  })
})

describe('immutable plans, real results and fresh grants', () => {
  it('chains a search and two versioned pages using the original bytes, without an intermediate request', async () => {
    const { mode, approvals, dispatches } = host()
    const input = structuredClone(plan)
    const checked = mode.preview(input)
    expect(checked).toStrictEqual(plan)
    expect(approvals).toHaveLength(0)
    expect(dispatches).toHaveLength(0)
    input.steps[1].args.path.path.pop()
    expect(() => checked.steps[1].args.path.path.pop()).toThrow()
    const signal = new AbortController().signal
    const report = await mode.run(checked, signal)
    expect(report.status).toBe('completed')
    expect(approvals).toEqual([
      query,
      { id: 'page', tool: 'read_file', args: { path, version, offset, maxBytes: 6 } },
      { id: 'rest', tool: 'read_file', args: { path, version, offset: offset + 6 } },
    ])
    for (const [i, call] of dispatches.entries()) {
      expect(call).toBe(approvals[i])
      expect(Object.isFrozen(call.args)).toBe(true)
      expect(report.steps[i]).toStrictEqual({
        ...plan.steps[i], resolvedArgs: call.args, dispatched: true, status: 'completed',
      })
    }
    expect(dispatches).toHaveLength(3)
    expect(report.results.hit).toStrictEqual(search(query))
    expect(JSON.parse(report.results.page.content).content).toBe('export')
    expect(JSON.parse(report.results.rest.content).content).toBe(' const hours = 24\n')
    expect(() => { report.results.hit.content = 'changed' }).toThrow()
    expect(() => { report.steps[1].resolvedArgs.offset = 0 }).toThrow()
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('snapshots the plan and handlers before approval and retains detached content', async () => {
    const reply = search(query)
    const input = structuredClone(plan)
    const gate = Promise.withResolvers()
    const { mode, options, dispatches } = host(
      (call) => {
        if (call.id === 'page') reply.content = 'changed'
        return gate.promise
      },
      () => reply,
    )
    const pending = mode.run(input)
    options.tools[1].execute = () => { throw Error('replacement') }
    options.authorize = () => 'deny'
    input.steps[1].args.path = 'other'
    input.steps.pop()
    gate.resolve('allow')
    const report = await pending
    expect(report.status).toBe('completed')
    expect(report.results.hit).toEqual(search(query))
    expect(dispatches.map((c) => c.id)).toEqual(['hit', 'page', 'rest'])
  })

  it('reopens JSON for display without invoking tools or carrying over approvals or results', async () => {
    const first = host()
    const checked = first.mode.preview(plan)
    const saved = JSON.parse(JSON.stringify(await first.mode.run(checked)))
    const rows = previewCodeModeRun(saved, 8)
    expect(rows[0].output).toEqual({
      text: saved.results.hit.content.slice(0, 8),
      bytes: Buffer.byteLength(saved.results.hit.content),
      truncated: true,
    })
    expect(first.approvals).toHaveLength(3)
    expect(first.dispatches).toHaveLength(3)
    const cold = host(() => 'deny')
    await expect(cold.mode.run(saved)).rejects.toMatchObject({ code: 'INVALID_PLAN' })
    const again = await cold.mode.run(JSON.parse(JSON.stringify(checked)))
    expect(again.status).toBe('denied')
    expect(cold.approvals).toEqual([query])
    expect(cold.dispatches).toHaveLength(0)
    expect(Object.keys(again.results)).toEqual([])
    expect(previewCodeModeRun(again).map((row) => row.status)).toEqual(['denied', 'skipped', 'skipped'])
    const narrower = createCodeMode({ ...cold.options, tools: cold.options.tools.slice(0, 1) })
    await expect(narrower.run(checked)).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED', stepIndex: 1 })
    expect(cold.approvals).toHaveLength(1)
  })

  it('keeps UTF-8 previews separate from original text and handles non-JSON responses', async () => {
    const { mode } = host(undefined, () => ({ content: 'A漢🦉!' }))
    const report = await mode.run(plan)
    expect(report.steps[1]).toMatchObject({ code: 'REFERENCE_UNAVAILABLE', dispatched: false })
    expect(report.results.hit.content).toBe('A漢🦉!')
    for (const [limit, text] of [[0, ''], [2, 'A'], [7, 'A漢'], [8, 'A漢🦉'], [9, 'A漢🦉!']]) {
      const rows = previewCodeModeRun(report, limit)
      expect(rows[0].output).toEqual({ bytes: 9, text, truncated: limit < 9 })
      expect(rows[1]).not.toHaveProperty('output')
      expect(rows[2]).not.toHaveProperty('output')
      expect(Object.isFrozen(rows[0].output)).toBe(true)
    }
    expect(() => previewCodeModeRun(report, -1)).toThrow(RangeError)
  })

  it('binds a file selected from a directory to the original proposal revision', async () => {
    const files = new Map([['notes.txt', 'Example notes'], ['example.ts', source]])
    const revision = createHash('sha1').update(JSON.stringify([...files])).digest('hex')
    const mode = createCodeMode({
      authorize: ({ args }) => args.path && !files.has(args.path) ? 'deny' : 'allow',
      tools: [
        {
          name: 'list_directory', effect: 'read',
          execute() {
            const entries = [...files.keys()].map((name) => ({ name, kind: 'file' }))
            return { content: JSON.stringify({ revision, entries }) }
          },
        },
        {
          name: 'find_files', effect: 'read',
          execute({ args }) {
            const items = [...files.keys()].filter((path) => path.includes(args.query)).map((path) => ({ path }))
            return { content: JSON.stringify({ revision, items }) }
          },
        },
        {
          name: 'read_file', effect: 'read',
          execute({ args }) {
            if (args.revision !== revision) return { content: 'Stale revision', errorCode: 'FILE_CHANGED' }
            return { content: JSON.stringify({ ...args, content: files.get(args.path) }) }
          },
        },
      ],
    })
    const report = await mode.run({
      steps: [
        { id: 'dir', tool: 'list_directory', args: {} },
        { id: 'find', tool: 'find_files', args: { query: { $ref: 'dir', path: ['entries', 1, 'name'] } } },
        {
          id: 'file', tool: 'read_file',
          args: {
            path: { $ref: 'find', path: ['items', 0, 'path'] },
            revision: { $ref: 'dir', path: ['revision'] },
          },
        },
      ],
    })
    expect(report.status).toBe('completed')
    expect(JSON.parse(report.results.file.content)).toEqual({ path: 'example.ts', revision, content: source })
  })

  it('passes a whole review cursor and reads the matched bytes at offset zero', async () => {
    const selections = new Map([['one', Buffer.from('春天')], ['two', Buffer.from('春雨')]])
    const entries = [...selections.keys()]
    const seen = []
    const mode = createCodeMode({
      tools: [
        {
          name: 'review_search', effect: 'read',
          execute({ args }) {
            const i = args.cursor ? entries.indexOf(args.cursor.id) : 0
            const id = entries[i]
            const offset = selections.get(id).indexOf(args.query, args.cursor?.offset)
            const matches = offset < 0 ? [] : [{ id, offset, bytes: Buffer.byteLength(args.query) }]
            const nextCursor = entries[i + 1] && { id: entries[i + 1], offset: 0 }
            return { content: JSON.stringify({ matches, nextCursor }) }
          },
        },
        {
          name: 'review_read', effect: 'read',
          execute({ args: { id, offset, maxBytes } }) {
            const content = selections.get(id).toString('utf8', offset, offset + maxBytes)
            return { content: JSON.stringify({ id, offset, content }) }
          },
        },
      ],
      authorize({ args }) {
        seen.push(args)
        return args.id && !selections.has(args.id) ? 'deny' : 'allow'
      },
    })
    const first = { id: 'first', tool: 'review_search', args: { query: '春', limit: 1 } }
    const second = { ...first, id: 'second', args: { ...first.args, cursor: { $ref: 'first', path: ['nextCursor'] } } }
    const match = (key) => ({ $ref: 'second', path: ['matches', 0, key] })
    const selection = {
      id: 'selection', tool: 'review_read',
      args: { id: match('id'), offset: match('offset'), maxBytes: match('bytes') },
    }
    const report = await mode.run({ steps: [first, second, selection] })
    expect(report.status).toBe('completed')
    expect(seen[1].cursor).toEqual({ id: 'two', offset: 0 })
    expect(Object.isFrozen(seen[1].cursor)).toBe(true)
    expect(JSON.parse(report.results.selection.content)).toEqual({ id: 'two', offset: 0, content: '春' })
  })
})

describe('fail closed and retain previous outcomes', () => {
  it('asks about the resolved arguments and stops on a human denial', async () => {
    const { mode, approvals, dispatches } = host(({ args }) => args.path === path ? 'deny' : 'allow')
    const report = await mode.run(plan)
    expect(report.status).toBe('denied')
    expect(approvals[1].args).toEqual({ path, offset, version, maxBytes: 6 })
    expect(dispatches).toEqual([query])
    expect(report.steps.map((step) => step.status)).toEqual(['completed', 'denied', 'skipped'])
    expect(report.steps[1]).toMatchObject({ code: 'APPROVAL_DENIED', dispatched: false })
    expect(report.steps[2]).not.toHaveProperty('resolvedArgs')
    expect(Object.keys(report.results)).toEqual(['hit'])
  })

  it.each([true, undefined, 'approve', { decision: 'allow' }])('requires the exact allow decision (%j)', async (v) => {
    const { mode, dispatches } = host(() => v)
    const report = await mode.run(plan)
    expect(report.steps[0]).toMatchObject({ status: 'denied', code: 'APPROVAL_UNAVAILABLE' })
    expect(dispatches).toHaveLength(0)
  })

  it('records a real host error alongside earlier success and skips dependent reads', async () => {
    const { mode, dispatches } = host()
    const input = structuredClone(plan)
    input.steps[1].args.version = 'obsolete'
    const report = await mode.run(input)
    expect(report.status).toBe('failed')
    expect(report.steps.map((step) => step.status)).toEqual(['completed', 'failed', 'skipped'])
    expect(report.steps[1]).toMatchObject({ dispatched: true, code: 'FILE_CHANGED' })
    expect(report.results.hit).toEqual(search(query))
    expect(report.results.page).toEqual({ errorCode: 'FILE_CHANGED', content: 'Stale file' })
    expect(report.results).not.toHaveProperty('rest')
    expect(dispatches).toHaveLength(2)
  })

  it.each(['approval', 'execute'])('sanitizes a thrown %s error without fabricating a result', async (stage) => {
    const fail = () => { throw Error('internal diagnostic') }
    const { mode } = host((c) => stage === 'approval' && c.id === 'page' ? fail() : 'allow', search, fail)
    const report = await mode.run(plan)
    expect(report.steps[1]).toMatchObject({
      status: 'failed', dispatched: stage === 'execute', code: stage === 'execute' ? 'TOOL_FAILED' : 'APPROVAL_FAILED',
    })
    expect(Object.keys(report.results)).toEqual(['hit'])
    expect(JSON.stringify(report)).not.toContain('internal diagnostic')
  })

  it('fails an unavailable match before asking for or dispatching the read', async () => {
    const { mode, approvals, dispatches } = host()
    const input = structuredClone(plan)
    input.steps[0].args.pattern = 'absent'
    const report = await mode.run(input)
    expect(JSON.parse(report.results.hit.content)).toEqual({ matches: [] })
    expect(report.steps[1]).toMatchObject({ status: 'failed', code: 'REFERENCE_UNAVAILABLE', dispatched: false })
    expect(approvals).toHaveLength(1)
    expect(dispatches).toHaveLength(1)
  })

  it('does not dispatch an already cancelled plan', async () => {
    const { mode, approvals, dispatches } = host()
    const report = await mode.run(plan, AbortSignal.abort('private reason'))
    expect(report.status).toBe('cancelled')
    expect(report.steps.map((s) => s.status)).toEqual(['cancelled', 'skipped', 'skipped'])
    expect(approvals).toHaveLength(0)
    expect(dispatches).toHaveLength(0)
    expect(JSON.stringify(report)).not.toContain('private reason')
  })

  it.each(['approval', 'execute'])('stops during %s and ignores a late settlement', async (stage) => {
    const controller = new AbortController()
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    const pause = (call, signal) => {
      started.resolve(signal)
      return gate.promise
    }
    const { mode, dispatches } = host(
      (c, signal) => stage === 'approval' && c.id === 'page' ? pause(c, signal) : 'allow',
      search,
      pause,
    )
    const pending = mode.run(plan, controller.signal)
    expect(await started.promise).toBe(controller.signal)
    controller.abort(Error('private reason'))
    const report = await pending
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(report.status).toBe('cancelled')
    expect(report.steps[1]).toMatchObject({ status: 'cancelled', dispatched: stage === 'execute' })
    expect(report.steps[2].status).toBe('skipped')
    expect(report.results.hit).toEqual(search(query))
    if (stage === 'approval') gate.resolve('allow')
    else gate.reject(Error('late failure'))
    await Promise.resolve()
    expect(dispatches).toHaveLength(stage === 'execute' ? 2 : 1)
    expect(Object.keys(report.results)).toEqual(['hit'])
    expect(JSON.stringify(report)).not.toContain('private reason')
  })
})

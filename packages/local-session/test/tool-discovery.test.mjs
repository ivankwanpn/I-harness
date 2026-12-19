import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openTextSession, replayTextHistory } from '@ih-neo/core'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sessionToolCatalog } from '../src/deferred-tools.mjs'

const ctx = { signal: new AbortController().signal, inputId: 'turn', start: 1, request: 1, callId: 'call' }
const call = (id, name, args) => ({ id, name, argumentsJson: JSON.stringify(args) })

function journal(prefix = []) {
  const data = structuredClone(prefix)
  const listeners = new Set()
  return {
    data,
    store: {
      sessionId: 'discovery',
      supportsToolFacts: true,
      read: async () => data.slice(),
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async append(after, fact) {
        if (after !== data.length) throw Error('Unexpected revision')
        const record = { revision: after + 1, fact: structuredClone(fact) }
        data.push(record)
        for (const listener of listeners) listener(record)
        return record
      },
    },
  }
}

function fixtures() {
  const execute = vi.fn(async () => ({ content: 'handler ran' }))
  const read = {
    deferred: true,
    effect: 'read',
    requiresLiveAdmission: false,
    definition: {
      name: 'note_read',
      description: 'Read project notes by ID.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: { id: { type: 'string', description: 'Note identifier.' } },
      },
    },
    execute,
  }
  const admin = {
    deferred: true,
    effect: 'write',
    requiresLiveAdmission: true,
    definition: {
      name: 'admin_delete',
      description: 'Delete private administration data.',
      inputSchema: { type: 'object', properties: {} },
    },
    execute: vi.fn(async () => ({ content: 'must not run' })),
  }
  return { read, admin, execute, tools: [read, admin] }
}

it('advertises tool_search and get_tool_details, routes legacy input, and exposes no duplicate or unauthorized names', async () => {
  const { read, admin, execute, tools } = fixtures()
  const catalog = sessionToolCatalog(tools, 3)
  expect(catalog.initial).toEqual([])
  const live = catalog.open(false, 'scoped')
  expect(live.tool.definition.name).toBe('tool_search')
  expect(live.additionalTools.map((tool) => tool.definition.name)).toEqual(['get_tool_details'])
  expect(live.additionalTools[0].concurrencySafe).toBe(true)
  expect(live.tool.concurrencySafe).toBeUndefined()
  expect(live.inputAliases).toEqual({ find_tools: 'tool_search' })
  expect(JSON.stringify([live.tool.definition, ...live.additionalTools.map((tool) => tool.definition)]))
    .not.toMatch(/"name":"(find_tools|search_tools)"/)

  const listed = JSON.parse((await live.tool.execute({ query: 'project notes' }, ctx)).content)
  expect(listed).toEqual({
    items: [{ name: 'note_read', description: 'Read project notes by ID.' }],
    total: 1,
  })
  expect((await live.tool.execute({ names: ['note_read', 'admin_delete', 'missing'] }, ctx)).content)
    .toBe(JSON.stringify({ items: [{ name: 'note_read', description: 'Read project notes by ID.' }], total: 1 }))
  expect((await live.tool.execute({ query: 'private administration' }, ctx)).content)
    .toBe(JSON.stringify({ items: [], total: 0 }))
  expect(execute).not.toHaveBeenCalled()

  const details = live.additionalTools[0]
  const inspected = await details.execute({ name: 'note_read' }, ctx)
  expect(inspected.errorCode).toBeUndefined()
  expect(JSON.parse(inspected.content)).toEqual({
    name: 'note_read',
    description: 'Read project notes by ID.',
    inputSchema: read.definition.inputSchema,
    effect: 'read',
    availability: 'deferred',
  })
  const missing = await details.execute({ name: 'does_not_exist' }, ctx)
  const guessed = await details.execute({ name: 'admin_delete' }, ctx)
  expect(guessed).toEqual(missing)
  expect(guessed).toMatchObject({ errorCode: 'TOOL_NOT_FOUND' })
  expect(JSON.stringify(guessed)).not.toMatch(/admin_delete|private administration/)
  expect((await details.execute({ name: 'note_read', extra: true }, ctx)).errorCode)
    .toBe('INVALID_TOOL_DETAILS_REQUEST')
  expect(execute).not.toHaveBeenCalled()
  expect(admin.execute).not.toHaveBeenCalled()

  const inspectionOnly = sessionToolCatalog(tools, 3).open(false, 'scoped')
  expect((await inspectionOnly.additionalTools[0].execute({ name: 'note_read' }, ctx)).errorCode)
    .toBeUndefined()
  expect(inspectionOnly.takeSelected()).toEqual([])
  expect(execute).not.toHaveBeenCalled()
  expect(live.takeSelected().map((tool) => tool.definition.name)).toEqual(['note_read'])
  expect(live.takeSelected()).toEqual([])
})

it('inspects only direct definitions visible to the current input without selecting or running them', async () => {
  const { tools, read, execute } = fixtures()
  const direct = (name, options = {}) => ({
    ...read, deferred: false, definition: { ...read.definition, name }, ...options,
  })
  const catalog = sessionToolCatalog([...tools,
    direct('always_available'),
    direct('live_only', { requiresLiveAdmission: true }),
    direct('policy_only', { requiredApprovalPolicy: 'ask-all' }),
    direct('confirmation_only', { confirmEachCall: true }),
  ])
  const calls = ['always_available', 'live_only', 'policy_only', 'confirmation_only', 'not_real']
  const output = []
  const model = {
    async generate(request) {
      if (request.messages.some((m) => m.role === 'tool')) {
        output.push(...request.messages.filter((m) => m.role === 'tool'))
        return { type: 'end' }
      }
      return { type: 'tools', calls: calls.map((name) => call(name, 'get_tool_details', { name })) }
    },
  }
  const session = await openTextSession(journal().store, model, {
    tools: catalog.initial, openToolDiscovery: catalog.open,
  })
  try {
    await session.submit('cold', 'Read definitions only.', { allowLiveTools: false, approval: 'scoped' })
    expect(await session.settled('cold')).toMatchObject({ status: 'completed' })
  } finally {
    await session.close()
  }
  expect(output).toHaveLength(calls.length)
  expect(JSON.parse(output[0].content)).toEqual({
    ...read.definition, name: 'always_available', effect: 'read', availability: 'available',
  })
  for (const result of output.slice(1)) {
    expect(result.errorCode, result.callId).toBe('TOOL_NOT_FOUND')
    expect(result.content).toBe(output.at(-1).content)
  }
  expect(execute).not.toHaveBeenCalled()
  const live = catalog.open(true, 'ask-changes')
  const lookup = vi.fn(() => ({ ...read.definition, name: 'always_available', effect: 'read' }))
  live.bindDirectLookup(lookup)
  const nested = await live.additionalTools[0].execute({ name: 'always_available' }, { ...ctx, nestedCall: true })
  expect(nested.errorCode).toBe('TOOL_NOT_FOUND')
  expect(lookup).not.toHaveBeenCalled()
  expect(live.takeSelected()).toEqual([])
})

it('keeps search_tools as an injected profile alias with identical whitespace/search and schema text', async () => {
  const { tools } = fixtures()
  const canonical = sessionToolCatalog(tools, 3).open(true, 'scoped')
  const mcp = sessionToolCatalog(tools, 3, () => false, { profile: 'mcp' }).open(true, 'scoped')
  expect(mcp.tool.definition.name).toBe('search_tools')
  expect(mcp.additionalTools.map((tool) => tool.definition.name)).toEqual(['get_tool_details'])
  expect(mcp.inputAliases).toEqual({ find_tools: 'search_tools' })
  const advertised = JSON.stringify(mcp.tool.definition) + JSON.stringify(mcp.additionalTools[0].definition)
  expect(advertised).not.toMatch(/"name":"(tool_search|find_tools)"/)
  expect(mcp.tool.definition.inputSchema).toEqual(canonical.tool.definition.inputSchema)
  expect(mcp.additionalTools[0].definition).toEqual(canonical.additionalTools[0].definition)
  expect(mcp.tool).toMatchObject({ effect: 'read', requiresLiveAdmission: false })
  expect(mcp.additionalTools[0]).toMatchObject({ effect: 'read', requiresLiveAdmission: false })
  expect(() => sessionToolCatalog(tools, 3, () => false, { profile: 'find_tools' })).toThrow(TypeError)

  for (const args of [
    { query: '  PROJECT\t notes  ' },
    { query: 'Note ID read' },
    { query: '' },
    { names: ['note_read'] },
  ]) {
    expect((await mcp.tool.execute(args, ctx)).content).toBe((await canonical.tool.execute(args, ctx)).content)
    expect(JSON.parse((await mcp.additionalTools[0].execute({ name: 'note_read' }, ctx)).content))
      .toEqual(JSON.parse((await canonical.additionalTools[0].execute({ name: 'note_read' }, ctx)).content))
  }
  expect(mcp.takeSelected().map((tool) => tool.definition.name)).toEqual(
    canonical.takeSelected().map((tool) => tool.definition.name),
  )
})

it('publishes discovery controls in real model frames and activates a searched tool only on the next request', async () => {
  const { read, admin, execute, tools } = fixtures()
  const catalog = sessionToolCatalog(tools, 3)
  const view = journal()
  const offered = []
  const results = []
  let step = 0
  const model = {
    async generate(request, emit) {
      offered.push(request.tools.map((tool) => tool.name))
      if (step === 0) {
        step++
        return {
          type: 'tools',
          calls: [
            call('search', 'tool_search', { query: '  PROJECT   notes ' }),
            call('early', 'note_read', { id: 'one' }),
          ],
        }
      }
      if (step === 1) {
        const [first, early] = request.messages.filter((message) => message.role === 'tool').slice(-2)
        expect(first).toMatchObject({ callId: 'search', role: 'tool' })
        expect(JSON.parse(first.content)).toEqual({
          items: [{ name: 'note_read', description: 'Read project notes by ID.' }],
          total: 1,
        })
        expect(early).toMatchObject({ callId: 'early', errorCode: 'TOOL_UNAVAILABLE' })
        results.push(first, early)
        expect(execute).not.toHaveBeenCalled()
        step++
        return { type: 'tools', calls: [call('inspect', 'get_tool_details', { name: 'note_read' })] }
      }
      if (step === 2) {
        const inspected = request.messages.filter((message) => message.role === 'tool').at(-1)
        expect(inspected).toMatchObject({ callId: 'inspect', role: 'tool' })
        expect(JSON.parse(inspected.content)).toMatchObject({
          name: 'note_read',
          inputSchema: read.definition.inputSchema,
          effect: 'read',
          availability: 'deferred',
        })
        results.push(inspected)
        expect(execute).not.toHaveBeenCalled()
        step++
        return { type: 'tools', calls: [call('selected', 'note_read', { id: 'one' })] }
      }
      results.push(...request.messages.filter((message) => message.role === 'tool').slice(-1))
      emit('Finished.')
      return { type: 'end' }
    },
  }
  const session = await openTextSession(view.store, model, {
    tools: catalog.initial,
    openToolDiscovery: catalog.open,
  })
  try {
    await session.submit('turn', 'Find and read the project note.')
    expect(await session.settled('turn')).toMatchObject({ status: 'completed', answer: 'Finished.' })
  } finally {
    await session.close()
  }
  expect(offered).toEqual([
    ['tool_search', 'get_tool_details'],
    ['tool_search', 'get_tool_details', 'note_read'],
    ['tool_search', 'get_tool_details', 'note_read'],
    ['tool_search', 'get_tool_details', 'note_read'],
  ])
  expect(offered.flat()).not.toContain('find_tools')
  expect(offered.flat()).not.toContain('search_tools')
  expect(offered.flat()).not.toContain('admin_delete')
  expect(execute).toHaveBeenCalledTimes(1)
  const resultsFact = view.data.filter(({ fact }) => fact.type === 'tool/result').map(({ fact }) => fact)
  expect(resultsFact).toMatchObject([
    { callId: 'search' },
    { callId: 'early', errorCode: 'TOOL_UNAVAILABLE' },
    { callId: 'inspect' },
    { callId: 'selected', content: 'handler ran' },
  ])
  expect(resultsFact[2].content).not.toContain('admin_delete')
  const requests = view.data.filter(({ fact }) => fact.type === 'tool/request').map(({ fact }) => fact.calls)
  expect(requests[0]).toMatchObject([
    { id: 'search', name: 'tool_search' },
    { id: 'early', name: 'note_read' },
  ])
  expect(replayTextHistory(view.data).messages.flatMap((message) => message.toolCalls ?? []).map((call) => call.name))
    .toEqual(expect.arrayContaining(['tool_search', 'get_tool_details', 'note_read']))
})

it('offers only the complete authorized native candidate subset and lets opted candidates use normal policy while hidden tools are refused', async () => {
  const { execute, admin, tools } = fixtures()
  const catalog = sessionToolCatalog(tools, 3)
  expect(catalog.open(false, 'scoped').nativeCandidates().map((tool) => tool.definition.name)).toEqual(['note_read'])
  const view = journal()
  const requests = []
  let step = 0
  const capability = 'test.adapter/authorized-native-discovery'
  const model = {
    extensions: [{
      capability,
      bind(candidates) {
        return { capability, payload: Object.freeze({ candidates: Object.freeze(candidates.map((tool) => tool.name)) }) }
      },
    }],
    async generate(request, emit) {
      requests.push({
        tools: request.tools.map((tool) => tool.name),
        native: request.extension,
      })
      if (step++ === 0) {
        expect(request.extension).toEqual({ capability, payload: { candidates: ['note_read', 'admin_delete'] } })
        return {
          type: 'tools',
          calls: [
            call('allowed', 'note_read', { id: 'one' }),
            call('hidden', 'unregistered_tool', {}),
          ],
        }
      }
      const [allowed, hidden] = request.messages.filter((message) => message.role === 'tool').slice(-2)
      expect(allowed).toMatchObject({ callId: 'allowed', content: 'handler ran' })
      expect(hidden).toMatchObject({ callId: 'hidden', errorCode: 'TOOL_UNAVAILABLE' })
      emit('Finished.')
      return { type: 'end' }
    },
  }
  const session = await openTextSession(view.store, model, {
    tools: catalog.initial,
    openToolDiscovery: catalog.open,
    modelExtension: { capability },
  })
  try {
    await session.submit('native-turn', 'Read the note or call a hidden tool.')
    expect(await session.settled('native-turn')).toMatchObject({ status: 'completed', answer: 'Finished.' })
  } finally {
    await session.close()
  }
  expect(requests[0].tools).toEqual(['tool_search', 'get_tool_details', 'note_read', 'admin_delete'])
  expect(requests[0].tools).not.toContain('unregistered_tool')
  expect(requests[1].native).toEqual({ capability, payload: { candidates: ['note_read', 'admin_delete'] } })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(admin.execute).not.toHaveBeenCalled()
  const results = view.data.filter(({ fact }) => fact.type === 'tool/result').map(({ fact }) => fact)
  expect(results).toMatchObject([
    { callId: 'allowed', content: 'handler ran' },
    { callId: 'hidden', errorCode: 'TOOL_UNAVAILABLE' },
  ])
})

it('accepts legacy find_tools as a hidden input alias while replaying its recorded history unchanged', async () => {
  const { read, tools } = fixtures()
  const catalog = sessionToolCatalog(tools, 3)
  const view = journal()
  const offered = []
  let step = 0
  const model = {
    async generate(request, emit) {
      offered.push(request.tools.map((tool) => tool.name))
      if (step++ === 0) return { type: 'tools', calls: [call('legacy', 'find_tools', { names: ['note_read'] })] }
      expect(request.messages.filter((message) => message.role === 'tool').at(-1)).toMatchObject({
        callId: 'legacy',
        content: JSON.stringify({ items: [{ name: 'note_read', description: read.definition.description }], total: 1 }),
      })
      emit('Finished.')
      return { type: 'end' }
    },
  }
  const session = await openTextSession(view.store, model, {
    tools: catalog.initial,
    openToolDiscovery: catalog.open,
  })
  try {
    await session.submit('legacy-turn', 'Select a tool.')
    expect(await session.settled('legacy-turn')).toMatchObject({ status: 'completed' })
  } finally {
    await session.close()
  }
  expect(offered).toEqual([
    ['tool_search', 'get_tool_details'],
    ['tool_search', 'get_tool_details', 'note_read'],
  ])
  expect(offered.flat()).not.toContain('find_tools')
  expect(catalog.open(true, 'scoped').takeSelected()).toEqual([])
  const replayed = replayTextHistory(view.data)
  expect(replayed.messages.flatMap((message) => message.toolCalls ?? [])).toMatchObject([
    { id: 'legacy', name: 'find_tools' },
  ])
  expect(view.data.filter(({ fact }) => fact.type === 'tool/request').map(({ fact }) => fact.calls[0].name))
    .toEqual(['find_tools'])
  expect(view.data.find(({ fact }) => fact.type === 'tool/result').fact.errorCode).toBeUndefined()
})

it.each([
  [undefined, 'tool_search', ['search_tools', 'find_tools']],
  ['mcp', 'search_tools', ['tool_search', 'find_tools']],
])(
  'applies the host-open profile %s to actual model requests without duplicate controls',
  async (profile, expected, absent) => {
    const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-tool-discovery-profile-'))
    onTestFinished(() => root.remove())
    const folder = path.join(root.path, 'workspace')
    await mkdir(folder)
    const ws = await localWorkspace(folder, {
      home: path.join(root.path, 'home'),
      ...(profile && { toolDiscoveryProfile: profile }),
    })
    onTestFinished(() => ws.close())
    const requests = []
    const binding = { version: 1, model: 'fixture-model', profile: null, fingerprint: 'f'.repeat(64) }
    const model = {
      binding,
      async generate(request) {
        requests.push(request.tools.map((tool) => tool.name))
        return { type: 'end' }
      },
    }
    await withResource(await ws.location('profile').writer(false), async (writer) =>
      withResource(await ws.location('profile').execute(writer, model, {}), async (run) => {
        await run.submit('profile-turn', 'List available tools.', model, true)
        expect(await run.session.settled('profile-turn')).toMatchObject({ status: 'completed' })
      }),
    )
    expect(requests).toHaveLength(1)
    expect(requests[0]).toContain(expected)
    expect(requests[0]).toContain('get_tool_details')
    for (const name of absent) expect(requests[0]).not.toContain(name)
  },
)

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

it('advertises tool_search and get_tool_details, and exposes no duplicate or unauthorized names', async () => {
  const { read, admin, execute, tools } = fixtures()
  const catalog = sessionToolCatalog(tools, 3)
  expect(catalog.initial).toEqual([])
  const live = catalog.open(false, 'scoped')
  expect(live.tool.definition.name).toBe('tool_search')
  expect(live.additionalTools.map((tool) => tool.definition.name)).toEqual(['get_tool_details'])
  expect(live.additionalTools[0].concurrencySafe).toBe(true)
  expect(live.tool.concurrencySafe).toBeUndefined()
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
  const repeated = JSON.parse((await live.tool.execute({ names: ['note_read'] }, ctx)).content)
  expect(repeated.items).toEqual([{ ...listed.items[0], availability: 'available' }])
  expect(live.takeSelected()).toEqual([])
})

it('rechecks eligibility before exposing metadata, selecting a tool or answering a native search', () => {
  const { read, admin } = fixtures()
  let policy = 'ask-all'
  let delegation = true
  const team = { ...admin, definition: { ...admin.definition, name: 'start_team' } }
  const confirmed = { ...admin, confirmEachCall: true }
  const restricted = { ...read, requiredApprovalPolicy: 'ask-all' }
  const catalog = sessionToolCatalog([confirmed, team, restricted], 3, () => delegation, {
    currentApproval: () => policy,
  })
  const live = catalog.open(true, policy)
  const args = { names: ['admin_delete', 'start_team', 'note_read'] }
  for (const name of args.names) expect(live.searchDescription()).toContain(name)
  expect(live.searchDescription()).not.toContain('Note identifier')
  expect(JSON.parse(live.tool.execute(args, ctx).content).total).toBe(3)
  policy = 'scoped'
  delegation = false
  for (const name of args.names) expect(live.searchDescription()).not.toContain(name)
  expect(live.takeSelected()).toEqual([])
  expect(live.nativeCandidates()).toEqual([])
  expect(live.nativeSearch(args)).toEqual([])
  expect(JSON.parse(live.tool.execute(args, ctx).content)).toEqual({ items: [], total: 0 })
  for (const name of args.names)
    expect(live.additionalTools[0].execute({ name }, ctx).errorCode).toBe('TOOL_NOT_FOUND')
  expect(catalog.open(true, policy)).toBeUndefined()
})

it('drops queued per-call handlers when scoped is crossed before the selection is consumed', () => {
  const { read, admin } = fixtures()
  const confirmed = { ...admin, confirmEachCall: true }
  let restricted = false
  const catalog = sessionToolCatalog([confirmed, read], 3, undefined, { programRegistry: true })
  const open = () => catalog.open(true, 'ask-changes', () => restricted)
  const live = open()
  const args = { names: ['admin_delete', 'note_read'] }
  expect(JSON.parse(live.tool.execute(args, ctx).content).total).toBe(2)
  restricted = true
  expect(live.takeSelected()).toEqual([read])
  for (const view of [live, open()]) {
    expect(view.nativeCandidates()).toEqual([read])
    expect(view.nativeSearch(args)).toEqual([read])
    view.bindDirectLookup(() => ({ ...admin.definition, effect: admin.effect }))
    const details = view.additionalTools[0].execute({ name: 'admin_delete' }, { ...ctx, nestedCall: true })
    expect(details.errorCode).toBe('TOOL_NOT_FOUND')
  }
})

it.each([false, true])('keeps per-call tools hidden after ask-changes → scoped → ask-changes for this turn (native %s)', async native => {
  const { read, admin } = fixtures()
  const confirmed = { ...admin, confirmEachCall: true }
  const direct = { ...confirmed, deferred: false, definition: { ...admin.definition, name: 'direct_delete' } }
  const sent = []
  const issued = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const capability = 'fixture/native-search'
  let lookup, session
  const catalog = sessionToolCatalog([read, confirmed, direct], 3, undefined, {
    currentApproval: () => session?.approvalState()?.policy,
  })
  const model = {
    extensions: [{
      capability,
      bind(candidates, search) {
        lookup = search
        return { capability, payload: { names: candidates.map(t => t.name) } }
      },
    }],
    async generate(request) {
      sent.push(request)
      if (sent.length > 1) return { type: 'end' }
      issued.resolve(request)
      return reply.promise
    },
  }
  session = await openTextSession(journal().store, model, {
    tools: catalog.initial, openToolDiscovery: catalog.open, ...(native && { modelExtension: { capability } }),
  })
  const names = ['admin_delete', 'note_read']
  try {
    await session.submit('turn', 'Inspect the catalog.', { approval: 'ask-changes' })
    const first = await issued.promise
    for (const policy of ['scoped', 'ask-changes']) {
      await session.setApproval('turn', first.start, session.approvalState().revision, policy)
      if (native) expect((await lookup({ arguments: { names } })).map(t => t.name)).toEqual(['note_read'])
    }
    reply.resolve({ type: 'tools', calls: [
      call('search', 'tool_search', { names }),
      call('deferred', 'get_tool_details', { name: 'admin_delete' }),
      call('direct', 'get_tool_details', { name: 'direct_delete' }),
    ] })
    expect((await session.settled('turn')).status).toBe('completed')
    const results = sent[1].messages.filter(m => m.role === 'tool')
    expect(JSON.parse(results[0].content).items.map(t => t.name)).toEqual(['note_read'])
    expect(results.slice(1).map(m => m.errorCode)).toEqual(['TOOL_NOT_FOUND', 'TOOL_NOT_FOUND'])
    expect(sent[1].tools.map(t => t.name)).toEqual(['tool_search', 'get_tool_details', 'note_read'])
    await session.submit('next', 'Another turn.', { approval: 'ask-changes' })
    expect((await session.settled('next')).status).toBe('completed')
    for (const request of [first, sent[2]]) {
      expect(request.tools.map(t => t.name)).toContain('direct_delete')
      if (native) expect(request.extension.payload.names).toContain('admin_delete')
    }
    expect(admin.execute).not.toHaveBeenCalled()
  } finally {
    reply.resolve({ type: 'end' })
    await session.close()
  }
})

it('reuses only successful selections in offer order, with current handlers and fresh approvals after reopening', async () => {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-discovery-'))
  onTestFinished(() => root.remove())
  const workspace = path.join(root.path, 'workspace')
  await mkdir(workspace)
  const home = path.join(root.path, 'home')
  const names = ['sample_write', 'sample_read', 'sample_unused', 'sample_denied', 'sample_failed']
  const executed = [], approved = [], requests = []
  const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'c'.repeat(64) }
  const capability = 'fixture/native-search'
  const model = {
    binding,
    extensions: [{
      capability,
      bind: candidates => ({ capability, payload: { names: candidates.map(t => t.name) } }),
    }],
    async generate(request, emit) {
      requests.push(request)
      const last = request.messages.at(-1)
      if (last.content === 'discover')
        return { type: 'tools', calls: [call('select', 'tool_search', { names })] }
      if (last.callId === 'select')
        return { type: 'tools', calls: [1, 0, 3, 4].map(i => call('use-' + i, names[i], {})) }
      if (last.content === 'reuse' || last.content === 'reopened')
        return { type: 'tools', calls: [call('direct-' + last.content, 'sample_write', {})] }
      emit('Finished.')
      return { type: 'end' }
    },
  }
  async function run(existing, inputs, native = false) {
    const tools = names.map(name => ({
      definition: { name, description: existing ? 'new definition' : 'old definition', inputSchema: { type: 'object' } },
      effect: 'read', deferred: true, requiresLiveAdmission: false,
      ...(['sample_write', 'sample_denied'].includes(name) && {
        effect: 'write', confirmEachCall: true, requiresLiveAdmission: true,
      }),
    }))
    const pkg = { id: 'samples', tools, mount: () => ({
      execute(name) {
        executed.push([name, existing])
        if (name === 'sample_failed') return { content: 'Failed', errorCode: 'FAILED' }
        return { content: 'ok' }
      },
    }) }
    const options = { home, toolPackages: [pkg], ...(native && { modelExtension: { capability } }) }
    await withResource(await localWorkspace(workspace, options), async ws => {
      const location = ws.location('main')
      await withResource(await location.writer(existing), async log => {
        const before = log.records().length
        const active = await location.execute(log, model, {
          toolFilter: t => !existing || t.definition.name !== 'sample_read',
          requestApproval: async call => {
            approved.push(call.name)
            return call.name === 'sample_denied' ? 'deny' : 'allow'
          },
        })
        await withResource(active, async run => {
          expect(log.records()).toHaveLength(before)
          for (const id of inputs) {
            await run.submit(id, id, model, id !== 'passive', undefined, undefined,
              id === 'restricted' ? 'scoped' : 'ask-changes')
            expect((await run.session.settled(id)).status).toBe('completed')
          }
        })
      })
    })
  }
  await run(false, ['discover', 'reuse', 'restricted', 'passive'])
  await run(true, ['reopened'])
  await run(true, ['native'], true)
  const frames = id => requests.filter(r => r.inputId === id)
  const offered = id => frames(id)[0].tools.filter(t => names.includes(t.name)).map(t => t.name)
  const [initial, selected, finished] = frames('discover')
  expect(offered('discover')).toEqual([])
  expect(selected.tools.slice(0, initial.tools.length)).toEqual(initial.tools)
  expect(selected.messages.slice(0, initial.messages.length)).toEqual(initial.messages)
  expect(finished.messages.slice(0, selected.messages.length)).toEqual(selected.messages)
  expect(selected.tools.slice(initial.tools.length).map(t => t.name)).toEqual(names)
  expect(finished.tools).toEqual(selected.tools)
  expect(offered('reuse')).toEqual(['sample_write', 'sample_read'])
  expect(frames('reuse')).toHaveLength(2)
  expect(offered('restricted')).toEqual(['sample_read'])
  expect(offered('passive')).toEqual(['sample_read'])
  expect(offered('reopened')).toEqual(['sample_write'])
  expect(frames('reopened')[0].tools.find(t => t.name === 'sample_write').description).toBe('new definition')
  expect(frames('reopened')).toHaveLength(2)
  const native = frames('native')[0].extension
  expect(native.capability).toBe(capability)
  expect(native.payload.names.filter(name => names.includes(name))).toEqual(names.filter(name => name !== 'sample_read'))
  expect(offered('native')).toEqual(names.filter(name => name !== 'sample_read'))
  expect(approved).toEqual(['sample_write', 'sample_denied', 'sample_write', 'sample_write'])
  expect(executed).toEqual([
    ['sample_read', false], ['sample_write', false], ['sample_failed', false],
    ['sample_write', false], ['sample_write', true],
  ])
}, 30000)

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

it('normalizes metadata queries and keeps schema inspection separate', () => {
  const { tools, execute } = fixtures()
  const view = sessionToolCatalog(tools, 3).open(false)
  const named = view.tool.execute({ names: ['note_read'] }, ctx).content
  expect(view.tool.execute({ query: '  PROJECT\t notes  ' }, ctx).content).toBe(named)
  expect(view.tool.execute({ query: 'Note ID read' }, ctx).content).toBe(named)
  expect(execute).not.toHaveBeenCalled()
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
          availability: 'available',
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

it('keeps a bounded name index while leaving the full allowed catalog searchable', () => {
  const { read } = fixtures()
  const tools = Array.from({ length: 200 }, (_, n) => ({
    ...read, definition: { ...read.definition, name: 'project_note_' + String(n).padStart(3, '0') },
  }))
  const discovery = sessionToolCatalog(tools).open(false)
  expect(discovery.searchDescription().length).toBeLessThanOrEqual(1024)
  expect(discovery.searchDescription()).toContain('project_note_000')
  expect(discovery.searchDescription()).not.toContain('project_note_199')
  expect(JSON.parse(discovery.tool.execute({ names: ['project_note_199'] }, ctx).content).total).toBe(1)
  expect(discovery.takeSelected()).toEqual([tools.at(-1)])
})

it.each(['find_tools', 'search_tools'])('does not bind the retired %s spelling', async name => {
  const { tools, execute } = fixtures()
  const catalog = sessionToolCatalog(tools, 3)
  const view = journal()
  const requests = []
  const model = { async generate(request, emit) {
    requests.push(request)
    if (requests.length === 1) return { type: 'tools', calls: [call('unknown', name, { names: ['note_read'] })] }
    emit('Done.')
    return { type: 'end' }
  } }
  const session = await openTextSession(view.store, model, { tools: catalog.initial, openToolDiscovery: catalog.open })
  try {
    await session.submit('missing', 'Try a missing tool.', { allowLiveTools: false })
    expect((await session.settled('missing')).status).toBe('completed')
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request.tools.map(t => t.name)).toEqual(['tool_search', 'get_tool_details'])
      expect(request.tools[0].description).toContain('note_read')
      expect(request.tools[0].description).not.toMatch(/admin_delete|Note identifier|Read project notes/)
    }
    expect(requests[1].messages.at(-1).errorCode).toBe('TOOL_UNAVAILABLE')
    expect(execute).not.toHaveBeenCalled()
  } finally { await session.close() }
})

it('offers the same single search control in a real workspace', async () => {
    const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-tool-search-'))
    onTestFinished(() => root.remove())
    const folder = path.join(root.path, 'workspace')
    await mkdir(folder)
    const ws = await localWorkspace(folder, {
      home: path.join(root.path, 'home'),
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
    expect(requests[0]).toContain('tool_search')
    expect(requests[0]).toContain('get_tool_details')
    for (const name of ['find_tools', 'search_tools']) expect(requests[0]).not.toContain(name)
})

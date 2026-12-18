import { execFileSync } from 'node:child_process'
import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { expect, it, onTestFinished, vi } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const sessionId = 'main'
const file = 'survey/level.txt'
const guide = { scope: 'survey', path: 'survey/AGENTS.md', text: 'Report levels in metres.\n' }
const prefix = '潮汐 🌊\n  '
const excerpt = 'tideMark = 3\n位置 = 灣口'
const source = prefix + excerpt + '\nend of observations\n'
const search = { id: 'hit', tool: 'search_text', args: { pattern: 'tideMark', limit: 1 } }
const match = (field) => ({ $ref: 'hit', path: ['matches', 0, field] })
const later = { id: 'later', tool: 'find_files', args: { query: 'level' } }
const records = (view, type) => view.events.filter((r) => r.fact.type === type)

function readStep(proposal) {
  return {
    id: 'page',
    tool: 'read_file',
    args: {
      path: match('path'),
      version: match('version'),
      offset: match('offset'),
      maxBytes: Buffer.byteLength(excerpt),
      ...(proposal && { revision: { $ref: 'hit', path: ['revision'] } }),
    },
  }
}

function initProposal(workspace, root) {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: workspace,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
        GIT_CONFIG_NOSYSTEM: '1',
      },
    }).trim()
  git('init', '--quiet', '--template=')
  git('add', '--', file, guide.path)
  git('-c', 'user.name=Read Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Survey')
  return { revision: git('rev-parse', 'HEAD'), version: git('rev-parse', 'HEAD:' + file) }
}

async function fixture(mode = 'proposal', approval = 'scoped') {
  const root = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-read-plan-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await root.remove()
  })
  const workspace = path.join(root.path, 'workspace')
  const home = path.join(root.path, 'state')
  const settings = path.join(root.path, 'settings')
  await mkdir(settings)
  await mkdir(path.join(workspace, guide.scope), { recursive: true })
  await writeFile(path.join(workspace, file), source)
  await writeFile(path.join(workspace, guide.path), guide.text)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', undefined)
  const propose = mode === 'proposal'
  const snapshot = propose && initProposal(workspace, root.path)
  if (propose) {
    // A proposal must use the same committed tree for search, file bytes and guidance.
    await writeFile(path.join(workspace, file), 'Uncommitted tideMark = 9\n')
    await writeFile(path.join(workspace, guide.path), 'Use feet instead.\n')
  }

  const bus = new EventEmitter()
  const events = on(bus, 'step', { signal: AbortSignal.timeout(20000) })
  const emit = (event) => bus.emit('step', event)
  async function next(type) {
    const [event] = (await events.next()).value
    expect(event.type, event.code).toBe(type)
    return event
  }
  let reply
  const peer = await startLocalModels({
    handleTool({ offered, result, body }) {
      const gate = Promise.withResolvers()
      reply = gate.resolve
      emit({ type: 'model', offered, result, tools: body.tools, reply })
      return gate.promise
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')

  const config = { runtime, workspace, home, propose, instructionBytes: 32768 }
  let host
  const request = (kind, params) => host.request(kind, { sessionId, ...params })
  async function open() {
    await host?.close()
    host = await createDesktopHost(config, (e) => {
      if (e.type === 'fault' || (e.type === 'approval/pending' && e.item)) emit(e)
      if (e.type !== 'committed') return
      const { fact } = e.record
      if (fact.type === 'tool/request' && fact.calls[0].name === 'code_mode') emit(fact)
      if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type)) emit(fact)
    })
    return request('open')
  }
  onTestFinished(async () => {
    reply?.({ text: 'Stopped.' })
    await events.return()
    await host?.close()
  })
  await open()
  const input = { inputId: 'survey', mode, approval, text: 'Read the tide measurement.' }
  await request('submit', input)
  const first = await next('model')
  expect(first.offered).toEqual(
    expect.arrayContaining(['tool_search', 'get_tool_details', 'search_text', 'read_file']),
  )
  expect(first.offered).not.toContain('find_tools')
  expect(first.offered).not.toContain('search_tools')
  expect(first.offered).not.toContain('code_mode')
  first.reply({ tool: 'tool_search', id: 'discover', args: { names: ['code_mode'] } })
  if (approval === 'ask-all') {
    const { item } = await next('approval/pending')
    expect(item).toMatchObject({ callId: 'discover', tool: 'tool_search', source: { policy: 'ask-all' } })
    await request('approval/decide', { token: item.token, decision: 'allow' })
  }
  const found = await next('model')
  expect(found.result.id).toBe('discover')
  const catalog = JSON.parse(found.result.content)
  if (approval !== 'ask-all') {
    expect(catalog).toMatchObject({ items: [{ name: 'code_mode' }], total: 1 })
    expect(found.offered).toContain('code_mode')
  }
  async function finish(response) {
    response.reply({ text: 'Finished.' })
    await next('turn/end')
    return request('open')
  }
  async function run(steps, { revoke = false } = {}) {
    const before = revoke && (await request('open'))
    found.reply({ tool: 'code_mode', id: 'plan', args: { steps } })
    await next('tool/request')
    if (revoke) {
      // Let dispatch enter the asynchronous search before changing the live policy.
      await setImmediate()
      const { inputId, start, approvalRevision } = before.live
      await request('approval/change', {
        birth: before.birth,
        inputId,
        start,
        expectedRevision: approvalRevision,
        policy: 'ask-all',
      })
    }
    const response = await next('model')
    expect(response.result.id).toBe('plan')
    const view = await finish(response)
    const requests = records(view, 'tool/request')
    expect(requests.map((r) => r.fact.calls)).toMatchObject([
      [{ id: 'discover', name: 'tool_search' }],
      [{ id: 'plan', name: 'code_mode' }],
    ])
    expect(JSON.parse(requests[1].fact.calls[0].argumentsPreview)).toEqual({ steps })
    const results = records(view, 'tool/result')
    expect(results.map((r) => r.fact)).toMatchObject([
      { callId: 'discover', request: requests[0].revision, outputPreview: found.result.content },
      { callId: 'plan', request: requests[1].revision, truncated: false },
    ])
    const { errorCode, outputPreview } = results[1].fact
    // Chat prefixes failures with the tool error. The receipt stores the unwrapped output.
    if (errorCode) expect(response.result.content).toContain(errorCode + ': ' + outputPreview)
    return { view, receipt: results[1], content: response.result.content }
  }
  return { config, snapshot, peer, input, open, request, run, found, catalog, finish }
}

it.skipIf(!runtime).each(['proposal', 'read'])(
  'discovers code_mode and reopens the exact search, versioned page and scoped guidance in %s mode',
  async (mode) => {
    const f = await fixture(mode)
    const read = readStep(mode === 'proposal')
    const { view, receipt, content } = await f.run([search, read])
    expect(receipt.fact.errorCode).toBeUndefined()
    const { modelContext, ...report } = JSON.parse(content)
    expect(modelContext).toMatchObject({ kind: 'project-instructions', files: [guide] })
    expect(report.status).toBe('completed')
    expect(Object.keys(report.results).sort()).toEqual(['hit', 'page'])
    const hits = JSON.parse(report.results.hit.content)
    const offset = Buffer.byteLength(prefix)
    const version = f.snapshot ? f.snapshot.version : expect.stringMatching(/^[a-f0-9]{64}$/)
    const revision = f.snapshot ? { revision: f.snapshot.revision } : {}
    expect(hits).toMatchObject({
      source: f.snapshot ? 'proposal' : 'workspace',
      ...revision,
      matches: [{ path: file, version, offset, line: 2 }],
    })
    const resolved = {
      path: file,
      version: hits.matches[0].version,
      offset,
      maxBytes: Buffer.byteLength(excerpt),
      ...revision,
    }
    expect(report.steps).toEqual([
      { ...search, status: 'completed', dispatched: true, resolvedArgs: search.args },
      { ...read, status: 'completed', dispatched: true, resolvedArgs: resolved },
    ])
    expect(JSON.parse(report.results.page.content)).toEqual({
      path: file,
      version: resolved.version,
      ...revision,
      content: excerpt,
      offset,
      nextOffset: offset + resolved.maxBytes,
      totalBytes: Buffer.byteLength(source),
    })
    expect(JSON.parse(receipt.fact.outputPreview)).toEqual(report)
    expect(receipt.outputRef).toEqual(expect.any(String))

    await writeFile(path.join(f.config.workspace, file), 'Changed after the turn.\n')
    await writeFile(path.join(f.config.workspace, guide.path), 'Changed guidance.\n')
    const saved = await f.open()
    expect(saved).toMatchObject({ birth: view.birth, live: null, approval: null, pending: [], completedCount: 1 })
    expect(records(saved, 'tool/result')).toEqual(records(view, 'tool/result'))
    const output = await f.request('outputs/page', {
      birth: saved.birth,
      readerId: 'saved-plan',
      query: { kind: 'read', ref: receipt.outputRef },
    })
    expect(output).toMatchObject({ kind: 'read', record: { callId: 'plan', tool: 'code_mode' } })
    expect(output.text).toBe(receipt.fact.outputPreview)
    await expect(f.request('submit', f.input)).resolves.toMatchObject({
      status: 'completed',
      start: receipt.fact.start,
    })
    expect(f.peer.calls).toEqual(['chat', 'chat', 'chat'])
    await withResource(await localWorkspace(f.config.workspace, f.config), async (ws) => {
      const journal = await withResource(await ws.location(sessionId).read(), readTextJournal)
      const results = journal.filter(({ fact }) => fact.type === 'tool/result')
      expect(results).toHaveLength(2)
      expect(results[1].fact.content).toBe(output.text)
      expect(JSON.parse(results[1].fact.modelContext)).toEqual(modelContext)
    })
  },
  30000,
)

it.skipIf(!runtime)(
  'rejects a write inside the plan even when create_file is available directly',
  async () => {
    const f = await fixture()
    expect(f.found.offered).toContain('create_file')
    const definition = f.found.tools.find((t) => t.function.name === 'code_mode').function
    expect(definition.parameters.properties.steps.items.properties.tool.enum.toSorted()).toEqual([
      'find_files',
      'list_directory',
      'read_file',
      'search_text',
    ])
    const write = {
      id: 'write',
      tool: 'create_file',
      args: { path: 'survey/new.txt', revision: f.snapshot.revision, content: 'Unexpected edit' },
    }
    const { receipt, content } = await f.run([search, write])
    expect(receipt.fact.errorCode).toBe('INVALID_READ_PLAN')
    expect(content).not.toContain(file)
    expect(content).not.toContain(guide.path)
    expect(content).not.toContain(guide.text.trim())
    expect(await f.request('review')).toMatchObject({
      source: 'proposal',
      revision: f.snapshot.revision,
      files: [],
    })
  },
  30000,
)

it.skipIf(!runtime)(
  'keeps an empty search receipt and stops before dispatch when the match reference is missing',
  async () => {
    const f = await fixture()
    const miss = { ...search, args: { pattern: 'noSuchMeasurement' } }
    const { receipt, content } = await f.run([miss, readStep(true), later])
    expect(receipt.fact.errorCode).toBe('READ_PLAN_FAILED')
    const report = JSON.parse(receipt.fact.outputPreview)
    expect(report.status).toBe('failed')
    expect(report.steps).toMatchObject([
      { id: 'hit', status: 'completed', dispatched: true },
      { id: 'page', status: 'failed', dispatched: false, code: 'REFERENCE_UNAVAILABLE' },
      { id: 'later', status: 'skipped', dispatched: false },
    ])
    expect(Object.keys(report.results)).toEqual(['hit'])
    expect(JSON.parse(report.results.hit.content).matches).toEqual([])
    expect(content).not.toContain(guide.path)
  },
  30000,
)

it.skipIf(!runtime)(
  'preserves a stale version refusal, skips later steps and attaches no guidance for the failed read',
  async () => {
    const f = await fixture()
    const read = readStep(true)
    read.args.version = '0'.repeat(f.snapshot.version.length)
    const { receipt, content } = await f.run([search, read, later])
    expect(receipt.fact.errorCode).toBe('READ_PLAN_FAILED')
    const report = JSON.parse(receipt.fact.outputPreview)
    expect(content).not.toContain(guide.path)
    expect(report).toMatchObject({
      status: 'failed',
      steps: [
        { id: 'hit', status: 'completed', dispatched: true },
        { id: 'page', status: 'failed', dispatched: true, code: 'STALE_PROPOSAL' },
        { id: 'later', status: 'skipped', dispatched: false },
      ],
      results: { page: { errorCode: 'STALE_PROPOSAL' } },
    })
    expect(JSON.parse(report.results.hit.content).matches[0].version).toBe(f.snapshot.version)
    expect(report.results).not.toHaveProperty('later')
    expect(report).not.toHaveProperty('modelContext')
  },
  30000,
)

it.skipIf(!runtime)(
  'keeps code_mode out of ask-all discovery even after approval of tool_search',
  async () => {
    const f = await fixture('proposal', 'ask-all')
    expect(f.catalog).toMatchObject({ items: [], total: 0 })
    expect(f.found.offered).not.toContain('code_mode')
    expect(f.found.offered).toContain('read_file')
    const view = await f.finish(f.found)
    expect(records(view, 'tool/approval')).toMatchObject([{ fact: { callId: 'discover', decision: 'allow' } }])
    expect(records(view, 'tool/result')).toMatchObject([{ fact: { callId: 'discover' } }])
    expect(f.peer.calls).toHaveLength(2)
  },
  30000,
)

it.skipIf(!runtime)(
  'rechecks authority after an in-flight search and stops before dispatching the resolved read',
  async () => {
    const f = await fixture()
    const { view, receipt, content } = await f.run([search, readStep(true), later], { revoke: true })
    expect(records(view, 'turn/approval-policy')).toMatchObject([
      {
        fact: {
          policy: 'ask-all',
          call: { request: receipt.fact.request, callId: 'plan', phase: 'dispatched' },
        },
      },
    ])
    expect(receipt.fact.errorCode).toBe('READ_PLAN_APPROVAL_REQUIRED')
    const report = JSON.parse(receipt.fact.outputPreview)
    expect(content).not.toContain(guide.path)
    expect(report).toMatchObject({
      status: 'denied',
      steps: [
        { id: 'hit', status: 'completed', dispatched: true },
        {
          id: 'page',
          status: 'denied',
          dispatched: false,
          code: 'APPROVAL_DENIED',
          resolvedArgs: { path: file, ...f.snapshot },
        },
        { id: 'later', status: 'skipped', dispatched: false },
      ],
    })
    expect(Object.keys(report.results)).toEqual(['hit'])
    expect(JSON.parse(report.results.hit.content).matches[0]).toMatchObject({
      path: file,
      version: f.snapshot.version,
    })
    expect(report).not.toHaveProperty('modelContext')
  },
  30000,
)

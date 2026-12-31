import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createTeammateActorHost, createTeammatesService, createTeammatesTools, localWorkspace } from '@ih-neo/local-session'
import { discoverWorkspaceChecks, nativeWorkspaceChecks } from '../src/discover-workspace-checks.mjs'
import { BIRTH, CONFIG, SESSION, createFixture } from './teammates-fixture.mjs'

const testFile = [
  "import { test } from 'node:test'",
  "import { appendFileSync } from 'node:fs'",
  "test('real check', () => appendFileSync('ran.txt', 'ran\\n'))",
].join('\n')

async function setup() {
  const f = await createFixture({ faulty: false })
  const root = path.join(f.directory, 'workspace')
  await mkdir(root)
  const ws = await localWorkspace(root, { home: path.join(f.directory, 'home') })
  onTestFinished(() => ws.close())
  return { ws, directory: ws.workspace, ledgerRoot: f.root, marker: path.join(root, 'ran.txt') }
}

it('preserves a pre-existing team and only offers new native requests to testers and diagnosticians', async () => {
  const f = await setup()
  const caps = ['read', 'search', 'edit']
  const config = { ...CONFIG, rootAuthorizedCapabilities: caps, availableCapabilities: caps,
    limits: { ...CONFIG.limits, maxMessageChars: 2048, maxSummaryChars: 2048 } }
  const frames = [], calls = []
  const approve = vi.fn(async () => true)
  const open = async confirmNativeWorkspaceCheck => createTeammatesService({
    workspace: f.ws, root: { sessionId: SESSION, birth: BIRTH }, config, ledgerRoot: f.ledgerRoot,
    confirmNativeWorkspaceCheck,
    rootSink: {
      async deliverMessage(effect) { return { inputId: effect.messageId, reportOnly: true } },
      async startTurn() { throw Error('Unexpected root turn') },
    },
    modelFactory: ({ role, capabilities }) => ({
      binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'a'.repeat(64) },
      async generate(request, emit) {
        const tools = request.tools ?? []
        const check = tools.find(t => t.name === 'run_workspace_check')
        frames.push({ role, capabilities, offered: tools.map(t => t.name), check: check?.description })
        const last = request.messages.at(-1)
        if (check && last?.role !== 'tool') {
          const [checkId] = check.inputSchema.properties.checkId.enum
          calls.push(checkId)
          return { type: 'tools', calls: [
            { id: 'run', name: check.name, argumentsJson: JSON.stringify({ checkId }) },
          ] }
        }
        emit('Review finished.')
        return { type: 'end' }
      },
    }),
  })
  let service = await open()
  onTestFinished(() => service.close())
  const wait = async () => {
    const reply = await service.waitAgent({ targets: ['diag'], timeoutMs: 12000 })
    expect(reply.timedOut).toBe(false)
    expect(reply.agents[0].lastReceipt.status).toBe('completed')
    return JSON.parse(reply.agents[0].lastReceipt.summary)
  }
  await service.spawn({ role: 'diagnostician', name: 'diag', description: 'Review', prompt: 'Diagnose.', operationId: 'spawn' })
  expect(await wait()).not.toHaveProperty('verification')
  await service.close()
  service = await open(approve)
  const tools = createTeammatesTools(service)
  const list = tools.find(tool => tool.definition.name === 'list_agents')
  const prompt = tools.find(tool => tool.definition.name === 'subagent').definition.description
  expect(prompt).toContain('list_agents({includeCapabilities:true})')
  expect(prompt).not.toContain('No child checks are available')
  const inspectChecks = async () => JSON.parse((await list.execute({ includeCapabilities: true }, {
    sessionId: SESSION, signal: new AbortController().signal,
  })).content)
  expect((await inspectChecks()).roles.diagnostician.checks).toEqual({})
  await writeFile(path.join(f.directory, 'unit.test.mjs'), testFile)
  const { roles: current, workspaceChecks } = await inspectChecks()
  const [id] = current.test_engineer.checks.workspace
  expect(id).toMatch(/^node-/)
  expect(workspaceChecks).toEqual([{ id, name: 'Node test', path: 'unit.test.mjs' }])
  const readyPrompt = createTeammatesTools(service).find(tool => tool.definition.name === 'subagent').definition.description
  expect(readyPrompt).toBe(prompt)
  expect(readyPrompt).not.toContain(id)
  expect(current.diagnostician.checks).toEqual({ workspace: [id] })
  for (const role of ['implementer', 'architect', 'reviewer']) expect(current[role].checks).toEqual({})
  await service.send({ target: 'diag', messageId: 'check', message: 'Run the offered test.' })
  expect((await wait()).verification.checks).toEqual([
    { id, tool: 'run_workspace_check', status: 'passed', exitCode: 0 },
  ])
  expect(frames.at(-1).capabilities).toEqual(['read', 'search'])
  expect(frames.at(-1).check).toContain(id + ': Node test — unit.test.mjs')
  expect(frames.at(-1).offered).not.toContain('run_command')
  expect(frames.at(-1).offered).not.toContain('edit_workspace_file')
  expect(calls).toEqual([id])
  expect(approve).toHaveBeenCalledTimes(1)
  expect(await readFile(f.marker, 'utf8')).toBe('ran\n')
  await unlink(path.join(f.directory, 'unit.test.mjs'))
  const removed = await inspectChecks()
  expect(removed.workspaceChecks).toEqual([])
  expect(removed.roles.test_engineer.checks).toEqual({})
  expect(removed.roles.diagnostician.checks).toEqual({})
  expect(JSON.stringify(removed.roles)).not.toContain(id)
  await writeFile(path.join(f.directory, 'unit.test.mjs'), testFile)
  await service.close()
  service = await open()
  await service.send({ target: 'diag', messageId: 'no-check', message: 'Follow up.' })
  expect(await wait()).not.toHaveProperty('verification')
  expect(frames.at(-1).offered).not.toContain('run_workspace_check')
  expect(approve).toHaveBeenCalledTimes(1)
}, 30000)

it('keeps a lead approval on its one follow-up and never follows a changed test entry', async () => {
  const f = await setup()
  const file = path.join(f.directory, 'unit.test.mjs')
  await writeFile(file, testFile)
  const confirm = vi.fn(() => false)
  const caps = ['read', 'search']
  const service = await createTeammatesService({
    workspace: f.ws, root: { sessionId: SESSION, birth: BIRTH }, ledgerRoot: f.ledgerRoot,
    config: { ...CONFIG, rootAuthorizedCapabilities: caps, availableCapabilities: caps,
      limits: { ...CONFIG.limits, maxMessageChars: 2048, maxSummaryChars: 2048 } },
    confirmNativeWorkspaceCheck: confirm,
    captureLeadCheck: () => () => true,
    rootSink: {
      async deliverMessage(effect) { return { inputId: effect.messageId, reportOnly: true } },
      async startTurn() { throw Error('Unexpected root turn') },
    },
    modelFactory: () => ({
      binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'a'.repeat(64) },
      async generate(request, emit) {
        const tool = request.tools.find(t => t.name === 'run_workspace_check')
        if (tool && request.messages.at(-1)?.role !== 'tool') {
          const [checkId] = tool.inputSchema.properties.checkId.enum
          return { type: 'tools', calls: [{ id: 'check', name: tool.name, argumentsJson: JSON.stringify({ checkId }) }] }
        }
        emit('Done.')
        return { type: 'end' }
      },
    }),
  })
  onTestFinished(() => service.close())
  const tools = createTeammatesTools(service)
  const ctx = { sessionId: SESSION, inputId: 'lead', start: 1, request: 2, signal: new AbortController().signal }
  const call = (name, args, callId) => tools.find(t => t.definition.name === name).execute(args, { ...ctx, callId })
  const wait = async () => {
    const r = await service.waitAgent({ targets: ['tester'], timeoutMs: 12000 })
    expect(r.timedOut).toBe(false)
    return JSON.parse(r.agents[0].lastReceipt.summary).verification.checks[0].status
  }
  await service.spawn({ role: 'test_engineer', name: 'tester', description: 'Check', prompt: 'Test.', operationId: 'first' })
  expect(await wait()).toBe('unrun')
  const grant = { target: 'tester', message: 'Run again', approveWorkspaceCheck: service.workspaceCheckDetails()[0].id }
  const failedList = createTeammatesTools({ ...service, listAgents: async () => { throw Error('list failed') } })
    .find(t => t.definition.name === 'list_agents')
  await expect(failedList.execute({ includeCapabilities: true }, ctx)).rejects.toThrow('list failed')
  expect((await call('send_message', grant, 'no-list')).errorCode).toBe('TEAMMATE_REQUEST_INVALID')
  const info = await call('list_agents', { includeCapabilities: true }, 'list')
  const [{ id }] = JSON.parse(info.content).workspaceChecks
  const args = { target: 'tester', message: 'Run again', approveWorkspaceCheck: id }
  expect((await call('send_message', { ...args, approveWorkspaceCheck: 'unknown' }, 'bad')).errorCode).toBe('TEAMMATE_REQUEST_INVALID')
  await call('send_message', args, 'allowed')
  expect(await wait()).toBe('passed')
  expect(confirm).toHaveBeenCalledTimes(1)
  const independent = await call('send_message', { target: 'tester', message: 'No approval.', newTask: true }, 'again')
  expect(JSON.parse(independent.content)).toMatchObject({ accepted: true, newTask: true })
  expect(await wait()).toBe('unrun')
  await writeFile(file, testFile + '\n// updated')
  await call('send_message', args, 'changed')
  expect(await wait()).toBe('unrun')
  expect(confirm).toHaveBeenCalledTimes(3)
  expect(await readFile(f.marker, 'utf8')).toBe('ran\n')
}, 30000)

it('spends the lead decision even if verification fails transiently before the first matching run', async () => {
  const f = await setup()
  await writeFile(path.join(f.directory, 'unit.test.mjs'), testFile)
  const confirm = vi.fn(() => false)
  const assertWorkspace = vi.fn(f.ws.assertWorkspace)
  const checks = nativeWorkspaceChecks({ ...f.ws, assertWorkspace }, confirm)
  await checks.refresh()
  const [{ id }] = checks.catalog()
  const runner = await checks.open(undefined, { id, entry: checks.snapshot().get(id), current: () => true })
  // Keep the same physical file/version: replacing it would itself reject both runs.
  assertWorkspace.mockRejectedValueOnce(Error('temporary failure'))
  const run = () => runner.run(id, { signal: new AbortController().signal })
  expect(await run()).toMatchObject({ status: 'denied', reason: 'approval-error', error: 'temporary failure' })
  expect(confirm).not.toHaveBeenCalled()
  expect(await run()).toMatchObject({ status: 'denied', reason: 'approval-denied' })
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(existsSync(f.marker)).toBe(false)
})

it('rejects changes to the approved entry before and during confirmation and never grants a later run', async () => {
  const f = await setup()
  const test = path.join(f.directory, 'unit.test.mjs')
  await writeFile(test, testFile)
  const confirm = vi.fn(async () => true)
  const checks = nativeWorkspaceChecks(f.ws, confirm)
  const runner = await checks.open()
  const [{ id }] = runner.catalog()
  const run = () => runner.run(id, { signal: new AbortController().signal })
  expect((await runner.run('not-a-check')).status).toBe('unavailable')
  expect(confirm).not.toHaveBeenCalled()
  confirm.mockImplementationOnce(async () => { await writeFile(test, testFile + '\n// replaced'); return true })
  expect((await run()).status).toBe('denied')
  expect((await run()).status).toBe('denied')
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(existsSync(f.marker)).toBe(false)
})

it('does not add a request without read and search or next to a snapshot catalog', async () => {
  const f = await setup()
  await writeFile(path.join(f.directory, 'unit.test.mjs'), testFile)
  const confirm = vi.fn(() => true)
  const host = options => createTeammateActorHost({
    workspace: f.ws, root: { sessionId: SESSION, birth: BIRTH }, config: CONFIG,
    reportFact: vi.fn(), modelFactory: vi.fn(), confirmNativeWorkspaceCheck: confirm, ...options,
  })
  const limited = host({ config: { ...CONFIG, rootAuthorizedCapabilities: ['read'] } })
  onTestFinished(() => limited.close())
  await limited.refreshWorkspaceChecks?.()
  expect(limited.roleCapabilities('test_engineer').checks).toEqual({})
  const snapshot = host({
    confinedSnapshotChecks: {
      roles: ['test_engineer'],
      runner: {
        kind: 'confined-snapshot-check-runtime', enabled: true, workspace: f.directory,
        catalog: () => [{ id: 'snapshot-only', title: 'Committed', entry: 'checks/test.mjs' }],
        run: vi.fn(), approvalRequestFor: vi.fn(),
      },
    },
  })
  onTestFinished(() => snapshot.close())
  expect(snapshot.refreshWorkspaceChecks).toBeUndefined()
  expect(snapshot.roleCapabilities('test_engineer').checks).toEqual({ snapshot: ['snapshot-only'] })
  expect(snapshot.roleCapabilities('diagnostician').checks).toEqual({})
  expect(confirm).not.toHaveBeenCalled()
})

it('ignores unrelated tests, directory links and workspaces containing private state', async () => {
  const f = await setup()
  const outside = path.join(path.dirname(f.directory), 'elsewhere')
  await mkdir(outside)
  await writeFile(path.join(outside, 'outside.test.mjs'), testFile)
  await symlink(outside, path.join(f.directory, 'tests'), process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(path.join(f.directory, 'unrelated.test.mjs'), "// import { test } from 'node:test'")
  await writeFile(path.join(f.directory, 'product.mjs'), testFile)
  expect(await discoverWorkspaceChecks(f.ws)).toEqual([])
  const test = path.join(f.directory, 'test')
  await mkdir(test)
  await writeFile(path.join(test, 'sample.test.cjs'), "const {test} = require('node:test')\ntest('works', () => {})")
  const found = await discoverWorkspaceChecks(f.ws)
  expect(found.map(entry => entry.check.argv)).toEqual([['node', '--test', './test/sample.test.cjs']])
  const nested = await localWorkspace(f.directory, { home: path.join(f.directory, 'state') })
  onTestFinished(() => nested.close())
  expect(nested.managedCommandIssue).toBe('COMMAND_OUTPUT_LOCATION_INVALID')
  expect(await discoverWorkspaceChecks(nested)).toEqual([])
})

it('uses a direct installed Vitest entry only for supported scripts and rejects lifecycle wrappers', async () => {
  const f = await setup()
  const file = path.join(f.directory, 'package.json')
  const manifest = scripts => writeFile(file, JSON.stringify({ scripts }))
  await manifest({ test: 'vitest run ./test' })
  expect(await discoverWorkspaceChecks(f.ws)).toEqual([])
  const installed = path.join(f.directory, 'node_modules', 'vitest')
  await mkdir(installed, { recursive: true })
  await writeFile(path.join(installed, 'package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: './vitest.mjs' } }))
  await writeFile(path.join(installed, 'vitest.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  const runner = await nativeWorkspaceChecks(f.ws, () => true).open()
  expect(runner.catalog()).toMatchObject([{
    id: 'vitest', title: 'Vitest test', description: 'package.json', argv: ['node', 'node_modules/vitest/vitest.mjs', 'run', 'test'],
  }])
  const result = await runner.run('vitest', { signal: new AbortController().signal })
  expect(result.status).toBe('passed')
  expect(JSON.parse(result.stdout)).toEqual(['run', 'test'])
  for (const scripts of [
    { test: 'vitest run && node foo.js' }, { test: 'vitest run', pretest: 'node foo.js' },
    { test: 'npm exec vitest run' }, { test: 'vitest run --passWithNoTests' },
  ]) {
    await manifest(scripts)
    expect(await discoverWorkspaceChecks(f.ws)).toEqual([])
  }
  expect((await runner.run('vitest', { signal: new AbortController().signal })).status).toBe('denied')
})

it('bounds mixed catalogs and distinguishes named Vitest scripts without exposing argv', async () => {
  const f = await setup()
  const installed = path.join(f.directory, 'node_modules', 'vitest')
  await mkdir(installed, { recursive: true })
  await writeFile(path.join(installed, 'package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: './vitest.mjs' } }))
  await writeFile(path.join(installed, 'vitest.mjs'), 'throw Error("Discovery must not run tests")')
  const scripts = Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['test:case-' + i, 'vitest run ./case-' + i]))
  await writeFile(path.join(f.directory, 'package.json'), JSON.stringify({ scripts }))
  for (let i = 0; i < 32; i++) await writeFile(path.join(f.directory, i + '.test.mjs'), testFile)
  const host = createTeammateActorHost({
    workspace: f.ws, root: { sessionId: SESSION, birth: BIRTH }, config: CONFIG,
    reportFact: vi.fn(), modelFactory: vi.fn(), confirmNativeWorkspaceCheck: vi.fn(),
  })
  onTestFinished(() => host.close())
  await host.refreshWorkspaceChecks()
  const details = host.workspaceCheckDetails()
  expect(details).toHaveLength(32)
  expect(new Set(details.map(row => row.id)).size).toBe(32)
  expect(details.map(row => row.id)).toEqual(host.roleCapabilities('test_engineer').checks.workspace)
  expect(details.filter(row => row.path === 'package.json')).toHaveLength(16)
  expect(details[0]).toEqual({ id: expect.stringMatching(/^vitest-/), name: 'Vitest test:case-0', path: 'package.json' })
  expect(JSON.stringify(details)).not.toMatch(/argv|vitest run|node_modules/)
})

it('runs a real existing Vitest CLI offline and records both failure and success', async () => {
  const f = await setup()
  // Use the existing test dependency in place. The fixture entry only forwards
  // to its public CLI and has no dependency install or package manager hooks.
  const installed = path.join(f.directory, 'node_modules', 'vitest')
  await mkdir(installed, { recursive: true })
  const cli = new URL('./vitest.mjs', pathToFileURL(createRequire(import.meta.url).resolve('vitest/package.json')))
  await writeFile(path.join(installed, 'package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: './vitest.mjs' } }))
  await writeFile(path.join(installed, 'vitest.mjs'), 'import ' + JSON.stringify(cli.href))
  await writeFile(path.join(f.directory, 'package.json'),
    JSON.stringify({ scripts: { test: 'vitest run --config vitest.config.mjs' } }))
  await writeFile(path.join(f.directory, 'vitest.config.mjs'),
    'export default { test: { globals: true, cache: false, maxWorkers: 1, minWorkers: 1 } }')
  const test = path.join(f.directory, 'example.test.mjs')
  const approve = vi.fn(() => true)
  const checks = nativeWorkspaceChecks(f.ws, approve)
  for (const expected of [3, 2]) {
    await writeFile(test, "it('tiny addition', () => expect(1 + 1).toBe(" + expected + '))')
    const runner = await checks.open()
    const result = await runner.run('vitest')
    expect(result.status, result.stderr).toBe(expected === 2 ? 'passed' : 'failed')
    expect(result.stdout + result.stderr).toContain('example.test.mjs')
  }
  expect(approve).toHaveBeenCalledTimes(2)
}, 30000)

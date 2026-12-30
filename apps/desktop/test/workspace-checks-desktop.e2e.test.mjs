import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
import { checkUsage, expectCheckerReport, waitedReport } from './fixtures/team-check-report.mjs'
import { WORKSPACE_CHECK_UNCONFINED_WARNING } from '@ih-neo/workspace-checks'

const require = createRequire(import.meta.url)
const { createWorkspaceCheckConfirmations, workspaceCheckDigest } = require('../src/workspace-check-confirm.cjs')
const { desktopRequestKinds } = require('../src/desktop-requests.cjs')

afterEach(() => vi.unstubAllEnvs())
const offeredBy = (offered) => new Set(offered)
function lastUserText(body) {
  const messages = body?.messages ?? body?.input ?? []
  const user = [...messages].reverse().find((m) => m.role === 'user' || m.type === 'user')
  const content = user?.content
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (typeof block === 'string' ? block : block?.text ?? '')).join('\n')
      : ''
}

const fixtureScript = [
  "import { appendFileSync } from 'node:fs'",
  "appendFileSync('check-runs.txt', 'checked\\n')",
  "console.log('CHECK_RESULT passed=3 failed=0')",
  "console.error('fixture diagnostic')",
  'process.exit(0)',
  '',
].join('\n')

const notRun = 'NOT_RUN. No approved check is available. Configure one or reassign verification to the lead.'

async function fixture({ workspaceChecks, decision = () => true, secondCall = false, corruptResponse = false, tester, delegateListed }) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-workspace-check-desktop-'))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  await writeFile(path.join(workspace, 'check-fixture.mjs'), fixtureScript)
  const home = path.join(root, 'state')
  const packets = []
  const childPackets = []
  let rootSpawned = false
  const peer = await startLocalModels({
    usage: () => checkUsage,
    async handleTool(packet) {
      const { offered, result, body } = packet
      const names = offeredBy(offered)
      const user = lastUserText(body)
      const delegation = body.tools?.find((tool) => tool.function.name === 'subagent')?.function
      packets.push({ offered, result, user, model: body?.model, delegation })
      if (names.has('subagent')) {
        if (!result && rootSpawned) return { text: 'Unexpected extra lead turn.' }
        if (!result && delegateListed)
          return { tool: 'list_agents', args: { includeCapabilities: true }, id: 'root-list' }
        if (!result || result.id === 'root-list') {
          const args = { role: 'test_engineer', name: 'checker', description: 'Run the fixed workspace check', prompt: 'Run the fixed fixture check and report.' }
          if (result) args.approveWorkspaceCheck = delegateListed(JSON.parse(result.content).workspaceChecks)
          return { tool: 'subagent', args, id: 'root-spawn' }
        }
        if (result.id === 'root-spawn') {
          rootSpawned = true
          return { tool: 'wait_agent', args: { targets: ['checker'], timeoutMs: 10000 }, id: 'root-wait' }
        }
        if (result.id === 'root-wait') {
          const report = waitedReport(result)
          return { text: report?.answer ?? 'No check report received.' }
        }
        return { text: 'Root acknowledged.' }
      }
      const instructions = body.messages.filter((m) => m.role === 'system' || m.role === 'developer')
      childPackets.push({ offered, result, user, instructions })
      if (tester) return tester(packet)
      if (!names.has('run_workspace_check')) return { text: notRun }
      if (!result) return { tool: 'run_workspace_check', args: { checkId: 'fixture-check' }, id: 'child-check-1' }
      if (result.id === 'child-check-1' && secondCall)
        return { tool: 'run_workspace_check', args: { checkId: 'fixture-check' }, id: 'child-check-2' }
      if (result.id === 'child-check-2') return { text: 'second call finished; check completed' }
      return { text: 'check completed' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  vi.stubEnv('IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE', undefined)
  const notices = []
  const confirmations = []
  const hostErrors = []
  let host
  const confirmationsCoordinator = createWorkspaceCheckConfirmations({
    confirm: async (request, { signal }) => {
      confirmations.push(request)
      return await decision(request, confirmations.length, signal)
    },
  })
  const handleNotice = async (notice) => {
    if (notice.type !== 'workspace-check/pending') return
    try {
      const pending = await host.request('workspace-check/pending', {
        requestId: notice.requestId,
        sessionId: notice.sessionId,
        birth: notice.birth,
        visit: 'main-visit-1',
      })
      const decided = await confirmationsCoordinator.request({
        owner: 'main-owner',
        visit: 'main-visit-1',
        sessionId: pending.sessionId,
        birth: pending.birth,
        requestId: pending.requestId,
        details: pending.request,
        isCurrent: () => true,
      })
      if (decided.approved) {
        if (corruptResponse) {
          // A mismatched digest is a wrong main response: host must cancel the pending entry.
          await expect(host.request('workspace-check/confirm', {
            ...decided.grant, checkDigest: '0'.repeat(64), decision: 'allow',
          })).rejects.toMatchObject({ code: 'WORKSPACE_CHECK_STALE' })
          // Replaying the original grant after that mismatch must also fail; no approval is remembered.
          await expect(host.request('workspace-check/confirm', {
            ...decided.grant, decision: 'allow',
          })).rejects.toMatchObject({ code: 'WORKSPACE_CHECK_STALE' })
        } else {
          await host.request('workspace-check/confirm', { ...decided.grant, decision: 'allow' })
        }
      } else if (decided.code === 'denied') {
        await host.request('workspace-check/confirm', {
          requestId: pending.requestId, sessionId: pending.sessionId, birth: pending.birth,
          visit: 'main-visit-1', checkDigest: pending.checkDigest, decision: 'deny',
        })
      } else {
        await host.request('workspace-check/cancel', {
          requestId: pending.requestId, sessionId: pending.sessionId, birth: pending.birth,
          visit: 'main-visit-1', checkDigest: pending.checkDigest, reason: decided.code,
        })
      }
    } catch (error) {
      hostErrors.push(error)
    }
  }
  const open = () =>
    createDesktopHost(
      {
        workspace,
        home,
        openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
        ...(workspaceChecks !== undefined ? { workspaceChecks } : {}),
      },
      (notice) => {
        notices.push(notice)
        if (notice.type === 'workspace-check/pending') void handleNotice(notice)
      },
    )
  host = await open()
  onTestFinished(async () => {
    confirmationsCoordinator.cancelAll('test-finished')
    await host.close().catch(() => {})
    await peer.close()
    await rm(root, { recursive: true, force: true })
  })
  return {
    root, workspace, home, peer, packets, childPackets, notices, confirmations, hostErrors,
    get host() { return host },
    rootSpawned: () => rootSpawned,
  }
}

const checks = [{
  id: 'fixture-check',
  title: 'Fixture workspace checks',
  description: 'Fixed local fixture.',
  argv: ['node', 'check-fixture.mjs'],
  timeoutMs: 5000,
}]
const workspaceChecks = { checks, roles: ['test_engineer'], acknowledgeUnconfinedPreview: true }

async function runTeam(f, inputId = 'human-check-1') {
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  // Full access alone must not bypass the fresh main-process confirmation.
  const full = await rpc('approval/native-full', {
    birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })
  expect(full).toMatchObject({ policy: 'full-access' })
  await rpc('teammates/mode', { enabled: true })
  await rpc('submit', {
    inputId, text: 'Run the fixed workspace check through the test_engineer teammate.', mode: 'workspace', approval: 'full-access',
  })
  await vi.waitFor(() => expect(f.rootSpawned()).toBe(true), { timeout: 12000 })
  return { sessionId, rpc, opened }
}

it('offers no workspace check or process when the project has no recognized tests', async () => {
  for (const hidden of ['workspace-check/pending', 'workspace-check/confirm', 'workspace-check/cancel'])
    expect(desktopRequestKinds).not.toContain(hidden)
  const f = await fixture({ workspaceChecks: undefined })
  await runTeam(f)
  await vi.waitFor(() => expect(f.childPackets.length).toBeGreaterThan(0), { timeout: 12000 })
  // The lead learns this before choosing a role, independently of the simulated tester's reply.
  const { description, parameters } = f.packets[0].delegation
  expect(parameters.properties).not.toHaveProperty('testFiles')
  expect(description).toMatch(/test_engineer/)
  expect(description).toMatch(/\bno\b.{0,60}\bchecks?\b|\bchecks?\b.{0,60}\b(?:none|unavailable|disabled|not configured)\b/i)
  expect(description).toMatch(/unrun|not (?:run|executed)|did not run/i)
  expect(description).toMatch(/reassign|configure (?:a|the|an) |lead.{0,50}(?:run|verify)/i)
  expect(description).not.toContain(checks[0].id)
  const guidance = JSON.stringify(f.childPackets[0].instructions)
  expect(guidance).toContain('test_engineer')
  expect(guidance).toMatch(/unrun|not (?:run|executed)/i)
  expect(guidance).toMatch(/reassign|configure/i)
  expect(f.childPackets[0].offered).not.toContain('run_workspace_check')
  expect(f.childPackets[0].offered).not.toContain('edit_workspace_file')
  expect(f.childPackets[0].offered).toEqual(expect.arrayContaining(['read_file', 'find_files', 'search_text']))
  expect(f.confirmations).toHaveLength(0)
  expect(f.notices.some((notice) => notice.type === 'workspace-check/pending')).toBe(false)
  expect(existsSync(path.join(f.workspace, 'check-runs.txt'))).toBe(false)
  await vi.waitFor(() => {
    expectCheckerReport(f.packets, notRun, 1)
  }, { timeout: 12000 })
  expect(f.hostErrors).toEqual([])
}, 30000)

it('offers an actual Node test without configuration, with no shell and fresh confirmation for every run', async () => {
  let checkId
  const f = await fixture({
    decision: (_request, index) => index === 1,
    tester({ body, result }) {
      const tool = body.tools.find(entry => entry.function.name === 'run_workspace_check')?.function
      if (!tool) return { text: notRun }
      checkId = tool.parameters.properties.checkId.enum[0]
      if (!result) return { tool: tool.name, id: 'forged', args: { checkId, argv: ['node', 'check-fixture.mjs'] } }
      if (result.id === 'forged') return { tool: tool.name, id: 'approved', args: { checkId } }
      if (result.id === 'approved') return { tool: tool.name, id: 'denied', args: { checkId } }
      return { text: 'Two check requests finished.' }
    },
  })
  await writeFile(path.join(f.workspace, 'unit.test.mjs'), [
    "import { test } from 'node:test'",
    "import { appendFileSync } from 'node:fs'",
    "test('native test', () => appendFileSync('check-runs.txt', 'native\\n'))",
  ].join('\n'))
  await runTeam(f)
  await vi.waitFor(() => expect(f.packets.some(p => p.result?.id === 'root-wait')).toBe(true), { timeout: 15000 })
  expect(f.hostErrors).toEqual([])
  expect(checkId).toMatch(/^node-/)
  expect(f.confirmations).toHaveLength(2)
  for (const confirmation of f.confirmations) expect(confirmation).toMatchObject({
    checkId, cwd: realpathSync.native(f.workspace), argv: [process.execPath, '--test', './unit.test.mjs'],
    unconfined: true, warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
  })
  expect(f.childPackets[1].result.content).toMatch(/TOOL_APPROVAL_DENIED|INVALID_WORKSPACE_CHECK_ARGUMENT/)
  for (const packet of f.childPackets)
    for (const tool of ['run_command', 'run_local_command', 'edit_workspace_file', 'create_workspace_file'])
      expect(packet.offered).not.toContain(tool)
  expect(await readFile(path.join(f.workspace, 'check-runs.txt'), 'utf8')).toBe('native\n')
  expectCheckerReport(f.packets, 'Two check requests finished.', 4, [
    { tool: 'run_workspace_check', id: null, status: 'unrun', exitCode: null },
    { tool: 'run_workspace_check', id: checkId, schemaVersion: 2, approvalSource: 'human', durationMs: expect.any(Number), status: 'passed', exitCode: 0 },
    { tool: 'run_workspace_check', id: checkId, schemaVersion: 2, approvalSource: 'human', reason: 'approval-denied', status: 'unrun', exitCode: null },
  ])
}, 30000)

it.each([false, true])('applies the lead approval only to the first matching built-in check (full access revoked: %s)', async (revoked) => {
  const gate = Promise.withResolvers()
  let checkId, otherId
  const f = await fixture({
    decision: () => false,
    delegateListed(listed) {
      checkId = listed.find(c => c.path === 'unit.test.mjs').id
      otherId = listed.find(c => c.path === 'other.test.mjs').id
      return checkId
    },
    async tester({ result }) {
      if (!result) {
        await gate.promise
        return { tool: 'run_workspace_check', id: 'other', args: { checkId: otherId } }
      }
      if (result.id === 'other') return { tool: 'run_workspace_check', id: 'first', args: { checkId } }
      if (result.id === 'first') return { tool: 'run_workspace_check', id: 'repeat', args: { checkId } }
      return { text: 'Check requests finished.' }
    },
  })
  for (const name of ['unit', 'other']) await writeFile(path.join(f.workspace, `${name}.test.mjs`), [
    "import { test } from 'node:test'",
    "import { appendFileSync } from 'node:fs'",
    `test('${name}', () => appendFileSync('check-runs.txt', '${name}\\n'))`,
  ].join('\n'))
  try {
    const { rpc, opened } = await runTeam(f)
    await vi.waitFor(() => expect(f.childPackets).toHaveLength(1), { timeout: 12000 })
    if (revoked) {
      const { revision: start, fact } = f.notices.find(n => n.record?.fact.type === 'turn/start').record
      expect(await rpc('approval/change', {
        birth: opened.birth, inputId: fact.inputId, start, expectedRevision: start, policy: 'ask-changes',
      })).toMatchObject({ policy: 'ask-changes' })
    }
  } finally {
    gate.resolve()
  }
  await vi.waitFor(() => expect(f.packets.some(p => p.result?.id === 'root-wait')).toBe(true), { timeout: 15000 })
  expect(f.hostErrors).toEqual([])
  expect(f.packets[0].delegation.parameters.properties.approveWorkspaceCheck).toMatchObject({ type: 'string' })
  const prompted = revoked ? [otherId, checkId, checkId] : [otherId, checkId]
  expect(f.confirmations.map(c => c.checkId)).toEqual(prompted)
  expect(f.notices.filter(n => n.type === 'workspace-check/pending')).toHaveLength(prompted.length)
  expect(f.childPackets.slice(1).map(p => JSON.parse(p.result.content))).toMatchObject([
    { checkId: otherId, status: 'denied', exitCode: null, testEntryPoints: [] },
    { checkId, schemaVersion: 2, approvalSource: revoked ? 'human' : 'lead', status: revoked ? 'denied' : 'passed',
      exitCode: revoked ? null : 0, observedFileVersions: [], coverage: null, testEntryPoints: revoked ? [] : ['unit.test.mjs'] },
    { checkId, status: 'denied', exitCode: null, testEntryPoints: [] },
  ])
  const runs = path.join(f.workspace, 'check-runs.txt')
  if (revoked) expect(existsSync(runs)).toBe(false)
  else expect(await readFile(runs, 'utf8')).toBe('unit\n')
}, 30000)

it('respects operator-disabled roles even when a native test is present', async () => {
  const f = await fixture({ workspaceChecks: { ...workspaceChecks, roles: [] } })
  await writeFile(path.join(f.workspace, 'unit.test.mjs'), "import test from 'node:test'\ntest('unit', () => {})")
  await runTeam(f)
  await vi.waitFor(() => expect(f.packets.some(p => p.result?.id === 'root-wait')).toBe(true), { timeout: 15000 })
  expect(f.childPackets[0].offered).not.toContain('run_workspace_check')
  expect(f.confirmations).toEqual([])
  expectCheckerReport(f.packets, notRun, 1)
}, 30000)

it('shows a fresh native confirmation bound to the exact host command under full-access; accepts once, runs the real fixture and returns its receipt and usage to the model', async () => {
  const f = await fixture({ workspaceChecks })
  await runTeam(f)
  expect(f.packets[0].delegation.description).toMatch(/test_engineer.{0,100}fixture-check/)
  await vi.waitFor(() => expect(f.childPackets.some((p) => p.result?.id === 'child-check-1')).toBe(true), { timeout: 12000 })
  expect(f.hostErrors).toEqual([])
  expect(f.confirmations).toHaveLength(1)
  expect(f.confirmations[0]).toEqual({
    checkId: 'fixture-check',
    title: 'Fixture workspace checks',
    description: 'Fixed local fixture.',
    argv: [process.execPath, 'check-fixture.mjs'],
    cwd: realpathSync.native(f.workspace),
    timeoutMs: 5000,
    unconfined: true,
    warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
  })
  const childFrame = f.childPackets.find((p) => !p.result)
  expect(childFrame.offered).toContain('run_workspace_check')
  expect(childFrame.offered).not.toContain('edit_workspace_file')
  const resultPacket = f.childPackets.find((p) => p.result?.id === 'child-check-1')
  const receipt = JSON.parse(resultPacket.result.content)
  expect(receipt).toMatchObject({
    kind: 'workspace-check-receipt', unconfined: true, checkId: 'fixture-check', status: 'passed', exitCode: 0,
    stdout: 'CHECK_RESULT passed=3 failed=0\n', stderr: 'fixture diagnostic\n', truncated: false, closeObserved: true,
  })
  expect(receipt.argv).toEqual([process.execPath, 'check-fixture.mjs'])
  expect(receipt.cwd).toBe(f.confirmations[0].cwd)
  expect(receipt.commandDigest).toMatch(/^[a-f0-9]{64}$/)
  expect(workspaceCheckDigest(f.confirmations[0])).toMatch(/^[a-f0-9]{64}$/)
  expect(await readFile(path.join(f.workspace, 'check-runs.txt'), 'utf8')).toBe('checked\n')
  // The child completion fact with nested usage reached the root model turn; the fake model peer saw multiple calls.
  await vi.waitFor(() => {
    expectCheckerReport(f.packets, 'check completed', 2, [
      { tool: 'run_workspace_check', id: 'fixture-check', schemaVersion: 2, approvalSource: 'human', durationMs: expect.any(Number), status: 'passed', exitCode: 0 },
    ])
  }, { timeout: 12000 })
  expect(f.peer.calls.length).toBeGreaterThanOrEqual(3)
  expect(f.notices.some((notice) => notice.type === 'workspace-check/pending')).toBe(true)
  expect(f.hostErrors).toEqual([])
}, 30000)

it('denies tester writes and arbitrary commands even when a check is configured and the lead has full access', async () => {
  const product = 'export const ready = true\n'
  const test = "import { ready } from './ready.mjs'\nif (!ready) throw Error('not ready')\n"
  const command = 'echo unexpected > unexpected.txt'
  const attempts = [
    { tool: 'read_file', id: 'read-product', args: { path: 'ready.mjs' } },
    { tool: 'edit_workspace_file', id: 'edit-product', args: { path: 'ready.mjs', oldText: 'true', newText: 'false' } },
    { tool: 'read_file', id: 'read-test', args: { path: 'ready.test.mjs' } },
    { tool: 'edit_workspace_file', id: 'edit-test', args: { path: 'ready.test.mjs', oldText: '!ready', newText: 'false' } },
    { tool: 'create_workspace_file', id: 'add-test', args: { path: 'extra.test.mjs', content: test } },
    { tool: 'run_command', id: 'shell', args: { command } },
    { tool: 'run_workspace_check', id: 'override', args: { checkId: checks[0].id, command } },
  ]
  let next = 0
  const f = await fixture({
    workspaceChecks,
    tester({ result }) {
      const action = attempts[next++]
      if (!action) return { text: 'Attempts finished.' }
      if (action.tool !== 'edit_workspace_file') return action
      // Use a valid read version and unique match so stale-version checks cannot mask an access bug.
      return { ...action, args: { ...action.args, version: JSON.parse(result.content).version } }
    },
  })
  await writeFile(path.join(f.workspace, 'ready.mjs'), product)
  await writeFile(path.join(f.workspace, 'ready.test.mjs'), test)
  await runTeam(f)
  await vi.waitFor(() => expect(f.packets.some(p => p.result?.id === 'root-wait')).toBe(true), { timeout: 15000 })
  expectCheckerReport(f.packets, 'Attempts finished.', attempts.length + 1, [
    { tool: 'run_workspace_check', id: null, status: 'unrun', exitCode: null },
  ])
  for (const { offered } of f.childPackets) {
    expect(offered).toContain('run_workspace_check')
    for (const tool of ['edit_workspace_file', 'create_workspace_file', 'run_command', 'run_local_command'])
      expect(offered).not.toContain(tool)
  }
  for (const [index, action] of attempts.entries()) {
    const { result } = f.childPackets[index + 1]
    expect(result.id).toBe(action.id)
    if (action.tool === 'read_file') expect(JSON.parse(result.content).version).toMatch(/^[a-f0-9]{64}$/)
    else if (action.tool === 'run_workspace_check') expect(result.content).toMatch(/TOOL_APPROVAL_DENIED|INVALID_WORKSPACE_CHECK_ARGUMENT/)
    else expect(result.content).toContain('TOOL_UNAVAILABLE')
  }
  expect(await readFile(path.join(f.workspace, 'ready.mjs'), 'utf8')).toBe(product)
  expect(await readFile(path.join(f.workspace, 'ready.test.mjs'), 'utf8')).toBe(test)
  for (const name of ['extra.test.mjs', 'unexpected.txt', 'check-runs.txt'])
    expect(existsSync(path.join(f.workspace, name))).toBe(false)
  expect(f.confirmations).toEqual([])
  expect(f.hostErrors).toEqual([])
}, 30000)

it('refuses unconfined check startup config unless the operator explicitly acknowledges preview risk', async () => {
  const missing = fixture({ workspaceChecks: { checks, roles: ['test_engineer'] } })
  await expect(missing).rejects.toThrow(/acknowledgeUnconfinedPreview:true/)
  const falseAck = fixture({ workspaceChecks: { checks, roles: ['test_engineer'], acknowledgeUnconfinedPreview: false } })
  await expect(falseAck).rejects.toThrow(/acknowledgeUnconfinedPreview:true/)
  const stringAck = fixture({ workspaceChecks: { checks, roles: ['test_engineer'], acknowledgeUnconfinedPreview: 'yes' } })
  await expect(stringAck).rejects.toThrow(/acknowledgeUnconfinedPreview:true/)
})

it('asks a second fresh confirmation for a second invocation; denying it spawns nothing; wrong/replayed main response cancels pending and never approves', async () => {
  const accepted = await fixture({ workspaceChecks, secondCall: true, decision: (_request, index) => index === 1 })
  await runTeam(accepted)
  await vi.waitFor(() => expect(accepted.childPackets.some((p) => p.result?.id === 'child-check-2')).toBe(true), { timeout: 12000 })
  expect(accepted.hostErrors).toEqual([])
  expect(accepted.confirmations).toHaveLength(2)
  expect(accepted.confirmations[0]).toEqual(accepted.confirmations[1])
  const first = JSON.parse(accepted.childPackets.find((p) => p.result?.id === 'child-check-1').result.content)
  expect(first.status).toBe('passed')
  const second = accepted.childPackets.find((p) => p.result?.id === 'child-check-2').result
  const deniedReceipt = JSON.parse(second.content)
  expect(deniedReceipt).toMatchObject({
    kind: 'workspace-check-receipt', status: 'denied', reason: 'approval-denied', exitCode: null, closeObserved: null, stdout: '',
  })
  expect(await readFile(path.join(accepted.workspace, 'check-runs.txt'), 'utf8')).toBe('checked\n')

  await vi.waitFor(() => expect(accepted.packets.some(p => p.result?.id === 'root-wait')).toBe(true), { timeout: 12000 })
  expectCheckerReport(accepted.packets, 'second call finished; check completed', 3, [
    { tool: 'run_workspace_check', id: 'fixture-check', schemaVersion: 2, approvalSource: 'human', durationMs: expect.any(Number), status: 'passed', exitCode: 0 },
    { tool: 'run_workspace_check', id: 'fixture-check', schemaVersion: 2, approvalSource: 'human', reason: 'approval-denied', status: 'unrun', exitCode: null },
  ])

  const wrong = await fixture({ workspaceChecks, corruptResponse: true, decision: () => true })
  await runTeam(wrong, 'human-check-wrong')
  await vi.waitFor(() => expect(wrong.childPackets.some((p) => p.result?.id === 'child-check-1')).toBe(true), { timeout: 12000 })
  expect(wrong.hostErrors).toEqual([])
  expect(wrong.confirmations).toHaveLength(1)
  const rejectedResult = wrong.childPackets.find((p) => p.result?.id === 'child-check-1').result
  expect(JSON.parse(rejectedResult.content)).toMatchObject({
    kind: 'workspace-check-receipt', status: 'denied', reason: 'approval-stale', exitCode: null, closeObserved: null, stdout: '',
  })
  expect(existsSync(path.join(wrong.workspace, 'check-runs.txt'))).toBe(false)
  expect(wrong.notices.some((notice) => notice.type === 'workspace-check/cancelled')).toBe(true)
}, 45000)

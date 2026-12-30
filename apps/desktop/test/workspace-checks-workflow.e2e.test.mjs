import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
import { checkUsage, waitedReport } from './fixtures/team-check-report.mjs'
import { WORKSPACE_CHECK_UNCONFINED_WARNING } from '@ih-neo/workspace-checks'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'

const require = createRequire(import.meta.url)
const { createWorkspaceCheckConfirmations } = require('../src/workspace-check-confirm.cjs')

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

const greetingSource = "export const greeting = 'hello world'\n"
const testSource = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { greeting } from './greeting.mjs'",
  '',
  "test('greeting is the required welcome', () => {",
  "  assert.equal(greeting, 'good morning', `Expected good morning, received ${greeting}`)",
  '})',
  '',
].join('\n')
const checks = [{
  id: 'greeting-tests',
  title: 'Greeting workspace tests',
  description: 'Fixed Node test check for greeting.mjs.',
  argv: ['node', '--test', 'greeting.test.mjs'],
  timeoutMs: 10000,
}]
const workspaceChecks = { checks, roles: ['test_engineer'], acknowledgeUnconfinedPreview: true }

// The loopback tester uses only the same tool results a real child receives. A command
// digest identifies argv and cwd, so it cannot tell the lead which source version ran.
function* verifyGreeting(run, checkId) {
  const read = (path, phase) => ({ tool: 'read_file', args: { path }, id: run + '-' + phase })
  const source = yield read('greeting.mjs', 'source-before')
  const test = yield read('greeting.test.mjs', 'test-before')
  const receipt = yield { tool: 'run_workspace_check', args: { checkId }, id: 'check-' + run }
  const testAfter = yield read('greeting.test.mjs', 'test-after')
  const sourceAfter = yield read('greeting.mjs', 'source-after')
  const stable = source.version && test.version &&
    source.version === sourceAfter.version && test.version === testAfter.version
  const status = stable && receipt.closeObserved && !receipt.truncated ? receipt.status : 'unverified'
  const failure = (receipt.stdout + '\n' + receipt.stderr).match(/Expected good morning, received [a-z ]+/i)?.[0]
  const details = {
    checkId: receipt.checkId, title: receipt.title, exitCode: receipt.exitCode,
    sourceVersion: source.version, testVersion: test.version, failure,
  }
  return { text: 'TEST_REPORT status=' + status + ' ' + JSON.stringify(details) }
}

async function rootSnapshot(f, sessionId) {
  const ws = await localWorkspace(f.workspace, { home: f.home })
  try {
    const reader = await ws.location(sessionId).read()
    return await withResource(reader, (log) => openTextEventHistory(log))
  } finally {
    await ws.close().catch(() => {})
  }
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-workspace-check-workflow-'))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'greeting.mjs'), greetingSource)
  await writeFile(path.join(workspace, 'greeting.test.mjs'), testSource)
  const home = path.join(root, 'state')
  const rootPackets = []
  const testerPackets = []
  const implementerPackets = []
  const reviewerPackets = []
  const confirmationRequests = []
  const confirmations = []
  const hostErrors = []
  let firstReceipt
  let secondReceipt
  let greetingAtFirstTest
  let greetingAtReview
  let finalRootAnswer
  let verification
  const peer = await startLocalModels({
    usage: () => checkUsage,
    async handleTool(packet) {
      const { offered, result, body } = packet
      const names = offeredBy(offered)
      const user = lastUserText(body)

      // Root lead: deterministic state machine driven by child completion markers.
      if (names.has('subagent')) {
        const delegation = body.tools.find((t) => t.function.name === 'subagent').function
        rootPackets.push({ offered, result, user, model: body?.model, delegation })
        if (!result && user.includes('Coordinate the greeting verification workflow'))
          return { tool: 'list_agents', args: { includeCapabilities: true }, id: 'root-capabilities' }
        if (result?.id === 'root-capabilities') {
          const { roles } = JSON.parse(result.content)
          const [checkId] = roles.test_engineer.checks.workspace
          return {
            tool: 'subagent',
            args: {
              role: 'test_engineer',
              name: 'tester',
              description: 'Verify greeting workspace tests',
              prompt: 'Run ' + checkId + ' and report the check, file versions, exit code and any failure.',
            },
            id: 'root-spawn-tester',
          }
        }
        if (!result || result.id.startsWith('root-wait-')) {
          const answer = result ? waitedReport(result)?.answer : undefined
          if (answer?.includes('TEST_REPORT status=failed')) {
            return {
              tool: 'subagent',
              args: {
                role: 'implementer',
                name: 'fixer',
                description: 'Fix greeting module from test failure',
                prompt: 'Fix greeting.mjs so the greeting is good morning.',
              },
              id: 'root-spawn-fixer',
            }
          }
          if (answer?.includes('TEST_REPORT status=passed')) {
            return {
              tool: 'subagent',
              args: {
                role: 'reviewer',
                name: 'reviewer',
                description: 'Review the greeting fix',
                prompt: 'Review greeting.mjs read-only and report a verdict.',
              },
              id: 'root-spawn-reviewer',
            }
          }
          // After fixer completion, message the existing tester rather than spawning a new teammate.
          if (answer?.includes('FIX_REPORT edited greeting.mjs')) {
            return {
              tool: 'send_message',
              args: { target: 'tester', message: 'Please rerun greeting tests after the fix and report the new receipt.' },
              id: 'root-send-rerun',
            }
          }
          if (answer?.includes('REVIEW_REPORT approved')) {
            finalRootAnswer = 'Final summary: tester observed a real failing greeting test; fixer updated greeting.mjs; tester reran with a fresh confirmation and passed; reviewer approved the read-only change.'
            return { text: finalRootAnswer }
          }
          return { text: 'Root has no action for this message.' }
        }
        if (result.id === 'root-spawn-tester') return { tool: 'wait_agent', args: { targets: ['tester'], timeoutMs: 10000 }, id: 'root-wait-tester' }
        if (result.id === 'root-spawn-fixer') return { tool: 'wait_agent', args: { targets: ['fixer'], timeoutMs: 10000 }, id: 'root-wait-fixer' }
        if (result.id === 'root-send-rerun') return { tool: 'wait_agent', args: { targets: ['tester'], timeoutMs: 10000 }, id: 'root-wait-rerun' }
        if (result.id === 'root-spawn-reviewer') return { tool: 'wait_agent', args: { targets: ['reviewer'], timeoutMs: 10000 }, id: 'root-wait-reviewer' }
        return { text: 'Root acknowledged.' }
      }

      // test_engineer: only run_workspace_check and read/search/board; no edit tools.
      if (names.has('run_workspace_check')) {
        testerPackets.push({ offered, result, user })
        if (!result) {
          const tool = body.tools.find((t) => t.function.name === 'run_workspace_check').function
          const [checkId] = tool.parameters.properties.checkId.enum
          verification = verifyGreeting(user.includes('rerun greeting tests') ? 'rerun' : 'first', checkId)
        }
        const value = result && JSON.parse(result.content)
        if (result?.id === 'check-first') {
          firstReceipt = value
          greetingAtFirstTest = await readFile(path.join(workspace, 'greeting.mjs'), 'utf8')
        }
        if (result?.id === 'check-rerun') secondReceipt = value
        return verification.next(value).value
      }

      // implementer: real read + real edit tools, and no run_workspace_check because roles excludes it.
      if (names.has('edit_workspace_file')) {
        implementerPackets.push({ offered, result, user })
        if (!result) return { tool: 'read_file', args: { path: 'greeting.mjs' }, id: 'fixer-read' }
        if (result.id === 'fixer-read') {
          const read = JSON.parse(result.content)
          return {
            tool: 'edit_workspace_file',
            args: {
              path: 'greeting.mjs',
              version: read.version,
              oldText: "export const greeting = 'hello world'",
              newText: "export const greeting = 'good morning'",
            },
            id: 'fixer-edit',
          }
        }
        if (result.id === 'fixer-edit') return { text: 'FIX_REPORT edited greeting.mjs to good morning' }
        return { text: 'FIX_REPORT complete' }
      }

      // reviewer: read-only, no edit or run tool in its offered frames.
      reviewerPackets.push({ offered, result, user })
      if (!result) return { tool: 'read_file', args: { path: 'greeting.mjs' }, id: 'reviewer-read' }
      if (result.id === 'reviewer-read') {
        greetingAtReview = await readFile(path.join(workspace, 'greeting.mjs'), 'utf8')
        return { text: 'REVIEW_REPORT approved: greeting.mjs exports good morning' }
      }
      return { text: 'REVIEW_REPORT approved' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  vi.stubEnv('IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE', undefined)

  let host
  const coordinator = createWorkspaceCheckConfirmations({
    confirm: async (request) => {
      confirmations.push(request)
      return true
    },
  })
  const handleNotice = async (notice) => {
    if (notice.type !== 'workspace-check/pending') return
    try {
      const pending = await host.request('workspace-check/pending', {
        requestId: notice.requestId,
        sessionId: notice.sessionId,
        birth: notice.birth,
        visit: 'workflow-main-visit-1',
      })
      confirmationRequests.push({ requestId: pending.requestId, checkDigest: pending.checkDigest, request: pending.request })
      const decided = await coordinator.request({
        owner: 'workflow-main-owner',
        visit: 'workflow-main-visit-1',
        sessionId: pending.sessionId,
        birth: pending.birth,
        requestId: pending.requestId,
        details: pending.request,
        isCurrent: () => true,
      })
      if (decided.approved) await host.request('workspace-check/confirm', { ...decided.grant, decision: 'allow' })
      else if (decided.code === 'denied')
        await host.request('workspace-check/confirm', {
          requestId: pending.requestId, sessionId: pending.sessionId, birth: pending.birth,
          visit: 'workflow-main-visit-1', checkDigest: pending.checkDigest, decision: 'deny',
        })
      else
        await host.request('workspace-check/cancel', {
          requestId: pending.requestId, sessionId: pending.sessionId, birth: pending.birth,
          visit: 'workflow-main-visit-1', checkDigest: pending.checkDigest, reason: decided.code,
        })
    } catch (error) {
      hostErrors.push(error)
    }
  }
  host = await createDesktopHost(
    {
      workspace,
      home,
      openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
      workspaceChecks,
    },
    (notice) => {
      if (notice.type === 'workspace-check/pending') void handleNotice(notice)
    },
  )
  onTestFinished(async () => {
    coordinator.cancelAll('test-finished')
    await host.close().catch(() => {})
    await peer.close()
    await rm(root, { recursive: true, force: true })
  })
  return {
    root, workspace, home, peer, host, hostErrors,
    rootPackets, testerPackets, implementerPackets, reviewerPackets,
    confirmationRequests, confirmations,
    get firstReceipt() { return firstReceipt },
    get secondReceipt() { return secondReceipt },
    get greetingAtFirstTest() { return greetingAtFirstTest },
    get greetingAtReview() { return greetingAtReview },
    get finalRootAnswer() { return finalRootAnswer },
  }
}

it('proves the full real Desktop workflow: failing test -> implementer edit -> fresh-confirmed passing rerun -> read-only review, with durable receipts and only two human confirmations', async () => {
  const f = await fixture()
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  // Full-access is active for the human root, but cannot bypass or remember workspace-check consent.
  expect(await rpc('approval/native-full', {
    birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })).toMatchObject({ policy: 'full-access' })
  await rpc('teammates/mode', { enabled: true })
  await rpc('submit', {
    inputId: 'human-greeting-workflow',
    text: 'Coordinate the greeting verification workflow: test_engineer verifies, implementer fixes if needed, test_engineer reruns, reviewer reviews, then finish.',
    mode: 'workspace',
    approval: 'full-access',
  })

  await vi.waitFor(() => {
    expect(f.finalRootAnswer).toBeTruthy()
  }, { timeout: 25000 })

  // One fixed check definition, two actual invocations -> exactly two fresh main-bound confirmation requests.
  expect(f.confirmations).toHaveLength(2)
  expect(f.confirmationRequests).toHaveLength(2)
  expect(new Set(f.confirmationRequests.map((item) => item.requestId)).size).toBe(2)
  expect(f.confirmationRequests[0].checkDigest).toBe(f.confirmationRequests[1].checkDigest)
  for (const confirmation of f.confirmations) {
    expect(confirmation).toEqual({
      checkId: 'greeting-tests',
      title: 'Greeting workspace tests',
      description: 'Fixed Node test check for greeting.mjs.',
      argv: [process.execPath, '--test', 'greeting.test.mjs'],
      cwd: realpathSync.native(f.workspace),
      timeoutMs: 10000,
      unconfined: true,
      warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
    })
    expect(confirmation.warning).toMatch(/^UNCONFINED:/)
  }

  // Role-scoped real child model frames.
  expect(f.rootPackets[0].delegation.description).toMatch(/test_engineer.{0,100}greeting-tests/)
  const { roles } = JSON.parse(f.rootPackets[1].result.content)
  expect(roles.test_engineer).toEqual({ read: true, search: true, edit: false, checks: { workspace: ['greeting-tests'] } })
  expect(roles.implementer).toMatchObject({ edit: true, checks: {} })
  for (const role of ['reviewer', 'architect', 'diagnostician'])
    expect(roles[role].checks).toEqual({})
  expect(f.testerPackets.length).toBeGreaterThanOrEqual(4)
  const firstTesterFrame = f.testerPackets[0]
  expect(firstTesterFrame.offered).toEqual(expect.arrayContaining([
    'read_file', 'find_files', 'search_text', 'run_workspace_check',
    'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  ]))
  expect(firstTesterFrame.offered).not.toContain('edit_workspace_file')
  expect(firstTesterFrame.offered).not.toContain('create_workspace_file')
  // The test_engineer saw both real receipts through its model tool-result frames.
  const testerResults = f.testerPackets.filter((packet) => packet.result?.id === 'check-first' || packet.result?.id === 'check-rerun')
  expect(testerResults.map((packet) => packet.result.id)).toEqual(['check-first', 'check-rerun'])
  expect(JSON.parse(testerResults[0].result.content)).toMatchObject({ kind: 'workspace-check-receipt', status: 'failed', checkId: 'greeting-tests' })
  expect(JSON.parse(testerResults[1].result.content)).toMatchObject({ kind: 'workspace-check-receipt', status: 'passed', checkId: 'greeting-tests' })

  expect(f.implementerPackets.length).toBeGreaterThanOrEqual(3)
  const firstImplementerFrame = f.implementerPackets[0]
  expect(firstImplementerFrame.offered).toEqual(expect.arrayContaining([
    'read_file', 'find_files', 'search_text', 'edit_workspace_file', 'create_workspace_file',
    'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  ]))
  expect(firstImplementerFrame.offered).not.toContain('run_workspace_check')
  expect(f.implementerPackets.some((packet) => packet.result?.id === 'fixer-edit')).toBe(true)

  expect(f.reviewerPackets.length).toBeGreaterThanOrEqual(2)
  for (const frame of f.reviewerPackets) {
    expect(frame.offered).toEqual(expect.arrayContaining(['read_file', 'find_files', 'search_text']))
    expect(frame.offered).not.toContain('edit_workspace_file')
    expect(frame.offered).not.toContain('create_workspace_file')
    expect(frame.offered).not.toContain('run_workspace_check')
  }
  expect(f.reviewerPackets.some((packet) => packet.result?.id === 'reviewer-read')).toBe(true)

  // Real process exit codes: initial test fails against hello world, rerun passes only after the real edit.
  expect(f.firstReceipt).toMatchObject({ status: 'failed', exitCode: 1, truncated: false, closeObserved: true })
  expect(f.firstReceipt.stdout).toMatch(/greeting is the required welcome|actual: 'hello world'|expected: 'good morning'|not ok|fail/i)
  expect(f.greetingAtFirstTest).toBe(greetingSource)
  expect(f.greetingAtReview).toBe("export const greeting = 'good morning'\n")
  expect(f.secondReceipt).toMatchObject({ status: 'passed', exitCode: 0, truncated: false, closeObserved: true })
  expect(f.secondReceipt.stdout).toMatch(/pass|ok/i)
  expect(f.firstReceipt.cwd).toBe(f.secondReceipt.cwd)
  expect(f.firstReceipt.commandDigest).toBe(f.secondReceipt.commandDigest)
  expect(await readFile(path.join(f.workspace, 'greeting.mjs'), 'utf8')).toBe("export const greeting = 'good morning'\n")
  expect(await readFile(path.join(f.workspace, 'greeting.test.mjs'), 'utf8')).toBe(testSource)

  // The lead used four distinct reports in one human turn. Each report
  // stays in the journal even after the duplicate wake is cancelled.
  const delivered = await vi.waitFor(async () => {
    const snapshot = await rootSnapshot(f, sessionId)
    const human = snapshot.inputs.find((input) => input.inputId === 'human-greeting-workflow')
    expect(human?.origin).toEqual({ kind: 'human' })
    expect(human?.status).toBe('completed')
    const entries = snapshot.inputs.filter((input) => input.origin?.kind === 'host' && input.origin.purpose === 'teammate')
    expect(entries.map((input) => input.status)).toEqual(Array(4).fill('cancelled'))
    return entries.map(({ text }) => JSON.parse(text))
  }, { timeout: 12000 })
  expect(f.rootPackets.map((p) => p.result?.id)).toEqual([
    undefined, 'root-capabilities', 'root-spawn-tester', 'root-wait-tester', 'root-spawn-fixer', 'root-wait-fixer',
    'root-send-rerun', 'root-wait-rerun', 'root-spawn-reviewer', 'root-wait-reviewer',
  ])
  const reports = f.rootPackets.filter((p) => p.result?.id.startsWith('root-wait-')).map((p) => waitedReport(p.result))
  expect(reports.map(({ name }) => name)).toEqual(['tester', 'fixer', 'tester', 'reviewer'])
  expect(reports[0].turnId).not.toBe(reports[2].turnId)
  expect(reports.map(({ answer }) => answer)).toEqual([
    expect.stringContaining('TEST_REPORT status=failed'),
    expect.stringContaining('FIX_REPORT edited greeting.mjs'),
    expect.stringContaining('TEST_REPORT status=passed'),
    expect.stringContaining('REVIEW_REPORT approved'),
  ])
  const tester = (await rpc('teammates/quarantine/read')).agents.find(a => a.name === 'tester')
  const activity = await rpc('teammates/activity', { birth: opened.birth, memberId: tester.id })
  const earlier = { tool: 'run_workspace_check', id: 'greeting-tests', status: 'failed', exitCode: 1,
    schemaVersion: 2, approvalSource: 'human', durationMs: expect.any(Number) }
  const latest = { ...earlier, status: 'passed', exitCode: 0 }
  expect(activity.calls.filter(call => call.check)).toEqual([
    { name: earlier.tool, state: 'failed', check: earlier },
    { name: latest.tool, state: 'completed', check: latest },
  ])
  expect(activity.verificationTurnId).toBe(reports[2].turnId)
  expect(activity.verification).toEqual({ scope: 'turn', checks: [latest], omitted: 0 })
  expect(delivered[0].verification).toEqual({ scope: 'turn', checks: [earlier], omitted: 0 })
  expect(delivered[2].verification).toEqual(activity.verification)
  expect(delivered[1]).not.toHaveProperty('verification')
  expect(delivered[3]).not.toHaveProperty('verification')
  const resultFor = (id) => JSON.parse(f.testerPackets.find((p) => p.result?.id === id).result.content)
  for (const [run, report, receipt] of [['first', reports[0], f.firstReceipt], ['rerun', reports[2], f.secondReceipt]]) {
    const source = resultFor(run + '-source-before')
    const test = resultFor(run + '-test-before')
    expect(source.version).toMatch(/^[a-f0-9]{64}$/)
    expect(test.version).toMatch(/^[a-f0-9]{64}$/)
    expect(resultFor(run + '-source-after')).toMatchObject({ path: 'greeting.mjs', version: source.version })
    expect(resultFor(run + '-test-after')).toMatchObject({ path: 'greeting.test.mjs', version: test.version })
    const evidence = JSON.parse(report.answer.slice(report.answer.indexOf('{')))
    expect(evidence).toEqual({
      checkId: 'greeting-tests', title: 'Greeting workspace tests', exitCode: receipt.exitCode,
      sourceVersion: source.version, testVersion: test.version,
      ...(run === 'first' && { failure: 'Expected good morning, received hello world' }),
    })
    if (evidence.failure) expect(receipt.stdout + receipt.stderr).toContain(evidence.failure)
  }
  expect(resultFor('first-source-before').version).not.toBe(resultFor('rerun-source-before').version)
  expect(resultFor('first-test-before').version).toBe(resultFor('rerun-test-before').version)
  for (const [i, { answer, usage }] of reports.entries()) {
    expect(delivered[i]).toMatchObject({ status: 'completed', answer, usage })
    expect(usage.knownInputTokens).toBeGreaterThan(0)
    expect(usage.outputTokens).toBeGreaterThan(0)
    expect(usage.totalTokens).toBe(usage.knownInputTokens + usage.outputTokens)
  }
  expect(f.hostErrors).toEqual([])
}, 45000)

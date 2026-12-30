import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

afterEach(() => vi.unstubAllEnvs())

it(
  'full access runs managed commands once per request, switching back restores individual prompts and denial prevents launch',
  async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'neo-managed-command-host-'))
    const workspace = path.join(base, 'workspace')
    const home = path.join(base, 'state')
    const settings = path.join(base, 'settings')
    await mkdir(workspace)
    await mkdir(settings)
    await writeFile(path.join(workspace, 'marker.txt'), 'marker\n')
    onTestFinished(async () => {
      await rm(base, { recursive: true, force: true })
    })
    vi.stubEnv('IH_CONFIG_DIR', settings)
    vi.stubEnv('IH_NEO_HOME', home)
    vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', undefined)
    for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) vi.stubEnv(key, undefined)
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
    vi.stubEnv('GIT_CEILING_DIRECTORIES', base)

    const bus = new EventEmitter()
    const steps = on(bus, 'step', { signal: AbortSignal.timeout(30000) })
    const emit = (event) => bus.emit('step', event)
    async function next(type) {
      const [event] = (await steps.next()).value
      expect(event.type, event.code ?? event.item?.tool ?? event.result?.content).toBe(type)
      return event
    }
    const peer = await startLocalModels({
      handleTool({ offered, result }) {
        const gate = Promise.withResolvers()
        emit({ type: 'model', offered, result, reply: gate.resolve })
        return gate.promise
      },
    })
    onTestFinished(() => peer.close())
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')

    const host = await createDesktopHost(
      {
        workspace,
        home,
        // Product policy must override even an explicit attempt to disable it.
        managedCommands: false,
        openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
      },
      (event) => {
        if (event.type === 'fault' || (event.type === 'approval/pending' && event.item)) emit(event)
        if (event.type !== 'committed') return
        const { fact } = event.record
        if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type)) emit(fact)
      },
    )
    let release
    onTestFinished(async () => {
      release?.({ text: 'Stopped.' })
      await steps.return()
      await host.close()
    })
    const { sessionId } = await host.request('create', { mode: 'workspace' })
    const request = (kind, params) => host.request(kind, { sessionId, ...params })
    const view = await request('open')
    expect(view).toMatchObject({ workspaceEdits: true, proposal: null })
    await expect(
      request('approval/native-full', {
        birth: view.birth,
        selectionVersion: view.selectionVersion,
        policy: 'full-access',
      }),
    ).resolves.toMatchObject({ policy: 'full-access' })
    expect(await request('open')).toMatchObject({ fullAccessActive: true })

    const canonicalWorkspace = await realpath(workspace)
    const script = "require('fs').appendFileSync('spawn.log','1')"
    const args = {
      command:
        process.platform === 'win32'
          ? `& "${process.execPath}" -e "${script}"`
          : `"${process.execPath}" -e "${script}"`,
      timeoutMs: 30000,
    }
    const spawnLog = path.join(workspace, 'spawn.log')
    const log = async () => (await readFile(spawnLog, 'utf8').catch(() => '')).length

    async function submit(inputId, approval = 'ask-changes') {
      await request('submit', { inputId, text: 'Run the command.', mode: 'workspace', approval })
      return next('model')
    }
    async function ask(step, call) {
      expect(step.offered).toContain('run_command')
      step.reply(call)
      const { item } = await next('approval/pending')
      expect(item).toMatchObject({
        sessionId,
        callId: call.id,
        tool: 'run_command',
        effect: 'execute',
        argumentsJson: JSON.stringify(call.args),
        repeatable: false,
        source: {
          policy: 'ask-changes',
          workspaceCommands: true,
          confirmEachCall: true,
          workspace: canonicalWorkspace,
          proposalRef: null,
        },
      })
      expect(item.source.workspaceEdits).not.toBe(true)
      expect(item.source).not.toHaveProperty('workspaceEdits')
      return item
    }
    async function decide(item, decision) {
      await request('approval/decide', { token: item.token, decision })
      return next('model')
    }

    // A read-only human input gets workspace reads but no command authority.
    await request('submit', {
      inputId: 'read-only',
      text: 'Only read.',
      mode: 'read',
      approval: 'full-access',
    })
    let step = await next('model')
    expect(step.offered).toContain('read_file')
    expect(step.offered).not.toContain('run_command')
    expect(step.offered).not.toContain('run_workspace_check')
    step.reply({ text: 'Read only done.' })
    await next('turn/end')

    const folder = await request('open')
    await request('approval/reset', { birth: folder.birth, policy: 'ask-changes' })
    step = await submit('deny-command')
    expect(step.offered).not.toContain('run_workspace_check')
    const denied = await ask(step, { tool: 'run_command', id: 'cmd-denied', args })
    expect(await log()).toBe(0)
    step = await decide(denied, 'deny')
    expect(step.result.id).toBe('cmd-denied')
    expect(step.result.content).toContain('TOOL_APPROVAL_DENIED')
    expect(await log()).toBe(0)
    step.reply({ text: 'Denied.' })
    await next('turn/end')

    // One approved call runs once; the next call needs a fresh human decision.
    step = await submit('allow-twice')
    const first = await ask(step, { tool: 'run_command', id: 'cmd-first', args })
    expect(await log()).toBe(0)
    step = await decide(first, 'allow')
    expect(step.result.id).toBe('cmd-first')
    expect(await log(), step.result.content).toBe(1)
    step.reply({ tool: 'run_command', id: 'cmd-second', args })
    const { item: second } = await next('approval/pending')
    expect(second).toMatchObject({
      sessionId,
      callId: 'cmd-second',
      tool: 'run_command',
      effect: 'execute',
      repeatable: false,
      source: { policy: 'ask-changes', confirmEachCall: true, workspace: canonicalWorkspace },
    })
    expect(second.token).not.toBe(first.token)
    expect(await log()).toBe(1)
    step = await decide(second, 'deny')
    expect(step.result.id).toBe('cmd-second')
    expect(step.result.content).toContain('TOOL_APPROVAL_DENIED')
    expect(await log()).toBe(1)
    step.reply({ text: 'Second call denied.' })
    await next('turn/end')
    const last = await request('open')
    await request('approval/native-full', {
      birth: last.birth, selectionVersion: last.selectionVersion, policy: 'full-access',
    })
    await writeFile(path.join(workspace, 'unit.test.mjs'), [
      "import { test } from 'node:test'",
      "import { appendFileSync } from 'node:fs'",
      "test('one', () => appendFileSync('test.log', '1'))",
    ].join('\n'))
    step = await submit('automatic', 'full-access')
    expect(step.offered).toContain('run_workspace_check')
    expect(step.offered).toContain('read_files')
    step.reply({ tool: 'read_files', id: 'pin', args: { paths: ['unit.test.mjs', 'missing.txt', 'marker.txt', 'unit.test.mjs'] } })
    step = await next('model')
    const { files } = JSON.parse(step.result.content)
    expect(files[1]).toMatchObject({ errorCode: 'FILE_NOT_FOUND', guidance: { nextAction: 'find_files', retrySameRequest: false } })
    expect(files[3]).toEqual({ path: 'unit.test.mjs', duplicateOf: 0 })
    step.reply({ tool: 'run_workspace_check', id: 'fixed', args: { path: 'unit.test.mjs' } })
    step = await next('model')
    const receipt = JSON.parse(step.result.content)
    expect(receipt).toMatchObject({ kind: 'workspace-check-receipt', status: 'passed',
      approvalSource: 'lead', exitCode: 0, testEntryPoints: ['unit.test.mjs'], coverage: null })
    expect(receipt.observedFileVersions).toEqual([
      { path: 'unit.test.mjs', version: files[0].version }, { path: 'marker.txt', version: files[2].version },
    ])
    expect(receipt.checkedFiles).toEqual(receipt.observedFileVersions)
    step.reply({ tool: 'run_workspace_check', id: 'unlisted', args: { path: 'marker.txt' } })
    step = await next('model')
    expect(step.result.content).toContain('INVALID_WORKSPACE_CHECK_ARGUMENT')
    expect(await readFile(path.join(workspace, 'test.log'), 'utf8')).toBe('1')
    for (const id of ['auto-1', 'auto-2']) {
      step.reply({ tool: 'run_command', id, args })
      step = await next('model')
      expect(step.result.id).toBe(id)
      expect(await log(), step.result.content).toBe(id === 'auto-1' ? 2 : 3)
    }
    step.reply({ text: 'Completed.' })
    await next('turn/end')

    // A later human restriction must override an earlier full-access admission.
    step = await submit('steered', 'full-access')
    await request('steer', { steerId: 'read-only-now', text: 'Do not edit files. Review the result only.' })
    step.reply({ text: 'Reviewing.' })
    step = await next('model')
    step.reply({ tool: 'run_workspace_check', id: 'read-only-test', args: { path: 'unit.test.mjs' } })
    step = await next('model')
    expect(step.result.content).toMatch(/TOOL_APPROVAL_DENIED|TOOL_EFFECT_UNRESOLVED|TOOL_UNAVAILABLE/)
    expect(await readFile(path.join(workspace, 'test.log'), 'utf8')).toBe('1')
    step.reply({ text: 'No run.' })
    await next('turn/end')
    release = undefined
  },
  60000,
)

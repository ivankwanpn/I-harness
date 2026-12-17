import { mkdtempDisposable, mkdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { localWorkspace, withResource } from '../src/index.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY || path.resolve(import.meta.dirname, '../../../.tmp/gateway')

async function fixture() {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-workspace-extensions-'))
  onTestFinished(() => scratch.remove())
  const root = await realpath(scratch.path)
  return { workspace: path.join(root, 'project'), home: path.join(root, 'state') }
}

const inert = () => {
  throw Error('The catalog test must never mount a tool package.')
}

const packages = () => [
  { id: 'legacy-extra', tools: [], mount: inert },
  {
    id: 'off-extra',
    label: '  Off Extra  ',
    description: '  Explicit opt-in tool  ',
    defaultEnabled: false,
    tools: [],
    mount: inert,
  },
  {
    id: 'explicit-on',
    label: 'Explicit On',
    description: 'Enabled unless disabled.',
    defaultEnabled: true,
    tools: [],
    mount: inert,
  },
  { id: 'explicit-run', label: 'Explicit run', workspaceExtension: false, tools: [], mount: inert },
]

it('honors explicit defaultEnabled:false and package label/description metadata for extra tool packages', async () => {
  const { workspace, home } = await fixture()
  await mkdir(workspace)
  await withResource(await localWorkspace(workspace, { home, runtime, toolPackages: packages() }), async (ws) => {
    const state = await ws.extensions.read()
    expect([...ws.extensions.known]).toEqual([
      'core',
      'code-mode',
      'todos',
      'project-skills',
      'workspace-context',
      'verification',
      'connected-services',
      'model-work',
      'legacy-extra',
      'off-extra',
      'explicit-on',
    ])
    const byId = Object.fromEntries(state.entries.map((entry) => [entry.id, entry]))
    // Existing extra tool packages keep their implicit default-on behavior.
    expect(byId['legacy-extra']).toMatchObject({ enabled: true, label: 'legacy-extra' })
    expect(byId['legacy-extra'].description).toBeUndefined()
    // Explicit metadata is displayed generically; the package starts disabled.
    expect(byId['off-extra']).toMatchObject({
      enabled: false,
      label: 'Off Extra',
      description: 'Explicit opt-in tool',
    })
    expect(byId['explicit-on']).toMatchObject({
      enabled: true,
      label: 'Explicit On',
      description: 'Enabled unless disabled.',
    })
    // One-shot packages outside the workspace catalog are never filtered by
    // preferences; they stay available without appearing as a setting.
    expect(byId['explicit-run']).toBeUndefined()
    expect(state.snapshot.bundleIds).not.toContain('off-extra')
    expect(state.snapshot.bundleIds).toContain('legacy-extra')
    expect(state.snapshot.bundleIds).toContain('explicit-on')
    // Stock entries are unchanged by extra metadata.
    expect(byId['code-mode']).toMatchObject({ enabled: true, label: 'Code Mode · 批次讀取檔案' })
    expect(byId['code-mode'].description).toBeUndefined()

    const initial = await ws.extensions.change({
      operationId: 'enable-off-extra',
      expectedRevision: state.snapshot.revision,
      bundleId: 'off-extra',
      action: 'enable',
    })
    expect(initial.entries.find((entry) => entry.id === 'off-extra').enabled).toBe(true)
    expect(initial.snapshot.bundleIds).toContain('off-extra')
  })

  // The explicit enable persists across workspace host restarts.
  await withResource(await localWorkspace(workspace, { home, runtime, toolPackages: packages() }), async (ws) => {
    const state = await ws.extensions.read()
    expect(state.entries.find((entry) => entry.id === 'off-extra')).toMatchObject({
      enabled: true,
      label: 'Off Extra',
      description: 'Explicit opt-in tool',
    })
    const disabled = await ws.extensions.change({
      operationId: 'disable-off-extra',
      expectedRevision: state.snapshot.revision,
      bundleId: 'off-extra',
      action: 'disable',
    })
    expect(disabled.entries.find((entry) => entry.id === 'off-extra').enabled).toBe(false)
  })
})

it('propagates requires/defaultEnabled/supersedes metadata and enforces the control dependency', async () => {
  const { workspace, home } = await fixture()
  await mkdir(workspace)
  const packages = [
    {
      id: 'control-base',
      label: 'Control Base',
      description: 'Read observation',
      defaultEnabled: false,
      tools: [],
      mount: inert,
    },
    {
      id: 'control-super',
      label: 'Control Super',
      description: 'Controlled actions',
      defaultEnabled: false,
      requires: ['control-base'],
      internal: { supersedes: 'control-base' },
      tools: [],
      mount: inert,
    },
    {
      id: 'top-level-super',
      label: 'Top Level Super',
      defaultEnabled: false,
      supersedes: ['control-base'],
      tools: [],
      mount: inert,
    },
  ]
  await withResource(await localWorkspace(workspace, { home, runtime, toolPackages: packages }), async (ws) => {
    const state = await ws.extensions.read()
    const byId = Object.fromEntries(state.entries.map((entry) => [entry.id, entry]))
    expect(state.snapshot.bundleIds).not.toContain('control-base')
    expect(state.snapshot.bundleIds).not.toContain('control-super')
    expect(byId['control-base']).toMatchObject({
      enabled: false,
      defaultEnabled: false,
      requires: [],
    })
    expect(byId['control-base'].supersedes).toBeUndefined()
    expect(byId['control-super']).toMatchObject({
      enabled: false,
      defaultEnabled: false,
      requires: ['control-base'],
      supersedes: ['control-base'],
    })
    // Unknown or self-referential supersedes ids are ignored.
    expect(byId['top-level-super']).toMatchObject({
      enabled: false,
      defaultEnabled: false,
      supersedes: ['control-base'],
    })

    const change = async (bundleId, action, operationId) => {
      const current = await ws.extensions.read()
      return ws.extensions.change({
        operationId,
        expectedRevision: current.snapshot.revision,
        bundleId,
        action,
      })
    }
    await expect(change('control-super', 'enable', 'enable-super-first')).rejects.toMatchObject({
      code: 'EXTENSION_CHANGE_DEPENDENCY_DISABLED',
    })
    const baseEnabled = await change('control-base', 'enable', 'enable-base')
    expect(baseEnabled.entries.find((entry) => entry.id === 'control-base').enabled).toBe(true)
    const superEnabled = await change('control-super', 'enable', 'enable-super')
    expect(superEnabled.entries.find((entry) => entry.id === 'control-super').enabled).toBe(true)
    // The required read package cannot be disabled while the superseding package is enabled.
    await expect(change('control-base', 'disable', 'disable-base-blocked')).rejects.toMatchObject({
      code: 'EXTENSION_CHANGE_REQUIRED_BY_ENABLED',
    })
    const superDisabled = await change('control-super', 'disable', 'disable-super')
    expect(superDisabled.entries.find((entry) => entry.id === 'control-super').enabled).toBe(false)
    expect(superDisabled.entries.find((entry) => entry.id === 'control-base').enabled).toBe(true)
    const baseDisabled = await change('control-base', 'disable', 'disable-base')
    expect(baseDisabled.entries.find((entry) => entry.id === 'control-base').enabled).toBe(false)
  })
})

it('mounts only the enabled superseding control tool package while both are enabled', async () => {
  const { workspace, home } = await fixture()
  await mkdir(workspace)
  const readTool = {
    definition: { name: 'fixture_observe_read', description: 'Read fixture', inputSchema: { type: 'object' } },
    effect: 'read',
    requiresLiveAdmission: true,
  }
  const controlObserveTool = {
    definition: { name: 'fixture_control_observe', description: 'Controlled observe', inputSchema: { type: 'object' } },
    effect: 'read',
    requiresLiveAdmission: true,
  }
  const controlActionTool = {
    definition: { name: 'fixture_control_action', description: 'Controlled action', inputSchema: { type: 'object' } },
    effect: 'execute',
    confirmEachCall: true,
    requiresLiveAdmission: true,
  }
  const fixtures = [
    {
      id: 'computer-use',
      label: 'Read fixture',
      defaultEnabled: false,
      tools: [readTool],
      mount: () => ({ execute: () => ({ content: 'read' }) }),
    },
    {
      id: 'computer-use-control',
      label: 'Control fixture',
      defaultEnabled: false,
      requires: ['computer-use'],
      internal: { supersedes: 'computer-use' },
      tools: [controlObserveTool, controlActionTool],
      mount: () => ({ execute: () => ({ content: 'control' }) }),
    },
  ]
  const offeredNames = async (ws, inputId, approval = 'ask-changes') => {
    const loc = ws.location('session-' + inputId)
    const offered = []
    const toolResults = []
    let called = false
    const model = {
      binding: { version: 1, model: 'fixture-model', profile: null, fingerprint: 'f'.repeat(64) },
      async generate({ tools }, emit) {
        offered.push(tools.map((tool) => tool.name))
        if (!called && tools.some((tool) => tool.name === 'fixture_control_observe')) {
          called = true
          return {
            type: 'tools',
            calls: [{ id: 'control-observe', name: 'fixture_control_observe', argumentsJson: '{}' }],
          }
        }
        emit('Noted.')
        return { type: 'end' }
      },
    }
    await withResource(ws.backgroundJobs(), async (backgroundJobs) =>
      withResource(await loc.writer(false), async (writer) =>
        withResource(await loc.execute(writer, model, { backgroundJobs }), async (run) => {
          run.session.subscribe?.((notice) => {
            if (notice.type === 'committed' && notice.record.fact.type === 'tool/result')
              toolResults.push(notice.record.fact)
          })
          await run.submit(inputId, 'Describe.', model, true, undefined, undefined, approval)
          expect((await run.session.settled(inputId)).status).toBe('completed')
        }),
      ),
    )
    const names = offered[0].filter((name) => name.startsWith('fixture_'))
    if (names.includes('fixture_control_observe')) {
      expect(toolResults).toHaveLength(1)
      expect(toolResults[0].errorCode).toBeUndefined()
      expect(toolResults[0].content).toContain('control')
    }
    return names
  }
  const change = async (ws, bundleId, action, operationId) => {
    const { snapshot } = await ws.extensions.read()
    return ws.extensions.change({
      operationId,
      expectedRevision: snapshot.revision,
      bundleId,
      action,
    })
  }
  await withResource(await localWorkspace(workspace, { home, runtime, toolPackages: fixtures }), async (ws) => {
    const initial = await ws.extensions.read()
    for (const id of ['computer-use', 'computer-use-control']) {
      expect(initial.entries.find((entry) => entry.id === id)).toMatchObject({
        enabled: false,
        defaultEnabled: false,
      })
    }
    expect(initial.entries.find((entry) => entry.id === 'computer-use-control').requires).toEqual([
      'computer-use',
    ])
    expect(await offeredNames(ws, 'both-off')).toEqual([])

    await change(ws, 'computer-use', 'enable', 'enable-read')
    expect(await offeredNames(ws, 'read-only')).toEqual(['fixture_observe_read'])

    await change(ws, 'computer-use-control', 'enable', 'enable-control')
    // Under the default scoped policy the per-call action is not advertised;
    // the observation tool is still offered by the superseding package.
    expect(await offeredNames(ws, 'both-on-scoped', 'scoped')).toEqual(['fixture_control_observe'])
    expect(await offeredNames(ws, 'both-on')).toEqual([
      'fixture_control_observe',
      'fixture_control_action',
    ])

    await change(ws, 'computer-use-control', 'disable', 'disable-control')
    expect(await offeredNames(ws, 'control-disabled')).toEqual(['fixture_observe_read'])

    await change(ws, 'computer-use-control', 'enable', 'reenable-control')
    expect(await offeredNames(ws, 'control-reenabled')).toEqual([
      'fixture_control_observe',
      'fixture_control_action',
    ])
  })
})

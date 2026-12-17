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

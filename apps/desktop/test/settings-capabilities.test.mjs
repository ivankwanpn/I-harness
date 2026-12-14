import { expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'adds a real API connection, keeps its secret out of all views and routes the chosen model through it',
  async () => {
    const root = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-route-')),
      workspace = path.join(root, 'repo'),
      settings = path.join(root, 'settings'),
      events = []
    await fs.mkdir(workspace)
    await fs.mkdir(settings)
    vi.stubEnv('IH_CONFIG_DIR', settings)
    vi.stubEnv('IH_NEO_BASE_URL', '')
    vi.stubEnv('IH_NEO_MODEL', '')
    const packets = []
    const peer = await startLocalModels({
        handleTool({ body }) {
          packets.push(body.model)
          return { text: 'The ledger is balanced.' }
        },
      }),
      host = await createDesktopHost({ workspace, home: path.join(root, 'state'), runtime }, (e) =>
        events.push(e),
      )
    try {
      const initial = await host.request('settings/providers')
      expect(initial.protocols).toHaveLength(5)
      const p = {
        action: 'create',
        id: 'ledger-demo',
        name: 'Ledger',
        protocol: 'openai-completions',
        url: peer.baseUrl,
        models: ['april'],
      }
      const created = await host.request('settings/change-provider', p)
      let row = created.rows.find((v) => v.id === p.id)
      expect(row).toMatchObject({ credential: false, models: [{ id: 'april' }] })
      const saved = await host.request('settings/change-provider', {
        action: 'credential',
        id: p.id,
        revision: row.revision,
        value: 'synthetic-test-never-return',
      })
      expect(JSON.stringify(saved)).not.toContain('synthetic-test-never-return')
      row = saved.rows.find((v) => v.id === p.id)
      expect(row.credential).toBe(true)
      await host.request('settings/change-provider', {
        action: 'default',
        id: p.id,
        revision: row.revision,
        model: 'april',
      })
      const dir = await host.request('models', { refresh: true })
      expect(dir.preferred).toMatchObject({ profile: p.id, model: 'april' })
      await host.request('open', { sessionId: 'one' })
      await host.request('submit', {
        sessionId: 'one',
        inputId: 'a',
        text: 'Close the month.',
        mode: 'read',
        selection: { profile: p.id, model: 'april' },
      })
      await vi.waitFor(() => expect(events.some((e) => e.record?.fact.type === 'turn/end')).toBe(true), {
        timeout: 8000,
      })
      expect(packets).toEqual(['april'])
      expect(JSON.stringify(events)).not.toContain('synthetic-test-never-return')
      expect(await host.request('coding-plans/read')).toMatchObject({
        provider: 'openai-codex',
        status: 'disconnected',
        account: null,
      })
    } finally {
      await host.close()
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  15000,
)

import { it, expect, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
async function fixture(options) {
  const dir = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-automation-plan-'),
    ),
    workspace = path.join(dir, 'repo'),
    home = path.join(dir, 'state')
  await mkdir(workspace)
  const git = (...a) => execFileSync('git', a, { cwd: workspace, windowsHide: true })
  git('init', '-q')
  await writeFile(path.join(workspace, 'ledger.md'), 'April')
  git('add', '.')
  git('-c', 'user.name=QA', '-c', 'user.email=qa@invalid.test', 'commit', '-qm', 'april')
  const peer = await startLocalModels(options)
  vi.stubEnv('IH_NEO_MODEL', 'ledger')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'fixture')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  return {
    peer,
    home,
    workspace,
    open: (emit, options = {}) => createDesktopHost({ runtime, workspace, home, ...options }, emit),
  }
}
it.skipIf(!runtime)(
  'discusses a plan in an ordinary conversation and does not expose lifecycle commands or a plan tool',
  async () => {
    const packets = [],
      events = [],
      f = await fixture({
        handleTool({ body, offered }) {
          packets.push({ offered, body })
          return { text: 'Start by checking the ledger and the expected total.' }
        },
      }),
      host = await f.open((e) => events.push(e))
    try {
      const { sessionId } = await host.request('create', { mode: 'proposal' }),
        req = (name, data = {}) => host.request(name, { sessionId, ...data })
      await req('open')
      for (const name of ['plan/state', 'plan/change'])
        await expect(req(name, { command: { type: 'begin' } })).rejects.toMatchObject({
          code: 'UNKNOWN_DESKTOP_REQUEST',
        })
      await req('submit', {
        inputId: 'normal-planning-question',
        text: 'Help me plan this review.',
        mode: 'proposal',
      })
      await vi.waitFor(() => expect(events.some((e) => e.record?.fact.type === 'turn/end')).toBe(true), {
        timeout: 8000,
      })
      expect(packets).toHaveLength(1)
      expect(packets[0].offered).not.toContain('propose_plan')
      expect(packets[0].body.messages.at(-1).content).toContain('Help me plan this review.')
      await expect(stat(path.join(f.home, 'plans'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await host.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'holds a previously restricted session read-only on reopen until an explicit edit action',
  async () => {
    const f = await fixture({}),
      id = 'legacy-discussion',
      oldCommand = {
        type: 'begin',
        actor: 'operator',
        sessionId: id,
        operationId: 'older-build',
        expectedVersion: 0,
      }
    let name, root, birth
    await withResource(await localWorkspace(f.workspace, { home: f.home, runtime }), async (ws) =>
      withResource(await ws.location(id, { propose: true }).writer(false), async (log) => {
        birth = log.records()[0].digest
        const workspaceKey = createHash('sha256')
          .update(process.platform === 'win32' ? ws.workspace.toLowerCase() : ws.workspace)
          .digest('hex')
        root = path.join(f.home, 'plans', workspaceKey, ws.directoryId, birth)
        await mkdir(root, { recursive: true })
        const storage = ws.storage
        const legacy = await storage.createCommitLog(
          { root, sessionId: 'plan' },
          { header: { kind: 'ih-neo/session-plan', schema: 1, sessionId: id, birth } },
        )
        try {
          await legacy.append({
            ops: [{ kind: 'meta', patch: { value: { schemaVersion: 1, version: 1, command: oldCommand } } }],
          })
        } finally {
          await legacy.close()
        }
        name = path.join(root, 'plan', 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
      }),
    )
    const before = await readFile(name),
      host = await f.open(() => {}, {
        propose: true,
        openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
      }),
      req = (n, p = {}) => host.request(n, { sessionId: id, ...p })
    try {
      const initial = await req('open')
      expect(initial).toMatchObject({ priorReadOnly: true, writable: false, fullAccessEligible: false })
      const confirm = {
        selectionVersion: initial.selectionVersion,
        policy: 'full-access',
        birth: initial.birth,
      }
      await expect(req('approval/native-full', confirm)).rejects.toMatchObject({
        code: 'FULL_ACCESS_UNAVAILABLE',
      })
      await expect(req('plan/change', { command: { type: 'approve' } })).rejects.toMatchObject({
        code: 'UNKNOWN_DESKTOP_REQUEST',
      })
      expect(await readFile(name)).toEqual(before)
      expect(await req('mode', { mode: 'proposal' })).toMatchObject({
        writable: true,
        fullAccessEligible: true,
      })
      await expect(req('approval/native-full', confirm)).resolves.toMatchObject({ policy: 'full-access' })
      const after = await readFile(name)
      expect(after.subarray(0, before.length)).toEqual(before)
      const added = after.subarray(before.length).toString().trim().split('\n').map(JSON.parse)
      expect(added).toHaveLength(1)
      expect(added[0].ops[0].patch.value.command).toMatchObject({ type: 'abandon', actor: 'operator' })
      expect(await req('open')).toMatchObject({ writable: true })
      await req('mode', { mode: 'proposal' })
      expect(await readFile(name)).toEqual(after)
      expect(f.peer.calls).toHaveLength(0)
    } finally {
      await host.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'fires a pinned read-only scheduled input once while another session is selected and recovers its receipt without a second HTTP request',
  async () => {
    const packets = [],
      events = [],
      f = await fixture({
        handleTool({ offered, body }) {
          packets.push({ offered, model: body.model })
          return { text: 'Scheduled monthly note.' }
        },
      })
    let h = await f.open((e) => events.push(e))
    try {
      const { sessionId } = await h.request('create', { mode: 'read' })
      await h.request('open', { sessionId })
      const schedule = {
        sessionId,
        id: 'april-audit',
        timing: { kind: 'once', dueAt: new Date(Date.now() + 500).toISOString() },
        input: { kind: 'coding-request', text: 'Check the scheduled monthly note.' },
        selection: { profile: null, model: 'ledger' },
      }
      const created = await h.request('automations/create', schedule)
      expect(created.state.status).toBe('active')
      expect((await h.request('automations/create', schedule)).state.id).toBe('april-audit')
      await h.request('open', { sessionId: 'other' })
      await vi.waitFor(
        async () =>
          expect((await h.request('automations/list'))[0].state.delivery?.status).toBe('acknowledged'),
        { timeout: 6000 },
      )
      await vi.waitFor(
        () =>
          expect(events.some((e) => e.sessionId === sessionId && e.record?.fact.type === 'turn/end')).toBe(
            true,
          ),
        { timeout: 6000 },
      )
      expect(packets).toHaveLength(1)
      expect(packets[0].offered).not.toContain('apply_patch')
      await h.close()
      h = await f.open(() => {})
      const [after] = await h.request('automations/list')
      expect(after.state.status).toBe('finished')
      expect(after.state.delivery.inputId).toMatch(/^scheduled-/)
      expect(packets).toHaveLength(1)
    } finally {
      await h.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
it.skipIf(!runtime).each([
  ['todos', 'todo_write'],
  ['code-mode', 'code_mode'],
])(
  'changes which tools can actually be selected in the next session execution for %s',
  async (bundleId, name) => {
    const lists = [],
      f = await fixture({
        handleTool({ result, offered }) {
          if (bundleId === 'todos') {
            lists.push(offered.includes(name) ? [{ name }] : [])
            return { text: 'Checked.' }
          }
          if (!result) return { tool: 'tool_search', id: 'inspect', args: { names: [name] } }
          lists.push(JSON.parse(result.content).items)
          return { text: 'Checked.' }
        },
      }),
      events = [],
      h = await f.open((e) => events.push(e))
    try {
      // todo_write is offered only on live writable foreground turns, so the
      // todos case uses a workspace-edits session; code-mode keeps the read turn.
      const writable = bundleId === 'todos'
      const sessionId = writable ? (await h.request('create', { mode: 'workspace' })).sessionId : 'books'
      const submission = writable ? { mode: 'workspace', approval: 'scoped' } : {}
      const req = (k, p = {}) => h.request(k, { sessionId, ...p })
      await req('open')
      const before = await req('extensions/list')
      expect(before.entries.find((e) => e.id === bundleId).enabled).toBe(true)
      await req('extensions/change', {
        bundleId,
        action: 'disable',
        operationId: 'disable-' + bundleId,
        expectedRevision: before.snapshot.revision,
      })
      expect((await req('extensions/list')).entries.find((entry) => entry.id === bundleId).enabled).toBe(
        false,
      )
      await req('submit', { inputId: 'disabled', text: 'What is available?', ...submission })
      await vi.waitFor(() =>
        expect(
          events.some((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'disabled'),
        ).toBe(true),
      )
      const mid = await req('extensions/list')
      await req('extensions/change', {
        bundleId,
        action: 'enable',
        operationId: 'enable-' + bundleId,
        expectedRevision: mid.snapshot.revision,
      })
      await req('submit', { inputId: 'restored', text: 'Check again', ...submission })
      await vi.waitFor(() =>
        expect(
          events.some((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'restored'),
        ).toBe(true),
      )
      expect(lists[0]).toEqual([])
      expect(lists[1].map((t) => t.name)).toEqual([name])
    } finally {
      await h.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  15000,
)

import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, expect, it, vi } from 'vitest'
import { runNodeScript } from '@ih-neo/proposal-verifier'
import { exportTestSource } from '@ih-neo/test-artifacts'
import { projectCommands } from '../src/project-commands.mjs'

// Keep the journal, manifest parser, registry and command checks real. No files or processes.
vi.mock('node:fs/promises', () => ({
  mkdir: async () => {},
  mkdtemp: async (prefix) => prefix + 'virtual',
  realpath: async (name) => name,
  lstat: async () => ({ isDirectory: () => true, ino: 1n, dev: 1n }),
  rm: async () => {},
}))
vi.mock('@ih-neo/output-retention', () => ({
  openOutputStore: async () => ({ begin: () => ({ abort() {} }), close() {} }),
}))
vi.mock('@ih-neo/test-artifacts', () => ({ exportTestSource: vi.fn() }))
vi.mock('@ih-neo/proposal-verifier', () => ({
  NODE_SCRIPT_LIMITS: { sourceBytes: 256 * 1024 ** 2 },
  runNodeScript: vi.fn(),
  runShellCommand: vi.fn(),
}))

const revision = 'a'.repeat(40)
const nextRevision = 'b'.repeat(40)
const a = 'skills/check/scripts/a.mjs'
const b = 'skills/check/scripts/b.mjs'
const archive = { file: 'virtual.tar', sha256: 'c'.repeat(64), bytes: 2048 }
beforeEach(() => {
  exportTestSource.mockReset().mockResolvedValue(archive)
  runNodeScript.mockReset().mockResolvedValue({ verdict: 'passed', launched: true })
})

// Wait for the actual boundary, then change state on another turn while the operation is held.
function gate() {
  const reached = Promise.withResolvers()
  const resume = Promise.withResolvers()
  return {
    wait() {
      reached.resolve(true)
      return resume.promise
    },
    async interrupt(pending, change) {
      const finished = pending.then(
        () => false,
        () => false,
      )
      try {
        expect(await Promise.race([reached.promise, finished]), 'finished before the gate').toBe(true)
        await setImmediate()
        await change()
      } finally {
        resume.resolve()
        await finished
      }
    },
  }
}

function memoryStorage(hooks) {
  class Missing extends Error {}
  const rows = [{ seq: 1 }]
  let header
  function open(mode) {
    const writer = mode === 'write'
    if (writer) hooks.writing = true
    return {
      header: () => header,
      records: () => rows.slice(),
      async append(build) {
        const { ops } = build({ lastRecord: rows.at(-1) })
        const row = { seq: rows.length + 1, entries: [], ops: structuredClone(ops) }
        rows.push(row)
        await hooks.committed?.()
        return row
      },
      close() {
        if (writer) hooks.writing = false
      },
    }
  }
  return {
    CommitLogNotFoundError: Missing,
    async openCommitLog(options, mode) {
      if (mode === 'read') await hooks.read?.()
      if (!header) throw new Missing()
      if (mode === 'write') options.preflightWrite({ header })
      return open(mode)
    },
    async createCommitLog(_, initial) {
      header = initial.header
      return open('write')
    },
  }
}

function snapshot() {
  const files = new Map([
    ['.codex-plugin/plugin.json', Buffer.from('{"name":"check","version":"1.0.0"}')],
    ['skills/check/SKILL.md', Buffer.from('# Check')],
    [a, Buffer.from('// A')],
    [b, Buffer.from('// B')],
  ])
  const metadata = (name) => ({
    oid: createHash('sha1').update(files.get(name)).digest('hex'),
    size: files.get(name).length,
  })
  return {
    revision,
    metadata,
    files: new Set(files.keys()),
    unsupported: new Set(),
    async visit(names, visitor) {
      for (const name of names) {
        const { oid, size } = metadata(name)
        visitor.begin(name, oid, size)
        visitor.data(files.get(name))
        visitor.end()
      }
    },
  }
}

function fixture() {
  const hooks = {}
  const current = { birth: 'd'.repeat(64), revision }
  const proposal = {
    status: async () => ({ revision: current.revision }),
    // Git can still supply the pinned ancestor after the proposal tip moves.
    contentSource: async (_, pinned) => {
      expect(pinned).toBe(revision)
      return snapshot()
    },
  }
  const options = {
    root: 'state',
    workspace: 'project',
    scope: 'workspace',
    storage: memoryStorage(hooks),
    assertWorkspace: async () => {
      if (hooks.writing) await hooks.beforeAppend?.()
      await hooks.workspace?.()
    },
    owner: async (id) => (id === 'session' ? { birth: current.birth, proposal } : undefined),
    runtime: {
      status: async () => ({}),
      resolve: async () => ({ file: 'node', sha256: 'e'.repeat(64), arch: 'x64' }),
    },
  }
  const commands = projectCommands(options)
  const signal = new AbortController().signal
  const preview = (entry) => commands.preview('session', { revision, entry }, signal)
  const approve = (plan, token = signal) =>
    commands.approvePlugin('session', { revision, entry: plan.entry }, plan.digest, token)
  const jobs = {
    start: vi.fn((origin, execute, lifetime) => execute(lifetime, async () => {}, { id: origin.operationId })),
  }
  const start = ({ entry, digest }) =>
    commands.start('session', { revision, entry, digest, operationId: 'run' }, jobs, signal)
  async function disable(entry) {
    const other = projectCommands(options)
    const view = await other.listPlugins()
    const target = view.entries.find((row) => row.entry === entry)
    expect(target).toMatchObject({ entry, status: 'approved' })
    const { sourceId, pluginId } = target.release
    await other.revokePlugin({ action: 'disable', expectedRevision: view.revision, sourceId, pluginId })
  }
  return { hooks, current, commands, preview, approve, jobs, start, disable }
}

it('rejects a pinned ancestor even when its exact files are still readable', async () => {
  const f = fixture()
  const plan = await f.preview(a)
  expect(plan.plugin.release.sourceRevision).toBe('git:' + revision)
  f.current.revision = nextRevision
  await expect(f.preview(a)).rejects.toMatchObject({ code: 'COMMAND_PREVIEW_CHANGED' })
  await expect(f.approve(plan)).rejects.toMatchObject({ code: 'COMMAND_PREVIEW_CHANGED' })
  expect((await f.commands.listPlugins()).entries).toEqual([])
})

it.each(['proposal', 'owner', 'signal'])(
  'leaves no grant when the %s changes during the final journal authorization',
  async (reason) => {
    const f = fixture()
    const original = { ...f.current }
    const plan = await f.preview(a)
    expect(plan.plugin.status).toBe('unapproved')
    const controller = new AbortController()
    const check = gate()
    f.hooks.beforeAppend = check.wait
    const pending = f.approve(plan, controller.signal)
    await check.interrupt(pending, () => {
      if (reason === 'proposal') f.current.revision = nextRevision
      if (reason === 'owner') f.current.birth = 'f'.repeat(64)
      if (reason === 'signal') controller.abort()
    })
    if (reason === 'signal') await expect(pending).rejects.toBe(controller.signal.reason)
    else await expect(pending).rejects.toMatchObject({ code: 'COMMAND_PREVIEW_CHANGED' })

    Object.assign(f.current, original)
    const registry = await f.commands.listPlugins()
    const restored = await f.preview(a)
    const retry = await f.start(restored).then(
      ({ status }) => ({ status }),
      ({ code }) => ({ rejected: code }),
    )
    expect({ registry, retry }).toEqual({
      registry: { revision: 0, entries: [] },
      retry: { rejected: 'PLUGIN_APPROVAL_REQUIRED' },
    })
    expect(f.jobs.start).not.toHaveBeenCalled()
    expect(runNodeScript).not.toHaveBeenCalled()
    expect(restored).toEqual(plan)
  },
)

it.each(['read failure', 'cancellation', 'session replacement'])(
  'returns the approved preview despite a %s after commit',
  async (reason) => {
    const f = fixture()
    const plan = await f.preview(a)
    const birth = f.current.birth
    const controller = new AbortController()
    const committed = gate()
    f.hooks.committed = committed.wait
    const pending = f.approve(plan, controller.signal)
    await committed.interrupt(pending, () => {
      if (reason === 'cancellation') controller.abort()
      if (reason === 'session replacement') f.current.birth = 'f'.repeat(64)
      if (reason === 'read failure') {
        f.hooks.read = () => {
          throw new Error('read after commit')
        }
      }
    })
    f.hooks.read = undefined
    f.current.birth = birth
    const confirmed = await f.preview(a)
    expect(confirmed.plugin).toMatchObject({ release: plan.plugin.release, status: 'approved' })
    expect(confirmed.digest).not.toBe(plan.digest)
    const approved = await pending
    expect(approved).toEqual(confirmed)
    expect(await f.start(approved)).toMatchObject({ status: 'completed' })
    expect(runNodeScript).toHaveBeenCalledTimes(1)
  },
)

it('rejects a proposal change while the final grant check awaits the workspace', async () => {
  const f = fixture()
  const approved = await f.approve(await f.preview(a))
  const check = gate()
  exportTestSource.mockImplementationOnce(async () => {
    f.hooks.workspace = check.wait
    return archive
  })
  const pending = f.start(approved)
  await check.interrupt(pending, () => {
    f.current.revision = nextRevision
  })
  const result = await pending
  expect.soft(runNodeScript).not.toHaveBeenCalled()
  expect(result).toMatchObject({
    status: 'incomplete',
    code: 'COMMAND_PREVIEW_CHANGED',
    result: { launched: false },
  })
})

it('rejects a stale approval before scheduling a script disabled by another session', async () => {
  const f = fixture()
  const approved = await f.approve(await f.preview(a))
  await f.disable(a)
  await expect(f.start(approved)).rejects.toMatchObject({ code: 'COMMAND_PREVIEW_CHANGED' })
  const disabled = await f.preview(a)
  expect(disabled.plugin.status).toBe('disabled')
  await expect(f.start(disabled)).rejects.toMatchObject({ code: 'PLUGIN_APPROVAL_REQUIRED' })
  expect(f.jobs.start).not.toHaveBeenCalled()
  expect(runNodeScript).not.toHaveBeenCalled()
})

// A and B share a plugin ID, commit and content hash. Only their script paths differ.
async function disableDuringExport(entry) {
  const f = fixture()
  await f.approve(await f.preview(b))
  const approved = await f.approve(await f.preview(a))
  const exporting = gate()
  exportTestSource.mockImplementationOnce(async () => {
    await exporting.wait()
    return archive
  })
  const pending = f.start(approved)
  await exporting.interrupt(pending, () => {
    expect(runNodeScript).not.toHaveBeenCalled()
    return f.disable(entry)
  })
  expect((await f.preview(entry)).plugin.status).toBe('disabled')
  return pending
}

it('blocks A when another session disables A during export', async () => {
  const result = await disableDuringExport(a)
  expect(result).toMatchObject({
    status: 'incomplete',
    code: 'PLUGIN_SELECTION_CHANGED',
    result: { launched: false },
  })
  expect(runNodeScript).not.toHaveBeenCalled()
})

it('launches the confirmed A once when another session disables B during export', async () => {
  const result = await disableDuringExport(b)
  expect(result).toMatchObject({ status: 'completed', code: undefined, result: { launched: true } })
  expect(runNodeScript).toHaveBeenCalledTimes(1)
  expect(runNodeScript.mock.calls[0][0]).toMatchObject({ entry: a, revision, source: archive })
})

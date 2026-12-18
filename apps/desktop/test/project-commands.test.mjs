import { it, expect, vi, onTestFinished } from 'vitest'
import { EventEmitter, once } from 'node:events'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, realpath } from 'node:fs/promises'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY,
  node = process.env.IH_NEO_QUALIFY_NODE
const hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function fixture(extraFiles = {}) {
  const parent = await realpath(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir())
  const root = await mkdtemp(path.join(parent, 'neo-commands-'))
  const self = await lstat(root, { bigint: true })
  onTestFinished(async () => {
    const now = await lstat(root, { bigint: true })
    if (
      !now.isDirectory() ||
      now.dev !== self.dev ||
      now.ino !== self.ino ||
      path.dirname(await realpath(root)) !== parent
    )
      throw Error('Unexpected fixture directory')
    await rm(root, { recursive: true, maxRetries: 3 })
  })
  const workspace = path.join(root, 'project'),
    home = path.join(root, 'state'),
    id = 'main'
  await mkdir(workspace)
  const git = (...a) => execFileSync('git', a, { cwd: workspace, windowsHide: true, encoding: 'utf8' }).trim()
  git('init', '--quiet', '--template=')
  const body = '資料😄'.repeat(5000) + '\n'
  await writeFile(path.join(workspace, 'first.mjs'), "console.log('pending'); setInterval(()=>{},1000)")
  await writeFile(
    path.join(workspace, 'second.mjs'),
    [
      "import {writeFileSync} from 'node:fs'",
      'let readonly=false',
      "try{writeFileSync('mutated','oops')}catch{readonly=true}",
      "if(!readonly||process.env.IH_NEO_API_KEY||process.argv.length!==2)throw Error('unexpected guest')",
      "console.error('waiting')",
      "setTimeout(()=>console.log('資料😄'.repeat(5000)),8500)",
    ].join('\n'),
  )
  await writeFile(path.join(workspace, 'failed.mjs'), "console.error('non-zero');process.exitCode=7")
  await writeFile(
    path.join(workspace, 'verbose.mjs'),
    "process.stdout.write('x'.repeat(1300000));console.error('done after output')",
  )
  for (const [name, content] of Object.entries(extraFiles)) {
    const target = path.join(workspace, name)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  git('add', '--', 'first.mjs', 'second.mjs', 'failed.mjs', 'verbose.mjs', ...Object.keys(extraFiles))
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  )
  const revision = git('rev-parse', 'HEAD')
  await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
    await withResource(await ws.location(id, { propose: true }).writer(false), (log) => log.header())
    await ws.projectTests.runtime.set(node, 0)
  })
  await writeFile(path.join(workspace, 'second.mjs'), "throw Error('do not run the physical file')")
  const events = [],
    bus = new EventEmitter()
  const until = async (fn) => {
    const signal = AbortSignal.timeout(60000)
    for (;;) {
      const e = events.find(fn)
      if (e) return e
      await once(bus, 'change', { signal })
    }
  }
  const open = () =>
    createDesktopHost({ workspace, home, runtime, propose: true }, (e) => {
      events.push(e)
      bus.emit('change')
    })
  return { open, id, events, until, workspace, home, body, revision }
}
it.skipIf(!runtime || !node)(
  'pins a project plugin independently of skill imports and confirms one isolated execution at a time',
  async () => {
    const entry = 'tools/ledger/skills/audit/scripts/check.mjs'
    const sibling = 'tools/ledger/skills/audit/scripts/other.mjs'
    const f = await fixture({
      'tools/ledger/.claude-plugin/plugin.json': '{"name":"ledger","version":"1.0.0","skills":"./skills"}',
      'tools/ledger/skills/audit/SKILL.md': '---\nname: audit\ndescription: Inspect the ledger\n---\nCheck',
      [entry]:
        "import {readFileSync} from 'node:fs'; if(process.env.IH_NEO_API_KEY||process.argv.length!==2) throw Error('unexpected input'); console.log(readFileSync('tools/ledger/data.txt','utf8'))",
      [sibling]: "throw Error('should not run')",
      'tools/ledger/data.txt': 'pinned data',
    })
    const { id, revision } = f
    const query = { revision, entry }
    await writeFile(path.join(f.workspace, entry), "throw Error('not the selected commit')")
    let host = await f.open()
    const req = (name, p = {}) => host.request(name, { sessionId: id, ...p })
    const preview = () => req('commands/preview', { query })
    const start = (digest, operationId) =>
      req('commands/start', { intent: { ...query, digest, operationId } })
    try {
      await req('open')
      const original = await preview()
      expect(original.plugin).toMatchObject({
        fileCount: 5,
        entry,
        status: 'unapproved',
        expectedRevision: 0,
        release: {
          pluginId: 'ledger',
          sourceRevision: 'git:' + revision,
          version: '1.0.0',
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      })
      expect(await req('extensions/scripts')).toEqual({ revision: 0, entries: [] })
      await expect(start(original.digest, 'denied')).rejects.toMatchObject({
        code: 'PLUGIN_APPROVAL_REQUIRED',
      })
      await expect(
        req('commands/approve-plugin', { query: { ...query, entry: sibling }, digest: original.digest }),
      ).rejects.toMatchObject({ code: 'COMMAND_PREVIEW_CHANGED' })
      const approved = await req('commands/approve-plugin', { query, digest: original.digest })
      expect(approved.plugin).toMatchObject({ expectedRevision: 2, status: 'approved' })
      expect((await req('commands/preview', { query: { ...query, entry: sibling } })).plugin.status).toBe(
        'unapproved',
      )
      expect(await req('market/installed')).toEqual([])
      expect(f.events.some((e) => e.type === 'job')).toBe(false)
      await host.close()
      host = await f.open()
      await req('open')
      expect((await preview()).digest).toBe(approved.digest)
      const running = await start(approved.digest, 'isolated')
      await f.until(
        (e) =>
          e.type === 'job' &&
          e.job.id === running.id &&
          ['failed', 'completed', 'incomplete', 'unconfirmed', 'stopped'].includes(e.job.status),
      )
      const done = await req('job', { id: running.id })
      expect(done, JSON.stringify(done)).toMatchObject({
        status: 'completed',
        plugin: { release: approved.plugin.release, approvalRevision: 2 },
        result: { exitCode: 0, treeDrained: true, streams: { stdout: { sha256: hex('pinned data\n') } } },
      })
      expect((await start(approved.digest, 'isolated')).id).toBe(running.id)
      const current = await req('extensions/scripts')
      expect(current.entries).toEqual([{ status: 'approved', release: approved.plugin.release, entry }])
      const { sourceId, pluginId } = approved.plugin.release
      const revoke = (action, expectedRevision) =>
        req('extensions/revoke-script', { sourceId, pluginId, expectedRevision, action })
      await revoke('disable', 2)
      expect((await preview()).plugin.status).toBe('disabled')
      await expect(start(approved.digest, 'stale')).rejects.toMatchObject({ code: 'COMMAND_PREVIEW_CHANGED' })
      await expect(revoke('remove', 2)).rejects.toMatchObject({ code: 'PLUGIN_SELECTION_CHANGED' })
      await revoke('remove', 3)
      expect(await req('extensions/scripts')).toEqual({ revision: 4, entries: [] })
      await expect(req('commands/approve-plugin', { query, digest: original.digest })).rejects.toMatchObject({
        code: 'COMMAND_PREVIEW_CHANGED',
      })
      expect(new Set(f.events.filter((e) => e.type === 'job').map((e) => e.job.id))).toEqual(
        new Set([running.id]),
      )
    } finally {
      await host.close()
    }
  },
  90000,
)
it.skipIf(!runtime || !node)(
  'keeps an approved live command independent of a second job and a normal turn, and recovers exact UTF-8 output from the original receipt',
  async () => {
    const f = await fixture(),
      { id, revision, until, events } = f
    let accepted
    const peer = await startLocalModels({
      handleTool({ body, result }) {
        if (body.messages.findLast((m) => m.role === 'user')?.content === 'Progress?')
          return { text: 'The commands are still active.' }
        if (!result) return { tool: 'tool_search', id: 'discover', args: { names: ['start_project_command'] } }
        if (result.id === 'discover')
          return { tool: 'start_project_command', id: 'run', args: { revision, entry: 'first.mjs' } }
        accepted = result.content
        return { text: 'The command was submitted.' }
      },
    })
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'test-local')
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    let host = await f.open()
    const req = (k, p = {}) => host.request(k, { sessionId: id, ...p })
    try {
      await req('open')
      await req('submit', {
        inputId: 'start',
        text: 'Run the first command',
        mode: 'proposal',
        approval: 'ask-changes',
      })
      const card = await until(
        (e) => e.type === 'approval/pending' && e.item?.tool === 'start_project_command',
      )
      expect(card.item.source.command).toMatchObject({
        revision,
        entry: 'first.mjs',
        timeoutMs: null,
        limits: { network: 'isolated', workspace: 'read-only', stdin: 'closed' },
      })
      expect(events.some((e) => e.type === 'job' && e.job.kind === 'node_script')).toBe(false)
      await req('approval/decide', { token: card.item.token, decision: 'allow' })
      await until((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'start')
      expect(accepted).toContain('"kind":"node_script"')
      const first = JSON.parse(accepted)
      const query = { revision, entry: 'second.mjs' }
      const preview = await req('commands/preview', { query })
      const intent = { ...query, operationId: 'second', digest: preview.digest }
      await expect(
        req('commands/start', { intent: { ...intent, entry: 'failed.mjs' } }),
      ).rejects.toMatchObject({ code: 'COMMAND_PREVIEW_CHANGED' })
      await expect(
        req('commands/start', { intent: { ...intent, command: 'arbitrary' } }),
      ).rejects.toMatchObject({ code: 'COMMAND_REQUEST_INVALID' })
      const second = await req('commands/start', { intent })
      expect(first.id).not.toBe(second.id)
      await until(
        (e) => e.type === 'job' && e.job.id === first.id && e.job.liveOutput?.stdout.text.includes('pending'),
      )
      await until(
        (e) =>
          e.type === 'job' && e.job.id === second.id && e.job.liveOutput?.stderr.text.includes('waiting'),
      )
      await req('submit', { inputId: 'normal', text: 'Progress?', mode: 'proposal', approval: 'scoped' })
      await until((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'normal')
      for (const row of [first, second])
        expect(['running', 'output']).toContain((await req('job', { id: row.id })).status)
      await req('cancelJob', { id: first.id })
      await until((e) => e.type === 'job' && e.job.id === first.id && e.job.status === 'stopped')
      const stopped = await req('job', { id: first.id })
      expect(stopped).toMatchObject({ status: 'stopped', result: { treeDrained: true } })
      await until(
        (e) =>
          e.type === 'job' &&
          e.job.id === second.id &&
          ['failed', 'unconfirmed', 'incomplete', 'completed', 'stopped'].includes(e.job.status),
      )
      const done = await req('job', { id: second.id })
      expect(done, JSON.stringify(done)).toMatchObject({
        status: 'completed',
        result: {
          exitCode: 0,
          treeDrained: true,
          streams: {
            stdout: { sha256: hex(f.body), eof: true },
            stderr: { sha256: hex('waiting\n'), eof: true },
          },
        },
      })
      expect(done.result.outputRefs).toBeUndefined()
      expect(done.revisionStatus).toBe('current')
      expect(
        events.filter((e) => e.type === 'job' && e.job.id === second.id && e.job.status === 'completed'),
      ).toHaveLength(1)
      await host.close()
      host = await f.open()
      await req('open')
      expect((await req('commands/start', { intent })).id).toBe(second.id)
      const cold = await req('job', { id: second.id })
      expect(cold.receipt).toEqual(done.receipt)
      let offset = 0,
        saved = ''
      do {
        const result = await req('commands/output', {
          query: { id: second.id, stream: 'stdout', offset, limitBytes: 4097 },
        })
        expect(result.sha256).toBe(hex(f.body))
        expect(result).toMatchObject({
          streamVerified: true,
          status: 'completed',
          revisionStatus: 'current',
          evidence: 'diagnostic-only',
        })
        saved += result.text
        offset = result.nextOffset
      } while (offset !== undefined)
      expect(saved).toBe(f.body)
      expect(await readFile(path.join(f.workspace, 'second.mjs'), 'utf8')).toContain('physical file')
      await expect(lstat(path.join(f.workspace, 'mutated'))).rejects.toMatchObject({ code: 'ENOENT' })
      await req('open', { sessionId: 'other' })
      await expect(
        req('commands/output', { sessionId: 'other', query: { id: second.id, stream: 'stdout' } }),
      ).rejects.toMatchObject({ code: 'COMMAND_OUTPUT_UNAVAILABLE' })
    } finally {
      await host.close()
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  150000,
)
it.skipIf(!runtime || !node)(
  'previews, confirms and reopens a real CLI run with limited retained bytes and a full stream digest',
  async () => {
    const f = await fixture()
    const entry = fileURLToPath(new URL('../../cli/src/cli.mjs', import.meta.url))
    const invoke = (...args) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [entry, 'command', ...args, '--workspace', f.workspace, '--session', f.id, '--json'],
          {
            env: { ...process.env, IH_NEO_HOME: f.home, IH_NEO_RUNTIME: runtime },
            encoding: 'utf8',
            windowsHide: true,
            timeout: 60000,
          },
        ),
      )
    const flags = ['--revision', f.revision, '--entry', 'verbose.mjs']
    const plan = invoke(...flags)
    expect(plan).toMatchObject({ entry: 'verbose.mjs', timeoutMs: null })
    const start = () => invoke(...flags, '--confirm', plan.digest, '--operation-id', 'large')
    const result = start()
    expect(result.status).toBe('completed')
    const full = 'x'.repeat(1300000)
    const retained = full.slice(0, 1048576)
    expect(result.result.streams.stdout).toMatchObject({
      bytes: full.length,
      sha256: hex(full),
      eof: true,
      truncated: true,
      retainedBytes: retained.length,
      retainedSha256: hex(retained),
    })
    expect(result.result.preview.stderr.text).toContain('done after output')
    expect(start().receipt).toEqual(result.receipt)
    const page = invoke('output', '--id', result.id, '--stream', 'stdout', '--offset', '1048570')
    expect(page).toMatchObject({
      text: 'xxxxxx',
      totalBytes: 1048576,
      capturedBytes: 1300000,
      streamVerified: false,
      retainedVerified: true,
      truncated: true,
      evidence: 'diagnostic-only',
    })
    const opts = { home: f.home, runtime }
    await withResource(await localWorkspace(f.workspace, opts), (ws) =>
      withResource(ws.backgroundJobs(), async (jobs) => {
        const args = { revision: f.revision, entry: 'failed.mjs' }
        const preview = await ws.commands.preview(f.id, args)
        const accepted = await ws.commands.start(
          f.id,
          { ...args, operationId: 'failed', digest: preview.digest },
          jobs,
        )
        expect(await jobs.join(f.id, accepted.id)).toMatchObject({
          status: 'failed',
          result: { exitCode: 7, treeDrained: true },
        })
      }),
    )
  },
  180000,
)

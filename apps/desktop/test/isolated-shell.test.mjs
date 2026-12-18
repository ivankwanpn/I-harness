import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { lstat, mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const node = process.env.IH_NEO_QUALIFY_NODE
const enabled = ['win32', 'linux'].includes(process.platform) && runtime && node
const sessionId = 'main'
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const stream = (text) => ({
  eof: true,
  bytes: Buffer.byteLength(text),
  sha256: sha256(text),
  truncated: false,
})
const terminal = new Set(['completed', 'failed', 'stopped', 'incomplete', 'unconfirmed', 'passed'])
const source = 'export const label = "提交版本"\n'
const physical = 'export const label = "working copy"\n'
const line = '  收到🙂 %s \\test  '

// Only commands/start or its approved tool can run this in the guest. Keep reading until
// EOF so a duplicate delivery would produce a second line in the retained stdout.
const command = String.raw`printf 'ready %s\n' "$$"
while IFS= read -r line; do
  printf 'input %s <%s>\n' "$$" "$line"
  node -e 'process.stdout.write(require("node:fs").readFileSync("sample.mjs"))'
done
printf 'eof %s\n' "$$"`
const limits = { stdin: 'pipe', network: 'isolated', workspace: 'read-only' }
const closed = { code: 'PROCESS_INPUT_CLOSED' }

async function fixture(handleTool) {
  const parent = await realpath(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir())
  const scratch = await mkdtempDisposable(path.join(parent, 'neo-shell-'))
  const original = await lstat(scratch.path, { bigint: true })
  let host, peer
  onTestFinished(async () => {
    try {
      await host?.close()
    } finally {
      try {
        await peer?.close()
      } finally {
        vi.unstubAllEnvs()
        const actual = await lstat(scratch.path, { bigint: true })
        if (
          !actual.isDirectory() ||
          actual.dev !== original.dev ||
          actual.ino !== original.ino ||
          path.dirname(await realpath(scratch.path)) !== parent
        )
          throw Error('Unexpected fixture directory')
        await scratch.remove()
      }
    }
  })

  const workspace = path.join(scratch.path, 'project')
  const home = path.join(scratch.path, 'state')
  const file = path.join(workspace, 'sample.mjs')
  await mkdir(workspace)
  vi.stubEnv('IH_CONFIG_DIR', path.join(scratch.path, 'settings'))
  vi.stubEnv('IH_NEO_HOME', home)
  const git = (args, input = '') =>
    execFileSync('git', args, {
      cwd: workspace,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
      input,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: scratch.path,
        USERPROFILE: scratch.path,
        GIT_CONFIG_GLOBAL: path.join(scratch.path, 'gitconfig'),
        GIT_CONFIG_NOSYSTEM: '1',
      },
    }).trim()
  git(['init', '-q', '--template='])
  // Seed just the synthetic HEAD. The working file deliberately differs from the Git blob.
  const blob = git(['hash-object', '-w', '--stdin'], source)
  const tree = git(['mktree'], '100644 blob ' + blob + '\tsample.mjs\n')
  const actor = 'Fixture <fixture@example.invalid> 1700000000 +0000'
  const revision = git(
    ['hash-object', '-w', '-t', 'commit', '--stdin'],
    'tree ' + tree + '\nauthor ' + actor + '\ncommitter ' + actor + '\n\nFixture\n',
  )
  git(['update-ref', 'HEAD', revision])
  git(['read-tree', revision])
  await writeFile(file, source)
  await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
    for (const id of [sessionId, 'other']) {
      await withResource(await ws.location(id, { propose: true }).writer(false), (log) => log.header())
    }
    await ws.projectTests.runtime.set(node, 0)
  })
  await writeFile(file, physical)

  if (handleTool) peer = await startLocalModels({ handleTool })
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_BASE_URL', peer?.baseUrl ?? '')
  vi.stubEnv('IH_NEO_MODEL', peer ? 'test-local' : '')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const events = []
  const bus = new EventEmitter()
  const req = (method, params = {}) => host.request(method, { sessionId, ...params })
  async function open() {
    await host?.close()
    host = await createDesktopHost({ workspace, home, runtime, propose: true }, (event) => {
      events.push(event)
      bus.emit('change')
    })
    return req('open')
  }
  async function until(matches) {
    const signal = AbortSignal.timeout(60000)
    for (;;) {
      const event = events.find(matches)
      if (event) return event
      await once(bus, 'change', { signal })
    }
  }
  async function waitJob(id, live) {
    await until(
      (e) =>
        e.type === 'job' &&
        e.job.id === id &&
        (terminal.has(e.job.status) || (e.job.runId && live?.(e.job.liveOutput?.stdout.text))),
    )
    return req('job', { id })
  }
  await open()
  return { req, open, events, until, waitJob, file, query: { revision, command, interactive: true } }
}

async function ready(f, accepted) {
  expect(accepted).toMatchObject({ kind: 'project_shell', id: expect.any(String) })
  const job = await f.waitJob(accepted.id, (text) => text?.startsWith('ready ') && text.endsWith('\n'))
  expect(
    job,
    JSON.stringify({
      status: job.status,
      code: job.code,
      launched: job.result?.launched,
      reason: job.result?.reason,
    }),
  ).toMatchObject({ kind: 'project_shell', runId: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(['running', 'output']).toContain(job.status)
  const header = job.liveOutput.stdout.text
  expect(header).toMatch(/^ready [1-9]\d*\n$/)
  const pid = header.slice('ready '.length).trimEnd()
  const echoed = header + 'input ' + pid + ' <' + line + '>\n' + source
  const target = { jobId: job.id, runId: job.runId }
  const input = (text, eof) => ({ ...target, requestId: randomUUID(), text, eof })
  return { target, header, echoed, stdout: echoed + 'eof ' + pid + '\n', input }
}

async function completed(f, { target: { jobId, runId }, stdout }) {
  const job = await f.waitJob(jobId)
  expect(job).toMatchObject({
    kind: 'project_shell',
    runId,
    status: 'completed',
    result: {
      verified: true,
      observedTarget:
        process.platform === 'win32'
          ? { platform: 'wsl2', distribution: process.env.IH_NEO_WSL_DISTRO || 'Ubuntu' }
          : process.env.WSL_DISTRO_NAME
            ? { platform: 'wsl2', distribution: process.env.WSL_DISTRO_NAME }
            : { platform: 'linux' },
      exitCode: 0,
      treeDrained: true,
      runId,
      commandSha256: sha256(command),
      launcher: {
        cwd: '/workspace',
        stdin: 'pipe',
        workspaceReadOnly: true,
        networkNamespaceIsolated: true,
        loopbackOnly: true,
        capabilitiesDropped: true,
      },
      interpreter: { name: 'sh', path: '/bin/sh', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      streams: { stdout: stream(stdout), stderr: stream('') },
    },
  })
  const page = await f.req('commands/output', { query: { id: jobId, stream: 'stdout' } })
  expect(page).toMatchObject({ streamVerified: true, text: stdout, sha256: sha256(stdout) })
  expect(await readFile(f.file, 'utf8')).toBe(physical)
}

async function preview(f) {
  const plan = await f.req('commands/preview', { query: f.query })
  expect(plan).toMatchObject({
    recipe: 'shell:command-v1',
    command,
    limits,
    digest: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  return { ...f.query, digest: plan.digest, operationId: randomUUID() }
}

it.skipIf(!enabled)(
  'binds an exact shell preview and delivers one UTF-8 line to the same isolated run until EOF',
  async () => {
    const f = await fixture()
    const { req } = f
    const intent = await preview(f)
    await expect(
      req('commands/start', { intent: { ...intent, command: command + ' ' } }),
    ).rejects.toMatchObject({ code: 'COMMAND_PREVIEW_CHANGED' })
    expect(f.events.some((e) => e.type === 'job')).toBe(false)
    const run = await ready(f, await req('commands/start', { intent }))
    const { jobId, runId } = run.target
    const send = (request, id = sessionId) => req('commands/input', { sessionId: id, request })
    await expect(send({ ...run.input('wrong run\n', false), runId: sha256(runId) })).rejects.toMatchObject(
      closed,
    )
    await req('open', { sessionId: 'other' })
    await expect(send(run.input('wrong session\n', false), 'other')).rejects.toMatchObject(closed)
    await req('open')

    const request = run.input(line + '\n', false)
    const ack = await send(request)
    expect(ack).toMatchObject({
      requestId: request.requestId,
      bytes: Buffer.byteLength(request.text),
      confirmed: true,
      eof: false,
    })
    await expect(send({ ...request })).resolves.toEqual(ack)
    await expect(send({ ...request, text: 'changed\n' })).rejects.toMatchObject({
      code: 'PROCESS_INPUT_CONFLICT',
    })
    const waiting = await f.waitJob(jobId, (text) => text?.includes(source))
    expect(['running', 'output']).toContain(waiting.status)
    expect(waiting).toMatchObject({ runId, liveOutput: { stdout: { text: run.echoed } } })
    const end = run.input('', true)
    await expect(send(end)).resolves.toMatchObject({
      requestId: end.requestId,
      bytes: 0,
      confirmed: true,
      eof: true,
    })
    await completed(f, run)
    await expect(send(run.input('late\n', false))).rejects.toMatchObject(closed)
  },
  150000,
)

it.skipIf(!enabled)(
  'discovers shell and input tools and gates each model request before it can affect a job',
  async () => {
    let turn
    const f = await fixture(({ offered, result }) => {
      if (!result) {
        turn.initial = offered
        return { tool: 'tool_search', id: turn.discovery, args: { names: [turn.tool] } }
      }
      if (result.id === turn.discovery) {
        turn.catalog = result.content
        turn.offered = offered
        return { tool: turn.tool, id: turn.id, args: turn.args }
      }
      turn.result = result
      return { text: 'Request handled.' }
    })
    const { req, events, until } = f
    const shellJobs = () => events.filter((e) => e.type === 'job' && e.job.kind === 'project_shell')
    async function decide(inputId, tool, args, decision, expectedHeader) {
      turn = { id: 'call-' + inputId, discovery: 'find-' + inputId, tool, args }
      await req('submit', { inputId, text: inputId, mode: 'proposal', approval: 'ask-changes' })
      const ended = (e) =>
        e.record?.fact.inputId === inputId &&
        ['turn/end', 'turn/failed', 'turn/interrupted', 'turn/stopped'].includes(e.record.fact.type)
      const pending = await until(
        (e) => ended(e) || (e.type === 'approval/pending' && e.item?.inputId === inputId),
      )
      expect(turn.initial).toContain('tool_search')
      expect(turn.initial).not.toContain(tool)
      expect(JSON.parse(turn.catalog).items).toContainEqual(expect.objectContaining({ name: tool }))
      expect(turn.offered).toContain(tool)
      expect(pending.item).toMatchObject({ tool, callId: turn.id })
      expect(JSON.parse(pending.item.argumentsJson)).toEqual(args)
      if (tool === 'start_project_shell') {
        expect(shellJobs()).toHaveLength(0)
      } else {
        const current = await req('job', { id: args.jobId })
        expect(current).toMatchObject({ runId: args.runId, liveOutput: { stdout: { text: expectedHeader } } })
      }
      await req('approval/decide', { token: pending.item.token, decision })
      expect((await until(ended)).record.fact.type).toBe('turn/end')
      const facts = events
        .filter((e) => e.record?.fact.inputId === inputId && e.record.fact.callId === turn.id)
        .map((e) => e.record.fact)
      expect(facts).toMatchObject([{ type: 'tool/approval', decision }, { type: 'tool/result' }])
      expect(turn.result.id).toBe(turn.id)
      if (decision === 'deny') {
        expect(facts[1].errorCode).toBe('TOOL_APPROVAL_DENIED')
        return
      }
      expect(facts[1].errorCode).toBeUndefined()
      return JSON.parse(turn.result.content)
    }

    await decide('decline-start', 'start_project_shell', f.query, 'deny')
    expect(shellJobs()).toHaveLength(0)
    expect((await req('open')).jobs).toHaveLength(0)
    const accepted = await decide('allow-start', 'start_project_shell', f.query, 'allow')
    const run = await ready(f, accepted)
    const { jobId, runId } = run.target
    const denied = { jobId, runId, text: 'denied\n', eof: true }
    await decide('decline-input', 'write_project_input', denied, 'deny', run.header)
    const current = await req('job', { id: jobId })
    expect(['running', 'output']).toContain(current.status)
    expect(current.liveOutput.stdout.text).toBe(run.header)
    const args = { jobId, runId, text: line + '\n', eof: true }
    const ack = await decide('allow-input', 'write_project_input', args, 'allow', run.header)
    expect(ack).toMatchObject({ confirmed: true, eof: true, bytes: Buffer.byteLength(args.text) })
    await completed(f, run)
    expect([...new Set(shellJobs().map((e) => e.job.id))]).toEqual([jobId])
  },
  150000,
)

it.skipIf(!enabled)(
  'drains a shell blocked on read and never restores its input capability after a cold open',
  async () => {
    const f = await fixture()
    const intent = await preview(f)
    const run = await ready(f, await f.req('commands/start', { intent }))
    const { jobId: id, runId } = run.target
    const send = () => f.req('commands/input', { request: run.input('too late\n', false) })
    await f.req('cancelJob', { id })
    await expect(send()).rejects.toMatchObject(closed)
    const stopped = await f.waitJob(id)
    expect(stopped).toMatchObject({
      status: 'stopped',
      runId,
      stopRequested: true,
      result: {
        launched: true,
        treeDrained: true,
        terminalReason: 'stopped',
        streams: { stdout: stream(run.header) },
      },
    })
    await expect(send()).rejects.toMatchObject(closed)
    await f.open()
    const cold = await f.req('job', { id })
    expect(cold).toMatchObject({ status: 'stopped', owned: false, runId, receipt: stopped.receipt })
    await expect(send()).rejects.toMatchObject(closed)
    expect((await f.req('job', { id })).receipt).toEqual(stopped.receipt)
  },
  120000,
)

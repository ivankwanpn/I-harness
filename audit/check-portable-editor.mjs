// node audit/check-portable-editor.mjs PORTABLE_DIRECTORY | --dev-only
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtempDisposable, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual, promisify } from 'node:util'
import { startLocalModels } from './local-model-server.mjs'

const exec = promisify(execFile)
const turns = [
  { text: '第一題：甲', answer: '答覆一 🙂' },
  { text: '接上題：乙', answer: '答覆二 🌱' },
  { text: '中途停止：丙', answer: '尚未結束', cancel: true },
]

// Only report fixed diagnostics. Never copy CLI output, RPC payloads or paths into the report.
class AuditError extends Error {}
function check(ok, message) {
  if (!ok) throw new AuditError(message)
}

async function within(promise, ms, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AuditError(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function isolatedOptions(root, program, baseUrl) {
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl), 'expected loopback')
  const cwd = path.join(root, 'workspace')
  const settings = path.join(root, 'settings')
  const state = path.join(root, 'state')
  const temp = path.join(root, 'tmp')
  await mkdir(root)
  for (const dir of [cwd, settings, state, temp]) await mkdir(dir)
  const system = process.env.SystemRoot
  const systemPath = system ? [path.join(system, 'System32'), system] : ['/usr/bin', '/bin']
  const env = {
    SystemRoot: system,
    PATH: [path.dirname(program.node), ...systemPath].join(path.delimiter),
    HOME: root,
    USERPROFILE: root,
    APPDATA: settings,
    LOCALAPPDATA: settings,
    XDG_CONFIG_HOME: settings,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    IH_NEO_HOME: state,
    IH_CONFIG_DIR: settings,
    // The portable CLI must pin its own resources/gateway, even for SDK subprocesses.
    IH_NEO_RUNTIME: program.gateway ?? path.join(root, 'absent-ambient-runtime'),
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'fixture',
    IH_NEO_BASE_URL: baseUrl,
    IH_NEO_API_KEY: 'loopback-fixture',
  }
  return { cwd, env, windowsHide: true }
}

// Windows starts conhost.exe alongside the Node children of the piped host.
// Ask only for the Node PIDs belonging to our ACP host.
async function children(pid, options) {
  check(Number.isSafeInteger(pid) && pid > 0, 'missing host PID')
  const config = { ...options, timeout: 10000 }
  let result
  if (process.platform === 'win32') {
    const shell = path.join(options.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const query = "SELECT ProcessId FROM Win32_Process WHERE ParentProcessId = " + pid + " AND Name = 'node.exe'"
    // Use the built-in .NET WMI provider. A cold PowerShell command search
    // on hosted Windows can outlast the 10 s child observation deadline.
    const script = `$ErrorActionPreference = 'Stop'
      $query = [System.Management.ManagementObjectSearcher]::new("${query}")
      try {
        $children = $query.Get()
        try {
          foreach ($child in $children) { [Console]::WriteLine([uint32]$child.ProcessId) }
        } finally { $children.Dispose() }
      } finally { $query.Dispose() }`
    result = await exec(shell, ['-NoProfile', '-NonInteractive', '-Command', script], config)
  } else {
    result = await exec('pgrep', ['-P', String(pid)], config)
  }
  const ids = result.stdout.trim().split(/\s+/).map(Number)
  check(new Set(ids).size === ids.length && ids.every(id => Number.isSafeInteger(id) && id > 0),
    'invalid child PID')
  return ids
}

function running(pid) {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

function editor(host, rows) {
  let id = 0
  function send(method, params, id) {
    host.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
  }
  async function request(method, params, turn) {
    send(method, params, ++id)
    let text = ''
    for (;;) {
      const { value, done } = await rows.next()
      check(!done, 'unexpected stdout EOF')
      const frame = JSON.parse(value)
      check(frame.jsonrpc === '2.0', 'invalid RPC version')
      if ('error' in frame) {
        const code = frame.error?.code
        throw new AuditError(Number.isSafeInteger(code) ? 'RPC error ' + code : 'invalid RPC error')
      }
      if (frame.method === 'session/update') {
        const { sessionId, update } = frame.params
        check(turn && !('id' in frame) && !('result' in frame) && sessionId === params.sessionId,
          'unsolicited update')
        const { content } = update
        check(update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' &&
          typeof content.text === 'string' && content.text.length, 'invalid chunk')
        text += content.text
        check(turn.answer.startsWith(text), 'unexpected or repeated chunk')
        if (turn.cancel && text === turn.answer) send('session/cancel', { sessionId })
        continue
      }
      check(!('method' in frame) && frame.id === id && frame.result, 'unexpected RPC response')
      if (turn) {
        check(text === turn.answer, 'missing streamed text')
        check(frame.result.stopReason === (turn.cancel ? 'cancelled' : 'end_turn'), 'wrong stop reason')
      }
      return frame.result
    }
  }
  return (...args) => within(request(...args), 30000, 'RPC timeout')
}

async function history(program, options, sessionId) {
  const { stdout } = await exec(program.node, [
    program.cli, 'history', '--workspace', options.cwd, '--session', sessionId, '--json', '--events',
  ], { ...options, timeout: 30000 })
  const result = JSON.parse(stdout)
  check(result.sessionId === sessionId, 'history session mismatch')
  const facts = result.events.map(event => event.fact)
  const ids = new Set()
  const terminals = []
  check(facts.length === 3 * turns.length, 'unexpected history length')
  for (const [i, turn] of turns.entries()) {
    const [admitted, start, end] = facts.slice(i * 3, i * 3 + 3)
    check(admitted.type === 'input/admitted' && admitted.text === turn.text &&
      admitted.inputId && !ids.has(admitted.inputId), 'invalid admission')
    ids.add(admitted.inputId)
    check(start.type === 'turn/start' && start.inputId === admitted.inputId && end.inputId === admitted.inputId,
      'history input mismatch')
    check(turn.cancel ? end.type === 'turn/stopped' : end.type === 'turn/end' && end.answer === turn.answer,
      'wrong durable outcome')
    terminals.push(end.type)
  }
  return terminals
}

async function closeHost(host, closed) {
  if (!host.stdin.writableEnded) host.stdin.end()
  try {
    await within(closed, 12000, 'cleanup timeout')
  } catch {
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL')
    // An orphaned writer may still hold the other end of stdout on a failing run.
    host.stdin.destroy()
    host.stdout.destroy()
    host.stderr.destroy()
    await within(closed, 5000, 'forced cleanup timeout')
  }
}

async function exercise(program, root, report) {
  let host, options, closed, gate, ioError, peerError
  const requests = []
  const peer = await startLocalModels({
    async handleTool({ body }) {
      const index = requests.length
      const request = { model: body.model, messages: body.messages }
      requests.push(request)
      // Both the stdout writer and this turn's ask process are live before we answer.
      request.pids = await children(host.pid, options)
      return { text: turns[index]?.answer ?? 'unexpected dispatch' }
    },
    onError() { peerError = true },
    usage: () => ({ prompt_tokens: 128, completion_tokens: 12, total_tokens: 140 }),
  })
  function count(expected) {
    check(!peerError && requests.length === expected && peer.calls.length === expected &&
      peer.calls.every(protocol => protocol === 'chat'), 'unexpected model dispatch')
  }
  try {
    options = await isolatedOptions(root, program, peer.baseUrl)
    host = spawn(program.node, [program.cli, 'acp', '--workspace', options.cwd], { ...options, stdio: 'pipe' })
    closed = new Promise(resolve => host.once('close', (code, signal) => resolve({ code, signal })))
    for (const stream of [host, host.stdin, host.stdout, host.stderr])
      stream.on('error', () => { ioError = true })
    host.stderr.resume()
    const rows = createInterface({ input: host.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
    const invoke = editor(host, rows)
    report.stage = 'initialize'
    const init = await invoke('initialize', { protocolVersion: 1, clientCapabilities: {} })
    check(init.protocolVersion === 1, 'wrong protocol version')
    report.protocol = init.protocolVersion
    report.stage = 'session/new'
    const { sessionId } = await invoke('session/new', { cwd: options.cwd, mcpServers: [] })
    check(typeof sessionId === 'string' && sessionId.trim(), 'missing session ID')
    count(0)
    report.requestsAtOpen = peer.calls.length
    report.stage = 'stdout writer'
    const idle = await children(host.pid, options)
    check(idle.length === 1, 'expected one idle writer')
    const [writer] = idle
    report.stops = []
    report.askExited = 0
    const conversation = []
    for (const [index, turn] of turns.entries()) {
      report.stage = turn.cancel ? 'session/cancel' : 'prompt ' + (index + 1)
      // Never send the SSE terminal frame until the cancelled prompt itself has settled.
      if (turn.cancel) gate = peer.holdNextEnd(45000)
      const result = await invoke('session/prompt', {
        sessionId, prompt: [{ type: 'text', text: turn.text }],
      }, turn)
      check(!gate?.expired(), 'held response expired')
      report.stops.push(result.stopReason)
      count(index + 1)
      const { model, messages, pids } = requests[index]
      const dialogue = messages
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => [m.role, typeof m.content === 'string' ? m.content : m.content.map(part => part.text).join('')])
      conversation.push(['user', turn.text])
      check(model === 'fixture' && isDeepStrictEqual(dialogue, conversation), 'wrong model or conversation')
      conversation.push(['assistant', turn.answer])
      check(pids?.length === 2 && pids.includes(writer), 'missing live writer or ask process')
      check(!running(pids.find(pid => pid !== writer)), 'ask process still running')
      report.askExited++
    }
    gate.release()
    gate = undefined
    report.sameSession = true
    report.stage = 'EOF'
    check(running(writer) && host.exitCode === null, 'host or writer exited early')
    host.stdin.end()
    const { code, signal } = await within(closed, 15000, 'EOF timeout')
    check(code === 0 && signal === null && !ioError, 'unclean ACP exit')
    check((await rows.next()).done, 'extra output after final response')
    check(!running(writer), 'writer still running')
    report.writerExited = true
    report.stage = 'history'
    report.history = await history(program, options, sessionId)
    count(turns.length)
    report.noResend = true
  } finally {
    gate?.release()
    try {
      if (host) {
        await closeHost(host, closed)
        report.exitCode = host.exitCode
      }
    } finally {
      report.requests = peer.calls.length
      await peer.close()
    }
  }
}

function inside(base, target) {
  const relative = path.relative(base, target)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

async function run(report) {
  const args = process.argv.slice(2)
  const devOnly = args[0] === '--dev-only'
  check(args.length === 1 && args[0] && (devOnly || !args[0].startsWith('-')),
    'node audit/check-portable-editor.mjs PORTABLE_DIRECTORY | --dev-only')
  check(process.env.IH_AUDIT_GATEWAY, 'IH_AUDIT_GATEWAY required')
  check(path.isAbsolute(process.env.TEMP ?? ''), 'absolute TEMP required')
  const repo = await realpath(path.join(import.meta.dirname, '..'))
  const gateway = await realpath(process.env.IH_AUDIT_GATEWAY)
  check((await stat(gateway)).isDirectory(), 'invalid IH_AUDIT_GATEWAY')
  const parent = await realpath(process.env.TEMP)
  const programs = {
    dev: { node: process.execPath, cli: path.join(repo, 'apps/cli/src/cli.mjs'), gateway },
  }
  const excluded = [repo, gateway]
  if (!devOnly) {
    const portable = await realpath(args[0])
    excluded.push(portable)
    programs.portable = {
      node: path.join(portable, 'resources/node/node.exe'),
      cli: path.join(portable, 'resources/app/cli.mjs'),
    }
  }
  check(parent !== path.parse(parent).root && !excluded.some(base => inside(base, parent)), 'unsafe TEMP')

  const dir = await mkdtempDisposable(path.join(parent, 'neo-portable-editor-'))
  async function verifyRoot() {
    check(path.dirname(dir.path) === parent && /^neo-portable-editor-[a-z0-9]{6}$/i.test(path.basename(dir.path))
      && (await realpath(dir.path)) === dir.path, 'unexpected temporary directory')
  }
  try {
    await verifyRoot()
    for (const [mode, program] of Object.entries(programs)) {
      const evidence = { stage: 'startup' }
      report[mode] = evidence
      try {
        check((await stat(program.node)).isFile() && (await stat(program.cli)).isFile(), 'invalid CLI or Node')
        await exercise(program, path.join(dir.path, mode), evidence)
        delete evidence.stage
      } catch (error) {
        evidence.error = diagnostic(error)
      }
    }
    if (report.dev.error || report.portable?.error) throw new AuditError('editor acceptance failed')
    if (!devOnly) {
      report.match = isDeepStrictEqual(report.dev, report.portable)
      check(report.match, 'Dev and portable results differ')
    }
  } finally {
    await verifyRoot()
    await dir.remove()
    report.cleaned = true
  }
}

function diagnostic(error) {
  if (error instanceof AuditError) return error.message
  return /^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'audit failed'
}

const report = { ok: false }
try {
  await run(report)
  report.ok = true
} catch (error) {
  report.error = diagnostic(error)
  process.exitCode = 1
}
console.log(JSON.stringify(report))

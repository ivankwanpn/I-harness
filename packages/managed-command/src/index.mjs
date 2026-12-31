import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, realpath, rm, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

export const MANAGED_COMMAND_TOOL_NAME = 'run_command'
export const DEFAULT_TIMEOUT_MS = 120000
export const MAX_TIMEOUT_MS = 600000
export const MIN_TIMEOUT_MS = 100
export const MAX_COMMAND_CHARS = 32768
export const MAX_OUTPUT_BYTES = 32768
export const MAX_SPILL_BYTES = 16 * 1024 * 1024
export const OUTPUT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_RETAINED_RUNS = 32

export const RUN_COMMAND_DESCRIPTION =
  'Run one foreground, non-interactive command in the workspace (Windows PowerShell or POSIX /bin/sh). Use for tests, builds or other project commands. ' +
  'The managed minimal environment does not inherit APPDATA on Windows. CLI tools may see a different login state than in a local user shell. Never expose secrets. ' +
  'Standard input is closed. No background jobs. A nonzero exit code is a normal command result, not a tool failure. ' +
  `Returns the last ${MAX_OUTPUT_BYTES / 1024} KiB of each stream (stdout and stderr). ` +
  `timeoutMs is an execution deadline (${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS} ms, default ${DEFAULT_TIMEOUT_MS}); on timeout the host tries to stop the process tree. ` +
  'Each call is checked against the active approval policy. Full access permits automatic execution. ' +
  'The workspace is only the starting directory, not a sandbox. The command can read or write other accessible files and use the network as the host user.'

const environmentMode = 'managed-minimal'

const WINDOWS_ENV = new Set([
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PATH', 'OS',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'SYSTEMDRIVE',
])
const invalid = (message) => Object.assign(new Error(message), { code: 'COMMAND_INVALID' })
const changed = (message) => Object.assign(new Error(message), { code: 'COMMAND_WORKSPACE_CHANGED' })
const setup = (message, code = 'COMMAND_OUTPUT_UNAVAILABLE') => Object.assign(new Error(message), { code })

export function validateManagedCommandRequest(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('run_command expects an object with command and optional timeoutMs.')
  const keys = Object.keys(args)
  if (keys.some((key) => key !== 'command' && key !== 'timeoutMs')) throw invalid('Only command and timeoutMs are accepted.')
  if (typeof args.command !== 'string' || !args.command.trim()) throw invalid('command must be a non-empty string.')
  if (args.command.length > MAX_COMMAND_CHARS) throw invalid('command is too long.')
  if (!args.command.isWellFormed() || args.command.includes('\0')) throw invalid('command must be valid Unicode text without NUL characters.')
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS)
    throw invalid('timeoutMs must be an integer between ' + MIN_TIMEOUT_MS + ' and ' + MAX_TIMEOUT_MS + '.')
  return Object.freeze({ command: args.command, timeoutMs })
}

function insideWorkspace(workspace, candidate) {
  const relative = path.relative(workspace, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
}

function checkOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('managed command options are required.')
  const { workspace, identity, assertWorkspace, outputDir, env, platform, spawnImpl } = options
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || path.resolve(workspace) !== workspace)
    throw new TypeError('workspace must be a canonical absolute path.')
  if (!identity || typeof identity.dev !== 'bigint' || typeof identity.ino !== 'bigint')
    throw new TypeError('identity must carry bigint dev and ino from the opened workspace.')
  if (assertWorkspace !== undefined && typeof assertWorkspace !== 'function') throw new TypeError('assertWorkspace must be a function.')
  if (outputDir !== undefined && (typeof outputDir !== 'string' || !path.isAbsolute(outputDir) || insideWorkspace(workspace, path.resolve(outputDir))))
    throw Object.assign(new TypeError('outputDir must be an absolute private path outside the workspace.'), {
      code: 'COMMAND_OUTPUT_LOCATION_INVALID',
    })
  const actualPlatform = platform ?? process.platform
  if (typeof actualPlatform !== 'string') throw new TypeError('platform must be a string.')
  if (spawnImpl !== undefined && typeof spawnImpl !== 'function') throw new TypeError('spawnImpl must be a function.')
  const base = env ?? process.env
  if (!base || typeof base !== 'object') throw new TypeError('env must be an environment object.')
  return { workspace, identity, assertWorkspace, outputDir, base: { ...base }, platform: actualPlatform, spawnImpl: spawnImpl ?? nodeSpawn }
}

function environmentFor(base, platform, privateDir) {
  const out = {}
  if (platform === 'win32') {
    for (const [key, value] of Object.entries(base)) {
      if (typeof value === 'string' && !value.includes('\0') && WINDOWS_ENV.has(key.toUpperCase())) out[key] = value
    }
    if (!Object.keys(out).some((key) => key.toUpperCase() === 'PATH')) out.PATH = 'C:\\Windows\\System32'
    // Without LOCALAPPDATA, Windows PowerShell 5.1 can write its delayed
    // module cache relative to cwd. Set the documented no-cache device
    // before spawning, including runs without a private output directory.
    out.PSModuleAnalysisCachePath = 'NUL'
  } else {
    const pathKey = Object.keys(base).find((key) => key === 'PATH')
    out.PATH = typeof base[pathKey] === 'string' && !base[pathKey].includes('\0') ? base[pathKey] : '/usr/local/bin:/usr/bin:/bin'
    if (typeof base.LANG === 'string' && /^[A-Za-z0-9_.-]+$/.test(base.LANG)) out.LANG = base.LANG
  }
  if (privateDir) {
    if (platform === 'win32') {
      out.TEMP = path.join(privateDir, 'tmp')
      out.TMP = out.TEMP
      out.HOME = path.join(privateDir, 'home')
      out.USERPROFILE = out.HOME
    } else {
      out.TMPDIR = path.join(privateDir, 'tmp')
      out.HOME = path.join(privateDir, 'home')
    }
  }
  return out
}

class BoundedOutput {
  constructor(name, limit, spillPath, runDir) {
    this.name = name
    this.limit = limit
    this.spillPath = spillPath
    this.runDir = runDir
    this.chunks = []
    this.retainedBytes = 0
    this.totalBytes = 0
    this.truncated = false
    this.spillBytes = 0
    this.spillTruncated = false
    this.spillError = false
    this.handle = undefined
    this.writes = Promise.resolve()
  }
  push(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (!bytes.length) return
    this.totalBytes += bytes.length
    this.chunks.push(bytes)
    this.retainedBytes += bytes.length
    while (this.retainedBytes > this.limit) {
      const excess = this.retainedBytes - this.limit
      const first = this.chunks[0]
      if (first.length <= excess) {
        this.chunks.shift()
        this.retainedBytes -= first.length
      } else {
        this.chunks[0] = first.subarray(excess)
        this.retainedBytes -= excess
      }
    }
    if (this.totalBytes > this.limit) this.truncated = true
    if (this.spillPath && !this.spillError) {
      const room = MAX_SPILL_BYTES - this.spillBytes
      if (room <= 0) {
        this.spillTruncated = true
        return
      }
      const part = bytes.length > room ? bytes.subarray(0, room) : bytes
      if (part.length < bytes.length) this.spillTruncated = true
      this.spillBytes += part.length
      const copy = Buffer.from(part)
      this.writes = this.writes
        .then(async () => {
          this.handle ??= await open(this.spillPath, 'wx', 0o600)
          await this.handle.write(copy, 0, copy.length, null)
        })
        .catch(() => {
          this.spillError = true
        })
    }
  }
  async finish() {
    await this.writes
    if (this.handle) {
      await this.handle.close().catch(() => { this.spillError = true })
      this.handle = undefined
    }
    if (this.spillError) {
      // A failed or partial raw spill is never reported as a retrievable output.
      if (this.spillPath) await unlink(this.spillPath).catch(() => {})
      this.spillBytes = 0
    } else if (this.spillPath && !this.spillBytes) {
      await unlink(this.spillPath).catch(() => {})
    }
    let tail = Buffer.concat(this.chunks, this.retainedBytes)
    if (this.truncated && tail.length) {
      // The byte cutoff may land inside a UTF-8 character. Drop only leading
      // continuation bytes so the model-facing tail stays valid UTF-8.
      let start = 0
      while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++
      if (start) tail = tail.subarray(start)
    }
    return {
      text: tail.toString('utf8'),
      truncated: this.truncated,
      totalBytes: this.totalBytes,
      ...(this.spillBytes > 0 && !this.spillError ? { spillPath: this.spillPath } : {}),
      ...(this.spillTruncated ? { spillTruncated: true } : {}),
      ...(this.spillError ? { spillError: true } : {}),
    }
  }
}

const RUN_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// Host-private raw output is unredacted. Bound both age and count before each new run.
async function pruneOutputRuns(outputDir) {
  const root = path.join(outputDir, 'runs')
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  const now = Date.now()
  const owned = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_NAME.test(entry.name)) continue
    try {
      const info = await stat(path.join(root, entry.name), { bigint: false })
      if (!info.isDirectory()) continue
      owned.push({ name: entry.name, mtimeMs: info.mtimeMs })
    } catch {}
  }
  owned.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (let index = 0; index < owned.length; index++) {
    const item = owned[index]
    if (index >= MAX_RETAINED_RUNS - 1 || now - item.mtimeMs > OUTPUT_RETENTION_MS)
      await rm(path.join(root, item.name), { recursive: true, force: false }).catch(() => {})
  }
}

function closedWithin(closed, graceMs) {
  return new Promise(resolve => {
    const deadline = setTimeout(() => resolve(false), graceMs)
    closed.then(() => {
      clearTimeout(deadline)
      resolve(true)
    })
  })
}

async function terminateTree(child, platform, closed, graceMs) {
  const pid = child.pid
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (platform === 'win32') {
    const comspec = process.env.ComSpec || process.env.COMSPEC || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    const executable = /taskkill\.exe$/i.test(comspec) ? comspec : path.join(path.dirname(comspec), 'taskkill.exe')
    let accepted = false
    try {
      accepted = await new Promise((resolve) => {
        let settled = false
        const killer = nodeSpawn(executable, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          try { killer.kill() } catch {}
          resolve(false)
        }, graceMs)
        killer.once('error', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(false)
        })
        killer.once('close', (code) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(code === 0)
        })
      })
    } catch {
      accepted = false
    }
    if (!accepted) {
      try { child.kill('SIGKILL') } catch {}
    }
    const closedInTime = await closedWithin(closed, graceMs)
    return accepted && closedInTime
  }
  const signalGroup = (signal) => {
    try {
      process.kill(-pid, signal)
      return true
    } catch (error) {
      if (error?.code === 'ESRCH') return false
      try { child.kill(signal); return true } catch { return false }
    }
  }
  signalGroup('SIGTERM')
  let closedInTime = await closedWithin(closed, graceMs)
  if (!closedInTime) {
    signalGroup('SIGKILL')
    closedInTime = await closedWithin(closed, graceMs)
  }
  return closedInTime
}

function spawnCode(error) {
  const code = error?.code
  return ['ENOENT', 'EACCES', 'EPERM', 'E2BIG', 'ENOMEM'].includes(code) ? code : 'UNKNOWN'
}

export async function runManagedCommand(args, options) {
  const request = validateManagedCommandRequest(args)
  const config = checkOptions(options)
  const { workspace, identity, assertWorkspace, outputDir, platform, spawnImpl } = config
  const signal = options.signal
  if (signal !== undefined && (typeof signal?.aborted !== 'boolean' || typeof signal?.addEventListener !== 'function'))
    throw new TypeError('signal must be an AbortSignal.')
  let signalClosed = false
  const checkWorkspace = async () => {
    let actual
    try {
      actual = await stat(workspace, { bigint: true })
    } catch {
      throw changed('The workspace is no longer available; reopen it before running commands.')
    }
    if (!actual.isDirectory() || actual.dev !== identity.dev || actual.ino !== identity.ino || (await realpath(workspace).catch(() => '')) !== workspace)
      throw changed('The workspace identity changed; reopen it before running commands.')
    try {
      await assertWorkspace?.()
    } catch {
      throw changed('The workspace changed or is no longer trusted; reopen it before running commands.')
    }
  }
  const cancelledBeforeSpawn = () => Object.freeze({
    status: 'cancelled-before-spawn', environmentMode, errorCode: 'COMMAND_CANCELLED', cancelled: true,
    timedOut: false, exitCode: null, signal: null, durationMs: 0, cwd: workspace,
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 0, stderrBytes: 0,
    cleanupConfirmed: null, timeoutMs: request.timeoutMs, authority: 'host-user', sandbox: false,
  })
  await checkWorkspace()
  if (signal?.aborted) return cancelledBeforeSpawn()

  const runId = randomUUID()
  let runDir
  if (outputDir) {
    try {
      await pruneOutputRuns(outputDir)
      runDir = path.join(outputDir, 'runs', runId)
      await mkdir(path.join(runDir, 'tmp'), { recursive: true, mode: 0o700 })
      await mkdir(path.join(runDir, 'home'), { recursive: true, mode: 0o700 })
    } catch {
      throw setup('Could not prepare the private command output directory.')
    }
  }
  const base = environmentFor(config.base, platform, runDir)
  let executable, shellArgs
  if (platform === 'win32') {
    const systemRoot = Object.entries(base).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1] || 'C:\\Windows'
    executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    shellArgs = [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);',
      request.command,
      // -Command collapses native failures to 1. Check the last pipeline
      // first, since a successful cmdlet leaves an older LASTEXITCODE intact.
      '\nif ($?) { exit 0 }\nif ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\nexit 1',
    ]
  } else {
    executable = '/bin/sh'
    shellArgs = ['-c', request.command]
  }
  await checkWorkspace()
  if (signal?.aborted) {
    if (runDir) await rm(runDir, { recursive: true, force: true }).catch(() => {})
    return cancelledBeforeSpawn()
  }
  const stdout = new BoundedOutput('stdout', MAX_OUTPUT_BYTES, runDir ? path.join(runDir, 'stdout.log') : undefined)
  const stderr = new BoundedOutput('stderr', MAX_OUTPUT_BYTES, runDir ? path.join(runDir, 'stderr.log') : undefined)
  const startedAt = performance.now()
  const receipt = async ({ status, exitCode = null, exitSignal = null, timedOut = false, cancelled = false, cleanupConfirmed = null, errorCode, spawnErrorCode }) => {
    const out = await stdout.finish()
    const err = await stderr.finish()
    const outputFiles = {
      ...(out.spillPath ? { stdout: out.spillPath } : {}),
      ...(err.spillPath ? { stderr: err.spillPath } : {}),
      ...(out.spillTruncated || err.spillTruncated ? { truncated: true } : {}),
    }
    if (runDir && Object.keys(outputFiles).length === 0 && cleanupConfirmed !== false) await rm(runDir, { recursive: true, force: true }).catch(() => {})
    const outputError = out.spillError || err.spillError
    return Object.freeze({
      status, environmentMode, ...(errorCode ? { errorCode } : {}), ...(spawnErrorCode ? { spawnErrorCode } : {}),
      exitCode, signal: exitSignal, timedOut, cancelled, durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      cwd: workspace,
      stdout: out.text, stderr: err.text, stdoutTruncated: out.truncated, stderrTruncated: err.truncated, stdoutBytes: out.totalBytes, stderrBytes: err.totalBytes,
      cleanupConfirmed, timeoutMs: request.timeoutMs, authority: 'host-user', sandbox: false,
      ...(outputError ? { outputError: true } : {}),
      ...(Object.keys(outputFiles).length ? { outputFiles: Object.freeze(outputFiles) } : {}),
    })
  }

  return await new Promise((resolve, reject) => {
    let child
    try {
      child = spawnImpl(executable, shellArgs, { cwd: workspace, env: base, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: platform !== 'win32' })
    } catch (error) {
      receipt({ status: 'spawn-failed', errorCode: 'COMMAND_SPAWN_FAILED', spawnErrorCode: spawnCode(error) }).then(resolve, reject)
      return
    }
    let done = false
    let stopReason = null
    let killPromise = null
    let exit = null
    let timer
    let resolveClosed
    const closed = new Promise((resolveClose) => { resolveClosed = resolveClose })
    const finish = async ({ errorCode, spawnErrorCode, spawnFailed = false } = {}) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      let cleanupConfirmed = null
      let status = spawnFailed ? 'spawn-failed' : 'completed'
      if (stopReason) {
        cleanupConfirmed = await killPromise
        status = cleanupConfirmed ? (stopReason === 'timeout' ? 'timed-out' : 'cancelled') : 'cleanup-unconfirmed'
        if (!cleanupConfirmed) {
          // An escaped descendant may still own inherited pipes. Stop reading
          // them and settle as explicitly unconfirmed instead of hanging forever.
          try { child.stdout?.destroy() } catch {}
          try { child.stderr?.destroy() } catch {}
        }
      } else if (!exit && !spawnFailed) {
        status = 'cleanup-unconfirmed'
        cleanupConfirmed = false
      }
      const failureCode = errorCode ?? (status === 'cleanup-unconfirmed' ? 'COMMAND_CLEANUP_UNCONFIRMED' : stopReason === 'timeout' ? 'COMMAND_TIMEOUT' : stopReason === 'abort' ? 'COMMAND_CANCELLED' : undefined)
      try {
        resolve(await receipt({ status, exitCode: exit?.code ?? null, exitSignal: exit?.signal ?? null, timedOut: stopReason === 'timeout', cancelled: stopReason === 'abort', cleanupConfirmed, errorCode: failureCode, spawnErrorCode }))
      } catch (error) {
        reject(error)
      }
    }
    const onAbort = () => {
      if (done || stopReason) return
      stopReason = 'abort'
      killPromise = terminateTree(child, platform, closed, 5000).then((confirmed) => confirmed, () => false)
      void killPromise.then(() => finish())
    }
    if (child.stdout) child.stdout.on('data', (chunk) => { if (!done) stdout.push(chunk) })
    if (child.stderr) child.stderr.on('data', (chunk) => { if (!done) stderr.push(chunk) })
    child.on('error', (error) => {
      // A failed kill or IPC error is not a failed spawn. Keep the listeners,
      // deadline and cleanup path until close or a bounded termination result.
      if (done || child.pid || exit || stopReason) return
      void finish({ errorCode: 'COMMAND_SPAWN_FAILED', spawnErrorCode: spawnCode(error), spawnFailed: true })
    })
    child.once('exit', (code, exitSignal) => {
      exit = { code: typeof code === 'number' ? code : null, signal: exitSignal ?? null }
    })
    child.once('close', (code, exitSignal) => {
      resolveClosed()
      if (!exit && !done) exit = { code: typeof code === 'number' ? code : null, signal: exitSignal ?? null }
      if (!stopReason) void finish()
      // A requested stop settles only after its bounded kill/confirmation promise.
    })
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    }
    timer = setTimeout(() => {
      if (done || stopReason) return
      stopReason = 'timeout'
      killPromise = terminateTree(child, platform, closed, 5000).then((confirmed) => confirmed, () => false)
      void killPromise.then(() => finish())
    }, request.timeoutMs)
  })
}

export function managedCommandTool(options) {
  checkOptions(options)
  return Object.freeze({
    effect: 'execute',
    confirmEachCall: true,
    requiresLiveAdmission: true,
    definition: Object.freeze({
      name: MANAGED_COMMAND_TOOL_NAME,
      description: RUN_COMMAND_DESCRIPTION,
      inputSchema: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          command: Object.freeze({ type: 'string', description: 'Exact command line for the platform shell; relative paths start in the workspace root.' }),
          timeoutMs: Object.freeze({ type: 'integer', description: 'Optional execution deadline in milliseconds (100 to 600000, default 120000).' }),
        }),
        required: Object.freeze(['command']),
        additionalProperties: false,
      }),
    }),
    async execute(args, context) {
      try {
        const result = await runManagedCommand(args, { ...options, ...(context?.signal ? { signal: context.signal } : {}) })
        const failure = typeof result.errorCode === 'string' ? { errorCode: result.errorCode } : {}
        // Keep the full host receipt for the caller, never send the launch
        // directory or output file paths as part of a spawn diagnostic.
        const visible = result.status === 'spawn-failed'
          ? { status: result.status, phase: 'spawn', environmentMode, ...failure, spawnErrorCode: result.spawnErrorCode,
              exitCode: null, signal: null, timedOut: false, cancelled: false }
          : result
        return Object.freeze({ content: JSON.stringify(visible), ...failure, ...(result.status === 'cleanup-unconfirmed' ? { outcomeUnknown: true } : {}) })
      } catch (error) {
        const code = typeof error?.code === 'string' && /^COMMAND_[A-Z_]+$/.test(error.code) ? error.code : 'COMMAND_FAILED'
        const message = code === 'COMMAND_FAILED' ? 'The command could not be started safely.' : String(error.message).slice(0, 800)
        return Object.freeze({ errorCode: code, content: JSON.stringify({ status: 'refused', environmentMode, errorCode: code, message }) })
      }
    },
  })
}

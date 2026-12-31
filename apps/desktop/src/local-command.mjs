import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'

const windows = process.platform === 'win32'
const streamLimit = 64 * 1024
const terminationGraceMs = 5_000
const systemVariables = [
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SystemRoot',
  'WINDIR',
  'SystemDrive',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'ProgramData',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
]

function shellEnvironment() {
  const env = {}
  for (const name of systemVariables) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

function physicalWorkspace(workspace, directoryId) {
  try {
    if (!path.isAbsolute(workspace) || (windows && !/^[a-z]:[\\/]/i.test(workspace))) return
    const physical = realpathSync.native(workspace)
    if (path.relative(workspace, physical) !== '') return
    const info = lstatSync(physical, { bigint: true })
    if (
      info.isDirectory() &&
      createHash('sha256').update(info.dev + ':' + info.ino).digest('hex') === directoryId
    )
      return physical
  } catch {
    // An inaccessible or replaced directory is no longer the granted workspace.
  }
}

function capture(stream) {
  const prefix = Buffer.alloc(streamLimit)
  let bytes = 0
  stream.on('data', (chunk) => {
    if (bytes < streamLimit) chunk.copy(prefix, bytes)
    bytes += chunk.length
  })
  return () => {
    const truncated = bytes > streamLimit
    // Streaming decode leaves an incomplete final code point out of a cut prefix.
    const text = new TextDecoder().decode(prefix.subarray(0, bytes), { stream: truncated })
    return { text, truncated }
  }
}

function startFailed(error) {
  const code = error?.code
  const spawnErrorCode = ['ENOENT', 'EACCES', 'EPERM', 'E2BIG', 'ENOMEM'].includes(code) ? code : 'UNKNOWN'
  return {
    errorCode: 'COMMAND_START_FAILED',
    content: JSON.stringify({ status: 'not-started', phase: 'spawn', shell: windows ? 'powershell' : 'sh', spawnErrorCode }),
  }
}
const cancelled = () => ({
  errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
  content: 'The local command was cancelled before dispatch.',
})

function terminateLocalTree(child) {
  return new Promise((resolve) => {
    const pid = child.pid
    if (!pid || child.exitCode !== null || child.signalCode !== null) return resolve(false)
    if (!windows) {
      try {
        if (pid > 1) {
          process.kill(-pid, 'SIGKILL')
          return resolve(true)
        }
      } catch {
        // Fall through to the shell handle when the process group is unavailable.
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // The shell may already be gone; descendants remain unconfirmed.
      }
      resolve(false)
      return
    }
    // Windows only exposes the shell handle. taskkill must walk the live tree
    // before the shell exits; wait for its confirmation instead of assuming the
    // command stopped when the shell handle closes.
    const fallback = (error) => {
      if (!error) return resolve(true)
      try {
        child.kill('SIGKILL')
      } catch {
        // The shell may already be gone; descendants remain unconfirmed.
      }
      resolve(false)
    }
    try {
      execFile(
        path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe'),
        ['/F', '/T', '/PID', String(pid)],
        { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 },
        fallback,
      )
    } catch (error) {
      fallback(error)
    }
  })
}

function collect(child, signal, timeoutMs) {
  if (!child.pid) {
    return {
      done: new Promise((resolve) => child.once('error', error => resolve(startFailed(error)))),
      stop: async () => {},
      partial: () => ({ exitCode: null, stdout: '', stderr: '', truncated: false }),
      finished: () => true,
    }
  }
  const stdout = capture(child.stdout)
  const stderr = capture(child.stderr)
  let stopReason
  let stopTimeoutMs
  let closed = false
  let closedCode = null
  let drain
  let settled = false
  let resolveDone
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })
  let notifyClosed
  const closedPromise = new Promise((resolveClosed) => {
    notifyClosed = resolveClosed
  })
  function closeWithinGrace() {
    if (closed) return Promise.resolve(true)
    return new Promise((resolve) => {
      const grace = setTimeout(() => resolve(false), terminationGraceMs)
      grace.unref?.()
      closedPromise.then(() => {
        clearTimeout(grace)
        resolve(true)
      })
    })
  }
  let timeout
  if (timeoutMs !== undefined) timeout = setTimeout(() => stop('timeout', timeoutMs), timeoutMs)
  const abort = () => stop('cancelled')
  const failed = () => stop('failed')

  function result() {
    const out = stdout()
    const err = stderr()
    return {
      exitCode: closed ? closedCode : child.exitCode,
      stdout: out.text,
      stderr: err.text,
      truncated: out.truncated || err.truncated,
    }
  }
  function finalize() {
    if (settled) return false
    settled = true
    clearTimeout(timeout)
    clearTimeout(drain)
    signal.removeEventListener('abort', abort)
    child.stdout.destroy()
    child.stderr.destroy()
    child.unref()
    return true
  }
  function finish(output, errorCode) {
    if (!finalize()) return
    resolveDone({ content: JSON.stringify(output), ...(errorCode && { errorCode }) })
  }
  function finishClosed(code) {
    if (code === null) {
      finish({ ...result(), status: 'failed', cleanup: 'unconfirmed' }, 'TOOL_EXECUTION_FAILED')
      return
    }
    finish(result(), code !== 0 && 'COMMAND_FAILED')
  }
  async function stop(reason, deadline) {
    if (settled || stopReason) return
    stopReason = reason
    if (deadline !== undefined) stopTimeoutMs = deadline
    clearTimeout(timeout)
    clearTimeout(drain)
    // Reference projects (Pi, DSH, ZCode, Codex) return a tool result when a
    // shell reaches its deadline or is stopped, and the model continues. They
    // never ask the operator to confirm a command the host stopped itself.
    const status =
      reason === 'timeout'
        ? 'timed-out'
        : reason === 'stopped'
          ? 'stopped'
          : reason === 'cancelled'
            ? 'cancelled'
            : 'failed'
    const code =
      reason === 'timeout'
        ? 'TOOL_TIMEOUT'
        : reason === 'stopped'
          ? 'COMMAND_STOPPED'
          : reason === 'cancelled'
            ? 'TOOL_CANCELLED'
            : 'TOOL_EXECUTION_FAILED'
    const shellExited = child.exitCode !== null || child.signalCode !== null
    if (shellExited) {
      // The shell had already exited before this stop request. Do not signal or
      // report a kill: let its pipes drain to the natural close within a bounded
      // grace so buffered output and the real exit result settle truthfully.
      if (!closed) await closeWithinGrace()
      if (settled) return
      if (closed) {
        finishClosed(closedCode)
        return
      }
      // The shell exited, but inherited pipes stayed open past the grace. No
      // termination was attempted; only descendant cleanup remains unconfirmed.
      finish(
        {
          ...result(),
          status,
          cleanup: 'unconfirmed',
          ...(stopTimeoutMs !== undefined && { timeoutMs: stopTimeoutMs }),
          note: 'The shell exited, but its output pipes did not close in time. Descendant processes could not be confirmed stopped. Check for remaining processes before retrying.',
        },
        code,
      )
      return
    }
    let terminated = false
    let closedInTime = closed
    const termination = terminateLocalTree(child)
    closedInTime = await closeWithinGrace()
    terminated = await termination
    if (settled) return
    const confirmed = terminated && closedInTime
    finish(
      {
        ...result(),
        status,
        cleanup: confirmed ? 'terminated' : 'unconfirmed',
        ...(stopTimeoutMs !== undefined && { timeoutMs: stopTimeoutMs }),
        ...(!confirmed && {
          note: 'Process tree termination could not be confirmed. Check for remaining processes before retrying.',
        }),
      },
      code,
    )
  }
  function onClose(code) {
    closed = true
    closedCode = code
    clearTimeout(drain)
    notifyClosed()
    if (stopReason) return
    finishClosed(code)
  }
  function onExit() {
    if (stopReason || closed) return
    // A descendant can inherit a pipe and keep it open after the shell exits.
    drain ??= setTimeout(() => {
      if (!settled && !stopReason) stop('failed')
    }, 1000)
  }
  child.on('error', failed)
  child.stdout.on('error', failed)
  child.stderr.on('error', failed)
  child.once('exit', onExit)
  child.once('close', onClose)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  return { done, stop, partial: result, finished: () => settled }
}

function resolvedHandle(value) {
  return {
    done: Promise.resolve(value),
    stop: async () => {},
    partial: () => ({ exitCode: null, stdout: '', stderr: '', truncated: false }),
    finished: () => true,
  }
}

function invalidRequest(request, signal) {
  const { command, timeoutMs = 120_000 } = request ?? {}
  const background = request?.run_in_background === true
  return (
    !(signal instanceof AbortSignal) ||
    typeof command !== 'string' ||
    !Object.hasOwn(request, 'command') ||
    command.length > 16384 ||
    !command.trim() ||
    /[\0\p{Cs}]/u.test(command) ||
    Buffer.byteLength(command) > 16384 ||
    (!background &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)) ||
    (request?.run_in_background !== undefined && typeof request.run_in_background !== 'boolean') ||
    Object.keys(request ?? {}).some((key) => !['command', 'timeoutMs', 'run_in_background'].includes(key))
  )
}

/** The desktop host owns consent and supplies a synchronous, per-call grant check. */
export async function openLocalRunner({ workspace, directoryId }) {
  if (!windows && process.platform !== 'linux' && process.platform !== 'darwin') return
  const executable = windows
    ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    : '/bin/sh'
  if (windows && !/^[a-z]:[\\/]/i.test(executable)) return
  try {
    await access(executable, constants.X_OK)
  } catch {
    return
  }
  const cwd = physicalWorkspace(workspace, directoryId)
  if (!cwd) return

  async function launch(request, signal, validate, timeoutMs, admission) {
    if (signal?.aborted) return { refusal: cancelled() }
    if (invalidRequest(request, signal))
      return { refusal: { errorCode: 'COMMAND_REQUEST_INVALID', content: 'Invalid local command or timeout.' } }
    const { command } = request
    const args = windows
      ? [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);',
          ...(admission ? [admission.windowsPrelude] : []),
          command,
          // -Command collapses native failures to 1. Check the last pipeline
          // first, since a successful cmdlet leaves an older LASTEXITCODE intact.
          '\nif ($?) { exit 0 }\nif ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\nexit 1',
        ]
      : ['-c', '--', command]
    const options = {
      cwd,
      env: shellEnvironment(),
      shell: false,
      windowsHide: true,
      detached: !windows,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
    let granted = false
    try {
      granted = validate() === true
    } catch {
      // A failed check grants nothing. Do not publish the host's exception.
    }
    if (signal.aborted) return { refusal: cancelled() }
    if (!granted)
      return { refusal: { errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED', content: 'Local command access expired.' } }
    if (physicalWorkspace(cwd, directoryId) !== cwd)
      return { refusal: { errorCode: 'WORKSPACE_CHANGED', content: 'The workspace has changed. Reopen it before running.' } }
    if (signal.aborted) return { refusal: cancelled() }
    let child
    try {
      child = spawn(executable, args, options)
    } catch (error) {
      return { refusal: startFailed(error) }
    }
    // Attach pipe and error listeners in the same tick as spawn so an
    // asynchronous spawn failure is never emitted without a listener.
    const handle = collect(child, signal, request.run_in_background === true ? undefined : timeoutMs)
    if (child.pid) admission?.observe(child.pid, handle)
    else if (admission) void handle.done.then(result => {
      if (result.errorCode === 'COMMAND_START_FAILED' && !result.outcomeUnknown) admission.refused()
    })
    return { handle }
  }

  async function run(request, signal, validate) {
    const timeoutMs =
      request?.run_in_background === true ? undefined : (request?.timeoutMs ?? 120_000)
    const launched = await launch(request, signal, validate, timeoutMs)
    if (launched.refusal) return launched.refusal
    return launched.handle.done
  }

  async function start(request, signal, validate, admission) {
    const launched = await launch(request, signal, validate, undefined, admission)
    if (launched.refusal) {
      admission?.refused()
      return resolvedHandle(launched.refusal)
    }
    return launched.handle
  }

  return Object.freeze({ shell: windows ? 'powershell' : 'sh', run, start, supportsJournal: true })
}

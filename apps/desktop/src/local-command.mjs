import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'

const windows = process.platform === 'win32'
const streamLimit = 64 * 1024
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

const startFailed = () => ({ errorCode: 'COMMAND_START_FAILED', content: 'Could not start the local shell.' })
const cancelled = () => ({
  errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
  content: 'The local command was cancelled before dispatch.',
})

function collect(child, signal, timeoutMs) {
  return new Promise((resolve) => {
    // Node can report a failed spawn asynchronously without creating either pipe.
    if (!child.pid) {
      child.once('error', () => resolve(startFailed()))
      return
    }
    const stdout = capture(child.stdout)
    const stderr = capture(child.stderr)
    let stopped, drain
    let settled = false
    const timeout = setTimeout(() => stop('TOOL_TIMEOUT_OUTCOME_UNKNOWN'), timeoutMs)
    const abort = () => stop('TOOL_CANCELLED_OUTCOME_UNKNOWN')
    const failed = () => stop('TOOL_EXECUTION_OUTCOME_UNKNOWN')
    function waitForClose() {
      // A descendant can inherit a pipe and keep it open after the shell exits.
      drain ??= setTimeout(() => {
        stopped ??= 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
        finish(child.exitCode)
      }, 1000)
    }
    function stop(code) {
      if (settled || stopped) return
      stopped = code
      waitForClose()
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        // Only signal our live session group. On Windows we own just the shell handle.
        if (!windows && child.pid > 1) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        // Never chase descendants by PID or assume the whole command was stopped.
      }
    }
    function finish(exitCode) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      clearTimeout(drain)
      signal.removeEventListener('abort', abort)
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      const out = stdout()
      const err = stderr()
      const result = { exitCode, stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated }
      if (stopped || exitCode === null)
        return resolve({
          errorCode: stopped ?? 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
          outcomeUnknown: true,
          content: JSON.stringify({ ...result, status: 'outcome-unknown', cleanup: 'unconfirmed' }),
        })
      resolve({ content: JSON.stringify(result), ...(exitCode !== 0 && { errorCode: 'COMMAND_FAILED' }) })
    }
    child.on('error', failed)
    child.stdout.on('error', failed)
    child.stderr.on('error', failed)
    child.once('exit', waitForClose)
    child.once('close', finish)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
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

  async function run(request, signal, validate) {
    if (signal?.aborted) return cancelled()
    const { command, timeoutMs = 120_000 } = request ?? {}
    if (
      !(signal instanceof AbortSignal) ||
      typeof command !== 'string' ||
      !Object.hasOwn(request, 'command') ||
      command.length > 16384 ||
      !command.trim() ||
      /[\0\p{Cs}]/u.test(command) ||
      Buffer.byteLength(command) > 16384 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 600_000 ||
      Object.keys(request).some((key) => key !== 'command' && key !== 'timeoutMs')
    )
      return { errorCode: 'COMMAND_REQUEST_INVALID', content: 'Invalid local command or timeout.' }
    const args = windows
      ? [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);',
          command,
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
    if (signal.aborted) return cancelled()
    if (!granted) return { errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED', content: 'Local command access expired.' }
    if (physicalWorkspace(cwd, directoryId) !== cwd)
      return { errorCode: 'WORKSPACE_CHANGED', content: 'The workspace has changed. Reopen it before running.' }
    if (signal.aborted) return cancelled()
    let child
    try {
      child = spawn(executable, args, options)
    } catch {
      return startFailed()
    }
    return collect(child, signal, timeoutMs)
  }
  return Object.freeze({ shell: windows ? 'powershell' : 'sh', run })
}

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const defaultGuest = fileURLToPath(new URL('./vitest-guest.py', import.meta.url))

export function vitestError(code, message) {
  return Object.assign(new Error(message), { code, publicMessage: message })
}

export function verificationScope(runId, runtimeLimit) {
  return [
    '--user',
    '--scope',
    '--unit=ih-neo-verify-' + runId + '.scope',
    '--quiet',
    '--property=MemoryMax=768M',
    '--property=MemorySwapMax=0',
    '--property=TasksMax=96',
    '--property=CPUQuota=150%',
    ...(runtimeLimit ? ['--property=RuntimeMaxSec=' + runtimeLimit] : []),
    '--',
    '/usr/bin/python3',
    '-I',
    '-u',
  ]
}

/** @param {import('./vitest-run.mjs').VitestRuntimeInput | import('./vitest-run.mjs').VitestVerificationInput | import('./node-script.mjs').NodeScriptPlan | import('./shell-command.mjs').ShellCommandPlan} input
 * @param {AbortSignal} signal
 * @param {string} [guest] Absolute path of a package-owned supervisor entry point.
 */
export async function bindVitestGuest(input, signal, guest = defaultGuest) {
  if (process.platform !== 'linux' && process.platform !== 'win32')
    throw vitestError('VERIFY_PLATFORM_UNAVAILABLE', 'This recipe requires Linux or WSL2.')

  const absolute = (file) =>
    typeof file === 'string' &&
    file.length <= 4096 &&
    !/[\u0000-\u001f\u007f]/u.test(file) &&
    path.isAbsolute(file) &&
    (process.platform !== 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(file))
  const distribution = input.distribution ?? 'Ubuntu'
  if (process.platform === 'win32' && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(distribution))
    throw vitestError('VERIFY_DISTRIBUTION_INVALID', 'Select an installed WSL2 distribution by name.')
  if (!absolute(input.node))
    throw vitestError(
      'VERIFY_RUNTIME_REQUIRED',
      'Select an absolute Linux Node executable outside the workspace.',
    )
  if (!absolute(input.workspace))
    throw vitestError('VERIFY_WORKSPACE_INVALID', 'Select an absolute project directory.')

  let workspace, runtime, runtimeSha256
  try {
    workspace = await realpath(input.workspace)
    if (!(await stat(workspace)).isDirectory()) throw new Error()
  } catch {
    signal.throwIfAborted()
    throw vitestError('VERIFY_WORKSPACE_INVALID', 'The selected project directory is unavailable.')
  }
  try {
    runtime = await realpath(input.node)
    if (!(await stat(runtime)).isFile()) throw new Error()
  } catch {
    signal.throwIfAborted()
    throw vitestError('VERIFY_RUNTIME_UNAVAILABLE', 'The selected Linux Node executable is unavailable.')
  }
  const relative = path.relative(workspace, runtime)
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
    throw vitestError(
      'VERIFY_RUNTIME_IN_WORKSPACE',
      'The test runtime must come from outside the selected project.',
    )

  async function archivePath(archive) {
    try {
      if (!absolute(archive.file)) throw new Error()
      const file = await realpath(archive.file)
      const info = await stat(file)
      if (!info.isFile() || info.size !== archive.bytes) throw new Error()
      return file
    } catch {
      signal.throwIfAborted()
      throw vitestError(
        'VERIFY_ARCHIVE_UNAVAILABLE',
        'A prepared verification archive is unavailable or its size changed.',
      )
    }
  }
  const archives = await Promise.all([
    ...('source' in input ? [archivePath(input.source)] : []),
    ...('dependencies' in input ? [archivePath(input.dependencies)] : []),
  ])
  try {
    const digest = createHash('sha256')
    for await (const part of createReadStream(runtime, { signal })) digest.update(part)
    runtimeSha256 = digest.digest('hex')
  } catch {
    signal.throwIfAborted()
    throw vitestError('VERIFY_RUNTIME_UNAVAILABLE', 'The selected Linux Node executable could not be read.')
  }
  if (input.expectedRuntimeSha256 !== undefined && input.expectedRuntimeSha256 !== runtimeSha256)
    throw vitestError(
      'VERIFY_RUNTIME_CHANGED',
      'The selected Linux Node executable no longer matches its pinned SHA-256.',
    )

  if (process.platform === 'linux')
    return {
      program: '/usr/bin/systemd-run',
      args: (runId) => [...verificationScope(runId), guest],
      runtime,
      runtimeSha256,
      sourceFile: archives[0],
      dependencyFile: archives[1],
    }

  const program = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'wsl.exe')
  const prefix = ['--distribution', distribution, '--exec']
  const [script, binary, source, dependencies] = await mapVerificationPaths(
    program,
    prefix,
    [guest, runtime, ...archives],
    signal,
  )
  return {
    program,
    args: (runId) => [...prefix, '/usr/bin/systemd-run', ...verificationScope(runId), script],
    runtime: binary,
    runtimeSha256,
    sourceFile: source,
    dependencyFile: dependencies,
  }
}

// Resolve using the selected distribution's mounts. Never relay wsl.exe stderr, the
// host command line or the user's paths. Each mapping must drain before returning.
export async function mapVerificationPaths(program, prefix, files, signal) {
  async function guestPath(file) {
    let stdout
    try {
      const mapping = exec(program, [...prefix, '/usr/bin/wslpath', '-a', file], {
        signal,
        windowsHide: true,
        timeout: 12000,
        maxBuffer: 16384,
      })
      // Abort can reject execFile before wsl.exe closes its pipes.
      const closed = new Promise((resolve) => mapping.child.once('close', resolve))
      stdout = (await mapping.finally(() => closed)).stdout
    } catch (error) {
      signal.throwIfAborted()
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        throw vitestError('VERIFY_WSL_MAPPING_OUTPUT', 'WSL path conversion exceeded its output limit.')
      if (error.killed)
        throw vitestError('VERIFY_WSL_MAPPING_TIMEOUT', 'WSL path conversion timed out after 12 seconds.')
      if (Number.isInteger(error.code))
        throw vitestError(
          'VERIFY_WSL_MAPPING_EXIT',
          'WSL path conversion exited with code ' + error.code + '.',
        )
      throw vitestError('VERIFY_WSL_UNAVAILABLE', 'Could not start WSL for path conversion.')
    }
    const value = stdout.replace(/\r?\n$/, '')
    if (!value.startsWith('/') || /[\u0000-\u001f\u007f]/u.test(value))
      throw vitestError('VERIFY_WSL_MAPPING_OUTPUT', 'WSL did not return one absolute path.')
    return value
  }
  signal.throwIfAborted()
  const mapped = await Promise.allSettled(files.map(guestPath))
  signal.throwIfAborted()
  return mapped.map((result) => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

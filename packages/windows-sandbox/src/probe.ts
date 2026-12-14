import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { lstat } from 'node:fs/promises'
import { machine, platform, release } from 'node:os'
import { win32 } from 'node:path'
import { isProxy } from 'node:util/types'

type Entry = 'present' | 'missing' | 'unknown'
type Feature =
  | 'enabled'
  | 'disabled'
  | 'absent'
  | 'unknown'
  | 'not-reported'
  | 'query-unavailable'
  | 'query-denied'
  | 'query-failed'
  | 'query-timeout'

export type WindowsSandboxDiagnostics =
  | { readonly platform: 'other'; readonly status: 'unavailable' }
  | {
      readonly platform: 'win32'
      readonly status: 'unavailable' | 'unknown' | 'prerequisites-present'
      readonly architecture: 'supported' | 'unsupported'
      readonly cliBuild: 'supported' | 'unsupported' | 'unknown'
      readonly feature: Feature
      readonly client: Entry
      readonly cli: Entry
    }

// No profile, request text, workspace, or session enumeration. Only the optional feature state.
const featureQuery = [
  '$ErrorActionPreference = "Stop"',
  '$feature = CimCmdlets\\Get-CimInstance -ClassName Win32_OptionalFeature -Filter "Name=\'Containers-DisposableClientVM\'" -Property InstallState -OperationTimeoutSec 8',
  'if ($null -eq $feature) { [Console]::Write("0") } else { [Console]::Write([string]$feature.InstallState) }',
].join('; ')

const states = new Map<string, Feature>([
  ['0', 'not-reported'],
  ['1', 'enabled'],
  ['2', 'disabled'],
  ['3', 'absent'],
  ['4', 'unknown'],
])

function queryFeature(root: string, signal?: AbortSignal): Promise<Feature> {
  const system = win32.join(root, 'System32')
  const shell = win32.join(system, 'WindowsPowerShell', 'v1.0')
  return new Promise<Feature>((resolve) => {
    const query = spawn(
      win32.join(shell, 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', featureQuery],
      {
        cwd: system,
        env: {
          SystemRoot: root,
          SystemDrive: root.slice(0, 2),
          WINDIR: root,
          PATH: system,
          PSModulePath: win32.join(shell, 'Modules'),
        },
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    let failure: Feature | undefined
    let value: Feature | undefined
    const deadline = setTimeout(() => {
      failure = 'query-timeout'
      query.kill()
    }, 12_000)
    const abort =
      signal &&
      addAbortListener(signal, () => {
        clearTimeout(deadline)
        if (!query.killed) query.kill()
      })
    query.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') failure = 'query-unavailable'
      else if (error.code === 'EACCES' || error.code === 'EPERM') failure = 'query-denied'
      else failure ??= 'query-failed'
    })
    // A launch failure can leave the stdout pipe unset.
    query.stdout?.on('error', () => {
      failure = 'query-failed'
    })
    query.stdout?.on('data', (bytes: Buffer) => {
      if (value || bytes.length !== 1) failure ??= 'query-failed'
      else value = states.get(bytes.toString('utf8')) ?? 'query-failed'
    })
    // Wait for both the query and its pipe even on timeout or cancellation.
    query.once('close', (code) => {
      clearTimeout(deadline)
      abort?.[Symbol.dispose]()
      resolve(failure ?? (code === 0 && value ? value : 'query-failed'))
    })
  }).catch(() => 'query-failed' as const)
}

async function entry(path: string): Promise<Entry> {
  try {
    const stat = await lstat(path)
    return stat.isFile() ? 'present' : 'unknown'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown'
  }
}

function localRoot(path: string | undefined): path is string {
  return (
    !!path &&
    /^[A-Za-z]:\\[^\\]/.test(path) &&
    win32.normalize(path) === path &&
    !/[\p{Cc}\p{Cs}<>:"/|?*%;]/u.test(path.slice(3)) &&
    !/[. ](?:\\|$)/.test(path)
  )
}

async function cliEntry(system: string | undefined): Promise<Entry> {
  const direct = system ? await entry(win32.join(system, 'wsb.exe')) : 'unknown'
  if (direct === 'present') return direct
  // A Store execution alias is a hint only. Never execute it or search a workspace/PATH.
  const local = process.env.LOCALAPPDATA
  if (!localRoot(local)) return 'unknown'
  const alias = await entry(win32.join(local, 'Microsoft', 'WindowsApps', 'wsb.exe'))
  return alias === 'missing' ? direct : alias
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Windows Sandbox probe cancelled', 'AbortError')
}

/** Refresh local prerequisites for managing Microsoft Windows Sandbox by ID. Never launches a VM. */
export async function probeWindowsSandbox(signal?: AbortSignal): Promise<WindowsSandboxDiagnostics> {
  if (signal !== undefined && (isProxy(signal) || !(signal instanceof AbortSignal)))
    throw new TypeError('Invalid Windows Sandbox cancellation signal')
  checkCancellation(signal)
  if (platform() !== 'win32') return Object.freeze({ platform: 'other', status: 'unavailable' })
  const architecture = ['x86_64', 'arm64', 'aarch64'].includes(machine()) ? 'supported' : 'unsupported'
  const build = Number(/^10\.0\.(\d+)(?:\.|$)/.exec(release())?.[1])
  const cliBuild = !Number.isSafeInteger(build) ? 'unknown' : build >= 26100 ? 'supported' : 'unsupported'
  const root = process.env.SystemRoot
  const system = localRoot(root) ? win32.join(root, 'System32') : undefined
  const [feature, client, cli] = await Promise.all([
    localRoot(root) ? queryFeature(root, signal) : 'query-unavailable',
    system ? entry(win32.join(system, 'WindowsSandbox.exe')) : 'unknown',
    cliEntry(system),
  ] as const)
  checkCancellation(signal)
  const unavailable =
    architecture === 'unsupported' ||
    cliBuild === 'unsupported' ||
    feature === 'disabled' ||
    feature === 'absent' ||
    client === 'missing' ||
    cli === 'missing'
  const present =
    cliBuild === 'supported' && feature === 'enabled' && client === 'present' && cli === 'present'
  const status = unavailable ? 'unavailable' : present ? 'prerequisites-present' : 'unknown'
  return Object.freeze({ platform: 'win32', status, architecture, cliBuild, feature, client, cli })
}

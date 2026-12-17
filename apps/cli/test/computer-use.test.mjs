import { spawn } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const runtimeEnv = [
  'IH_NEO_RUNTIME',
  'IH_AUDIT_GATEWAY',
  'IH_NEO_BASE_URL',
  'IH_NEO_MODEL',
  'IH_NEO_API_KEY',
  'IH_NEO_PROTOCOL',
  'IH_CONFIG_DIR',
  'IH_NEO_HOME',
  'IH_NEO_TEST_CACHE_DIR',
  'IH_NEO_IMAGE_INPUT',
  'IH_NEO_PROMPT_CACHE',
]

function runCli(args, cwd) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    for (const name of runtimeEnv) delete env[name]
    const child = spawn(process.execPath, ['--no-experimental-sqlite', entry, ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    const guard = setTimeout(() => child.kill(), 30000)
    child.once('error', (error) => {
      clearTimeout(guard)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(guard)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

it('reports the computer-use foundation as status JSON without a gateway, workspace state or native provider', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'ih-neo-computer-use-cli-'))
  try {
    const result = await runCli(['computer-use', 'status', '--json'], cwd)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual({
      package: '@ih-neo/computer-use',
      foundation: 'policy-core',
      experimental: true,
      statusProbeOnly: true,
      productionModes: {
        read: { cli: 'ih-neo ask --computer-use read', desktopExtension: 'computer-use', requiresTtyForCli: true },
        control: {
          cli: 'ih-neo ask --computer-use control',
          desktopExtension: 'computer-use-control',
          requiresTtyForCli: true,
        },
      },
      hostAvailable: true,
      providerAvailable: false,
      presenterAvailable: false,
      toolPackageOffered: false,
      nativeProvider: false,
      registeredProvider: null,
      toolsEnabled: false,
      replEnabled: false,
      uiEnabled: false,
      automationAvailable: false,
      inputGap: { quietForMs: 500, maxWaitMs: 2000, events: 'keyboard' },
    })
    expect(await readdir(cwd)).toEqual([])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it('shows honest human status and registers help for computer-use', async () => {
  const status = await runCli(['computer-use', 'status'], process.cwd())
  expect(status.code, status.stderr).toBe(0)
  expect(status.stdout).toContain('status probe only (this command starts no provider or tools)')
  expect(status.stdout).toContain('host boundary: available · provider: none · presenter: none · tool package offered: no')
  expect(status.stdout).toContain('native provider: none')
  expect(status.stdout).toContain('opt-in CLI: ih-neo ask --computer-use read|control (TTY)')
  expect(status.stdout).toContain('separate controlled operations require per-call approval')
  const help = await runCli(['--help'], process.cwd())
  expect(help.code, help.stderr).toBe(0)
  expect(help.stdout).toContain('ih-neo computer-use status [--json]')
  expect(help.stdout).not.toContain('IH_NEO_RUNTIME')
}, 20000)

it('rejects an unknown computer-use action or option with the command help', async () => {
  for (const args of [
    ['computer-use'],
    ['computer-use', 'enable'],
    ['computer-use', 'status', '--native'],
  ]) {
    const result = await runCli(args, process.cwd())
    expect(result.code, args.join(' ')).not.toBe(0)
    expect(result.stderr).toContain('ih-neo computer-use status [--json]')
  }
}, 20000)

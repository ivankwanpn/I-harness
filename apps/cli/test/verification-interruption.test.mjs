import { expect, it } from 'vitest'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY,
  runtime = process.env.IH_NEO_QUALIFY_NODE
const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
async function scopeOf(runId) {
  if (!/^[0-9a-f]{64}$/.test(runId)) throw Error('Unexpected unit identity')
  const win = process.platform === 'win32'
  const program = win ? path.join(process.env.SystemRoot, 'System32', 'wsl.exe') : '/usr/bin/systemctl'
  const prefix = win ? ['-d', process.env.IH_NEO_WSL_DISTRO || 'Ubuntu', '--exec', '/usr/bin/systemctl'] : []
  const unit = 'ih-neo-verify-' + runId + '.scope'
  const { stdout } = await exec(
    program,
    [...prefix, '--user', 'show', '--property=ControlGroup', '--value', unit],
    { encoding: 'utf8', timeout: 10000, windowsHide: true },
  )
  const group = stdout.trim()
  if (!group.startsWith('/user.slice/') || !group.endsWith('/' + unit))
    throw Error('Cannot identify the original verification scope')
  return group
}
async function populated(group) {
  const win = process.platform === 'win32'
  const program = win ? path.join(process.env.SystemRoot, 'System32', 'wsl.exe') : '/usr/bin/python3'
  const prefix = win ? ['-d', process.env.IH_NEO_WSL_DISTRO || 'Ubuntu', '--exec', '/usr/bin/python3'] : []
  const script =
    "import sys;from pathlib import Path;p=Path('/sys/fs/cgroup'+sys.argv[1]+'/cgroup.events')\ntry:s=p.read_text()\nexcept FileNotFoundError:s='populated 0'\nprint(dict(l.split() for l in s.splitlines())['populated'])"
  const { stdout } = await exec(program, [...prefix, '-I', '-c', script, group], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  })
  if (!['0', '1'].includes(stdout.trim())) throw Error('Unknown scope population')
  return stdout.trim() === '1'
}
it.skipIf(!gateway || !runtime)(
  'an abrupt CLI loss while a test is running retires the actual guest scope and preserves an unconfirmed claim',
  async () => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-worker-loss-')),
      workspace = path.join(root, 'workspace')
    await mkdir(workspace)
    await mkdir(path.join(workspace, 'test'))
    await writeFile(
      path.join(workspace, 'test', 'waiting.test.mjs'),
      "import test from 'node:test';test('wait',async()=>{console.log('now running');await new Promise(r=>setTimeout(r,55000))})",
    )
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Verify',
          '-c',
          'user.email=qa@localhost',
          '-c',
          'commit.gpgSign=false',
          ...args,
        ],
        { cwd: workspace, encoding: 'utf8', windowsHide: true },
      ).trim()
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'fixture')
    const revision = git('rev-parse', 'HEAD')
    const peer = await startLocalModels({
      handleTool: () => ({ tool: 'verify_tests', id: 'run', args: { revision } }),
    })
    const env = {
      ...process.env,
      IH_NEO_HOME: path.join(root, 'state'),
      IH_NEO_RUNTIME: gateway,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_MODEL: 'only-fixture',
      IH_NEO_API_KEY: 'synthetic',
    }
    const common = ['--workspace', workspace, '--session', 'lost']
    const ask = [
      '--no-experimental-sqlite',
      cli,
      'ask',
      ...common,
      '--stream-json',
      '--propose',
      '--verify-node',
      runtime,
      '--input-id',
      'spent',
      'Test the commit.',
    ]
    const child = spawn(process.execPath, ask, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stderr.resume()
    const ended = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    const fired = Promise.withResolvers(),
      lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      try {
        const e = JSON.parse(line)
        if (e.type === 'verification/activity' && e.stage === 'output') fired.resolve(e.runId)
      } catch (e) {
        fired.reject(e)
      }
    })
    let guard
    try {
      const id = await Promise.race([
        fired.promise,
        ended.then(() => {
          throw Error('CLI exited before the real guest wrote output')
        }),
        new Promise((_, reject) => {
          guard = setTimeout(() => reject(Error('No guest output')), 35000)
        }),
      ])
      const group = await scopeOf(id)
      expect(await populated(group)).toBe(true)
      child.kill()
      await ended
      const deadline = Date.now() + 14000
      while (await populated(group)) {
        if (Date.now() >= deadline) throw Error('Original verification scope survived owner loss')
        await wait(80)
      }
      const history = await exec(
        process.execPath,
        ['--no-experimental-sqlite', cli, 'history', ...common, '--events', '--json'],
        { env, windowsHide: true },
      )
      expect(JSON.parse(history.stdout).events.at(-1).fact.type).toBe('tool/request')
      await expect(exec(process.execPath, ask, { env, windowsHide: true })).rejects.toMatchObject({
        stderr: expect.stringContaining('TURN_OUTCOME_UNKNOWN'),
      })
      expect(peer.calls).toEqual(['chat'])
    } finally {
      clearTimeout(guard)
      if (child.exitCode === null && !child.killed) child.kill()
      await ended
      lines.close()
      await peer.close()
    }
  },
  65000,
)

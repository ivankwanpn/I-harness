import { mkdir, mkdtemp } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { it, expect } from 'vitest'
import { startLocalModels } from '../../audit/local-model-server.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
const entry = fileURLToPath(new URL('../../apps/cli/src/cli.mjs', import.meta.url))
function launch(args, env) {
  const child = spawn(process.execPath, ['--no-experimental-sqlite', entry, ...args], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = '',
    err = ''
  child.stdout.setEncoding('utf8').on('data', (s) => (out += s))
  child.stderr.setEncoding('utf8').on('data', (s) => (err += s))
  return { child, done: once(child, 'close').then(([exit]) => ({ exit, out, err })) }
}
it.skipIf(!runtime)(
  'reconciles an abrupt owner exit from a physical dispatch marker, without resending or inventing usage',
  async () => {
    const base = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-work-crash-'))
    const workspace = path.join(base, 'project')
    await mkdir(workspace)
    const arrived = Promise.withResolvers()
    const peer = await startLocalModels({
      handleTool() {
        arrived.resolve()
        return { text: 'An incomplete response' }
      },
    })
    const gate = peer.holdNextEnd(30000)
    const env = {
      ...process.env,
      IH_NEO_HOME: path.join(base, 'home'),
      IH_NEO_RUNTIME: runtime,
      IH_NEO_MODEL: 'parent',
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_API_KEY: 'synthetic',
    }
    const common = ['--workspace', workspace, '--session', 'review', '--json']
    const request = [
      'model-work',
      ...common,
      '--operation-id',
      'separate-review',
      '--model',
      'reviewer',
      '--review',
      'Check the brief alone.',
    ]
    const first = launch(request, env)
    try {
      await Promise.race([
        arrived.promise,
        first.done.then((r) => {
          throw Error(r.err || r.out)
        }),
      ])
      first.child.kill()
      await first.done
      gate.release()
      const cold = { ...env, IH_NEO_BASE_URL: '', IH_NEO_MODEL: '' }
      const found = await launch(['model-work', ...common, '--lookup', 'separate-review'], cold).done
      expect(found.exit, found.err).toBe(0)
      expect(JSON.parse(found.out)).toMatchObject({
        status: 'unconfirmed',
        modelDispatch: true,
        owned: false,
      })
      const replay = await launch(request, cold).done
      expect(replay.exit).toBe(2)
      expect(JSON.parse(replay.out).id).toBe(JSON.parse(found.out).id)
      const usage = await launch(['usage', ...common], cold).done
      expect(JSON.parse(usage.out)).toMatchObject({
        modelWork: { receipts: 0, unconfirmed: 1 },
        usage: { attempts: 0, totalTokens: null },
      })
      expect(peer.calls).toEqual(['chat'])
    } finally {
      gate.release()
      if (first.child.exitCode === null && !first.child.killed) first.child.kill()
      await first.done
      await peer.close()
    }
  },
  25000,
)

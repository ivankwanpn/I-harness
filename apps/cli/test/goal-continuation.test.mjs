import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY,
  entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
function cli(args, env) {
  const child = spawn(process.execPath, ['--no-experimental-sqlite', entry, 'goal', ...args], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '',
    stderr = ''
  child.stdout.setEncoding('utf8').on('data', (v) => (stdout += v))
  child.stderr.setEncoding('utf8').on('data', (v) => (stderr += v))
  return {
    child,
    done: once(child, 'close').then(([code]) => ({ code, stdout, stderr, json: () => JSON.parse(stdout) })),
  }
}
async function fixture(handler) {
  const home = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-cli-goal-')),
    workspace = path.join(home, 'book')
  await fs.mkdir(workspace)
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 75, completion_tokens: 9 }),
    handleTool: handler,
  })
  const env = {
    ...process.env,
    IH_NEO_HOME: path.join(home, 'state'),
    IH_NEO_RUNTIME: runtime,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_BASE_URL: peer.baseUrl,
    IH_NEO_MODEL: 'ledger',
    IH_NEO_API_KEY: 'synthetic',
  }
  const call = (action, extra = [], override = {}) =>
    cli([action, '--workspace', workspace, '--session', 'ledger', '--json', ...extra], {
      ...env,
      ...override,
    })
  const result = await call('create', [
    '--operation-id',
    'initial',
    '--objective',
    'Give the operator a short summary of the release.',
  ]).done
  expect(result.code, result.stderr).toBe(0)
  return { peer, call, home: env.IH_NEO_HOME }
}
it.skipIf(!runtime)(
  'verifies a plain final answer once and opens its original operation from a new CLI process with no model configured',
  async () => {
    const f = await fixture(({ body }) =>
      body.messages.some((m) => m.content?.includes?.('independently check progress'))
        ? {
            text: JSON.stringify({
              status: 'complete',
              reason: 'The requested summary is in the delivered answer.',
              evidence: ['answer'],
            }),
          }
        : { text: 'Release note: five features are ready for operator review.' },
    )
    const args = ['--operation-id', 'release-start', '--model', 'ledger']
    try {
      expect(f.peer.calls).toEqual([])
      const first = await f.call('run', args).done
      expect(first.code, first.stderr).toBe(0)
      expect(first.json().phase).toBe('complete')
      const replay = await f.call('run', args, { IH_NEO_BASE_URL: '', IH_NEO_MODEL: '' }).done
      expect(replay.code, replay.stderr).toBe(0)
      expect((await f.call('status', ['--lookup', 'release-start']).done).json().run.runId).toBe(
        'release-start',
      )
      expect(f.peer.calls).toHaveLength(2)
    } finally {
      await f.peer.close()
    }
  },
  16000,
)
it.skipIf(!runtime)(
  'fences a competing owner and an abrupt process death after model dispatch; cold reads and explicit resume never re-send an unconfirmed step',
  async () => {
    const onWire = Promise.withResolvers(),
      f = await fixture(() => {
        onWire.resolve()
        return { text: 'Still executing' }
      })
    const hold = f.peer.holdNextEnd(30000)
    const live = f.call('run', ['--operation-id', 'crash-start', '--model', 'ledger'])
    try {
      await onWire.promise
      const passive = await f.call('status').done
      expect(passive.json().run).toMatchObject({
        owned: false,
        requiresResume: true,
        round: 1,
        usage: { missing: 1 },
      })
      const foreign = await f.call('resume', ['--operation-id', 'other', '--model', 'ledger']).done
      expect(foreign.code).not.toBe(0)
      expect(foreign.stderr).toContain('GOAL_RUN_OWNED_ELSEWHERE')
      expect(f.peer.calls).toHaveLength(1)
      live.child.kill('SIGKILL')
      await live.done
      hold.release()
      const gen = (await fs.readdir(path.join(f.home, 'sessions'), { recursive: true })).find((p) =>
        p.endsWith('session.v15.jsonl'),
      )
      const file = path.join(f.home, 'sessions', gen),
        digest = async () =>
          createHash('sha256')
            .update(await fs.readFile(file))
            .digest('hex'),
        before = await digest()
      const r = await f.call('status', [], { IH_NEO_BASE_URL: '', IH_NEO_MODEL: '' }).done
      expect(r.code).toBe(0)
      expect(r.json().run.usage.missing).toBe(1)
      const resume = await f.call('resume', ['--operation-id', 'recover', '--model', 'ledger']).done
      expect(resume.code).not.toBe(0)
      expect(resume.stderr).toContain('GOAL_ORIGINAL_TURN_UNCONFIRMED')
      expect(await digest()).toBe(before)
      expect(f.peer.calls).toHaveLength(1)
    } finally {
      hold.release()
      if (live.child.exitCode === null && live.child.signalCode === null) live.child.kill('SIGKILL')
      await live.done
      await f.peer.close()
    }
  },
  25000,
)
it.skipIf(!runtime)(
  'observes a pause from another CLI while a model is still streaming and leaves other conversations alone',
  async () => {
    const seen = Promise.withResolvers(),
      f = await fixture(() => {
        seen.resolve()
        return { text: 'Partial note' }
      }),
      hold = f.peer.holdNextEnd(25000),
      live = f.call('run', ['--operation-id', 'armed', '--model', 'ledger'])
    try {
      await seen.promise
      const paused = await f.call('pause', ['--operation-id', 'pause-from-other-process']).done
      expect(paused.code, paused.stderr).toBe(0)
      const stopped = await live.done
      expect(stopped.code, stopped.stderr).toBe(2)
      expect(stopped.json()).toMatchObject({ phase: 'paused', owned: false })
      expect(hold.expired()).toBe(false)
      expect(f.peer.calls).toHaveLength(1)
    } finally {
      hold.release()
      if (live.child.exitCode === null && live.child.signalCode === null) live.child.kill()
      await live.done
      await f.peer.close()
    }
  },
  25000,
)

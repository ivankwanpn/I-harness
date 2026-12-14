import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposable, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { desktopForkClient } from '../src/fork-client.mjs'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const codec = { encode: (text) => Buffer.from(text), decode: (bytes) => bytes.toString('utf8') }

async function fixture({ switchAt, failFirstClose = false } = {}) {
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-fork-selection-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  const workspace = path.join(scratch.path, 'repo')
  const desktopHome = path.join(scratch.path, 'desktop')
  const config = { workspace, desktopHome, home: path.join(scratch.path, 'state'), runtime }
  vi.stubEnv('IH_CONFIG_DIR', path.join(scratch.path, 'settings'))
  execFileSync('git', ['init', '-q', '--template=', workspace], {
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  const ws = await localWorkspace(workspace, config)
  onTestFinished(() => ws.close())
  const model = {
    async generate(_request, emit) {
      emit('Fixture answer.')
      return { type: 'end' }
    },
  }
  for (const id of ['source', 'other']) {
    const loc = ws.location(id)
    await withResource(await loc.writer(false), async (writer) =>
      withResource(await loc.execute(writer, model), async (run) => {
        await run.submit('first', 'Question in ' + id)
        expect((await run.session.settled('first')).status).toBe('completed')
      }),
    )
  }

  const action = { sessionId: 'source', intentId: randomUUID() }
  const target = 'fork-' + action.intentId
  const selectOther = () => first.request('open', { sessionId: 'other' })
  const storage = await ws.load('session-commit-log')
  const instrumented = {
    ...storage,
    async createCommitLog(options, input) {
      const log = await storage.createCommitLog(options, input)
      if (options.sessionId !== target) return log
      if (failFirstClose) {
        // Leave the real writer open and exclusively owned on the first close attempt.
        const close = vi.fn(() => log.close()).mockRejectedValueOnce(new Error('Fixture close failed'))
        return Object.create(log, { close: { value: close } })
      }
      // The native writer exists, but fork/open has not received it yet.
      if (switchAt === 'acquisition') {
        try {
          await selectOther()
        } catch (error) {
          await log.close()
          throw error
        }
      }
      return log
    },
  }
  const injected = { load: (name) => (name === 'session-commit-log' ? instrumented : ws.load(name)) }
  const firstConfig = switchAt === 'acquisition' || failFirstClose ? { ...config, runtime: injected } : config
  const first = await createDesktopHost(firstConfig, () => {})
  onTestFinished(() => first.close())
  const second = await createDesktopHost(config, () => {})
  onTestFinished(() => second.close())

  async function sourceView(host) {
    const { sessionScope } = await host.request('bootstrap')
    const { selectionVersion } = await host.request('open', { sessionId: action.sessionId })
    function start(rpc, ticketCodec = codec) {
      const branch = desktopForkClient({ home: desktopHome, scope: sessionScope, codec: ticketCodec, rpc })
      return branch({ ...action, sourceSelection: selectionVersion })
    }
    return { selectionVersion, start }
  }
  const source = await sourceView(first)
  const peer = await sourceView(second)
  const branch = () =>
    source.start(async (kind, params) => {
      const result = await first.request(kind, params)
      // A late reply reaches a renderer that has already moved on and will never select the fork.
      if (kind === 'fork/open' && switchAt === 'delivery') await selectOther()
      return result
    })
  const recover = () =>
    peer.start((kind, params) => {
      expect(kind).toBe('fork/open')
      expect(params.recover).toBe(true)
      return second.request(kind, params)
    })
  return { first, second, source, peer, branch, recover, selectOther, target }
}

it.skipIf(!runtime)(
  'keeps the selected fork exclusive until the user leaves it',
  async () => {
    const { first, branch, recover, selectOther, target } = await fixture()
    await expect(branch()).resolves.toMatchObject({ status: 'ready', sessionId: target })
    await expect(recover()).rejects.toMatchObject({ code: 'FACT_OWNER_UNSUPPORTED' })
    await first.request('open', { sessionId: target })
    await expect(recover()).rejects.toMatchObject({ code: 'FACT_OWNER_UNSUPPORTED' })
    await selectOther()
    await expect(recover()).resolves.toMatchObject({ status: 'ready', sessionId: target })
  },
  20000,
)

it.skipIf(!runtime)(
  'retries a failed fork writer close on the next switch',
  async () => {
    const { first, branch, recover, selectOther, target } = await fixture({ failFirstClose: true })
    await expect(branch()).resolves.toMatchObject({ status: 'ready', sessionId: target })
    await first.request('open', { sessionId: target })
    await expect(selectOther()).rejects.toThrow('Fixture close failed')
    await expect(recover()).rejects.toMatchObject({ code: 'FACT_OWNER_UNSUPPORTED' })
    await expect(selectOther()).resolves.toMatchObject({ sessionId: 'other' })
    await expect(recover()).resolves.toMatchObject({ status: 'ready', sessionId: target, inheritedTurns: 1 })
  },
  20000,
)

it.skipIf(!runtime)(
  'rejects a fork when the source is left and reopened while saving its ticket',
  async () => {
    const { first, second, source, peer, selectOther, target } = await fixture()
    const calls = []
    let reopened
    const ticketCodec = {
      ...codec,
      encode(text) {
        // Encoding starts inside saveForkTicket, after the source anchor was selected.
        reopened = selectOther().then((other) => {
          expect(other.sessionId).toBe('other')
          return first.request('open', { sessionId: 'source' })
        })
        return codec.encode(text)
      },
    }
    const rpc = async (kind, params) => {
      calls.push([kind, params.sourceSelection])
      if (kind === 'fork/open') {
        await reopened
        // Check that the source really is selected again before dispatching the stale operation.
        await expect(first.request('fork/choices', { sessionId: 'source' })).resolves.toMatchObject({
          rows: [{ text: 'Question in source' }],
        })
      }
      return first.request(kind, params)
    }
    await expect(source.start(rpc, ticketCodec)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
    expect(source.selectionVersion).toBeDefined()
    expect((await reopened).selectionVersion).not.toBe(source.selectionVersion)
    expect(calls).toEqual([
      ['fork/point', source.selectionVersion],
      ['fork/open', source.selectionVersion],
    ])
    // The saved ticket may still need its first publication. No second fork/point is needed.
    const retry = peer.start((kind, params) => {
      expect(kind).toBe('fork/open')
      expect(params.sourceSelection).toBe(peer.selectionVersion)
      return second.request(kind, params)
    })
    await expect(retry).resolves.toMatchObject({ status: 'ready', sessionId: target, inheritedTurns: 1 })
  },
  20000,
)

it.skipIf(!runtime).each(['acquisition', 'delivery'])(
  'releases an unselected fork when the user switches sessions during %s',
  async (phase) => {
    const { first, second, branch, recover, target } = await fixture({ switchAt: phase })
    // A stale request may be rejected. The published fork remains recoverable in either case.
    await branch().then(
      (result) => expect(result).toMatchObject({ status: 'ready', sessionId: target }),
      (error) => {
        if (phase !== 'acquisition' || error.code !== 'VIEW_REPLACED') throw error
      },
    )
    await expect(first.request('fork/choices', { sessionId: 'other' })).resolves.toMatchObject({
      rows: [{ text: 'Question in other' }],
    })
    await expect(recover()).resolves.toMatchObject({ status: 'ready', sessionId: target, inheritedTurns: 1 })
    await expect(second.request('open', { sessionId: target })).resolves.toMatchObject({
      branch: { sourceSessionId: 'source', inheritedTurns: 1 },
      pending: [],
    })
  },
  20000,
)

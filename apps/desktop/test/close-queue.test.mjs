import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const sessionId = 'main'
const a = { profile: 'north', model: 'pine', reasoningEffort: 'low' }
const b = { profile: 'south', model: 'oak', reasoningEffort: 'high' }
const firstPacket = { protocol: 'chat', model: 'pine', effort: 'low', text: 'Hold A' }

async function fixture() {
  const root = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-close-queue-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await root.remove()
  })
  const workspace = path.join(root.path, 'project')
  const home = path.join(root.path, 'state')
  const settings = path.join(root.path, 'config')
  await mkdir(workspace)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')

  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const packets = []
  const peer = await startLocalModels({
    async handleTool({ protocol, body }) {
      const user = (body.messages ?? body.input).findLast((m) => m.role === 'user')
      const text = typeof user?.content === 'string' ? user.content : user?.content?.[0]?.text
      const effort = protocol === 'chat' ? body.reasoning_effort : body.reasoning?.effort
      packets.push({ protocol, model: body.model, effort, text })
      if (packets.length === 1) {
        entered.resolve()
        await release.promise
      }
      return { text: 'Answered ' + text }
    },
  })
  onTestFinished(() => peer.close())
  const provider = (id, protocol) => ({
    baseURL: peer.baseUrl,
    protocol,
    apiKeyEnv: 'NEO_CLOSE_QUEUE_TEST',
    models: [{ id }],
  })
  const llm = {
    providers: {
      north: provider(a.model, 'openai-completions'),
      south: provider(b.model, 'openai-responses'),
    },
    defaultModel: { provider: a.profile, model: a.model },
  }
  await writeFile(path.join(settings, 'settings.json'), JSON.stringify({ llm }))
  const refs = { NEO_CLOSE_QUEUE_TEST: 'fixture' }
  await writeFile(path.join(settings, 'credentials.json'), JSON.stringify({ refs }))
  async function start(notify) {
    const host = await createDesktopHost({ workspace, home, runtime }, notify)
    onTestFinished(() => host.close())
    return host
  }
  return { start, entered: entered.promise, release: release.resolve, packets }
}

async function closeWithQueuedInput(f, phase) {
  const committed = []
  let closing, atClose
  const host = await f.start((notice) => {
    if (notice.type === 'committed') committed.push(notice.record.fact.type)
    // Close synchronously after the model observes cancellation, before the terminal commit.
    if (
      phase === 'stopping' &&
      notice.type === 'model/presentation' &&
      notice.reading.inputId === 'a' &&
      notice.reading.status === 'stopped'
    ) {
      atClose = committed.slice()
      closing = host.close()
    }
  })
  onTestFinished(() => f.release())
  await host.request('submit', { sessionId, inputId: 'a', text: 'Hold A', selection: a })
  await f.entered
  const { admitted } = await host.request('submit', { sessionId, inputId: 'b', text: 'Run B', selection: b })
  const queued = { inputId: 'b', admitted, status: 'queued', selection: b }
  const { live, pending } = await host.request('open', { sessionId })
  expect(pending).toMatchObject([{ inputId: 'a', status: 'started', selection: a }, queued])
  expect(f.packets).toEqual([firstPacket])
  const claim = { inputId: 'a', start: live.start }
  if (phase === 'stopping') {
    const stopped = await host.request('cancel', { sessionId, inputId: 'a' })
    expect(atClose).toEqual(['input/admitted', 'turn/start', 'input/admitted'])
    expect(stopped).toMatchObject({ ...claim, status: 'stopped' })
    await closing
  } else await host.close()
  f.release()
  return { claim, queued }
}

function starts(view) {
  return view.events.filter(({ fact }) => fact.type === 'turn/start').map(({ fact }) => fact.inputId)
}

it.skipIf(!runtime).each(['stopping', 'running'])(
  'keeps B queued with its own model when closing while A is %s and sends B once on explicit resume',
  async (phase) => {
    const f = await fixture()
    const { claim, queued } = await closeWithQueuedInput(f, phase)
    const terminal = Promise.withResolvers()
    const cold = await f.start(({ type, record }) => {
      if (type !== 'committed' || record.fact.inputId !== 'b') return
      if (['turn/end', 'turn/failed', 'turn/stopped'].includes(record.fact.type))
        terminal.resolve(record.fact)
    })
    const open = () => cold.request('open', { sessionId })
    const ticket = { inputId: 'b', admitted: queued.admitted }
    const resume = () => cold.request('resumeQueue', { sessionId, ...ticket })
    const reopened = await open()
    expect(f.packets).toEqual([firstPacket])
    // A turn/start can reach disk after the original host has detached its event listener.
    expect(starts(reopened)).toEqual(['a'])
    if (phase === 'running') {
      const unconfirmed = { ...claim, status: 'started', selection: a }
      expect(reopened.pending).toMatchObject([unconfirmed, queued])
      expect(reopened.unconfirmed).toMatchObject(unconfirmed)
      await expect(resume()).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
      await expect(cold.request('acknowledge', { sessionId, ...claim })).resolves.toMatchObject({
        ...claim,
        status: 'interrupted',
      })
    } else {
      expect(reopened.pending).toMatchObject([queued])
      expect(reopened.unconfirmed).toBeNull()
      expect(reopened.events.at(-1).fact).toMatchObject({ ...claim, type: 'turn/stopped' })
    }

    const ready = await open()
    expect(ready.unconfirmed).toBeNull()
    expect(ready.dormantQueue).toBe(true)
    expect(ready.pending).toMatchObject([queued])
    expect(starts(ready)).toEqual(['a'])
    expect(f.packets).toEqual([firstPacket])

    await Promise.all([resume(), resume()])
    await expect(terminal.promise).resolves.toMatchObject({ type: 'turn/end', answer: 'Answered Run B' })
    await expect(resume()).resolves.toMatchObject({ ...ticket, status: 'completed' })
    const finished = await open()
    expect(starts(finished)).toEqual(['a', 'b'])
    expect(finished.pending).toEqual([])
    expect(f.packets).toEqual([
      firstPacket,
      { protocol: 'responses', model: 'oak', effort: 'high', text: 'Run B' },
    ])
  },
  20000,
)

import { expect, it, vi, afterEach } from 'vitest'
import { mkdtemp, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
const runtime = process.env.IH_AUDIT_GATEWAY
afterEach(() => vi.unstubAllEnvs())
it.skipIf(!runtime).each(['chat', 'responses', 'messages'])(
  'records ID-free live steering and an independent read-only answer on %s',
  async (protocol) => {
    const root = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-live-controls-'),
      ),
      workspace = path.join(root, 'workspace')
    await mkdir(workspace)
    const arrivals = [],
      hold = Promise.withResolvers(),
      redirected = Promise.withResolvers(),
      deliver = Promise.withResolvers(),
      entered = Promise.withResolvers()
    let transportCalls = 0
    const peer = await startLocalModels({
      async handleTool({ body, offered }) {
        transportCalls++
        const msgs = body.messages ?? body.input,
          txt = JSON.stringify(msgs)
        if (txt.includes('public status question')) {
          expect(offered).toEqual([])
          expect(txt).not.toContain('isolated queued prompt')
          return { text: 'separate snapshot answer' }
        }
        expect(txt).not.toContain('separate snapshot answer')
        if (txt.includes('isolated queued prompt')) {
          arrivals.push('queued')
          return { text: 'queued done' }
        }
        if (txt.includes('new requirement')) {
          arrivals.push('steered')
          redirected.resolve(txt)
          await deliver.promise
          return { text: 'addressed the correction' }
        }
        arrivals.push('original')
        entered.resolve()
        await hold.promise
        return { text: 'earlier reply' }
      },
    })
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_PROTOCOL', protocol)
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    const config = { workspace, home: path.join(root, 'state'), runtime },
      events = [],
      listeners = new Set()
    const emit = (e) => {
      events.push(e)
      for (const f of [...listeners]) f(e)
    }
    const wait = (type, id) =>
      new Promise((resolve) => {
        const check = (e) =>
          e.type === 'committed' && e.record.fact.type === type && e.record.fact.inputId === id
        const prior = events.find(check)
        if (prior) {
          resolve(prior)
          return
        }
        const f = (e) => {
          if (check(e)) {
            listeners.delete(f)
            resolve(e)
          }
        }
        listeners.add(f)
      })
    const host = await createDesktopHost(config, emit),
      sid = 'main'
    const req = (kind, data = {}) => host.request(kind, { sessionId: sid, ...data })
    let reopened
    try {
      await expect(req('steer', { steerId: 'idle', text: 'still a draft' })).rejects.toMatchObject({
        code: 'STEER_TARGET_CLOSED',
      })
      await expect(req('aside', { asideId: 'idle', text: 'still a draft' })).rejects.toMatchObject({
        code: 'ASIDE_NO_ACTIVE_TURN',
      })
      expect(await host.request('list')).toEqual([])
      await req('submit', { inputId: 'main', text: 'original task' })
      await entered.promise
      const started = (await wait('turn/start', 'main')).record
      const liveTurn = started.revision
      expect(started.startedAt).toEqual(expect.any(Number))
      expect(started.startedAt).not.toBe(liveTurn)
      await expect(
        req('steer', { steerId: 'late', text: 'old correction', ifStartedAt: liveTurn - 1 }),
      ).rejects.toMatchObject({ code: 'STEER_TARGET_CLOSED' })
      await expect(
        req('aside', { asideId: 'late', text: 'old question', ifStartedAt: liveTurn - 1 }),
      ).rejects.toMatchObject({ code: 'ASIDE_NO_ACTIVE_TURN' })
      await req('submit', { inputId: 'next', text: 'isolated queued prompt' })
      const accepted = await req('steer', { steerId: 's', text: 'new requirement' })
      expect(accepted).toMatchObject({ inputId: 'main', status: 'pending' })
      expect(await req('steer', { steerId: 's', text: 'new requirement' })).toEqual(accepted)
      // The first request has emitted no answer. Its replacement must run
      // immediately, while the read-only aside stays on the same turn.
      const text = await redirected.promise
      expect(text).toContain('original task')
      expect(text).not.toContain('earlier reply')
      expect(text).not.toContain('isolated queued prompt')
      await req('aside', { asideId: 'q', text: 'public status question' })
      await wait('aside/end', 'main')
      const snap = await req('open', { draft: { steerId: 's', text: 'new requirement' } })
      expect(snap.draftReceipt).toEqual({ steerId: 's', matched: true })
      expect(snap.live.inputId).toBe('main')
      expect(snap.live.startedAt).toBe(started.startedAt)
      expect(snap.asides.at(-1)).toMatchObject({ status: 'completed', answer: 'separate snapshot answer' })
      await host.request('open',{sessionId:'elsewhere'})
      deliver.resolve()
      expect((await wait('turn/end', 'main')).record.fact.answer).toBe('addressed the correction')
      await wait('turn/end', 'next')
      await new Promise(resolve=>setImmediate(resolve))
      const attention=events.filter(e=>e.type==='session/attention'&&e.event==='turn/end')
      const turns = events.filter(e => e.type === 'committed' && ['turn/start', 'turn/end'].includes(e.record.fact.type))
      expect(turns).toHaveLength(4)
      expect(turns.every(e => e.sessionId === sid && e.birth === snap.birth)).toBe(true)
      expect(attention).toHaveLength(2)
      expect(attention.every(e=>e.sessionId===sid&&e.birth===snap.birth)).toBe(true)
      expect(JSON.stringify(attention)).not.toContain('new requirement')
      expect(arrivals).toEqual(['original', 'steered', 'queued'])
      expect(transportCalls).toBe(4)
      await host.close()
      reopened = await createDesktopHost(config, () => {})
      const receipt = await reopened.request('steer', {
        sessionId: sid,
        steerId: 's',
        text: 'new requirement',
      })
      expect(receipt).toMatchObject({ inputId: 'main', status: 'applied' })
      const aside = await reopened.request('aside', {
        sessionId: sid,
        asideId: 'q',
        text: 'public status question',
      })
      expect(aside.answer).toBe('separate snapshot answer')
      await expect(
        reopened.request('steer', { sessionId: sid, steerId: 'new', text: 'idle stays idle' }),
      ).rejects.toMatchObject({ code: 'STEER_TARGET_CLOSED' })
      const history = await reopened.request('open', { sessionId: sid })
      expect(history.live).toBeNull()
      expect(history.events.find(r => r.revision === liveTurn).startedAt).toBe(started.startedAt)
      expect(transportCalls).toBe(4)
    } finally {
      deliver.resolve()
      hold.resolve()
      await host.close()
      await reopened?.close()
      await peer.close()
    }
  },
  30000,
)

it.skipIf(!runtime)('isolates side chat follow-ups, keeps the foreground running and reopens without replay', async () => {
  const { asideReplyId } = await import('@ih-neo/core')
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-side-chats-'))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const gate = Promise.withResolvers()
  const began = Promise.withResolvers()
  const sideGate = Promise.withResolvers()
  const packets = []
  const peer = await startLocalModels({
    async handleTool({ body, offered }) {
      const text = JSON.stringify(body.messages)
      packets.push({ offered, text })
      if (text.includes('question A2')) return { text: 'side answer A2' }
      if (text.includes('question A1')) {
        await sideGate.promise
        return { text: 'side answer A1' }
      }
      if (text.includes('question B1')) return { text: 'private side answer B' }
      began.resolve()
      await gate.promise
      return { text: 'main complete' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const config = { workspace, home: path.join(root, 'state'), runtime }
  let host = await createDesktopHost(config, () => {})
  const req = (kind, data = {}) => host.request(kind, { sessionId:'main', ...data })
  const until = async check => {
    for (let i = 0; i < 200; i++) {
      if (await check()) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw Error('Expected a saved result')
  }
  const answered = id => until(async () =>
    (await req('controlReceipt', {kind:'aside', id}))?.status === 'completed')
  try {
    await req('submit', { inputId:'main', text:'foreground' })
    await began.promise
    await req('aside', { asideId:'one', text:'question A1' })
    const follow = { asideId:asideReplyId('one','second'), text:'question A2' }
    await expect(req('aside',follow)).rejects.toHaveProperty('code','ASIDE_THREAD_BUSY')
    await expect(req('aside',{...follow,asideId:asideReplyId('other','second')}))
      .rejects.toHaveProperty('code','ASIDE_THREAD_UNKNOWN')
    await req('aside', { asideId:'two', text:'question B1' })
    await answered('two')
    sideGate.resolve()
    await answered('one')
    await req('aside',follow)
    await answered(follow.asideId)
    const state = await req('open')
    expect(state.live.inputId).toBe('main')
    expect(state.asides.map(q => q.text)).toEqual(['question A1','question B1','question A2'])
    expect(packets).toHaveLength(4)
    expect(packets.at(-1).text).toContain('side answer A1')
    expect(packets.at(-1).text).not.toContain('private side answer B')
    for (const packet of packets.slice(1)) expect(packet.offered).toEqual([])
    gate.resolve()
    await until(async () => !(await req('open')).live)
    await host.close()
    host = await createDesktopHost(config, () => {})
    expect((await req('aside',follow)).answer).toBe('side answer A2')
    expect((await req('open')).asides).toHaveLength(3)
    expect(packets).toHaveLength(4)
  } finally {
    gate.resolve()
    sideGate.resolve()
    await host.close()
    await peer.close()
  }
}, 30000)

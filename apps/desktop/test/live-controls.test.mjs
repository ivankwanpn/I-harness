import { expect, it, vi, afterEach } from 'vitest'
import { mkdtemp, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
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
          expect(txt).toContain('earlier reply')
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
      const liveTurn = (await wait('turn/start', 'main')).record.revision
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
      await req('aside', { asideId: 'q', text: 'public status question' })
      await wait('aside/end', 'main')
      const snap = await req('open', { draft: { steerId: 's', text: 'new requirement' } })
      expect(snap.draftReceipt).toEqual({ steerId: 's', matched: true })
      expect(snap.live.inputId).toBe('main')
      expect(snap.asides.at(-1)).toMatchObject({ status: 'completed', answer: 'separate snapshot answer' })
      await host.request('open',{sessionId:'elsewhere'})
      hold.resolve()
      await wait('turn/end', 'next')
      await new Promise(resolve=>setImmediate(resolve))
      const attention=events.filter(e=>e.type==='session/attention'&&e.event==='turn/end')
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
      expect(transportCalls).toBe(4)
    } finally {
      hold.resolve()
      await host.close()
      await reopened?.close()
      await peer.close()
    }
  },
  30000,
)

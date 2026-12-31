import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, readFile, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createDesktopHost } from '../src/host.mjs'
import { localWorkspace } from '@ih-neo/local-session'
import * as sessions from '@ih-neo/local-session'
import { GIF, JPEG, PNG, WEBP, startLocalModels } from '@ih-neo/test-support'

const runtime = process.env.IH_AUDIT_GATEWAY
const png = { name: '畫面.png', mediaType: 'image/png', dataBase64: PNG }
const gif = { name: 'next.gif', mediaType: 'image/gif', dataBase64: GIF }
const hash = (b) => createHash('sha256').update(b).digest('hex')
const choice = { profile: 'vision', model: 'fixture' }
const plain = { profile: 'plain', model: 'fixture' }
it.skipIf(!runtime)(
  'enforces the measured byte budget before HTTP without dropping a protected current image',
  async () => {
    const f = await setup()
    let bounded
    try {
      await f.submit('measure', 'Inspect', choice)
      await f.settled('measure')
      const textBytes = Buffer.byteLength(f.packets[0].body)
      const terminal = Promise.withResolvers(),
        notices = []
      bounded = await createDesktopHost({ ...f.cfg, maxRequestBytes: textBytes + 1 }, (n) => {
        notices.push(n)
        if (n.record?.fact.type === 'turn/failed' || n.record?.fact.type === 'turn/end')
          terminal.resolve(n.record.fact)
      })
      const refs = await f.refs([png])
      await bounded.request('submit', {
        sessionId: 'protected',
        inputId: 'image',
        text: 'Inspect',
        selection: choice,
        images: refs,
        imageData: [png],
      })
      expect(await terminal.promise).toMatchObject({ type: 'turn/failed', code: 'REQUEST_BYTES_EXCEEDED' })
      expect(f.packets).toHaveLength(1)
      const blocked = notices.find((n) => n.type === 'model/size' && n.decision === 'blocked')
      expect(blocked.measurement.bodyBytes).toBeGreaterThan(textBytes + 1)
      expect(blocked.measurement.imageInputs.sent).toBe(1)
    } finally {
      await bounded?.close()
      await f.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'validates four real formats locally and only an exclusive writer collects unpublished image objects',
  async () => {
    const f = await setup()
    try {
      const ws = await localWorkspace(f.cfg.workspace, f.cfg),
        store = ws.images('s'),
        loc = ws.location('s')
      const raw = [
        png,
        gif,
        { mediaType: 'image/jpeg', dataBase64: JPEG },
        { mediaType: 'image/webp', dataBase64: WEBP },
      ]
      const checked = await ws.inspectImages(raw)
      expect(checked.map((i) => [i.ref.width, i.ref.height])).toEqual([
        [5, 3],
        [3, 5],
        [4, 3],
        [6, 2],
      ])
      await expect(f.refs([{ ...png, dataBase64: GIF }])).rejects.toMatchObject({
        code: 'INVALID_IMAGE_ATTACHMENT',
      })
      await expect(f.refs([{ ...png, dataBase64: PNG.slice(0, -8) }])).rejects.toMatchObject({
        code: 'INVALID_IMAGE_ATTACHMENT',
      })
      expect(await f.request('list')).toEqual([])
      const writer = await loc.writer(false)
      try {
        await store.publish(writer, checked)
      } finally {
        await writer.close()
      }
      const reader = await loc.read()
      try {
        await expect(store.reconcile(reader)).rejects.toMatchObject({ code: 'IMAGE_WRITER_REQUIRED' })
      } finally {
        await reader.close()
      }
      const other = await ws.location('other').writer(false)
      try {
        await expect(store.reconcile(other)).rejects.toMatchObject({ code: 'IMAGE_WRITER_REQUIRED' })
        await expect(store.publish(other, checked)).rejects.toMatchObject({ code: 'IMAGE_WRITER_REQUIRED' })
      } finally {
        await other.close()
      }
      const independent = await localWorkspace(f.cfg.workspace, {
        home: path.join(f.cfg.home, 'separate-copy'),
        runtime,
      })
      const sameName = await independent.location('s').writer(false)
      try {
        await expect(store.reconcile(sameName)).rejects.toMatchObject({ code: 'IMAGE_WRITER_REQUIRED' })
      } finally {
        await sameName.close()
      }
      await expect(ws.images('other').load(checked[0].ref)).rejects.toMatchObject({
        code: 'IMAGE_ATTACHMENT_MISSING',
      })
      expect((await store.load(checked[0].ref)).dataBase64).toBe(PNG)
      await f.submit('recover', 'Ready', plain)
      await f.settled('recover')
      await expect(store.load(checked[0].ref)).rejects.toMatchObject({ code: 'IMAGE_ATTACHMENT_MISSING' })
    } finally {
      await f.close()
    }
  },
  20000,
)
afterEach(() => vi.unstubAllEnvs())

it.skipIf(!runtime)(
  'retries a mixed-format upload using the same input ID after a mismatched second image',
  async () => {
    const f = await setup('responses')
    const jpeg = { name: '相片.jpg', mediaType: 'image/jpeg', dataBase64: JPEG }
    const webp = { name: '圖表.webp', mediaType: 'image/webp', dataBase64: WEBP }
    try {
      const pair = [jpeg, webp],
        refs = await f.refs(pair)
      await expect(
        f.submit('pair', 'Review both', choice, refs, [jpeg, { ...webp, dataBase64: PNG }]),
      ).rejects.toMatchObject({ code: 'IMAGE_ATTACHMENT_CHANGED' })
      expect(f.packets).toHaveLength(0)
      expect(await f.request('list')).toEqual([])
      await f.submit('pair', 'Review both', choice, refs, pair)
      expect((await f.settled('pair')).type).toBe('turn/end')
      expect(f.packets.flatMap((p) => p.images)).toEqual([JPEG, WEBP])
      const opened = await f.reopen()
      const admissions = opened.events.filter(
        (e) => e.fact.type === 'input/admitted' && e.fact.inputId === 'pair',
      )
      expect(admissions).toHaveLength(1)
      expect(admissions[0].fact.images.map((i) => [i.width, i.height, i.sha256])).toEqual([
        [4, 3, hash(Buffer.from(JPEG, 'base64'))],
        [6, 2, hash(Buffer.from(WEBP, 'base64'))],
      ])
      expect(await f.request('inputImages', { inputId: 'pair' })).toEqual(pair)
    } finally {
      await f.close()
    }
  },
  20000,
)

function photos(protocol, body) {
  const images = []
  for (const m of protocol === 'responses' ? body.input : body.messages) {
    if (!Array.isArray(m.content)) continue
    for (const p of m.content) {
      if (p.type === 'input_image') images.push(p.image_url.split(',')[1])
      if (p.type === 'image_url') images.push(p.image_url.url.split(',')[1])
      if (p.type === 'image') images.push(p.source.data)
    }
  }
  return images
}
async function setup(protocol = 'chat', options = {}) {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-image-'))
  const workspace = path.join(root, 'project'),
    home = path.join(root, 'state'),
    configDir = path.join(root, 'config')
  await Promise.all([workspace, configDir].map((dir) => mkdir(dir)))
  const packets = [],
    events = [],
    done = new Map(),
    gate = Promise.withResolvers(),
    entered = Promise.withResolvers()
  const peer = await startLocalModels({
    async handleTool({ body, protocol, result }) {
      const packet = { images: photos(protocol, body), body: JSON.stringify(body), result: result?.id }
      packets.push(packet)
      if (options.hold && packets.length === 1) {
        entered.resolve()
        await gate.promise
      }
      if (options.tool && !result) return { tool: 'read_file', id: 'read', args: { path: 'info.txt' } }
      return { text: 'processed' }
    },
  })
  await writeFile(path.join(workspace, 'info.txt'), 'local source')
  const wire = { chat: 'openai-completions', responses: 'openai-responses', messages: 'anthropic-messages' }[
    protocol
  ]
  const route = (modalities) => ({
    protocol: wire,
    baseURL: peer.baseUrl,
    apiKeyEnv: 'IH_MEDIA_FIXTURE',
    models: [{ id: 'fixture', inputModalities: modalities }],
  })
  await writeFile(
    path.join(configDir, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: { vision: route(['text', 'image']), plain: route(['text']) },
        defaultModel: { provider: 'vision', model: 'fixture' },
      },
    }),
  )
  await writeFile(
    path.join(configDir, 'credentials.json'),
    JSON.stringify({ refs: { IH_MEDIA_FIXTURE: 'test-only' } }),
  )
  vi.stubEnv('IH_CONFIG_DIR', configDir)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_MODEL', '')
  const cfg = { workspace, home, runtime }
  const start = () =>
    createDesktopHost(cfg, (e) => {
      events.push(e)
      const f = e.record?.fact
      if (f && ['turn/end', 'turn/failed', 'turn/stopped'].includes(f.type)) done.get(f.inputId)?.resolve(f)
    })
  let host = await start()
  const request = (kind, params = {}) => host.request(kind, { sessionId: 's', ...params })
  await request('open')
  return {
    cfg,
    packets,
    events,
    gate,
    entered,
    request,
    submit(inputId, text, selection, images, imageData) {
      return request('submit', { inputId, text, selection, images, imageData, mode: 'read' })
    },
    async refs(imageData) {
      return request('inspectImages', { imageData })
    },
    settled(id) {
      const prior = events
        .map((e) => e.record?.fact)
        .find((f) => f?.inputId === id && ['turn/end', 'turn/failed'].includes(f.type))
      if (prior) return prior
      const wait = done.get(id) ?? Promise.withResolvers()
      done.set(id, wait)
      return wait.promise
    },
    async reopen() {
      await host.close()
      host = await start()
      return request('open')
    },
    async close() {
      gate.resolve()
      await host.close()
      await peer.close()
    },
  }
}
it.skipIf(!runtime).each(['chat', 'responses', 'messages'])(
  'keeps ordered original image bytes through a real %s tool exchange and restores the same receipt offline',
  async (protocol) => {
    const f = await setup(protocol, { tool: true })
    try {
      const raw = [png, gif],
        refs = await f.refs(raw)
      expect(await f.request('list')).toEqual([])
      expect(refs[0]).toMatchObject({
        width: 5,
        height: 3,
        name: png.name,
        sha256: hash(Buffer.from(PNG, 'base64')),
      })
      await expect(f.submit('bad', '', 'missing', refs, raw)).rejects.toBeDefined()
      await expect(f.submit('none', '', plain, refs, raw)).rejects.toMatchObject({
        code: 'IMAGE_INPUT_UNSUPPORTED',
      })
      await expect(f.submit('swapped', '', choice, refs, [gif, png])).rejects.toMatchObject({
        code: 'IMAGE_ATTACHMENT_CHANGED',
      })
      expect(f.packets).toEqual([])
      expect(await f.request('list')).toEqual([])
      const original = await f.submit('one', '', choice, refs, raw)
      expect(original.images).toEqual(refs)
      expect(await f.settled('one')).toMatchObject({ type: 'turn/end', answer: 'processed' })
      expect(f.packets.map((p) => p.images)).toEqual([
        [PNG, GIF],
        [PNG, GIF],
      ])
      const numbers = f.events.filter((e) => e.type === 'model/size').map((e) => e.measurement.imageInputs)
      expect(numbers).toEqual([
        { sent: 2, references: 0, unavailable: 0 },
        { sent: 2, references: 0, unavailable: 0 },
      ])
      const history = await f.reopen()
      const admitted = history.events.find((e) => e.fact.type === 'input/admitted')
      expect(admitted.fact).toMatchObject({ text: '', images: refs })
      expect(JSON.stringify(history)).not.toContain(PNG)
      expect(await f.request('inputImages', { inputId: 'one' })).toEqual(raw)
      expect(await f.submit('one', '', choice, refs)).toMatchObject({ status: 'completed' })
      await expect(f.submit('one', '', choice, [...refs].reverse())).rejects.toMatchObject({
        code: 'INPUT_ID_CONFLICT',
      })
      await expect(
        f.submit('one', '', choice, [{ ...refs[0], name: 'other.png' }, refs[1]]),
      ).rejects.toMatchObject({ code: 'INPUT_ID_CONFLICT' })
      expect(f.packets).toHaveLength(2)
      const file = (await readdir(f.cfg.home, { recursive: true })).find((p) =>
        p.endsWith('session.v15.jsonl'),
      )
      expect(await readFile(path.join(f.cfg.home, file), 'utf8')).not.toContain(PNG)
    } finally {
      await f.close()
    }
  },
  25000,
)

it.skipIf(!runtime)(
  'keeps a text follow-up usable, labels historical image references, and exposes a corrupt original',
  async () => {
    const f = await setup()
    try {
      const refs = await f.refs([png])
      await f.submit('original', 'Look', choice, refs, [png])
      await f.settled('original')
      await f.submit('text', 'Discuss the prior result', plain)
      await f.settled('text')
      expect(f.packets[1].images).toEqual([])
      expect(f.packets[1].body).toContain('Historical image references only')
      expect(
        f.events.find((e) => e.type === 'model/size' && e.inputId === 'text').measurement.imageInputs,
      ).toMatchObject({ references: 1, sent: 0 })
      const file = (await readdir(f.cfg.home, { recursive: true })).find((p) =>
        p.endsWith(refs[0].sha256 + '.bin'),
      )
      await writeFile(path.join(f.cfg.home, file), Buffer.alloc(refs[0].bytes))
      await expect(f.request('inputImages', { inputId: 'original' })).rejects.toMatchObject({
        code: 'IMAGE_ATTACHMENT_CHANGED',
      })
      await f.submit('ordinary', 'Next question', choice)
      expect(await f.settled('ordinary')).toMatchObject({ type: 'turn/end' })
      expect(f.packets.at(-1).body).toContain('IMAGE_ATTACHMENT_CHANGED')
      expect(
        f.events.find((e) => e.type === 'model/size' && e.inputId === 'ordinary').measurement.imageInputs
          .unavailable,
      ).toBe(1)
    } finally {
      await f.close()
    }
  },
  20000,
)

it.skipIf(!runtime).each([false, true])(
  'cold queued image dispatch retains the original pixels or fails before HTTP when missing (missing=%s)',
  async (missing) => {
    const f = await setup('chat', { hold: true })
    try {
      const refs = await f.refs([png])
      await f.submit('hold', 'Wait', plain)
      await f.entered.promise
      await f.submit('queued', 'Read this image', choice, refs, [png])
      const state = await f.reopen()
      expect(state.pending.find((i) => i.inputId === 'queued').images).toEqual(refs)
      expect(state.unconfirmed.inputId).toBe('hold')
      f.gate.resolve()
      if (missing) {
        const name = (await readdir(f.cfg.home, { recursive: true })).find((p) =>
          p.endsWith(refs[0].sha256 + '.bin'),
        )
        await unlink(path.join(f.cfg.home, name))
      }
      await f.request('submit', {
        inputId:'next', text:'Next', selection:plain, attemptBirth:state.birth,
        interrupted:{ inputId:'hold', start:state.unconfirmed.start },
      })
      expect(await f.settled('next')).toMatchObject({type:'turn/end'})
      // A new question is not permission to upload an older queued image.
      const page = await f.request('open')
      expect(page.dormantQueue).toBe(true)
      expect(page.pending).toMatchObject([{ inputId:'queued', images:refs, status:'queued' }])
      expect(f.packets.filter(p => p.images.length)).toEqual([])
      await f.request('resumeQueue', {inputId:'queued', admitted:page.pending[0].admitted})
      const settled = await f.settled('queued')
      expect(settled).toMatchObject(
        missing ? { type: 'turn/failed', code: 'IMAGE_ATTACHMENT_MISSING' } : { type: 'turn/end' },
      )
      expect(f.packets.filter((p) => p.images.length).map((p) => p.images)).toEqual(missing ? [] : [[PNG]])
    } finally {
      await f.close()
    }
  },
  25000,
)

it.skipIf(!runtime).each(['chat', 'responses', 'messages'])(
  'steers a live %s turn with ordered images, restores by steer ID and rejects changed retries',
  async protocol => {
    const f = await setup(protocol, { hold: true })
    try {
      const raw = [png, gif], images = await f.refs(raw)
      await f.submit('root', 'Review.', choice)
      await f.entered.promise
      const state = await f.request('open')
      const stamp = { attemptBirth: state.birth, ifStartedAt: state.live.start }
      const draft = { ...stamp, steerId: 'shot', text: 'Check these', images, imageData: raw }
      expect(state.live.imageInput).toBe(true)
      await expect(f.request('steer', { ...draft, ifStartedAt: undefined })).rejects.toMatchObject({ code: 'INVALID_STEER' })
      await expect(f.request('steer', { ...draft, attemptBirth: 'e'.repeat(64) })).rejects.toMatchObject({ code: 'DRAFT_SESSION_CHANGED' })
      await expect(f.request('steer', { ...draft, ifStartedAt: stamp.ifStartedAt + 1 })).rejects.toMatchObject({ code: 'STEER_TARGET_CLOSED' })
      await expect(f.request('steer', { ...draft, imageData: undefined })).rejects.toMatchObject({ code: 'IMAGE_DATA_REQUIRED' })
      await expect(f.request('steer', { ...draft, imageData: [gif, png] })).rejects.toMatchObject({ code: 'IMAGE_ATTACHMENT_CHANGED' })
      expect((await f.request('steer', draft)).images).toEqual(images)
      f.gate.resolve()
      expect((await f.settled('root')).type).toBe('turn/end')
      expect(f.packets.at(-1).images).toEqual([PNG, GIF])
      const livePackets = f.packets.length
      const reopened = await f.reopen()
      const steers = reopened.events.filter(e => e.fact.type === 'steer/admitted')
      expect(steers.map(e => e.fact.images)).toEqual([images])
      expect(JSON.stringify(reopened)).not.toContain(PNG)
      expect(await f.request('inputImages', { steerId: draft.steerId, images })).toEqual(raw)
      await expect(f.request('inputImages', { steerId: draft.steerId, images: images.slice(0, 1) }))
        .rejects.toMatchObject({ code: 'IMAGE_ATTACHMENT_CHANGED' })
      expect(await f.request('steer', { ...draft, imageData: undefined })).toMatchObject({ inputId: 'root', status: 'applied', images })
      await expect(f.request('steer', { ...draft, images: images.slice(0, 1), imageData: [png] }))
        .rejects.toMatchObject({ code: 'STEER_ID_CONFLICT' })
      expect(f.packets).toHaveLength(livePackets)
      await f.submit('after-open', 'Follow up', choice)
      expect((await f.settled('after-open')).type).toBe('turn/end')
      expect(await f.request('inputImages', { steerId: draft.steerId, images })).toEqual(raw)
    } finally { await f.close() }
  }, 30000,
)

it.skipIf(!runtime).each([true, false])('uses the active model, not the queued model, for image-only steering (vision %s)', async vision => {
  const f = await setup('chat', { hold: true })
  try {
    const images = await f.refs([png])
    await f.submit('original', 'Read.', vision ? choice : plain)
    await f.entered.promise
    await f.submit('queued', 'Later', vision ? plain : choice)
    const state = await f.request('open')
    const draft = { steerId: 'img', text: '', images, imageData: [png], ifStartedAt: state.live.start, attemptBirth: state.birth }
    expect(state.live.imageInput).toBe(vision)
    if (vision) await expect(f.request('steer', draft)).resolves.toMatchObject({ inputId: 'original', images, text: '' })
    else await expect(f.request('steer', draft)).rejects.toMatchObject({ code: 'IMAGE_INPUT_UNSUPPORTED' })
    f.gate.resolve()
    await f.settled('queued')
    const delivered = f.events.filter(e => e.record?.fact.type === 'steer/admitted')
    expect(delivered).toHaveLength(vision ? 1 : 0)
    expect(f.packets.some(p => p.images.includes(PNG))).toBe(vision)
    if (vision) expect(f.packets.at(-1).images).toEqual([])
    await expect(f.request('steer', { ...draft, steerId: 'late' })).rejects.toMatchObject({ code: 'STEER_TARGET_CLOSED' })
  } finally { await f.close() }
}, 30000)

it.skipIf(!runtime).each([
  ['decode', 'retry'], ['decode', 'conflict'], ['decode', 'closed'],
  ['publish', 'retry'], ['publish', 'conflict'], ['publish', 'closed'],
])(
  'checks the committed receipt when delayed %s finishes after turn close (%s)',
  async (stage, scenario) => {
    const inspectStarted = Promise.withResolvers(), resume = Promise.withResolvers()
    let delayNext = false
    const pauseOnce = async where => {
      if (!delayNext || where !== stage) return
      delayNext = false
      inspectStarted.resolve()
      await resume.promise
    }
    const create = sessions.localWorkspace
    const stub = vi.spyOn(sessions, 'localWorkspace').mockImplementation(async (...args) => {
      const ws = await create(...args)
      return {
        ...ws,
        async inspectImages(payloads, signal) {
          const checked = await ws.inspectImages(payloads, signal)
          await pauseOnce('decode')
          return checked
        },
        images(id) {
          const store = ws.images(id)
          return { ...store, async publish(...args) {
            await store.publish(...args)
            await pauseOnce('publish')
          } }
        },
      }
    })
    let f
    try {
      f = await setup('chat', { hold: true })
      const images = await f.refs([png]), changed = await f.refs([gif])
      await f.submit('original', 'Review.', choice)
      await f.entered.promise
      const state = await f.request('open')
      const draft = { attemptBirth: state.birth, ifStartedAt: state.live.start,
        steerId: 'same', text: '', images, imageData: [png] }
      delayNext = true
      const waiting = f.request('steer', draft)
      await inspectStarted.promise
      if (scenario !== 'closed') {
        const other = scenario === 'conflict' ? { ...draft, images: changed, imageData: [gif] } : draft
        await expect(f.request('steer', other)).resolves.toMatchObject({ inputId: 'original', images: other.images })
      }
      f.gate.resolve()
      expect((await f.settled('original')).type).toBe('turn/end')
      const count = f.packets.length
      resume.resolve()
      if (scenario === 'retry') {
        await expect(waiting).resolves.toMatchObject({ inputId: 'original', steerId: 'same', status: 'applied', images })
      } else {
        await expect(waiting).rejects.toMatchObject({
          code: scenario === 'conflict' ? 'STEER_ID_CONFLICT' : 'STEER_TARGET_CLOSED',
        })
      }
      expect(f.packets).toHaveLength(count)
      expect(f.events.filter(e => e.record?.fact.type === 'steer/admitted')).toHaveLength(scenario === 'closed' ? 0 : 1)
    } finally {
      resume.resolve()
      stub.mockRestore()
      await f?.close()
    }
  }, 20000,
)

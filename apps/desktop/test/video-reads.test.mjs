import { randomUUID } from 'node:crypto'
import { EventEmitter, on, once } from 'node:events'
import { mkdir, mkdtempDisposable, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { json } from 'node:stream/consumers'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { refusedBeforeAdmission } from '../src/composer-delivery.mjs'

const sessionId = 'screen'
const videoId = randomUUID()
const inputId = 'video:' + videoId
const selection = { profile: null, model: 'gpt-6.3-astra' }
const text = 'When does the light turn on and what sound accompanies it?'
const submission = { sessionId, inputId, videoId, text, selection }
const meta = {
  type: 'video_metadata_call', id: 'vm_1', call_id: 'probe', execution: 'client',
  video_id: videoId, status: 'completed',
}
const read = {
  type: 'video_read_call', id: 'vr_2', call_id: 'sample', execution: 'client',
  video_id: videoId, status: 'completed', start_seconds: 1, end_seconds: 2,
  modalities: ['frames', 'audio'], frames: { fps: 2 }, compression: 0.5,
}
const metadata = { durationSeconds: 6, width: 640, height: 360, sourceFps: 24, hasAudio: true }
// Synthetic byte markers let us distinguish the wire receipts from persisted tool summaries.
const dataUrl = (type, marker) => 'data:' + type + ';base64,' + Buffer.from(marker).toString('base64')
const media = {
  frames: [
    { timestampSeconds: 1, imageUrl: dataUrl('image/png', 'dark-frame') },
    { timestampSeconds: 1.5, imageUrl: dataUrl('image/png', 'light-frame') },
  ],
  audio: { startSeconds: 1, durationSeconds: 1, audioUrl: dataUrl('audio/wav', 'single-beep') },
}
const answer = 'The light turns on at 1.5 s with a beep.'
const message = (text) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const usage = [
  { input_tokens: 1024, input_tokens_details: { cached_tokens: 0 }, output_tokens: 7 },
  { input_tokens: 1536, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 11 },
  { input_tokens: 2048, input_tokens_details: { cached_tokens: 1280 }, output_tokens: 13 },
]

function stream(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  return (event) => res.write('data: ' + JSON.stringify(event) + '\n\n')
}

function complete(res, item, counters) {
  const send = stream(res)
  if (item.type === 'function_call') {
    send({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } })
    send({ type: 'response.function_call_arguments.done', item_id: item.id, arguments: item.arguments })
    send({ type: 'response.output_item.done', output_index: 0, item })
  }
  if (item.content?.[0]?.type === 'output_text')
    send({ type: 'response.output_text.delta', delta: item.content[0].text })
  send({ type: 'response.completed', response: { status: 'completed', output: [item], usage: counters } })
  res.end()
}

async function fixture(outputs, model = selection.model) {
  const runtime = process.env.IH_AUDIT_GATEWAY
  if (!runtime) throw new Error('IH_AUDIT_GATEWAY is required for desktop video integration')
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-video-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  const workspace = path.join(scratch.path, 'workspace')
  const home = path.join(scratch.path, 'state')
  const settings = path.join(scratch.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', undefined)
  vi.stubEnv('IH_NEO_PROTOCOL', 'responses')
  vi.stubEnv('IH_NEO_MODEL', model)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'automatic')
  vi.stubEnv('NO_PROXY', '127.0.0.1')

  const requests = []
  const server = createServer(async (req, res) => {
    const body = await json(req).catch(() => null)
    const index = requests.push(body) - 1
    const item = outputs[index]
    if (!body || req.method !== 'POST' || req.url !== '/v1/responses' || item === undefined) {
      res.writeHead(404).end()
      return
    }
    if (item === null) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'unsupported_parameter' } }))
      return
    }
    if (typeof item === 'function') return item(res)
    complete(res, item, usage[index])
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => server[Symbol.asyncDispose]())
  vi.stubEnv('IH_NEO_BASE_URL', 'http://127.0.0.1:' + server.address().port + '/v1')

  const bus = new EventEmitter()
  const actions = on(bus, 'action', { signal: AbortSignal.timeout(20000) })
  onTestFinished(() => actions.return())
  const events = []
  function onEvent(event) {
    events.push(event)
    if (event.type === 'committed') {
      const { fact } = event.record
      if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type))
        bus.emit('action', fact)
    } else if (event.type.startsWith('video/') || (event.type === 'approval/pending' && event.item)) {
      bus.emit('action', event)
    }
  }
  async function next(type) {
    const [action] = (await actions.next()).value
    expect(action.type, action.code).toBe(type)
    return action
  }
  let host
  const request = (kind, params) => host.request(kind, { sessionId, ...params })
  async function open() {
    await host?.close()
    host = await createDesktopHost({ workspace, home, runtime }, onEvent)
    return request('open')
  }
  onTestFinished(() => host?.close())
  await open()
  return { home, workspace, events, requests, next, request, open }
}

function expectVideoRequests(requests) {
  expect(requests).toHaveLength(3)
  const [first, second, third] = requests
  expect(first.prompt_cache_key).toMatch(/\S/)
  for (const body of requests) {
    expect(body).toMatchObject({
      model: selection.model, stream: true, store: false, parallel_tool_calls: false,
      include: ['reasoning.encrypted_content'], prompt_cache_key: first.prompt_cache_key,
      tools: expect.arrayContaining([
        { type: 'video_read', execution: 'client' },
        expect.objectContaining({type:'function',name:'read_file'}),
      ]),
    })
    expect(body.tools.filter(t=>t.type==='video_read')).toHaveLength(1)
    expect(body.tools.some(t=>['video_metadata','video_read'].includes(t.name))).toBe(false)
    expect(body.instructions).toContain('timestamps')
    expect(body).not.toHaveProperty('previous_response_id')
  }
  expect(first.input).toEqual([{
    role: 'user',
    content: [{ type: 'input_text', text }, { type: 'input_video_reference', execution: 'client', video_id: videoId }],
  }])
  expect(second.input).toEqual([...first.input, meta, {
    type: 'video_metadata_call_output', call_id: 'probe', execution: 'client',
    output: { duration_seconds: 6, width: 640, height: 360, source_fps: 24, has_audio: true },
  }])
  expect(third.input).toEqual([...second.input, read, {
    type: 'video_read_call_output', call_id: 'sample', execution: 'client', status: 'completed',
    output: {
      frames: media.frames.map((frame) => ({ timestamp_seconds: frame.timestampSeconds, image_url: frame.imageUrl })),
      audio: { start_seconds: 1, audio_url: media.audio.audioUrl },
    },
  }])
}

async function expectVideoHistory(f, saved) {
  expect(saved).toMatchObject({ live: null, pending: [], completedCount: 1, usageIssue: null })
  expect(saved.events.at(-1).fact).toMatchObject({ type: 'turn/end', inputId, answer })
  const results = saved.events.filter(({ fact }) => fact.type === 'tool/result')
  expect(results.map(({ fact }) => [fact.callId, JSON.parse(fact.outputPreview)])).toEqual([
    ['probe', metadata],
    ['sample', { startSeconds: 1, endSeconds: 2, frames: 2, audio: true }],
  ])
  const start = saved.events.find(({ fact }) => fact.type === 'turn/start').revision
  const steps = [start, ...results.map((r) => r.revision)]
  const page = await f.request('usage/requests')
  expect(page.totalRequests).toBe(3)
  const rows = page.rows.toSorted((a, b) => a.step - b.step)
  expect(rows).toHaveLength(3)
  for (const [i, row] of rows.entries()) {
    const { input_tokens: input, output_tokens: output, input_tokens_details } = usage[i]
    const cacheRead = input_tokens_details.cached_tokens
    expect(row).toMatchObject({
      inputId, start, step: steps[i], purpose: 'turn', outcome: i === 2 ? 'end' : 'tools',
      ...selection, protocol: 'openai-responses',
      attempts: [{ attempt: 1, state: 'complete', input, output, cacheRead, cacheMiss: input - cacheRead }],
    })
  }
  expect(saved.usage).toMatchObject({
    steps: 3, attempts: 3, knownInputTokens: 4608, outputTokens: 31,
    cacheReadTokens: 2304, cacheMissTokens: 2304, cacheHitRate: 0.5,
  })
  const logs = (await readdir(f.home, { recursive: true })).filter((name) => name.endsWith('.jsonl'))
  const raw = (await Promise.all(logs.map((name) => readFile(path.join(f.home, name), 'utf8')))).join('\n')
  expect(raw).toContain(answer)
  expect(raw).toContain('tool/result')
  expect(raw).not.toMatch(/data:(image|audio)\//)
  expect(JSON.stringify(f.events)).not.toMatch(/data:(image|audio)\//)
}

it('reads metadata, frames and audio over three measured steps, then resumes ordinary text without video tools', async () => {
  const f = await fixture([meta, read, message(answer), message('Text only.')])
  await f.request('submit', submission)
  const probe = await f.next('video/read')
  expect(probe).toMatchObject({ sessionId, inputId, token: expect.stringMatching(/\S/) })
  expect(probe.call).toEqual({ kind: 'metadata', callId: 'probe', videoId })
  expect(f.requests).toHaveLength(1)
  await expect(f.request('video/return', { inputId, token: probe.token, data: metadata })).resolves.toBe(true)

  const sample = await f.next('video/read')
  expect(sample).toMatchObject({ sessionId, inputId, token: expect.stringMatching(/\S/) })
  expect(sample.token).not.toBe(probe.token)
  expect(sample.call).toEqual({
    kind: 'read', callId: 'sample', videoId, startSeconds: 1, endSeconds: 2,
    modalities: ['frames', 'audio'], frames: { fps: 2 }, compression: 0.5,
  })
  expect(f.requests).toHaveLength(2)
  await expect(f.request('video/return', { inputId, token: sample.token, data: media })).resolves.toBe(true)
  expect(await f.next('turn/end')).toMatchObject({ inputId, answer })
  expectVideoRequests(f.requests)

  await expectVideoHistory(f, await f.open())
  await expect(f.request('submit', submission)).resolves.toMatchObject({ status: 'completed' })
  expect(f.requests).toHaveLength(3)

  await f.request('submit', { inputId: 'plain', text: 'Reply with text only.', selection })
  expect(await f.next('turn/end')).toMatchObject({ inputId: 'plain', answer: 'Text only.' })
  expect(f.requests).toHaveLength(4)
  const plain = f.requests[3]
  expect(plain.model).toBe(selection.model)
  expect(plain.tools).toContainEqual(expect.objectContaining({ type: 'function', name: 'read_file' }))
  expect(JSON.stringify(plain.tools ?? [])).not.toMatch(/video_read|video_metadata/)
  expect(JSON.stringify(plain.input)).not.toMatch(
    /input_video_reference|video_(read|metadata)_call|data:(image|audio)\//,
  )
}, 30000)

it('carries the previous read_file receipt into the next video request', async () => {
  const filename = 'cue.txt'
  const marker = 'cue-' + randomUUID()
  const lookup = {
    type: 'function_call', id: 'fc_cue', call_id: 'cue', name: 'read_file',
    arguments: JSON.stringify({ path: filename }), status: 'completed',
  }
  const f = await fixture([lookup, message('I checked the cue sheet.'), message(answer)])
  await writeFile(path.join(f.workspace, filename), marker)
  await f.request('submit', { inputId: 'lookup', text: 'Read cue.txt before we watch the clip.', selection })
  expect(await f.next('turn/end')).toMatchObject({ inputId: 'lookup', answer: 'I checked the cue sheet.' })
  expect(f.requests).toHaveLength(2)
  expect(f.requests[0].tools).toContainEqual(expect.objectContaining({ type: 'function', name: 'read_file' }))
  const receipt = f.requests[1].input.at(-1)
  expect(receipt).toMatchObject({ type: 'function_call_output', call_id: lookup.call_id })
  expect(JSON.stringify(receipt.output)).toContain(marker)

  await f.request('submit', submission)
  expect(await f.next('turn/end')).toMatchObject({ inputId, answer })
  expect(f.requests).toHaveLength(3)
  const video = f.requests[2]
  expect(video.tools.filter(t=>t.type!=='function')).toEqual([{ type: 'video_read', execution: 'client' }])
  expect(video.tools).toContainEqual(expect.objectContaining({type:'function',name:'read_file'}))
  expect(JSON.stringify(video.input)).toContain(marker)
}, 30000)

it('rejects foreign session, input and replayed returns without consuming the outstanding read', async () => {
  const f = await fixture([meta, read, message(answer)])
  await f.request('submit', submission)
  const { token } = await f.next('video/read')
  const reply = { inputId, token, data: metadata }
  for (const mismatch of [{ sessionId: 'other' }, { inputId: 'video:' + randomUUID() }, { token: randomUUID() }]) {
    await expect(f.request('video/return', { ...reply, ...mismatch })).rejects.toMatchObject({
      code: 'VIDEO_READ_CLOSED',
    })
  }
  await expect(f.request('video/return', reply)).resolves.toBe(true)
  const sample = await f.next('video/read')
  await expect(f.request('video/return', reply)).rejects.toMatchObject({ code: 'VIDEO_READ_CLOSED' })
  const clip = { inputId, token: sample.token, data: media }
  await expect(f.request('video/return', clip)).resolves.toBe(true)
  expect(await f.next('turn/end')).toMatchObject({ inputId, answer })
  await expect(f.request('video/return', clip)).rejects.toMatchObject({ code: 'VIDEO_READ_CLOSED' })
  expect(f.requests).toHaveLength(3)
}, 30000)

it('stops a pending media read, releases its token and discards a late reply', async () => {
  const f = await fixture([read])
  await f.request('submit', submission)
  const { token } = await f.next('video/read')
  const stopped = await f.request('cancel', { inputId })
  expect(await f.next('video/release')).toMatchObject({ sessionId, inputId, token })
  await expect(f.request('video/return', { inputId, token, data: media })).rejects.toMatchObject({
    code: 'VIDEO_READ_CLOSED',
  })
  const saved = await f.open()
  expect(f.requests).toHaveLength(1)
  expect.soft(stopped, stopped.code).toMatchObject({ inputId, status: 'stopped' })
  expect.soft(saved.events.at(-1).fact).toMatchObject({ type: 'turn/stopped', inputId })
  expect(await f.next('turn/stopped')).toMatchObject({ inputId })
}, 30000)

it('persists a stopped turn when the host closes during a read without an explicit cancel', async () => {
  const f = await fixture([read])
  await f.request('submit', submission)
  const { token, call } = await f.next('video/read')
  expect(call).toMatchObject({ kind: 'read', callId: read.call_id })
  const saved = await f.open()
  expect(f.requests).toHaveLength(1)
  expect.soft(saved.events.at(-1).fact).toMatchObject({ type: 'turn/stopped', inputId })
  expect.soft(saved).toMatchObject({ live: null, pending: [], unconfirmed: null })
  await expect(f.request('video/return', { inputId, token, data: media })).rejects.toMatchObject({
    code: 'VIDEO_READ_CLOSED',
  })
}, 30000)

it('applies a steer to the same video turn without waiting for or replaying an unseen answer', async () => {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const steer = { steerId: 'timing', text: 'Report the timestamp in milliseconds.' }
  const revised = 'The light turns on at 1500 ms with a beep.'
  const f = await fixture([
    read,
    async (res) => {
      entered.resolve()
      await resume.promise
      if (!res.destroyed) complete(res, message(answer), usage[1])
    },
    message(revised),
  ])
  try {
    await f.request('submit', submission)
    const { token } = await f.next('video/read')
    await f.request('video/return', { inputId, token, data: media })
    await entered.promise
    expect(f.requests[1].input.at(-1)).toMatchObject({ type: 'video_read_call_output', call_id: read.call_id })
    expect(f.requests).toHaveLength(2)
    await expect(f.request('steer', steer)).resolves.toMatchObject({ inputId, status: 'pending' })
    // The second response has not emitted any text. The redirected request
    // must finish while the original answer is still held by the server.
    expect(await f.next('turn/end')).toMatchObject({ inputId, answer: revised })
  } finally {
    resume.resolve()
  }
  expect(f.requests).toHaveLength(3)
  const original = f.requests[1].input
  const next = f.requests[2].input
  expect(next.slice(0, original.length)).toEqual(original)
  expect(next.slice(original.length).map(({ role, content }) => [
    role, typeof content === 'string' ? content : content.map((part) => part.text).join(''),
  ])).toEqual([['user', steer.text]])
  expect(f.events.filter(e => e.type === 'video/read')).toHaveLength(1)
  const saved = await f.open()
  expect(saved).toMatchObject({
    live: null, pending: [], completedCount: 1, steering: [{ ...steer, inputId, status: 'applied' }],
    usage: { attempts: 3, reportedAttempts: 2, knownInputTokens: 3072, outputTokens: 20 },
  })
  expect(saved.events.at(-1).fact).toMatchObject({ type: 'turn/end', inputId, answer: revised })
  expect(JSON.stringify(saved.events)).not.toContain(answer)
  expect(f.requests).toHaveLength(3)
}, 30000)

it.each(['SSE', 'JSON'])('keeps usage for an incomplete %s video response without retrying', async (format) => {
  const response = {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [read],
    usage: { input_tokens: 3000, input_tokens_details: { cached_tokens: 2000 }, output_tokens: 17 },
  }
  const f = await fixture([(res) => {
    if (format === 'JSON') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(response))
    } else {
      stream(res)({ type: 'response.incomplete', response })
      res.end()
    }
  }])
  await f.request('submit', submission)
  expect(await f.next('turn/failed')).toMatchObject({ inputId, code: 'VIDEO_PROVIDER_FAILED' })
  const saved = await f.open()
  expect(f.requests).toHaveLength(1)
  expect(f.events.some((e) => e.type === 'video/read')).toBe(false)
  const page = await f.request('usage/requests')
  expect(page.totalRequests).toBe(1)
  expect.soft(page.rows).toMatchObject([{
    inputId, purpose: 'turn', outcome: 'failed',
    attempts: [{ attempt: 1, state: 'complete', input: 3000, cacheRead: 2000, cacheMiss: 1000, output: 17, total: 3017 }],
  }])
  expect.soft(saved.usage).toMatchObject({
    steps: 1, attempts: 1, knownInputTokens: 3000, cacheReadTokens: 2000, cacheMissTokens: 1000,
    outputTokens: 17, totalTokens: 3017,
  })
}, 30000)

it.each([
  ['ask-all', 'TOOL_APPROVAL_DENIED'],
  ['scoped', 'VIDEO_READ_UNAVAILABLE'],
])('returns only a diagnostic for a denied or unavailable read under %s', async (approval, errorCode) => {
  const f = await fixture([read, message('No sample was available.')])
  await f.request('submit', { ...submission, approval })
  if (approval === 'ask-all') {
    const { item } = await f.next('approval/pending')
    expect(item).toMatchObject({ inputId, callId: 'sample', tool: 'video_read', effect: 'read' })
    await f.request('approval/decide', { token: item.token, decision: 'deny', repeat: 'once' })
  } else {
    const { token } = await f.next('video/read')
    await f.request('video/return', { inputId, token, data: null })
  }
  expect(await f.next('turn/end')).toMatchObject({ inputId, answer: 'No sample was available.' })
  expect(f.events.filter((e) => e.type === 'video/read')).toHaveLength(approval === 'ask-all' ? 0 : 1)
  const saved = await f.request('open')
  expect(saved.events.find((e) => e.fact.type === 'tool/result').fact).toMatchObject({ callId: 'sample', errorCode })
  expect(f.requests).toHaveLength(2)
  expect(f.requests[1].input.at(-1)).toEqual({
    type: 'video_read_call_output', call_id: 'sample', execution: 'client',
    status: 'completed', output: 'The requested video data is unavailable.',
  })
  expect(JSON.stringify(f.requests)).not.toMatch(/data:(image|audio)\//)
}, 30000)

const refusal = { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Declined.' }] }
it.each([
  ['a model refusal', refusal, 'MODEL_REFUSED'],
  ['a call naming a different video', { ...read, video_id: randomUUID() }, 'INVALID_CALL'],
  ['an HTTP 400 rejecting the video tool', null, 'VIDEO_ROUTE_UNAVAILABLE'],
])('stops on %s without retrying or reading any media', async (_, response, code) => {
  const f = await fixture([response])
  await f.request('submit', submission)
  expect(await f.next('turn/failed')).toMatchObject({ inputId, code })
  expect(f.requests).toHaveLength(1)
  expect(f.requests[0].tools.filter(t=>t.type!=='function')).toEqual([{ type: 'video_read', execution: 'client' }])
  expect(f.requests[0].tools.some(t=>['video_read','video_metadata'].includes(t.name))).toBe(false)
  expect(JSON.stringify(f.requests)).not.toMatch(/data:(image|audio)\//)
  expect(f.events.some((e) => e.type === 'video/read')).toBe(false)
}, 30000)

it('preserves a normal file read and its receipt between two native video responses', async()=>{
  const marker='turn-'+randomUUID()
  const lookup={type:'function_call',id:'fc_read',call_id:'read-guide',name:'read_file',arguments:JSON.stringify({path:'reference.md'}),status:'completed'}
  const f=await fixture([meta,lookup,read,message(answer)])
  await writeFile(path.join(f.workspace,'reference.md'),marker)
  await f.request('submit',submission)
  const probe=await f.next('video/read')
  await f.request('video/return',{inputId,token:probe.token,data:metadata})
  const sample=await f.next('video/read')
  expect(f.requests).toHaveLength(3)
  expect(f.requests[2].input.at(-1)).toMatchObject({type:'function_call_output',call_id:lookup.call_id})
  expect(f.requests[2].input.at(-1).output).toContain(marker)
  await f.request('video/return',{inputId,token:sample.token,data:media})
  expect(await f.next('turn/end')).toMatchObject({inputId,answer})
  const final=f.requests.at(-1)
  expect(final.input.slice(0,-2)).toEqual(f.requests[2].input)
  expect(final.input.at(-1)).toMatchObject({type:'video_read_call_output',call_id:read.call_id})
  const saved=await f.open()
  expect(JSON.stringify(saved.events)).not.toMatch(/data:(image|audio)\//)
  expect(saved.usage.attempts).toBe(4)
},30000)

it.each([
  ['audio_too_large',400,'VIDEO_MEDIA_LIMIT'],
  ['context_length_exceeded',400,'VIDEO_CONTEXT_LIMIT'],
  ['unclassified_parameter',400,'VIDEO_PROVIDER_FAILED'],
  ['invalid_token',401,'VIDEO_AUTH_REQUIRED'],
])('preserves the failure category of %s without sending the file again',async(code,status,expected)=>{
  const f=await fixture([res=>{
    res.writeHead(status,{'content-type':'application/json'})
    res.end(JSON.stringify({error:{code,message:'untrusted-details'}}))
  }])
  await f.request('submit',submission)
  expect(await f.next('turn/failed')).toMatchObject({inputId,code:expected})
  expect(f.requests).toHaveLength(1)
  expect(JSON.stringify(f.events)).not.toContain('untrusted-details')
},30000)

it('removes the refused live video id when sending the same text without media',async()=>{
  const f=await fixture([message('Text only.')],'a-text-model')
  let refusal
  try{await f.request('submit',{...submission,selection:{profile:null,model:'a-text-model'}})}
  catch(e){refusal=e}
  expect(refusal.code).toBe('VIDEO_ROUTE_UNAVAILABLE')
  expect(refusedBeforeAdmission('submit',{ok:false,error:{code:'TRANSPORT_LOST'}})).toBe(false)
  expect(refusedBeforeAdmission('submit',{ok:false,error:refusal})).toBe(true)
  await f.request('submit',{text,inputId:'new-plain',selection:{profile:null,model:'a-text-model'}})
  expect(await f.next('turn/end')).toMatchObject({inputId:'new-plain',answer:'Text only.'})
  expect(f.requests).toHaveLength(1)
  expect(JSON.stringify(f.requests[0].input)).not.toMatch(/input_video_reference/)
},30000)

it('requires the attached video, input ID and open session to match before admission', async () => {
  const f = await fixture([])
  for (const mismatch of [{ inputId: 'video:' + randomUUID() }, { sessionId: 'other' }, { videoId: undefined }]) {
    await expect(f.request('submit', { ...submission, ...mismatch })).rejects.toMatchObject({
      code: 'VIDEO_SOURCE_MISSING',
    })
  }
  expect(f.requests).toEqual([])
  expect(f.events.some((e) => e.type === 'video/read')).toBe(false)
}, 30000)

it('rejects video on an unsupported Responses model before any HTTP or reader call', async () => {
  const model = 'gpt-6.3-astra-preview'
  const f = await fixture([], model)
  await expect(f.request('submit', { ...submission, selection: { profile: null, model } }))
    .rejects.toMatchObject({ code: 'VIDEO_ROUTE_UNAVAILABLE' })
  expect(await f.request('open')).toMatchObject({ pending: [], events: [] })
  expect(f.requests).toEqual([])
  expect(f.events.some((e) => e.type === 'video/read')).toBe(false)
}, 30000)

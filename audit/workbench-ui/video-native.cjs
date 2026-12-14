// Real composer, renderer decoder and desktop host. Only the Responses peer is synthetic.
const { app, nativeImage } = require('electron')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const { createServer } = require('node:http')
const path = require('node:path')
const { json } = require('node:stream/consumers')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { isDeepStrictEqual: same } = require('node:util')

const {
  IH_NEO_QA_FOLDER: dir,
  IH_NEO_QA_SOURCE: repo,
  IH_NEO_QA_MODE: mode,
  IH_CONFIG_DIR: config,
} = process.env
const sessionId = 'movie-ui'
const model = 'gpt-6.3-astra'
const protocol = 'openai-responses'
const name = 'signal.webm'
const question = '請描述影片左上角的顏色變化，標明時間，並確認有沒有聲音。'
const answer = '左上角在 0.5 秒時是綠色，1 秒時是藍色。這段有持續的單音。'
const metadata = { durationSeconds: 2.4, width: 192, height: 128, sourceFps: null, hasAudio: true }
const segment = { startSeconds: 0.5, endSeconds: 1.5, frames: 2, audio: true }
const usage = [
  { input: 1024, cacheRead: 0, output: 7 },
  { input: 1536, cacheRead: 1024, output: 11 },
  { input: 2048, cacheRead: 1280, output: 13 },
]
const totals = {
  steps: 3, attempts: 3, knownInputTokens: 4608, cacheReadTokens: 2304, cacheMissTokens: 2304,
  outputTokens: 31, totalTokens: 4639, cacheHitRate: 0.5,
}

// Never put a raw assertion diff, renderer contents or a request in the report.
class AuditError extends Error {}
function check(ok, reason) {
  if (!ok) throw new AuditError(reason)
}
function fields(actual, expected, reason) {
  for (const [key, value] of Object.entries(expected))
    check(same(actual?.[key], value), reason + ' / ' + key)
}

// Runs in the test window. The independent audio decode supplies the reference for
// [0.5, 1.5) only. The File itself enters the application through the file input.
async function selectRecording(recordings, name, question) {
  const [source] = await recordings()
  const file = new File([source], name, { type: 'video/webm' })
  const header = new Uint8Array(await file.slice(0, 48).arrayBuffer())
  const prefix = btoa(String.fromCharCode(...header))
  const audio = await new OfflineAudioContext(1, 1, 24_000).decodeAudioData(await file.arrayBuffer())
  const left = audio.getChannelData(0)
  const right = audio.getChannelData(1)
  const samples = new Float32Array(24_000)
  for (let i = 0; i < samples.length; i++)
    samples[i] = (left[12_000 + i] + right[12_000 + i]) * 16384

  const box = document.querySelector('.session-composer .composer-input')
  box.focus()
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, question)
  box.dispatchEvent(new Event('input', { bubbles: true }))
  const input = document.querySelector('.session-composer input[type=file]')
  const transfer = new DataTransfer()
  transfer.items.add(file)
  input.files = transfer.files
  input.dispatchEvent(new Event('change', { bubbles: true }))
  return { prefix, samples }
}

function decode(url, mime) {
  const prefix = 'data:' + mime + ';base64,'
  check(typeof url === 'string' && url.startsWith(prefix), 'Expected inline ' + mime)
  const data = url.slice(prefix.length)
  const bytes = Buffer.from(data, 'base64')
  check(bytes.length > 0 && bytes.toString('base64') === data, 'Invalid base64 for ' + mime)
  check(!bytes.includes(Buffer.from(reference.prefix, 'base64')), 'Embedded WebM in ' + mime)
  return bytes
}

function frame(url, phase) {
  const png = typeof url === 'string' && url.startsWith('data:image/png;')
  const mime = png ? 'image/png' : 'image/jpeg'
  const bytes = decode(url, mime)
  const signature = png
    ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.subarray(-8, -4).toString() === 'IEND'
    : bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9
  check(signature, 'Frame signature does not match ' + mime)
  const image = nativeImage.createFromBuffer(bytes)
  check(!image.isEmpty() && same(image.getSize(), { width: 192, height: 128 }), 'Invalid decoded frame')
  // NativeImage bitmaps on Windows are BGRA. Sample the center of each quadrant.
  const pixels = image.toBitmap()
  const colors = [[0, 0, 255], [0, 255, 0], [255, 0, 0], [0, 255, 255]]
  for (let i = 0; i < 4; i++) {
    const x = 48 + (i % 2) * 96
    const y = 32 + Math.floor(i / 2) * 64
    const p = (y * 192 + x) * 4
    const matches = colors[(phase + i) % 4].every((v, c) => Math.abs(pixels[p + c] - v) <= 24)
    check(pixels[p + 3] === 255 && matches, 'Wrong quadrant in video frame ' + phase)
  }
  return mime
}

function wave(url, samples) {
  const wav = decode(url, 'audio/wav')
  const u32 = (p) => wav.readUInt32LE(p)
  const u16 = (p) => wav.readUInt16LE(p)
  check(
    wav.length === 44 + 48_000 && wav.toString('latin1', 0, 4) === 'RIFF' && u32(4) === wav.length - 8 &&
      wav.toString('latin1', 8, 16) === 'WAVEfmt ' && u32(16) === 16 && u16(20) === 1 && u16(22) === 1 &&
      u32(24) === 24_000 && u32(28) === 48_000 && u16(32) === 2 && u16(34) === 16 &&
      wav.toString('latin1', 36, 40) === 'data' && u32(40) === 48_000,
    'Expected one second of mono PCM16 WAV',
  )
  let peak = 0
  for (let i = 0; i < 24_000; i++) {
    const sample = wav.readInt16LE(44 + i * 2)
    check(Math.abs(sample - samples[i]) <= 1, 'Wrong audio slice at sample ' + i)
    peak = Math.max(peak, Math.abs(sample))
  }
  check(peak > 8000, 'Missing synthesized tone')
}

let reference, videoId, imageTypes, failure
let wire = 0
let sending = false
let stage = 'isolated loopback setup'

function checkSourceAbsent(text) {
  const header = Buffer.from(reference.prefix, 'base64')
  const markers = [name, reference.prefix, header.toString('base64url'), header.toString('hex'), [...header].join(',')]
  check(!markers.some((value) => text.includes(value)) && !/data:video\/|video\/webm|blob:|file:\/\//i.test(text),
    'Unexpected original WebM, filename or local URL')
}

function respond(body, step) {
  fields(body, {
    model, store: false, stream: true, parallel_tool_calls: false, include: ['reasoning.encrypted_content'],
  }, 'Responses request')
  check(!('previous_response_id' in body), 'Unexpected provider-side history')
  check(same(body.tools.filter((t) => t.type !== 'function'), [{ type: 'video_read', execution: 'client' }]) &&
    !body.tools.some((t) => ['video_read', 'video_metadata'].includes(t.name)), 'Missing native video tool')
  const { input, ...envelope } = body
  checkSourceAbsent(JSON.stringify(body))
  check(!/data:(image|audio)\/|[A-Za-z0-9+/_-]{1024}/i.test(JSON.stringify(envelope)),
    'Unexpected media outside the input')

  if (step === 1) {
    videoId = input[0]?.content?.[1]?.video_id
    check(typeof videoId === 'string' && /^[a-f0-9-]{36}$/.test(videoId), 'Missing opaque client reference')
  }
  const video = { execution: 'client', video_id: videoId }
  const probe = { type: 'video_metadata_call', id: 'vm_1', call_id: 'probe', status: 'completed', ...video }
  const read = {
    type: 'video_read_call', id: 'vr_2', call_id: 'sample', status: 'completed', ...video,
    start_seconds: segment.startSeconds, end_seconds: segment.endSeconds,
    modalities: ['frames', 'audio'], frames: { fps: 2 },
  }
  const expected = [{
    role: 'user',
    content: [{ type: 'input_text', text: question }, { type: 'input_video_reference', ...video }],
  }]
  // This WebM deliberately omits DefaultDuration. Sampling fps is not the source fps.
  if (step >= 2) expected.push(probe, {
    type: 'video_metadata_call_output', call_id: 'probe', execution: 'client',
    output: 'Incomplete video metadata (null means unknown). ' + JSON.stringify({
      duration_seconds: 2.4, width: 192, height: 128, source_fps: null, has_audio: true,
    }),
  })
  if (step === 3) {
    const { frames, audio } = input.at(-1)?.output ?? {}
    check(frames?.length === 2 && audio?.audio_url, 'Missing frames or audio')
    expected.push(read, {
      type: 'video_read_call_output', call_id: 'sample', execution: 'client', status: 'completed',
      output: {
        frames: [0.5, 1].map((timestamp_seconds, i) => ({ timestamp_seconds, image_url: frames[i].image_url })),
        audio: { start_seconds: 0.5, audio_url: audio.audio_url },
      },
    })
    imageTypes = frames.map((item, i) => frame(item.image_url, i + 1))
    wave(audio.audio_url, reference.samples)
  }
  check(same(input, expected), 'Unexpected input, call or receipt at step ' + step)
  if (step === 1) return probe
  if (step === 2) return read
  return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] }
}

const peer = createServer(async (req, res) => {
  const step = ++wire
  try {
    check(sending && step <= 3, 'Unexpected model request before send or after completion')
    check(req.method === 'POST' && req.url === '/v1/responses', 'Unexpected loopback route')
    const item = respond(await json(req), step)
    const { input, cacheRead, output } = usage[step - 1]
    const response = {
      status: 'completed', output: [item],
      usage: {
        input_tokens: input, input_tokens_details: { cached_tokens: cacheRead },
        output_tokens: output, total_tokens: input + output,
      },
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (event) => res.write('data: ' + JSON.stringify(event) + '\n\n')
    if (step === 3) send({ type: 'response.output_text.delta', delta: answer })
    send({ type: 'response.completed', response })
    res.end()
  } catch (error) {
    failure ??= error instanceof AuditError ? error : new AuditError('Malformed request at step ' + step)
    res.writeHead(400).end()
  }
})

function verifyHistory(saved, page) {
  fields(saved, { sessionId, inputCount: 1, completedCount: 1, live: null, pending: [], usageIssue: null },
    'Session did not finish exactly once')
  const records = JSON.stringify([saved.events, page])
  checkSourceAbsent(records)
  check(!/data:(image|audio)\/|image_url|audio_url/i.test(records), 'Inline media in session or usage')
  const byType = (type) => saved.events.filter((r) => r.fact.type === type)
  const inputId = 'video:' + videoId
  const admitted = byType('input/admitted')
  const starts = byType('turn/start')
  const ends = byType('turn/end')
  check(admitted.length === 1 && starts.length === 1 && ends.length === 1, 'Repeated or lost video turn')
  fields(admitted[0].fact, { inputId, text: question }, 'Video input')
  fields(ends[0].fact, { inputId, answer }, 'Final answer')
  const calls = byType('tool/request')
  const results = byType('tool/result')
  check(calls.length === 2 && results.length === 2, 'Expected two video tool calls and results')
  for (const [i, callId] of ['probe', 'sample'].entries()) {
    const request = calls[i]
    check(request.fact.inputId === inputId && request.fact.calls.length === 1, 'Unexpected video tool batch')
    fields(request.fact.calls[0], { id: callId, name: i ? 'video_read' : 'video_metadata' }, 'Video tool')
    const { fact } = results[i]
    fields(fact, { inputId, callId, request: request.revision }, 'Video tool receipt')
    check(!fact.errorCode && same(JSON.parse(fact.outputPreview), i ? segment : metadata),
      'Wrong stored receipt for ' + callId)
  }

  fields(saved.usage, totals, 'Session usage')
  check(page.totalRequests === 3 && page.rows.length === 3, 'Wrong number of usage receipts')
  const start = starts[0].revision
  const steps = [start, ...results.map((r) => r.revision)]
  const rows = page.rows.toSorted((a, b) => a.step - b.step)
  for (const [i, row] of rows.entries()) {
    const { input, output, cacheRead } = usage[i]
    fields(row, {
      inputId, start, step: steps[i], profile: 'control', protocol, model,
      purpose: 'turn', outcome: i === 2 ? 'end' : 'tools',
    }, 'Usage route or step')
    check(row.attempts.length === 1, 'Unexpected model retry')
    fields(row.attempts[0], {
      attempt: 1, state: 'complete', input, output, cacheRead, cacheMiss: input - cacheRead, total: input + output,
    }, 'Usage attempt ' + (i + 1))
  }
  check(saved.birth && Number.isSafeInteger(saved.headRevision), 'Missing session identity or revision')
  return { birth: saved.birth, revision: saved.headRevision, steps }
}

async function verify(contents, recordings) {
  const ui = (fn, ...args) => contents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const wait = async (fn, label) => {
    const deadline = Date.now() + 25_000
    do {
      if (failure) throw failure
      if (await fn()) return
      await delay(60)
    } while (Date.now() < deadline)
    throw new AuditError('Missing ' + label + ' after ' + wire + ' requests')
  }
  const snap = async (file) => {
    stage = 'capture ' + file
    await ui(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))
    await delay(120)
    const screenshot = await contents.capturePage()
    check(!screenshot.isEmpty(), 'Empty window capture')
    await fs.writeFile(path.join(dir, file), screenshot.toPNG(), { flag: 'wx' })
  }
  const result = async (capture = false) => {
    await wait(() => ui((question, answer) => {
      const visible = (selector, text) => [...document.querySelectorAll('.timeline ' + selector)]
        .some((el) => el.getClientRects().length && el.innerText.includes(text))
      return document.querySelector('.composer-input:not(:disabled)')?.value === '' &&
        document.querySelector('[data-action=composer-primary]')?.ariaLabel === '送出訊息' &&
        !document.querySelector('.neo-video-attachment,.neo-pending-receipt') &&
        visible('.timeline-user', '[影片附件] ' + question) && visible('.timeline-assistant', answer)
    }, question, answer), 'video question, final answer and cleared composer')
    if (capture) await snap('video-result.png')
    stage = capture ? 'verify original receipts' : 'verify reopened receipts'
    const saved = await ui((sessionId) => window.neo.request('open', { sessionId }), sessionId)
    const page = await ui((sessionId) => window.neo.request('usage/requests', { sessionId }), sessionId)
    return verifyHistory(saved, page)
  }

  stage = 'workbench launch'
  await wait(() => ui(() => !!document.querySelector('.session-composer .composer-input:not(:disabled)') &&
    !!document.querySelector('.session-composer .composer-add:not(:disabled)')), 'ready composer')
  const info = await ui(() => window.neo.request('bootstrap'))
  fields(info, { initialSession: sessionId, profile: 'control', model }, 'Launch selection')
  stage = 'synthesize, decode and attach WebM'
  reference = await contents.executeJavaScript(
    '(' + selectRecording + ')(' + recordings + ',' + JSON.stringify(name) + ',' + JSON.stringify(question) + ')',
    true,
  )
  check(reference.samples?.length === 24_000 && reference.prefix?.length === 64, 'Incomplete reference signal')
  await wait(() => ui((name, question) => {
    const card = document.querySelector('.neo-video-attachment')
    return card?.querySelector('b')?.innerText === name && card.innerText.includes('2.4 秒 · 192 × 128') &&
      card.innerText.includes('畫面與聲音') && document.querySelector('.composer-input')?.value === question &&
      !!document.querySelector('[data-action=composer-primary][aria-label="送出訊息"]:not(:disabled)')
  }, name, question), 'directly sendable video with sound').catch(async error=>{
    const observed=await ui(async (name,question)=>{
      const card=document.querySelector('.neo-video-attachment')
      const directory=await window.neo.request('models',{}).catch(()=>null)
      const button=document.querySelector('[data-action=composer-primary]')
      return {
        file:card?.querySelector('b')?.innerText===name,
        size:card?.textContent.includes('192 × 128'),duration:card?.textContent.includes('2.4 秒'),
        sound:card?.textContent.includes('畫面與聲音'),
        candidate:directory?.choices?.some(c=>c.videoInput&&c.profile==='control'),
        decoded:!card?.innerText.includes('解碼'),prompt:document.querySelector('.composer-input')?.value===question,
        action:button?.getAttribute('aria-label')==='送出訊息',enabled:!!button&&!button.disabled,
      }
    },name,question)
    throw new AuditError(error.message+' '+JSON.stringify(observed))
  })
  check(await ui(() => !document.querySelector('.neo-frame-grid,.neo-frames,.neo-draft-image')),
    'Unexpected manual frame picker')
  await snap('video-draft.png')
  check(wire === 0, 'The draft triggered a model request')
  stage = 'send, decode and verify receipts'
  sending = true
  await ui(() => document.querySelector('[data-action=composer-primary][aria-label="送出訊息"]').click())
  const first = await result(true)
  sending = false
  check(wire === 3, 'Expected exactly three model requests')

  stage = 'reload and verify receipts'
  const loaded = once(contents, 'did-finish-load', { signal: AbortSignal.timeout(20_000) })
  contents.reload()
  await loaded
  const reopened = await result()
  check(same(first, reopened), 'Session or receipt revisions changed after reload')
  reference = undefined
  if (failure) throw failure
  check(wire === 3, 'Reload resubmitted the video')
  const { mode, packaged, electron, node, source } = info.build
  return {
    build: { mode, packaged, electron, node, source: { commit: source.commit, dirty: source.dirty } },
    model, protocol, wire,
    video: {
      metadata, segment, timestamps: [0.5, 1], imageTypes, audio: 'mono PCM16 WAV, 24000 Hz',
      originalUploaded: false, manualPicking: false,
    },
    answer, usage: totals, requests: usage, reopened: { completed: 1, replayed: 0 },
  }
}

async function finish(error) {
  peer.close()
  peer.closeAllConnections()
  try {
    if (error) {
      const reason = error instanceof AuditError ? error.message : 'Unexpected failure'
      await fs.writeFile(path.join(dir, 'error.txt'), stage + ' / requests ' + wire + ' / ' + reason + '\n',
        { flag: 'wx' })
    }
  } finally {
    app.quit()
  }
}

;(async () => {
  for (const [folder, expected] of [
    [config, 'settings'], [process.env.IH_NEO_HOME, 'state'], [process.env.IH_NEO_DESKTOP_HOME, 'profile'],
  ]) check(path.resolve(folder) === path.resolve(dir, expected), 'Expected isolated QA paths')
  process.env.NO_PROXY = '127.0.0.1'
  delete process.env.IH_NEO_SEARCH_ENDPOINT
  delete process.env.QA_MOVIE_UI
  const { recordings } = await import(pathToFileURL(path.join(repo, 'audit/fixtures/media-recordings.mjs')))
  peer.listen(0, '127.0.0.1')
  await once(peer, 'listening')
  const control = {
    protocol, displayName: '本機影片驗收',
    baseURL: 'http://127.0.0.1:' + peer.address().port + '/v1',
    apiKeyEnv: 'QA_MOVIE_UI', models: [{ id: model, protocol }],
  }
  const llm = { providers: { control }, defaultModel: { provider: 'control', model } }
  await fs.mkdir(config)
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(config, 'credentials.json'),
    JSON.stringify({ refs: { QA_MOVIE_UI: 'synthetic-only' } }), { flag: 'wx' })

  stage = 'start desktop'
  app.once('browser-window-created', (_, win) => {
    const contents = win.webContents
    contents.setBackgroundThrottling(false)
    contents.once('did-finish-load', () => setImmediate(async () => {
      try {
        const proof = await verify(contents, recordings)
        stage = 'write video evidence'
        await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(proof, null, 2), { flag: 'wx' })
        if (failure) throw failure
      } catch (error) {
        return finish(error)
      }
      await finish()
    }))
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
})().catch(finish)

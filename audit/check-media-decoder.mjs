import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { recordings } from './fixtures/media-recordings.mjs'

function localTool(name) {
  const path = process.env[name]
  if (!path || !isAbsolute(path) || /^[\\/]{2}/.test(path)) throw new Error(`Set ${name} to an absolute local path`)
  return path
}

const executablePath = localTool('IH_MEDIA_BROWSER')
const { chromium } = await import(pathToFileURL(localTool('IH_MEDIA_PLAYWRIGHT')))
const { build } = createRequire(new URL('../apps/desktop/package.json', import.meta.url))('esbuild')
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../packages/media/', import.meta.url)),
    contents: `import { openChromiumVideo, MediaError } from '@ih-neo/media'
      export const run = () => (${checkDecoder})({ openChromiumVideo, MediaError }, ${recordings})`,
  },
  bundle: true,
  write: false,
  platform: 'browser',
  target: 'esnext',
  format: 'iife',
  globalName: 'mediaAudit',
})

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: [
    '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND',
    '--autoplay-policy=no-user-gesture-required',
  ],
})
let timer
try {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false })
  let requests = 0
  await context.route('**/*', (route) => {
    requests++
    return route.abort()
  })
  const page = await context.newPage()
  let pageError
  page.on('pageerror', (error) => { pageError ??= error })
  const result = await Promise.race([
    page.evaluate(`${outputFiles[0].text}\nmediaAudit.run()`),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Media QA timed out')), 45_000)
    }),
  ])
  if (pageError) throw pageError
  if (requests) throw new Error('Unexpected network request during media QA')
  console.log(JSON.stringify({ chromium: browser.version(), ...result, requests }))
} finally {
  clearTimeout(timer)
  await browser.close()
}

// Everything below runs on about:blank. Only synthetic media enters the public decoder.
async function checkDecoder({ openChromiumVideo, MediaError }, recordings) {
  function check(condition, message) {
    if (!condition) throw new Error(message)
  }

  async function rejects(promise, code) {
    try {
      await promise
    } catch (error) {
      if (error instanceof MediaError && error.code === code) return
      throw error
    }
    throw new Error(`Expected ${code}`)
  }

  async function checkFrames(frames, expected, cropped = false) {
    check(frames.length === expected.length, `Expected ${expected.length} frames, got ${frames.length}`)
    // The crop starts at (64,48). Its quadrant boundaries at (32,16) move
    // to (16,6) after the non-uniform resize from 128x80 to 64x30.
    const [width, height, splitX, splitY] = cropped ? [64, 30, 16, 6] : [192, 128, 96, 64]
    const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]]
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
    ctx.globalCompositeOperation = 'copy'
    for (const [index, { timestampSeconds, file }] of frames.entries()) {
      const [time, phase] = expected[index]
      check(timestampSeconds === time, `Expected timestamp ${time}, got ${timestampSeconds}`)
      check(file instanceof File && file.type === 'image/png', `Expected PNG File at ${time}`)
      const signature = new Uint8Array(await file.slice(0, 8).arrayBuffer())
      check(signature.toHex() === '89504e470d0a1a0a', `Wrong PNG signature at ${time}`)
      const image = await createImageBitmap(file)
      try {
        check(image.width === width && image.height === height, `Wrong PNG dimensions at ${time}`)
        ctx.drawImage(image, 0, 0)
      } finally {
        image.close()
      }
      // Stay clear of the two chroma transitions, but sample both sides of each.
      for (const y of [splitY - 3, splitY + 3, height - 3]) {
        for (const x of [splitX - 3, splitX + 3, width - 3]) {
          const quadrant = Number(x >= splitX) + 2 * Number(y >= splitY)
          const rgb = colors[(phase + quadrant) % 4]
          const pixel = ctx.getImageData(x, y, 1, 1).data
          check(pixel[3] === 255 && rgb.every((v, i) => Math.abs(v - pixel[i]) <= 24),
            `Wrong PNG pixel at ${time}s (${x},${y}): expected ${rgb}, got ${pixel}`)
        }
      }
    }
  }

  async function checkWave(audio, reference, start, offset, count) {
    check(audio?.startSeconds === start, 'Incorrect audio start')
    const { file } = audio
    check(file instanceof File && file.type === 'audio/wav', 'Expected a WAV File')
    const wav = new DataView(await file.arrayBuffer())
    const tag = (p, n) => String.fromCharCode(...new Uint8Array(wav.buffer, p, n))
    const u32 = (p) => wav.getUint32(p, true)
    const u16 = (p) => wav.getUint16(p, true)
    check(tag(0, 4) === 'RIFF' && u32(4) === file.size - 8 && tag(8, 8) === 'WAVEfmt ', 'Invalid RIFF/WAVE')
    check(u32(16) === 16 && u16(20) === 1 && u16(22) === 1 && u32(24) === 24_000 &&
      u32(28) === 48_000 && u16(32) === 2 && u16(34) === 16, 'Expected 24 kHz mono PCM16')
    check(tag(36, 4) === 'data' && u32(40) === count * 2 && file.size === 44 + count * 2, 'Wrong WAV length')

    // Compare every sample against a separate full decode, including the
    // first sample at or after a non-integral sample offset.
    check(reference.numberOfChannels === 2, 'Expected a stereo Opus recording')
    const left = reference.getChannelData(0)
    const right = reference.getChannelData(1)
    let separation = 0
    let peak = 0
    for (let i = 0; i < count; i++) {
      const value = wav.getInt16(44 + 2 * i, true)
      const sample = offset + i
      const mix = (left[sample] + right[sample]) / 2
      check(Math.abs(value - mix * 32768) <= 1, `Incorrect WAV sample ${sample}`)
      separation = Math.max(separation, Math.abs(left[sample] - right[sample]))
      peak = Math.max(peak, Math.abs(value))
    }
    check(separation > 0.5, 'Test recording lost its stereo separation')
    check(peak > 8000, 'Missing synthesized tone')
  }

  async function exercise(source, hasAudio) {
    const lifetime = new AbortController()
    const rates = []
    let player
    const session = await openChromiumVideo(source, {
      video: () => (player = document.createElement('video')),
      canvas: () => document.createElement('canvas'),
      audioContext: (rate) => {
        rates.push(rate)
        return new OfflineAudioContext(1, 1, rate)
      },
    }, lifetime.signal)
    try {
      const { info } = session
      check(info.width === 192 && info.height === 128, 'Wrong video dimensions')
      check(info.durationSeconds === (hasAudio ? 2.4 : 2.3), `Wrong duration ${info.durationSeconds}`)
      check(info.hasAudio === hasAudio && info.sourceFps === null, 'Incorrect WebM track metadata')
      check(rates.length === 0, 'Opening a recording decoded audio')

      const audioOnly = { startSeconds: 0.5, endSeconds: 0.5125, audio: true }
      let result
      if (hasAudio) {
        const seeks = []
        player.addEventListener('seeked', () => seeks.push(player.currentTime))
        const crop = { x: 64, y: 48, width: 128, height: 80 }
        const size = { width: 64, height: 30 }
        result = await session.read({
          startSeconds: 0.200123, endSeconds: 1.800123, frames: { fps: 2.5, crop, size }, audio: true,
        })
        const expected = [[0.200123, 0], [0.600123, 1], [1.000123, 2], [1.400123, 3]]
        await checkFrames(result.frames, expected, true)
        for (const [time] of expected) {
          check(seeks.some((t) => Math.abs(t - time) <= 1e-6), `Missing precise Chromium seek to ${time}`)
        }
        const reference = await new OfflineAudioContext(1, 1, 24_000).decodeAudioData(await source.arrayBuffer())
        await checkWave(result.audio, reference, 0.200123, 4803, 38_400)
        await rejects(session.read({ ...audioOnly, endSeconds: 0.512499 }), 'AUDIO_TOO_SHORT')
        const minimum = await session.read(audioOnly)
        check(minimum.frames.length === 0, 'Audio-only read emitted frames')
        await checkWave(minimum.audio, reference, 0.5, 12_000, 300)
      } else {
        await rejects(session.read(audioOnly), 'NO_AUDIO')
        result = await session.read({ startSeconds: 0.25, endSeconds: 5, frames: {}, audio: true })
        check(!('audio' in result), 'Silent WebM produced audio')
        await checkFrames(result.frames, [[0.25, 0], [1.25, 3], [2.25, 1]])
      }

      // Abort a native seek (not a timer), then retry the same half-open interval.
      const request = { startSeconds: 0.7, endSeconds: 0.8, frames: { fps: 10 } }
      const cancel = new AbortController()
      player.addEventListener('seeking', () => cancel.abort(), { once: true })
      await Promise.all([
        rejects(session.read(request, cancel.signal), 'CANCELLED'),
        rejects(session.read(request), 'BUSY'),
      ])
      check(cancel.signal.aborted, 'Read ended before Chromium began seeking')
      const retry = await session.read(request)
      await checkFrames(retry.frames, [[0.7, 1]])
      check(!('audio' in retry) && rates.length === (hasAudio ? 2 : 0) && rates.every((r) => r === 24_000),
        'Unexpected audio decoding')
      lifetime.abort()
      await rejects(session.read(request), 'CLOSED')
      check(!player.hasAttribute('src'), 'Video source still attached after cancellation')
      return { ...info, times: result.frames.map((frame) => frame.timestampSeconds), wavBytes: result.audio?.file.size }
    } finally {
      session.close()
    }
  }

  const [sound, silent] = await recordings()
  return { sound: await exercise(sound, true), silent: await exercise(silent, false) }
}

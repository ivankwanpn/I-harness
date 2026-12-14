// Self-contained so both audits can run the same synthetic VP8/Opus source in Chromium.
export async function recordings() {
  function check(condition, message) {
    if (!condition) throw new Error(message)
  }

  // Use canvas WebP keyframes for exact timestamps. The Windows headless shell
  // can crash when MediaRecorder encodes a canvas video track.
  async function keyframe(phase) {
    const canvas = document.createElement('canvas')
    canvas.width = 192
    canvas.height = 128
    const ctx = canvas.getContext('2d', { alpha: false })
    for (let i = 0; i < 4; i++) {
      ctx.fillStyle = ['red', 'lime', 'blue', 'yellow'][(i + phase) % 4]
      ctx.fillRect((i % 2) * 96, Math.floor(i / 2) * 64, 96, 64)
    }
    const webp = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9))
    const view = new DataView(await webp.arrayBuffer())
    // Skip optional RIFF chunks (e.g. ICCP) and their even-byte padding.
    for (let p = 12; p + 8 <= view.byteLength;) {
      const size = view.getUint32(p + 4, true)
      if (view.getUint32(p) === 0x56503820) return webp.slice(p + 8, p + 8 + size) // VP8
      p += 8 + size + (size & 1)
    }
    throw new Error('Missing VP8 keyframe in canvas WebP')
  }

  async function recordTone() {
    const context = new AudioContext({ sampleRate: 48_000 })
    const output = context.createMediaStreamDestination()
    try {
      const oscillator = context.createOscillator()
      const gain = context.createGain()
      const stereo = context.createChannelMerger(2)
      oscillator.frequency.value = 440
      gain.gain.value = 0.7
      // Leave the right channel silent so selecting either channel fails the mix check.
      oscillator.connect(gain).connect(stereo, 0, 0)
      stereo.connect(output)
      const recorder = new MediaRecorder(output.stream, { mimeType: 'audio/webm;codecs=opus' })
      const done = Promise.withResolvers()
      recorder.ondataavailable = (event) => done.resolve(event.data)
      recorder.onerror = (event) => done.reject(event.error)
      oscillator.onended = () => recorder.stop()
      await context.resume()
      recorder.start()
      oscillator.start()
      oscillator.stop(context.currentTime + 3)
      const recording = await done.promise
      return new Uint8Array(await recording.arrayBuffer())
    } finally {
      for (const track of output.stream.getTracks()) track.stop()
      await context.close()
    }
  }

  // Only read the finalized, short, single-cluster WebM just produced above.
  function* elements(bytes) {
    let p = 0
    while (p < bytes.length) {
      const idLength = Math.clz32(bytes[p]) - 23
      const id = bytes.subarray(p, p + idLength).toHex()
      p += idLength
      const length = Math.clz32(bytes[p]) - 23
      let size = bytes[p++] & (0xff >> length)
      for (let n = 1; n < length; n++) size = size * 256 + bytes[p++]
      check(p + size <= bytes.length, `Incomplete test WebM element ${id}`)
      yield [id, bytes.subarray(p, p + size)]
      p += size
    }
  }

  function element(id, ...parts) {
    const data = new Blob(parts)
    const n = data.size
    check(n < 0x1fffff, 'Test WebM exceeds three-byte EBML size')
    return new Blob([Uint8Array.fromHex(id), Uint8Array.of(0x20 | (n >> 16), n >> 8, n), data])
  }

  const images = await Promise.all([0, 1, 2, 3].map(keyframe))
  const webm = Object.fromEntries(elements(await recordTone()))
  const segment = Object.fromEntries(elements(webm['18538067']))
  const audio = []
  for (const [id, block] of elements(segment['1f43b675'])) {
    if (id !== 'a3') continue
    check(block[0] === 0x81, 'Expected Opus on track 1')
    const ms = block[1] * 256 + block[2]
    if (ms < 2400) audio.push({ ms, data: block })
  }
  check(audio[0]?.ms === 0 && audio.at(-1).ms > 2200, 'Incomplete Opus recording')

  // Track 2 has no DefaultDuration. The silent stream also omits Duration,
  // so Chromium must locate the final keyframe at 2300 ms.
  const field = (id, ...bytes) => element(id, Uint8Array.of(...bytes))
  const video = element('ae',
    field('d7', 2), field('73c5', 2), field('83', 1), element('86', 'V_VP8'),
    element('e0', field('b0', 192), field('ba', 128)),
  )
  const duration = new DataView(new ArrayBuffer(8))
  duration.setFloat64(0, 2400)
  function mux(withAudio) {
    const blocks = withAudio ? [...audio] : []
    for (let ms = 0; ms < 2400; ms += 100) {
      const frame = images[Math.floor(ms / 400) % 4]
      blocks.push({ ms, data: new Blob([Uint8Array.of(0x82, ms >> 8, ms, 0x80), frame]) })
    }
    blocks.sort((a, b) => a.ms - b.ms)
    const info = element('1549a966',
      field('2ad7b1', 0x0f, 0x42, 0x40), // 1 ms ticks
      element('4d80', 'QA'), element('5741', 'QA'), withAudio ? element('4489', duration) : '',
    )
    const tracks = element('1654ae6b', video, withAudio ? segment['1654ae6b'] : '')
    const cluster = element('1f43b675', field('e7', 0), ...blocks.map(({ data }) => element('a3', data)))
    const header = element('1a45dfa3', webm['1a45dfa3'])
    return new Blob([header, element('18538067', info, tracks, cluster)], { type: 'video/webm' })
  }
  return [mux(true), mux(false)]
}

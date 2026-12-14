import { fail } from './media.ts'

interface Box {
  id: number | string
  start: number
  end: number
}

// Walk only container headers and track metadata. Skip mdat/Cluster payloads by
// offset, including when the MP4 movie index follows the samples.
function headers(source: Blob, signal: AbortSignal) {
  const mp4 = source.type === 'video/mp4'
  let reads = 2048
  async function data(box: Box, length: number) {
    if (signal.aborted) fail('CANCELLED')
    if (--reads < 0 || length > 1024 * 1024 || length > box.end - box.start) fail('INVALID_METADATA')
    const bytes = await source.slice(box.start, box.start + length).arrayBuffer()
    if (signal.aborted) fail('CANCELLED')
    return new DataView(bytes)
  }

  async function* children(parent: Box) {
    for (let offset = parent.start; offset < parent.end; ) {
      const view = await data({ ...parent, start: offset }, Math.min(16, parent.end - offset))
      const box = mp4 ? atom(view, offset, parent.end) : element(view, offset, parent.end)
      if (!Number.isSafeInteger(box.end) || box.start > box.end || box.end > parent.end)
        fail('INVALID_METADATA')
      yield box
      offset = box.end
    }
  }

  async function find(parent: Box, id: Box['id']) {
    for await (const box of children(parent)) if (box.id === id) return box
    fail('INVALID_METADATA')
  }

  return { mp4, data, children, find }
}

function atom(view: DataView, offset: number, end: number): Box {
  const size = view.getUint32(0)
  const id = fourcc(view, 4)
  const start = offset + (size === 1 ? 16 : 8)
  if (size === 1) end = offset + Number(view.getBigUint64(8))
  else if (size) end = offset + size
  return { id, start, end }
}

function fourcc(view: DataView, offset: number) {
  return String.fromCharCode(...new Uint8Array(view.buffer, offset, 4))
}

// EBML IDs retain the length bit. Sizes strip it and may be unknown for streaming Segments.
function element(view: DataView, offset: number, end: number): Box {
  const idLength = Math.clz32(view.getUint8(0)) - 23
  if (idLength > 4) fail('INVALID_METADATA')
  let id = 0
  for (let i = 0; i < idLength; i++) id = id * 256 + view.getUint8(i)
  const first = view.getUint8(idLength)
  const length = Math.clz32(first) - 23
  if (length > 8) fail('INVALID_METADATA')
  const mask = 0xff >> length
  let size = first & mask
  let unknown = size === mask
  for (let i = 1; i < length; i++) {
    const byte = view.getUint8(idLength + i)
    unknown &&= byte === 0xff
    size = size * 256 + byte
  }
  const start = offset + idLength + length
  if (unknown && id !== 0x18538067) fail('INVALID_METADATA')
  return { id, start, end: unknown ? end : start + size }
}

type Headers = ReturnType<typeof headers>

async function uint({ data }: Headers, box: Box) {
  const length = box.end - box.start
  if (!length || length > 8) fail('INVALID_METADATA')
  const view = await data(box, length)
  let value = 0
  for (let i = 0; i < length; i++) value = value * 256 + view.getUint8(i)
  if (!Number.isSafeInteger(value) || value <= 0) fail('INVALID_METADATA')
  return value
}

async function frameRate(reader: Headers, video: Box) {
  const { mp4, find, data } = reader
  if (!mp4) {
    const durationNs = await uint(reader, await find(video, 0x23e383)) // DefaultDuration
    return 1e9 / durationNs
  }
  // Average over the actual time-to-sample table, including variable-rate video.
  const header = await data(await find(video, 'mdhd'), 24)
  const version = header.getUint8(0)
  if (version > 1) return null
  const scale = header.getUint32(version === 1 ? 20 : 12)
  const table = await find(await find(await find(video, 'minf'), 'stbl'), 'stts')
  const entries = await data(table, table.end - table.start)
  const count = entries.getUint32(4)
  if (!scale || !count || count * 8 + 8 !== entries.byteLength) return null
  let ticks = 0
  let samples = 0
  for (let i = 0; i < count; i++) {
    const n = entries.getUint32(8 + 8 * i)
    const delta = entries.getUint32(12 + 8 * i)
    if (!n || !delta) return null
    samples += n
    ticks += n * delta
  }
  return Number.isSafeInteger(ticks) ? (samples / ticks) * scale : null
}

export async function probeTracks(source: Blob, signal: AbortSignal) {
  const reader = headers(source, signal)
  const { mp4, children, find, data } = reader
  let hasAudio: boolean | null = null
  let sourceFps: number | null = null
  try {
    const root = { id: '', start: 0, end: source.size }
    const tracks = mp4 ? await find(root, 'moov') : await find(await find(root, 0x18538067), 0x1654ae6b) // Segment / Tracks
    let video: Box | undefined
    let videos = 0
    let unrecognized = false
    for await (const entry of children(tracks)) {
      if (entry.id !== (mp4 ? 'trak' : 0xae)) continue
      const track = mp4 ? await find(entry, 'mdia') : entry
      const type = mp4
        ? fourcc(await data(await find(track, 'hdlr'), 12), 8)
        : await uint(reader, await find(track, 0x83)) // TrackType
      if (type === 'soun' || type === 2) hasAudio = true
      else if (type === 'vide' || type === 1) {
        video = track
        videos++
      } else if (
        !['meta', 'hint', 'text', 'tmcd', 'sbtl', 'subt', 'clcp', 3, 16, 17, 18, 32, 33].includes(type)
      ) {
        unrecognized = true
      }
    }
    // Absence is meaningful only after a complete track list with a video.
    if (video && !unrecognized && hasAudio === null) hasAudio = false
    if (video && videos === 1) sourceFps = await frameRate(reader, video)
  } catch {
    if (signal.aborted) fail('CANCELLED')
    // Missing, malformed or unsupported metadata cannot prove silence or a rate.
  }
  return { hasAudio, sourceFps }
}

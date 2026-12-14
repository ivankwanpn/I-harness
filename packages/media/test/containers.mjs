import { Buffer } from 'node:buffer'

// Synthetic track metadata. Media payload is deliberately inert. The injected
// elements and audio decoder in the tests supply the corresponding pixels/PCM.
function u32(value) {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}

function box(name, ...parts) {
  const data = Buffer.concat(parts)
  return Buffer.concat([u32(8 + data.length), Buffer.from(name), data])
}

export function mp4({ audio = true, timing = [[60, 1001]], extra } = {}) {
  const handler = (type) => box('hdlr', Buffer.alloc(8), Buffer.from(type), Buffer.alloc(12))
  const mdhd = box('mdhd', Buffer.alloc(12), u32(24000), Buffer.alloc(8))
  const stts = box('stts', u32(0), u32(timing.length), ...timing.flat().map(u32))
  const video = box('trak', box('mdia', mdhd, handler('vide'), box('minf', box('stbl', stts))))
  const tracks = [video]
  if (extra) tracks.push(box('trak', box('mdia', handler(extra))))
  if (audio) tracks.push(box('trak', box('mdia', handler('soun'))))
  // A large-size mdat precedes moov and includes a misleading fourcc in its payload.
  const mdat = Buffer.concat([u32(1), Buffer.from('mdat'), u32(0), u32(20), Buffer.from('soun')])
  return new Blob([box('ftyp', Buffer.from('isom'), u32(0)), mdat, box('moov', ...tracks)], {
    type: 'application/octet-stream',
  })
}

function element(id, ...parts) {
  const bytes = Buffer.concat(parts)
  return Buffer.concat([Buffer.from(id, 'hex'), Buffer.from([0x80 + bytes.length]), bytes])
}

export function webm({ audio = false, durationNs, incomplete = false } = {}) {
  const header = element('1a45dfa3', element('4282', Buffer.from('webm')))
  const segment = Buffer.from('1853806701ffffffffffffff', 'hex')
  const video = [element('83', Buffer.of(1))]
  if (durationNs) video.push(element('23e383', u32(durationNs)))
  const tracks = [element('ae', ...video)]
  if (audio) tracks.push(element('ae', element('83', Buffer.of(2))))
  if (incomplete) tracks.push(element('ae', element('86', Buffer.from('A_OPUS'))))
  return new Blob([header, segment, element('1654ae6b', ...tracks)], { type: 'video/webm' })
}

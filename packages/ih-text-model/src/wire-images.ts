import type { InputImage, Message, ModelRequest, ModelSize } from '@ih-neo/contracts'

export interface WireImage {
  mediaType: InputImage['mediaType']
  dataBase64: string
  name?: string
}
export type ImageContent = ({ type: 'text'; text: string } | { type: 'image'; image: WireImage })[]
export type LoadImage = (ref: InputImage, signal: AbortSignal) => Promise<WireImage>
type User = Extract<Message, { role: 'user' }>
function referenceText(refs: readonly InputImage[], reason: string) {
  const names = refs.map((r) => ({ name: r.name ?? 'image', width: r.width, height: r.height }))
  return '[Historical image references only; ' + reason + ': ' + JSON.stringify(names) + ']'
}
/** Respect the native image projection budget. The current admission always has priority over archived pixels. */
export function imageProjection(vision: boolean, load?: LoadImage) {
  const flights = new WeakMap<AbortSignal, Map<string, WireImage>>()
  return async (request: ModelRequest) => {
    const originals = new Map<User, string | ImageContent>(),
      usage = { sent: 0, references: 0, unavailable: 0 }
    const rows = request.messages.filter((m): m is User => m.role === 'user' && Boolean(m.images?.length))
    if (!rows.length) return { originals, usage: undefined }
    const included = new Set<User>()
    let count = 200,
      bytes = 200 * 1024 * 1024
    const prioritized = [
      ...rows.filter((m) => m.imageInputId === request.inputId),
      ...rows.filter((m) => m.imageInputId !== request.inputId).reverse(),
    ]
    for (const msg of prioritized) {
      const current = msg.imageInputId === request.inputId
      if (current && (!vision || !load))
        throw Object.assign(new Error('IMAGE_INPUT_UNSUPPORTED'), { code: 'IMAGE_INPUT_UNSUPPORTED' })
      const refs = msg.images!,
        size = refs.reduce((s, r) => s + 3 * Math.ceil(r.bytes / 3), 0)
      if (vision && load && msg.imageDelivery !== 'reference' && refs.length <= count && size <= bytes) {
        count -= refs.length
        bytes -= size
        included.add(msg)
      }
    }
    let cache = flights.get(request.signal)
    if (!cache) {
      cache = new Map()
      flights.set(request.signal, cache)
    }
    for (const msg of rows) {
      const refs = msg.images!
      if (!included.has(msg) || !load) {
        usage.references += refs.length
        originals.set(
          msg,
          [msg.content, referenceText(refs, 'pixels omitted from this request')].filter(Boolean).join('\n\n'),
        )
        continue
      }
      const parts: ImageContent = msg.content ? [{ type: 'text', text: msg.content }] : []
      for (const ref of refs) {
        request.signal.throwIfAborted()
        try {
          let image = cache.get(ref.sha256)
          if (!image) {
            image = await load(ref, request.signal)
            cache.set(ref.sha256, image)
          }
          parts.push({
            type: 'image',
            image: {
              mediaType: image.mediaType,
              dataBase64: image.dataBase64,
              ...(ref.name && { name: ref.name }),
            },
          })
          usage.sent++
        } catch (cause) {
          const code = (cause as { code?: string }).code
          if (
            msg.imageInputId === request.inputId ||
            !['IMAGE_ATTACHMENT_CHANGED', 'IMAGE_ATTACHMENT_MISSING'].includes(code ?? '')
          )
            throw cause
          usage.unavailable++
          parts.push({ type: 'text', text: referenceText([ref], 'original unavailable (' + code + ')') })
        }
      }
      originals.set(msg, parts)
    }
    return { originals, usage: usage satisfies NonNullable<ModelSize['imageInputs']> }
  }
}

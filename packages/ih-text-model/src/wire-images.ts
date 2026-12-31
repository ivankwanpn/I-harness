import type { InputImage, Message, ModelRequest, ModelSize } from '@ih-neo/contracts'

export interface WireImage {
  mediaType: InputImage['mediaType']
  dataBase64: string
  name?: string
}
export type ImageContent = ({ type: 'text'; text: string } | { type: 'image'; image: WireImage })[]
export type LoadImage = (ref: InputImage, signal: AbortSignal) => Promise<WireImage>
type User = Extract<Message, { role: 'user' }>
type Tool = Extract<Message, { role: 'tool' }>
type WithImages = User | Tool
function referenceText(refs: readonly InputImage[], reason: string) {
  const names = refs.map((r) => ({ name: r.name ?? 'image', width: r.width, height: r.height }))
  return '[Historical image references only; ' + reason + ': ' + JSON.stringify(names) + ']'
}
/**
 * Respect the native image projection budget. The current admission always has priority over
 * archived pixels. Tool results follow the adapters' tool-image semantics: text stays inline and
 * images are projected only for vision routes. Non-vision routes, reference-only messages and
 * exhausted budgets receive a bounded text reference without bytes. Identical pixel digests are
 * sent once per request; later occurrences keep their text and receive a reference instead.
 */
export function imageProjection(vision: boolean, load?: LoadImage) {
  const flights = new WeakMap<AbortSignal, Map<string, WireImage>>()
  return async (request: ModelRequest) => {
    const originals = new Map<Message, string | ImageContent>(),
      usage = { sent: 0, references: 0, unavailable: 0 }
    const rows = request.messages.filter(
      (m): m is WithImages => (m.role === 'user' || m.role === 'tool') && Boolean(m.images?.length),
    )
    if (!rows.length) return { originals, usage: undefined }
    const current = new Set<WithImages>(
      rows.filter((m): m is User => m.role === 'user' && m.imageInputId === request.inputId),
    )
    const prioritized = [
      ...rows.filter((m) => current.has(m)),
      ...rows.filter((m) => !current.has(m)).reverse(),
    ]
    const sent = new Set<string>()
    const selected = new Map<WithImages, readonly boolean[]>()
    let count = 200,
      bytes = 200 * 1024 * 1024
    for (const msg of prioritized) {
      if (current.has(msg) && (!vision || !load))
        throw Object.assign(new Error('IMAGE_INPUT_UNSUPPORTED'), { code: 'IMAGE_INPUT_UNSUPPORTED' })
      const refs = msg.images!
      const flags = refs.map(() => false)
      const eligible =
        vision &&
        load &&
        msg.imageDelivery !== 'reference' &&
        (msg.role === 'user' || (!msg.isError && msg.errorCode === undefined))
      if (eligible) {
        for (const [index, ref] of refs.entries()) {
          if (sent.has(ref.sha256)) continue
          const size = 3 * Math.ceil(ref.bytes / 3)
          if (count < 1 || size > bytes) {
            // The admission and its later steers are all current. Only
            // historical images may fall back to a text-only reference.
            if (current.has(msg))
              throw Object.assign(new Error('Current images exceed the request budget.'), { code: 'IMAGE_INPUT_UNSUPPORTED' })
            continue
          }
          sent.add(ref.sha256)
          count--
          bytes -= size
          flags[index] = true
        }
      }
      selected.set(msg, flags)
    }
    const owner = request.turnSignal ?? request.signal
    let cache = flights.get(owner)
    if (!cache) {
      cache = new Map()
      flights.set(owner, cache)
    }
    for (const msg of rows) {
      const refs = msg.images!,
        flags = selected.get(msg)!
      if (!flags.some(Boolean) || !load) {
        usage.references += refs.length
        originals.set(
          msg,
          [msg.content, referenceText(refs, 'pixels omitted from this request')].filter(Boolean).join('\n\n'),
        )
        continue
      }
      const parts: ImageContent = msg.content ? [{ type: 'text', text: msg.content }] : []
      for (const [index, ref] of refs.entries()) {
        if (!flags[index]) {
          usage.references++
          parts.push({ type: 'text', text: referenceText([ref], 'pixels omitted from this request') })
          continue
        }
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
            current.has(msg) ||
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

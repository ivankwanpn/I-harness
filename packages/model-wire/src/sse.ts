import type { LLMRequest, LLMStreamEvent } from "./types.ts"
import { modelAbortError, normalizeStreamError } from "./errors.ts"

/**
 * Neo-owned SSE framing helpers shared by HTTP streaming adapters.
 * CRLF/CR line endings, multi-line data fields and residual final blocks are
 * normalized before protocol-specific JSON decoding.
 */
export interface SseFrame {
  data: string
  event?: string
}

/** Unwind the body reader before the decoder yields a terminal failure.
 * A consumer can keep the iterator suspended on that event indefinitely. */
export function* forwardSseEvents(
  events: LLMStreamEvent[],
  request?: Pick<LLMRequest, "signal">,
): Generator<LLMStreamEvent> {
  for (const event of events) {
    if (event.type !== "usage") request?.signal?.throwIfAborted()
    if (event.type === "error") throw event.error
    yield event
  }
}

/** The protocol decides when a normal reply is complete. A classified
 * failure always ends the response, including a frame that also reports usage. */
export async function* decodeModelSse(
  body: ReadableStream<Uint8Array>,
  request: Pick<LLMRequest, "signal">,
  decode: (block: string) => LLMStreamEvent[],
  finish: () => Iterable<LLMStreamEvent>,
  complete?: () => boolean,
): AsyncGenerator<LLMStreamEvent> {
  try {
    let finalEvents: LLMStreamEvent[] = []
    for await (const block of readSseBlocks(body, request.signal)) {
      const events = decode(block)
      if (complete?.() || events.some((event) => event.type === "error")) {
        finalEvents = events
        break
      }
      for (const event of events) yield event
    }
    // The body is now released even if the consumer pauses on the usage
    // preceding an error or on text recovered from a terminal snapshot.
    for (const event of forwardSseEvents(finalEvents, request)) yield event
    request.signal?.throwIfAborted()
    for (const event of finish()) {
      if (event.type !== "usage") request.signal?.throwIfAborted()
      yield event
      if (event.type === "error") return
    }
  } catch (error) {
    if (request.signal?.aborted) throw modelAbortError("Model request aborted")
    yield { type: "error", error: normalizeStreamError(error, "TRANSPORT") }
  }
}

/** A body acquired here is cancelled on early exit. Callers supplying an
 * existing reader retain ownership of its lock and cancellation policy. */
function readOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read()
  if (signal.aborted) return Promise.reject(modelAbortError("Model request aborted"))
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => signal.removeEventListener("abort", onAbort)
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(modelAbortError("Model request aborted"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    reader.read().then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

export async function* readSseBlocks(
  source: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const owned = "getReader" in source
  const reader = owned ? source.getReader() : source
  let eof = false
  let cancelled = false
  const cancelOwned = () => {
    if (!owned || cancelled) return
    cancelled = true
    try {
      void Promise.resolve(reader.cancel()).catch(() => {})
    } catch {
      /* Cancellation is best effort; the abort still terminates decoding. */
    }
  }
  const onAbort = () => cancelOwned()
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  try {
    const decoder = new TextDecoder()
    let buffer = ""
    let previousCR = false
    while (true) {
      if (signal?.aborted) throw modelAbortError("Model request aborted")
      let next: ReadableStreamReadResult<Uint8Array>
      try {
        next = await readOrAbort(reader, signal)
      } catch (error) {
        if (signal?.aborted) throw modelAbortError("Model request aborted")
        throw normalizeStreamError(error, "TRANSPORT")
      }
      const { done, value } = next
      if (done) eof = true
      let text = done ? decoder.decode() : decoder.decode(value, { stream: true })
      if (text.length) {
        if (previousCR && text.startsWith("\n")) text = text.slice(1)
        previousCR = text.endsWith("\r")
        const scan = Math.max(0, buffer.length - 1)
        buffer += text.replace(/\r\n?/g, "\n")
        let start = 0
        for (let end = buffer.indexOf("\n\n", scan); end >= 0; end = buffer.indexOf("\n\n", start)) {
          yield buffer.slice(start, end)
          start = end + 2
        }
        buffer = buffer.slice(start)
      }
      if (done) break
    }
    if (buffer.trim()) yield buffer
  } finally {
    signal?.removeEventListener("abort", onAbort)
    if (!eof) cancelOwned()
    if (owned) {
      try {
        reader.releaseLock()
      } catch {
        /* A non-cooperative source can leave a pending read; abort still won. */
      }
    }
  }
}

/** Decode a single LF-normalized block supplied by readSseBlocks. */
export function parseSseBlock(block: string): SseFrame | undefined {
  let data: string | undefined
  let event: string | undefined
  for (let start = 0; start < block.length; ) {
    const end = block.indexOf("\n", start)
    const line = end < 0 ? block.slice(start) : block.slice(start, end)
    start = end < 0 ? block.length : end + 1
    const colon = line.indexOf(":")
    const field = colon < 0 ? line : line.slice(0, colon)
    if (field !== "data" && field !== "event") continue
    const value = colon < 0 ? "" : line.slice(colon + (line.charCodeAt(colon + 1) === 32 ? 2 : 1))
    if (field === "event") event = value
    else data = data === undefined ? value : data + "\n" + value
  }
  if (data !== undefined) return event === undefined ? { data } : { data, event }
  return undefined
}

export function parseSseFrames(text: string): SseFrame[] {
  const frames: SseFrame[] = []
  for (const block of text.replace(/\r\n|\r/g, "\n").split("\n\n")) {
    const frame = parseSseBlock(block)
    if (frame) frames.push(frame)
  }
  return frames
}

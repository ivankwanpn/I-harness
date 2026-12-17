import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import type { ComputerUseNativePort } from '@ih-neo/computer-use-host'

/** Stable error code when getScreenshot is called before an image publisher is bound. */
export const CUA_SCREENSHOT_PUBLISH_UNAVAILABLE = 'CUA_SCREENSHOT_PUBLISH_UNAVAILABLE'
/** Fixed message paired with CUA_SCREENSHOT_PUBLISH_UNAVAILABLE. */
export const CUA_SCREENSHOT_PUBLISH_UNAVAILABLE_MESSAGE =
  'Screenshots are unavailable because no image publisher is bound to this read-only computer-use runtime.'

/** Stable error code when a captured screenshot cannot be published or its image refs are invalid. */
export const CUA_SCREENSHOT_PUBLISH_FAILED = 'CUA_SCREENSHOT_PUBLISH_FAILED'
/** Fixed message paired with CUA_SCREENSHOT_PUBLISH_FAILED. */
export const CUA_SCREENSHOT_PUBLISH_FAILED_MESSAGE =
  'The screenshot could not be published as a model image; no image was attached.'

/** Largest single PNG capture retained in memory; matches the model image per-image byte limit. */
export const MAX_SCREENSHOT_CAPTURE_BYTES = 10 * 1024 * 1024
/** Largest capture side accepted before publishing; matches the model image dimension limit. */
export const MAX_SCREENSHOT_CAPTURE_DIMENSION = 8192
/** Largest capture pixel count accepted before publishing; matches the model image pixel limit. */
export const MAX_SCREENSHOT_CAPTURE_PIXELS = 16 * 1024 * 1024
/** Runtime-wide pending capture count cap. */
export const MAX_PENDING_SCREENSHOT_CAPTURES = 8
/** Runtime-wide pending capture byte cap. */
export const MAX_PENDING_SCREENSHOT_BYTES = 32 * 1024 * 1024
/** A session has at most one captured screenshot awaiting publication at a time. */
export const MAX_PENDING_SCREENSHOT_CAPTURES_PER_SESSION = 1
/** Captures expire and are dropped from memory if they were never published. */
export const SCREENSHOT_CAPTURE_TTL_MS = 60_000

/** Raw PNG bytes captured by a native provider. The provider validates PNG framing and dimensions. */
export interface ComputerUseScreenshotCapture {
  readonly png: Uint8Array
  readonly width: number
  readonly height: number
}

/**
 * Host-owned attachment sink passed to the native factory. It synchronously
 * retains a bounded copy of the PNG bytes and returns an opaque attachment id;
 * it never writes to disk.
 */
export type ComputerUseScreenshotSink = (
  capture: ComputerUseScreenshotCapture,
) => Promise<string> | string

/**
 * Builds a read-only native port wired to the runtime's attachment sink. The
 * factory is invoked lazily on the first native operation. A native that wants
 * screenshots to work must call the supplied sink from its `screenshot` method
 * and return the id it produced.
 */
export type ComputerUseNativeFactory = (saveAttachment: ComputerUseScreenshotSink) => ComputerUseNativePort

/** Validated raw screenshot payload handed to the trusted host image publisher. */
export interface ComputerUseScreenshotPayload {
  readonly mediaType: 'image/png'
  readonly bytes: Uint8Array
}

/** Structural match for the host contract's InputImage reference. */
export interface ComputerUseImageReference {
  readonly sha256: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

/**
 * Host-provided trusted image publisher (for example a workspace's
 * `publishToolImages`). It receives the trusted session id, the single
 * raw-PNG payload and the tool call's abort signal, and resolves to validated
 * `InputImage` references that the runtime re-checks before attaching them.
 */
export type ComputerUseImagePublisher = (
  sessionId: string,
  payloads: readonly ComputerUseScreenshotPayload[],
  signal?: AbortSignal,
) => Promise<readonly ComputerUseImageReference[]> | readonly ComputerUseImageReference[]

export interface ScreenshotCallContext {
  readonly sessionId: string
  readonly allowScreenshot: boolean
  readonly captureIds: string[]
}

interface StoredCapture {
  readonly id: string
  readonly sessionId: string
  readonly png: Uint8Array
  readonly width: number
  readonly height: number
  readonly sha256: string
  readonly timer: ReturnType<typeof setTimeout>
}

const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const IMAGE_REF_KEYS = new Set(['sha256', 'mediaType', 'bytes', 'width', 'height', 'name'])
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const INVALID_IMAGE_NAME = /[\u0000-\u001f\u007f/\\]/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** Cheap structural PNG check; the publisher validates and decodes the full image. */
function validateCapture(value: unknown): { png: Uint8Array; width: number; height: number } {
  if (!isRecord(value)) throw new Error('The screenshot capture is not valid.')
  for (const key of Object.keys(value)) {
    if (key !== 'png' && key !== 'width' && key !== 'height') {
      throw new Error('The screenshot capture is not valid.')
    }
  }
  const png = value.png
  const width = value.width
  const height = value.height
  if (!(png instanceof Uint8Array) || !isPositiveInteger(width) || !isPositiveInteger(height)) {
    throw new Error('The screenshot capture is not valid.')
  }
  if (
    width > MAX_SCREENSHOT_CAPTURE_DIMENSION ||
    height > MAX_SCREENSHOT_CAPTURE_DIMENSION ||
    width * height > MAX_SCREENSHOT_CAPTURE_PIXELS
  ) {
    throw new Error('The screenshot capture exceeds the image dimension limits.')
  }
  if (png.byteLength < 33 || png.byteLength > MAX_SCREENSHOT_CAPTURE_BYTES) {
    throw new Error('The screenshot capture exceeds the image byte limits.')
  }
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (png[index] !== PNG_SIGNATURE[index]) throw new Error('The screenshot capture is not a PNG image.')
  }
  // IHDR chunk type at bytes 12..15 and its big-endian width/height at 16..23.
  if (png[12] !== 0x49 || png[13] !== 0x48 || png[14] !== 0x44 || png[15] !== 0x52) {
    throw new Error('The screenshot capture is not a PNG image.')
  }
  const pngWidth = ((png[16]! << 24) | (png[17]! << 16) | (png[18]! << 8) | png[19]!) >>> 0
  const pngHeight = ((png[20]! << 24) | (png[21]! << 16) | (png[22]! << 8) | png[23]!) >>> 0
  if (pngWidth !== width || pngHeight !== height) {
    throw new Error('The screenshot capture dimensions are inconsistent.')
  }
  return { png, width, height }
}

/** Re-validate the publisher's references against the exact captured image; never trust them blindly. */
function validatePublishedImages(refs: unknown, capture: StoredCapture): readonly ComputerUseImageReference[] {
  if (!Array.isArray(refs) || refs.length !== 1) {
    throw new Error('The published screenshot references are invalid.')
  }
  const raw: unknown = refs[0]
  if (!isRecord(raw)) throw new Error('The published screenshot reference is invalid.')
  for (const key of Object.keys(raw)) {
    if (!IMAGE_REF_KEYS.has(key)) throw new Error('The published screenshot reference is invalid.')
  }
  const { sha256, mediaType, bytes, width, height, name } = raw
  if (
    typeof sha256 !== 'string' ||
    sha256 !== capture.sha256 ||
    typeof mediaType !== 'string' ||
    !IMAGE_MEDIA_TYPES.has(mediaType) ||
    mediaType !== 'image/png' ||
    bytes !== capture.png.byteLength ||
    width !== capture.width ||
    height !== capture.height
  ) {
    throw new Error('The published screenshot reference does not match the capture.')
  }
  if (
    name !== undefined &&
    (typeof name !== 'string' || name.length === 0 || name.length > 256 || INVALID_IMAGE_NAME.test(name))
  ) {
    throw new Error('The published screenshot reference name is invalid.')
  }
  const copied: ComputerUseImageReference = Object.freeze({
    sha256: capture.sha256,
    mediaType: 'image/png',
    bytes: capture.png.byteLength,
    width: capture.width,
    height: capture.height,
    ...(name !== undefined ? { name } : {}),
  })
  return Object.freeze([copied])
}

/**
 * Runtime-owned, bounded in-memory screenshot capture store.
 *
 * - `saveAttachment` is the host sink handed to the native factory. It only
 *   accepts captures made during an active getScreenshot tool call, validates
 *   PNG framing and bounds, copies the bytes, and returns a random opaque id.
 * - Captures are tied to the trusted tool session through async context and
 *   only the attachment minted during the same call can be claimed.
 * - A capture is released in the tool wrapper's finally block; entries also
 *   expire after a fixed TTL and are all cleared when the runtime closes.
 * - `publishCapture` calls the bound publisher once and strictly validates the
 *   returned InputImage reference before the wrapper attaches it.
 */
export class ScreenshotCapturePipeline {
  private readonly captures = new Map<string, StoredCapture>()
  private readonly storage = new AsyncLocalStorage<ScreenshotCallContext>()
  private publisher: ComputerUseImagePublisher | undefined
  private closed = false
  private pendingBytes = 0

  readonly saveAttachment: ComputerUseScreenshotSink = (capture) => this.save(capture)

  isClosed(): boolean {
    return this.closed
  }

  getPublisher(): ComputerUseImagePublisher | undefined {
    return this.closed ? undefined : this.publisher
  }

  bindPublisher(publisher: ComputerUseImagePublisher): void {
    if (this.closed) throw new Error('The computer-use runtime is closed.')
    if (typeof publisher !== 'function') throw new TypeError('An image publisher function is required.')
    this.publisher = publisher
  }

  createCallContext(sessionId: string, allowScreenshot: boolean): ScreenshotCallContext {
    return { sessionId, allowScreenshot, captureIds: [] }
  }

  run<T>(context: ScreenshotCallContext, operation: () => Promise<T>): Promise<T> {
    return this.storage.run(context, operation)
  }

  claimCapture(context: ScreenshotCallContext, attachment: unknown): StoredCapture | undefined {
    if (this.closed || !context.allowScreenshot || context.sessionId.length === 0) return undefined
    if (typeof attachment !== 'string' || attachment.length === 0) return undefined
    if (!context.captureIds.includes(attachment)) return undefined
    const entry = this.captures.get(attachment)
    if (entry === undefined || entry.sessionId !== context.sessionId) return undefined
    return entry
  }

  async publishCapture(
    publisher: ComputerUseImagePublisher,
    sessionId: string,
    capture: StoredCapture,
    signal: AbortSignal | undefined,
  ): Promise<readonly ComputerUseImageReference[]> {
    if (this.closed || sessionId !== capture.sessionId) {
      throw new Error('The screenshot capture is unavailable.')
    }
    if (signal !== undefined && signal.aborted === true) {
      throw new Error('The screenshot publish was cancelled.')
    }
    const payloads: readonly ComputerUseScreenshotPayload[] = Object.freeze([
      Object.freeze({ mediaType: 'image/png' as const, bytes: capture.png }),
    ])
    let refs: unknown
    try {
      refs = await publisher(sessionId, payloads, signal)
    } catch {
      throw new Error('The screenshot could not be published.')
    }
    if (this.closed) throw new Error('The screenshot could not be published.')
    return validatePublishedImages(refs, capture)
  }

  release(context: ScreenshotCallContext): void {
    for (const id of context.captureIds) this.remove(id)
    context.captureIds.length = 0
  }

  close(): void {
    this.closed = true
    this.publisher = undefined
    for (const id of [...this.captures.keys()]) this.remove(id)
    this.captures.clear()
    this.pendingBytes = 0
  }

  private save(input: ComputerUseScreenshotCapture): string {
    const context = this.storage.getStore()
    if (
      this.closed ||
      context === undefined ||
      context.allowScreenshot !== true ||
      context.sessionId.length === 0
    ) {
      throw new Error('No active screenshot observation may retain an attachment.')
    }
    const { png, width, height } = validateCapture(input)
    if (context.captureIds.length >= 1) {
      throw new Error('This screenshot call already retained an attachment.')
    }
    let sessionCount = 0
    for (const entry of this.captures.values()) {
      if (entry.sessionId === context.sessionId) sessionCount += 1
    }
    if (sessionCount >= MAX_PENDING_SCREENSHOT_CAPTURES_PER_SESSION) {
      throw new Error('Too many pending screenshots for this session.')
    }
    if (this.captures.size >= MAX_PENDING_SCREENSHOT_CAPTURES) {
      throw new Error('Too many pending screenshots.')
    }
    if (this.pendingBytes + png.byteLength > MAX_PENDING_SCREENSHOT_BYTES) {
      throw new Error('Pending screenshots exceed the byte limit.')
    }
    // Copy so later mutation of the provider's buffer cannot change the capture.
    const copy = new Uint8Array(png.byteLength)
    copy.set(png)
    let id: string
    do {
      id = 'cua-shot-' + randomBytes(18).toString('hex')
    } while (this.captures.has(id))
    const sha256 = createHash('sha256').update(copy).digest('hex')
    const timer = setTimeout(() => {
      this.remove(id)
    }, SCREENSHOT_CAPTURE_TTL_MS)
    timer.unref?.()
    this.captures.set(id, {
      id,
      sessionId: context.sessionId,
      png: copy,
      width,
      height,
      sha256,
      timer,
    })
    this.pendingBytes += copy.byteLength
    context.captureIds.push(id)
    return id
  }

  private remove(id: string): void {
    const entry = this.captures.get(id)
    if (entry === undefined) return
    this.captures.delete(id)
    clearTimeout(entry.timer)
    this.pendingBytes -= entry.png.byteLength
    if (this.pendingBytes < 0) this.pendingBytes = 0
  }
}

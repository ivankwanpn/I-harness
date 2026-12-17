import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { NativeError } from '@ih-neo/computer-use'

/** JSON Lines protocol version spoken by the bundled PowerShell worker and test fakes. */
export const WINDOWS_WORKER_PROTOCOL = 1
/** Longest accepted stdout frame. Larger frames stop the worker without buffering without bound. */
export const MAX_WORKER_FRAME_BYTES = 16 * 1024 * 1024
export const DEFAULT_REQUEST_TIMEOUT_MS = 8000
export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 15000
export const DEFAULT_INPUT_TIMEOUT_MS = 30000
export const MAX_TIMEOUT_MS = 600_000
const GRACEFUL_EXIT_MS = 500
const FORCE_EXIT_MS = 2000

/**
 * Provider-owned error codes. Messages are fixed strings: worker diagnostics, paths, window
 * titles and accessibility text never enter an error. The optional override is for the few
 * port-local rejections that need a more specific sentence under an existing code.
 */
const MESSAGES = {
  WINDOWS_ONLY: 'The Windows native computer-use provider is available only on Windows.',
  UNSUPPORTED_METHOD: 'The Windows provider does not implement this method.',
  INVALID_ARGUMENT: 'The request arguments are invalid.',
  DISPOSED: 'The Windows computer-use port has been disposed.',
  APP_NOT_FOUND: 'No running application matches the selector.',
  AMBIGUOUS_APP: 'More than one running application matches the selector; use an application ID or executable path.',
  STALE_APP: 'The application token belongs to an earlier worker session; list applications again.',
  STALE_WINDOW: 'The window token is not valid for this application handle; list windows again.',
  WINDOW_NOT_FOUND: 'The target window is no longer available.',
  WINDOW_CHANGED: 'The window geometry changed while it was being captured; observe it again.',
  ACCESSIBILITY_UNAVAILABLE: 'The window accessibility tree could not be read.',
  SCREENSHOT_UNAVAILABLE: 'The window screenshot could not be captured.',
  SCREENSHOT_INVALID: 'The Windows worker returned an invalid screenshot.',
  INPUT_ACTIVITY_UNAVAILABLE: 'The system input activity could not be read.',
  INPUT_RELEASE_FAILED:
    'The Windows worker could not confirm releasing held input during disposal; keys or buttons may remain pressed.',
  SCREENSHOT_SINK_UNAVAILABLE: 'Screenshot storage is not configured; no attachment was saved.',
  SAVE_ATTACHMENT_FAILED: 'The screenshot attachment could not be stored.',
  WORKER_TIMEOUT: 'The Windows worker did not respond in time and was stopped.',
  WORKER_EXITED: 'The Windows worker stopped unexpectedly.',
  WORKER_START_FAILED: 'The Windows worker could not be started.',
  WORKER_PROTOCOL: 'The Windows worker exchanged an invalid protocol frame.',
  WORKER_CLEANUP: 'The Windows worker did not exit during cleanup.',
  NATIVE_OPERATION: 'The Windows worker could not complete the request.',
  INPUT_ROUTE_UNSUPPORTED:
    'This Windows provider supports only system input for this method; retry with useSystemInput: true. typeText and scroll always use system input.',
  TARGET_NOT_FOREGROUND:
    'The target window is not the foreground window; no input was sent. This provider does not activate windows.',
  WINDOW_MINIMIZED: 'The target window is minimized; no input was sent.',
  INPUT_FAILED: 'Windows did not accept the system input event.',
  UNSUPPORTED_INPUT: 'The requested key, modifier, button, wheel value or input target is not supported.',
  STALE_SNAPSHOT:
    'The accessibility element belongs to an earlier or different snapshot; read the accessibility tree again.',
  UNSUPPORTED_PATTERN: 'The target element does not expose the required UI Automation pattern.',
  UNSUPPORTED_ACTION: 'The requested UI Automation action is not supported by the Windows provider.',
  READ_ONLY: 'The target element value is read-only.',
  TEXT_NOT_FOUND: 'The requested literal text was not found in the target element.',
  TEXT_TOO_LONG: 'The target element text exceeds the bounded text scan limit.',
  ACTION_FAILED: 'The UI Automation action could not be completed.',
  FOREGROUND_DENIED: 'Windows refused foreground access to the target window.',
  SHOW_FAILED: 'Windows refused to show or restore the target window.',
  SESSION_LOCKED: 'The desktop session is locked or its lock state could not be confirmed; no action was taken.',
} as const

export type WindowsErrorCode = keyof typeof MESSAGES

/** Error codes the worker itself is allowed to report. Unknown codes collapse to NATIVE_OPERATION. */
const WORKER_ERROR_CODES: ReadonlySet<string> = new Set<WindowsErrorCode>([
  'WINDOW_NOT_FOUND',
  'WINDOW_CHANGED',
  'INVALID_ARGUMENT',
  'ACCESSIBILITY_UNAVAILABLE',
  'SCREENSHOT_UNAVAILABLE',
  'INPUT_ACTIVITY_UNAVAILABLE',
  'NATIVE_OPERATION',
  'TARGET_NOT_FOREGROUND',
  'WINDOW_MINIMIZED',
  'INPUT_FAILED',
  'UNSUPPORTED_INPUT',
  'STALE_SNAPSHOT',
  'UNSUPPORTED_PATTERN',
  'UNSUPPORTED_ACTION',
  'READ_ONLY',
  'TEXT_NOT_FOUND',
  'TEXT_TOO_LONG',
  'ACTION_FAILED',
  'FOREGROUND_DENIED',
  'SHOW_FAILED',
  'SESSION_LOCKED',
])

export function windowsError(code: WindowsErrorCode, message?: string): NativeError {
  return new NativeError(code, message ?? MESSAGES[code])
}

function workerCode(code: unknown): NativeError {
  return typeof code === 'string' && WORKER_ERROR_CODES.has(code)
    ? windowsError(code as WindowsErrorCode)
    : windowsError('NATIVE_OPERATION')
}

export interface WindowsWorkerLaunch {
  readonly command: string
  readonly args: readonly string[]
}

export interface WindowsWorkerClientOptions {
  readonly launch: WindowsWorkerLaunch
  readonly requestTimeoutMs: number
  /** Whether this client's launch asked for the input worker mode. Checked on the ready frame. */
  readonly inputEnabled: boolean
}

/** One request sent by the dispose-time release hook, before the worker is closed. */
export type WindowsWorkerReleaseCall = (
  method: string,
  params: Readonly<Record<string, unknown>>,
  timeoutMs?: number,
) => Promise<unknown>

interface Handshake {
  readonly timer: NodeJS.Timeout
  readonly resolve: () => void
  readonly reject: (error: NativeError) => void
}

interface Pending {
  readonly id: number
  readonly timer: NodeJS.Timeout
  readonly resolve: (result: unknown) => void
  readonly reject: (error: NativeError) => void
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function waitForExit(exited: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    void exited.then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

/**
 * Owns one PowerShell worker process at a time. Requests are serialized: a task starts the
 * worker and completes its handshake when needed, then may exchange one request. A timeout,
 * protocol violation or process exit drops the worker and rejects the in-flight task; the next
 * task starts a replacement. Nothing is retried automatically.
 */
export class WindowsWorkerClient {
  private readonly launch: WindowsWorkerLaunch
  private readonly requestTimeoutMs: number
  private readonly inputEnabled: boolean
  private readonly queue: { tail: Promise<void> }
  private child: ChildProcessWithoutNullStreams | undefined
  private workerReady = false
  private handshake: Handshake | undefined
  private pending: Pending | undefined
  private stdout: Buffer = Buffer.alloc(0)
  private nextId = 1
  private currentSession = 0
  private disposed = false
  private disposePromise: Promise<void> | undefined
  private releasing = false

  constructor(options: WindowsWorkerClientOptions) {
    this.launch = options.launch
    this.requestTimeoutMs = options.requestTimeoutMs
    this.inputEnabled = options.inputEnabled
    this.queue = { tail: Promise.resolve() }
  }

  /** Identifies the current worker incarnation. Every replacement increments it. */
  get session(): number {
    return this.currentSession
  }

  /** Run `work` after the current worker is ready, with no other task interleaved. */
  task<T>(work: () => Promise<T> | T): Promise<T> {
    if (this.disposed) return Promise.reject(windowsError('DISPOSED'))
    const queue = this.queue
    const result = queue.tail.then(async () => {
      if (this.disposed) throw windowsError('DISPOSED')
      await this.ensureReady()
      return await work()
    })
    queue.tail = result.then(() => undefined, () => undefined)
    return result
  }

  /** Start the worker and finish its handshake. */
  ready(): Promise<void> {
    return this.task(() => undefined)
  }

  /** Exchange one request. Call only from inside a `task` callback. */
  call(method: string, params: Readonly<Record<string, unknown>>, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    if (this.disposed && !this.releasing) return Promise.reject(windowsError('DISPOSED'))
    const child = this.child
    if (child === undefined || !this.workerReady) return Promise.reject(windowsError('WORKER_EXITED'))
    const id = this.nextId++
    let payload: string
    try {
      payload = JSON.stringify({ id, method, params })
    } catch {
      return Promise.reject(windowsError('INVALID_ARGUMENT'))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.id !== id) return
        this.pending = undefined
        this.failWorker('WORKER_TIMEOUT')
        reject(windowsError('WORKER_TIMEOUT'))
      }, timeoutMs)
      this.pending = { id, timer, resolve, reject }
      child.stdin.write(payload + '\n', 'utf8', (error) => {
        if (error === undefined || error === null) return
        if (this.pending?.id !== id) return
        this.pending = undefined
        clearTimeout(timer)
        this.failWorker('WORKER_EXITED')
        reject(windowsError('WORKER_EXITED'))
      })
    })
  }

  dispose(): Promise<void> {
    return this.disposeWithRelease()
  }

  /**
   * Dispose the client. When an idle, ready worker is still alive, `release` runs first with a
   * one-shot request transport so the port can release held input before EOF/kill cleanup.
   * A release failure is rethrown after the worker has been closed. Busy workers are never
   * given the hook: their in-flight task is cancelled and the process is killed as before.
   */
  disposeWithRelease(release?: (call: WindowsWorkerReleaseCall) => Promise<void>): Promise<void> {
    this.disposed = true
    this.disposePromise ??= this.cleanup(release)
    return this.disposePromise
  }

  private spawnChild(): void {
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(this.launch.command, [...this.launch.args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      })
    } catch {
      throw windowsError('WORKER_START_FAILED')
    }
    this.child = child
    this.workerReady = false
    this.stdout = Buffer.alloc(0)
    this.nextId = 1
    this.currentSession++
    child.stdin.on('error', () => undefined)
    child.stdout.on('data', (chunk: Buffer) => {
      if (child === this.child) this.onStdout(chunk)
    })
    // Stderr is a diagnostic sink only: bytes are discarded and never copied into errors.
    child.stderr.on('data', () => undefined)
    child.on('error', () => {
      if (child === this.child) this.failWorker('WORKER_START_FAILED')
    })
    child.on('exit', () => {
      if (child === this.child) this.failWorker('WORKER_EXITED')
    })
  }

  private ensureReady(): Promise<void> {
    if (this.child !== undefined && this.workerReady) return Promise.resolve()
    if (this.child !== undefined) this.failWorker('WORKER_EXITED')
    this.spawnChild()
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.handshake?.timer !== timer) return
        this.handshake = undefined
        this.failWorker('WORKER_TIMEOUT')
        reject(windowsError('WORKER_TIMEOUT'))
      }, this.requestTimeoutMs)
      this.handshake = { timer, resolve, reject }
    })
  }

  /** Reject the in-flight operation, stop the worker and forget its process handle. */
  private failWorker(code: WindowsErrorCode): void {
    const child = this.child
    this.child = undefined
    this.workerReady = false
    this.stdout = Buffer.alloc(0)
    if (child !== undefined) {
      try {
        child.stdin.end()
      } catch {
        // The pipe may already be closed.
      }
      try {
        child.kill()
      } catch {
        // The process may already have exited.
      }
    }
    const error = windowsError(code)
    const handshake = this.handshake
    this.handshake = undefined
    if (handshake !== undefined) {
      clearTimeout(handshake.timer)
      handshake.reject(error)
    }
    const pending = this.pending
    this.pending = undefined
    if (pending !== undefined) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
  }

  private onStdout(chunk: Buffer): void {
    this.stdout = this.stdout.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.stdout, chunk])
    for (;;) {
      const newline = this.stdout.indexOf(0x0a)
      if (newline < 0) break
      let line = this.stdout.subarray(0, newline)
      this.stdout = this.stdout.subarray(newline + 1)
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1)
      if (line.length === 0) continue
      if (line.length > MAX_WORKER_FRAME_BYTES) {
        this.failWorker('WORKER_PROTOCOL')
        return
      }
      this.onFrame(line.toString('utf8'))
      if (this.child === undefined) return
    }
    if (this.stdout.length > MAX_WORKER_FRAME_BYTES) this.failWorker('WORKER_PROTOCOL')
  }

  private onFrame(text: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(text)
    } catch {
      this.failWorker('WORKER_PROTOCOL')
      return
    }
    if (!isRecord(frame)) {
      this.failWorker('WORKER_PROTOCOL')
      return
    }
    if (!this.workerReady) {
      const handshake = this.handshake
      if (
        frame.event === 'ready' &&
        frame.protocol === WINDOWS_WORKER_PROTOCOL &&
        frame.input === this.inputEnabled &&
        handshake !== undefined
      ) {
        this.handshake = undefined
        clearTimeout(handshake.timer)
        this.workerReady = true
        handshake.resolve()
      } else {
        this.failWorker('WORKER_PROTOCOL')
      }
      return
    }
    const pending = this.pending
    if (pending === undefined || frame.id !== pending.id) {
      this.failWorker('WORKER_PROTOCOL')
      return
    }
    if (frame.ok === true) {
      this.pending = undefined
      clearTimeout(pending.timer)
      pending.resolve(frame.result)
    } else if (frame.ok === false) {
      this.pending = undefined
      clearTimeout(pending.timer)
      pending.reject(workerCode(frame.code))
    } else {
      this.failWorker('WORKER_PROTOCOL')
    }
  }

  private async cleanup(release?: (call: WindowsWorkerReleaseCall) => Promise<void>): Promise<void> {
    const child = this.child
    const wasBusy = this.pending !== undefined || this.handshake !== undefined
    const canRelease =
      release !== undefined &&
      !wasBusy &&
      child !== undefined &&
      this.workerReady &&
      this.child === child
    const error = windowsError('DISPOSED')
    const handshake = this.handshake
    this.handshake = undefined
    if (handshake !== undefined) {
      clearTimeout(handshake.timer)
      handshake.reject(error)
    }
    const pending = this.pending
    this.pending = undefined
    if (pending !== undefined) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    // Queued tasks observe the disposed flag and reject without starting another worker.
    await this.queue.tail
    let releaseError: unknown
    if (canRelease && child !== undefined) {
      if (this.child === child && this.workerReady && child.exitCode === null && child.signalCode === null) {
        this.releasing = true
        try {
          await release((method, params, timeoutMs = this.requestTimeoutMs) => this.call(method, params, timeoutMs))
        } catch (caught) {
          releaseError = caught
        } finally {
          this.releasing = false
        }
      }
      // The worker may have failed during release; detach whatever child handle is left.
      this.child = undefined
      this.workerReady = false
      this.stdout = Buffer.alloc(0)
    } else {
      this.child = undefined
      this.workerReady = false
      this.stdout = Buffer.alloc(0)
    }
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
      if (releaseError !== undefined) throw releaseError
      return
    }
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
    })
    let closed = false
    if (!wasBusy) {
      try {
        child.stdin.end()
      } catch {
        // Ignore a closed pipe; the kill fallback still runs.
      }
      closed = await waitForExit(exited, GRACEFUL_EXIT_MS)
    }
    if (!closed) {
      try {
        child.kill()
      } catch {
        // An already-exited process still settles through the exit event.
      }
      closed = await waitForExit(exited, FORCE_EXIT_MS)
    }
    if (!closed) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Report the missing exit below.
      }
      closed = await waitForExit(exited, FORCE_EXIT_MS)
    }
    if (releaseError !== undefined) throw releaseError
    if (closed) return
    throw windowsError('WORKER_CLEANUP')
  }
}

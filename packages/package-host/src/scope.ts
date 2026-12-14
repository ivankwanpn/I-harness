type Dispose = () => void | Promise<void>
type Effect = { dispose: Dispose; flight?: Promise<void>; failed?: boolean }

/** Only callbacks registered on this installation are released. A dependency value is always borrowed. */
export class Resources {
  readonly controller = new AbortController()
  private effects = new Set<Effect>()
  private retired = false
  get disposed() {
    return this.retired
  }

  onDispose = (dispose: Dispose) => {
    if (typeof dispose !== 'function' || this.retired)
      throw Error('This installation cannot register a disposer.')
    const effect = { dispose }
    this.effects.add(effect)
    if (this.controller.signal.aborted) this.release(effect)
  }
  private release(effect: Effect, after?: Promise<void>) {
    if (!effect.flight) {
      effect.flight = (after ?? Promise.resolve())
        .then(() => effect.dispose())
        .then(
          () => {
            this.effects.delete(effect)
          },
          (cause) => {
            effect.failed = true
            throw cause
          },
        )
      void effect.flight.catch(() => {})
    }
    return effect.flight
  }
  stop(reason: unknown, retry = false) {
    this.controller.abort(reason)
    let prior: Promise<void> | undefined
    for (const effect of [...this.effects].reverse()) {
      if (retry && effect.failed) {
        effect.failed = false
        effect.flight = undefined
      }
      prior = this.release(effect, prior).catch(() => {})
    }
  }
  async drained() {
    const seen = new Set<Promise<void>>(),
      failures: unknown[] = []
    for (;;) {
      const pending = [...this.effects]
        .map((effect) => this.release(effect))
        .filter((flight) => !seen.has(flight))
      if (!pending.length) break
      for (const flight of pending) seen.add(flight)
      const results = await Promise.allSettled(pending)
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
    }
    if (!failures.length) this.retired = true
    return failures
  }
}

/** Cancels just the dependent's wait. Another installation may still own the same provider. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop)
        resolve(value)
      },
      (cause) => {
        signal.removeEventListener('abort', stop)
        reject(cause)
      },
    )
  })
}

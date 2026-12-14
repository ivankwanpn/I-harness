import { CancellationTokenSource, type CancellationToken } from 'vscode-languageserver-protocol'

/** Release the caller even when a host checker or server never finishes its work. */
export async function interruptible<T>(signal: AbortSignal, start: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let onAbort!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    // Install both rejection handlers before user or transport code gets to run.
    return await Promise.race([
      interrupted,
      Promise.resolve().then(() => {
        signal.throwIfAborted()
        return start()
      }),
    ])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export async function request<T>(
  signal: AbortSignal,
  connectionLifetime: AbortSignal,
  send: (token: CancellationToken) => Promise<T>,
) {
  const source = new CancellationTokenSource()
  const cancel = () => {
    if (!connectionLifetime.aborted) source.cancel()
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await interruptible(signal, () => send(source.token))
  } finally {
    signal.removeEventListener('abort', cancel)
    source.dispose()
  }
}

/**
 * One provider may drive the desktop at a time. A second registration fails
 * and names the registered provider, including when it repeats the same name.
 */
export interface ComputerUseRegistry {
  /** The registered provider name, or undefined when the slot is free. */
  readonly provider: string | undefined
  /**
   * Reserve the sole provider slot until the returned disposer runs.
   * The disposer is idempotent and cannot release a later registration.
   */
  register(name: string): () => void
}

export function createComputerUseRegistry(): ComputerUseRegistry {
  let current: { readonly name: string; readonly token: symbol } | undefined
  return {
    get provider() {
      return current?.name
    },
    register(name: string) {
      if (typeof name !== 'string' || !name.trim()) {
        throw new TypeError('Provider name must be a non-empty string.')
      }
      if (current !== undefined) {
        throw new Error('A computer-use provider is already registered: ' + current.name)
      }
      const token = Symbol(name)
      current = { name, token }
      return () => {
        if (current?.token === token) current = undefined
      }
    },
  }
}

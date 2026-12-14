export interface CheckpointProtectionContext {
  readonly scope: string
  readonly generation: string
}

/**
 * A trusted host adapter. Input buffers are borrowed for the duration of the call.
 * Returned buffers transfer ownership to the vault, which may clear them.
 */
export interface CheckpointProtector {
  protect(secret: Uint8Array, context: CheckpointProtectionContext): Uint8Array | Promise<Uint8Array>
  unprotect(wrapped: Uint8Array, context: CheckpointProtectionContext): Uint8Array | Promise<Uint8Array>
}

export interface CheckpointVaultOptions {
  directory: string
  scope: string
  protector?: CheckpointProtector
}

export interface CheckpointVault {
  provision(generation: string): Promise<void>
  seriesKey(generation: string, series: string): Promise<Uint8Array>
  read(generation: string, series: string): Promise<Uint8Array | undefined>
  replace(generation: string, series: string, bytes: Uint8Array): Promise<void>
  discard(generation: string): Promise<void>
  close(): void
}

export function createCheckpointVault(options: CheckpointVaultOptions): CheckpointVault

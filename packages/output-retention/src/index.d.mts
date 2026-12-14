export interface OutputStoreOptions {
  /** An existing, caller-owned, private absolute directory. */
  readonly root: string
  readonly workspaceId: string
  /** Include the session generation if session names can be reused. */
  readonly sessionId: string
  /** Maximum bytes held before spilling. Defaults to 32 KiB. */
  readonly spillBytes?: number
}

export interface OutputReceipt {
  readonly ref: string
  readonly bytes: number
  /** Lowercase SHA-256 of the original bytes. */
  readonly sha256: string
}

export interface OutputPage {
  readonly text: string
  readonly offset: number
  readonly bytes: number
  readonly totalBytes: number
  /** Byte offset of the next complete character. Absent at EOF. */
  readonly nextOffset?: number
}

export interface OutputReadOptions {
  readonly offset?: number
  /** 4 to 65536 bytes. Defaults to 16384. */
  readonly limitBytes?: number
  readonly signal?: AbortSignal
}

export interface OutputWriter {
  /** Await each write before submitting the next chunk or finishing. */
  write(chunk: Uint8Array | string): Promise<void>
  finish(): Promise<OutputReceipt>
  abort(): Promise<void>
}

export interface OutputStore {
  begin(options?: { readonly signal?: AbortSignal }): OutputWriter
  save(data: Uint8Array | string, options?: { readonly signal?: AbortSignal }): Promise<OutputReceipt>
  read(ref: string, options?: OutputReadOptions): Promise<OutputPage>
  /** Returns false if no output exists for this reference in the current scope. */
  remove(ref: string): Promise<boolean>
  /** Aborts unfinished writers and drains active operations. Keeps published outputs. */
  close(): Promise<void>
}

export function openOutputStore(options: OutputStoreOptions): Promise<OutputStore>

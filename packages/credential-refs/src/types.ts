/** Source of a configured value; "file" is also the projected write target of an unconfigured ref. */
export type CredentialSource = "env" | "file"

/** One-way describe record — never carries the value itself. */
export interface CredentialInfo {
  configured: boolean
  source: CredentialSource
  /** false when the ref is env-shadowed (a file write would never take effect). */
  writable: boolean
}

export interface CredentialStore {
  /** Redacted synchronous snapshot: configured/source/writable only. */
  describe(refs: string[]): Record<string, CredentialInfo>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
  /** INTERNAL value read for model/client builders; never return this through a UI-facing reader. */
  resolve(ref: string): string | undefined
}

/** The write-time document shape: a single `refs` map. */
export interface CredentialDocument {
  refs: Record<string, string>
}

/** Injectable host dependencies; defaults are process.env, console.warn and the Windows DACL helper. */
export interface CredentialStoreOptions {
  warn?: (message: string) => void
  env?: NodeJS.ProcessEnv
  /** Windows-only path protection hook; defaults to `protectWindowsPath` from `@ih-neo/private-files`. */
  protectWindowsPath?: (path: string) => Promise<void>
}

export type ProviderAuthRef =
  | { kind: "api-key-ref"; ref: string }
  | { kind: "ambient" }
  | { kind: "oauth-account-ref"; accountId: string }

export type ResolvedProviderAuth =
  | { kind: "api-key"; value: string }
  | { kind: "bearer"; accessToken: string; expiresAt?: number; authEpoch?: string }
  | { kind: "ambient" }

export interface ProviderAuthResolverContext {
  providerId: string
  purpose: "discovery" | "inference"
  signal?: AbortSignal
}

export interface ProviderAuthResolver {
  describe(ref: ProviderAuthRef): Promise<{
    configured: boolean
    source: "env" | "file" | "ambient" | "oauth"
    writable: boolean
  }>
  resolve(ref: ProviderAuthRef, context: ProviderAuthResolverContext): Promise<ResolvedProviderAuth | undefined>
}

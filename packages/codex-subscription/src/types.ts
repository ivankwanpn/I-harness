/** Public contracts for the Neo-owned OpenAI Codex subscription account service. */

export type CodexSubscriptionStatus = "disconnected" | "pending" | "connected" | "reauth-required"

/** The only login material ever exposed through safe state. */
export interface CodexLogin {
  userCode: string
  verificationUrl: string
}

export interface CodexCreditBalance {
  balance?: string
  unlimited?: boolean
  hasCredits?: boolean
}

export interface CodexCredit {
  id: string
  status: string
  resetType: string
  title?: string
  expiresAt?: number
}

export interface CodexUsageWindow {
  name: string
  usedPercent: number
  resetsAt?: number
  limitSeconds?: number
  scopeName?: string
}

/**
 * Safe presentation state. It is built from an explicit allowlist and never
 * contains access/refresh/ID tokens, token expiry, subject, workspace ID,
 * session ID, request headers or upstream response bodies.
 */
export interface CodexSubscriptionState {
  status: CodexSubscriptionStatus
  accountId?: string
  email?: string
  plan?: string
  login?: CodexLogin
  availableCount?: number
  creditBalance?: CodexCreditBalance
  usageUpdatedAt?: number
  credits?: CodexCredit[]
  windows?: CodexUsageWindow[]
  message?: string
}

/**
 * Short-lived capability for the model/catalog transport. This is an internal
 * capability: never expose it to the renderer, settings or other untrusted input.
 */
export interface CodexAuthorizeResult {
  accessToken: string
  /** The workspace identifier sent as ChatGPT-Account-Id by the transport. */
  accountId: string
  authEpoch?: string
}

/** Trusted process-level injection. Never populate these from renderer or settings input. */
export interface CodexSubscriptionDependencies {
  /** Injected fetch is never closed by the service. Default is a Neo system transport owned and closed by the service. */
  fetch?: typeof fetch
  now?: () => number
  pollIntervalMs?: number
  attemptTimeoutMs?: number
}

export interface CodexSubscriptionOptions {
  /** Directory holding the legacy-compatible management.json and management.lock. */
  directory: string
  /** Legacy-compatible nested injection shape, used for offline tests or host-owned transport. */
  trustedTestDependencies?: CodexSubscriptionDependencies
  /** Top-level aliases for the same trusted injection values; nested values win when both are present. */
  fetch?: typeof fetch
  now?: () => number
  pollIntervalMs?: number
  attemptTimeoutMs?: number
}

export interface CodexSubscription {
  hasActiveLogin(): boolean
  state(): Promise<CodexSubscriptionState>
  start(): Promise<void>
  cancel(): Promise<void>
  refresh(): Promise<void>
  /**
   * Authorize a model transport lease for the signed-in account. The returned
   * bearer is short-lived and must never cross into renderer state. Refreshes
   * the access token under the management lock when it is near expiry.
   */
  authorize(accountId: string, signal?: AbortSignal): Promise<CodexAuthorizeResult>
  /** Alias of {@link authorize} for the legacy coding-subscriptions caller during P4. */
  token(accountId: string, signal?: AbortSignal): Promise<CodexAuthorizeResult>
  signOut(expectedAccountId?: string): Promise<void>
  close(): Promise<void>
}

/** Legacy-compatible aliases for the P4 transition. */
export type CodexManagement = CodexSubscription
export type CodexManagementOptions = CodexSubscriptionOptions
export type OpenAiManagementState = CodexSubscriptionState

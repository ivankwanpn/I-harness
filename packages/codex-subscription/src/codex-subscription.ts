/**
 * Neo-owned OpenAI Codex subscription account service.
 *
 * Wire contracts remain the legacy codex-management.ts contracts: the same
 * issuer, OAuth client, device endpoints, authorization-code exchange, token
 * refresh, JWKS identity verification, usage endpoints and revocation flow.
 * Legacy management.json v1 documents stay readable and writable, including
 * unknown fields and the untouched redemptions array. Reset-card redemption
 * and model-catalog mutation endpoints are intentionally not part of this
 * service; callers obtain short-lived transport credentials via authorize().
 */
import { createHash, randomUUID } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { JSONWebKeySet } from "jose"
import { createLocalJWKSet, jwtVerify } from "jose"
import { acquireSessionLock } from "@ih-neo/fs-lock"
import { createSystemFetch } from "@ih-neo/http-transport"
import {
  ensurePrivateDirectory,
  protectWindowsPath,
  restrictPrivateFile,
  writeFileAtomic,
} from "@ih-neo/private-files"
import { createLiveExecutionEpoch } from "./epoch.ts"
import {
  ACCOUNT_MISMATCH,
  CLIENT_REJECTED,
  CodexSubscriptionError,
  fail,
  LOCK_FAILED,
  SERVICE_CLOSED,
  SIGN_IN_AGAIN,
  SIGN_IN_CANCELLED,
  SIGN_IN_EXPIRED,
  SIGN_IN_FAILED,
  SIGN_IN_GENERIC_FAILED,
  SIGN_IN_PENDING,
  SIGN_IN_REQUIRED,
  SIGN_IN_SAVE_FAILED,
  SIGN_OUT_UNCONFIRMED,
  STORE_READ_FAILED,
  STORE_WRITE_FAILED,
  TEMPORARY,
} from "./errors.ts"
import type {
  CodexAuthorizeResult,
  CodexCredit,
  CodexCreditBalance,
  CodexLogin,
  CodexSubscription,
  CodexSubscriptionOptions,
  CodexSubscriptionState,
  CodexUsageWindow,
  OpenAiManagementState,
} from "./types.ts"

const ISSUER = "https://auth.openai.com"
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const DEVICE = `${ISSUER}/api/accounts/deviceauth`
const TOKEN = `${ISSUER}/oauth/token`
const VERIFY = `${ISSUER}/codex/device`
const BACKEND = "https://chatgpt.com/backend-api/wham"
const USER_AGENT = "I-harness-codex-management"
const TERMINAL_REFRESH_ERRORS = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
])
const PROFILE_KNOWN_KEYS = new Set([
  "accountId",
  "subject",
  "workspaceId",
  "email",
  "sessionId",
  "status",
  "accessToken",
  "refreshToken",
  "idToken",
  "expiresAt",
  "view",
  "models",
])
const VIEW_KNOWN_KEYS = new Set([
  "plan",
  "availableCount",
  "creditBalance",
  "usageUpdatedAt",
  "credits",
  "windows",
  "message",
])

interface View {
  plan?: string
  availableCount?: number
  creditBalance?: CodexCreditBalance
  usageUpdatedAt?: number
  credits?: CodexCredit[]
  windows?: CodexUsageWindow[]
  message?: string
  [key: string]: unknown
}
interface Profile {
  accountId: string
  subject: string
  workspaceId: string
  email?: string
  sessionId: string
  status: "connected" | "reauth-required"
  accessToken?: string
  refreshToken?: string
  idToken?: string
  expiresAt?: number
  view: View
  models?: unknown[]
  [key: string]: unknown
}
interface PendingRedemption {
  accountId: string
  requestId: string
  creditId: string
  [key: string]: unknown
}
interface Attempt {
  id: string
  expiresAt: number
  [key: string]: unknown
}
interface Document {
  version: 1
  profile?: Profile
  attempt?: Attempt
  redemptions: PendingRedemption[]
  [key: string]: unknown
}
interface Login {
  id: string
  expiresAt: number
  controller: AbortController
  userCode?: string
  deviceAuthId?: string
  timer?: NodeJS.Timeout
  job?: Promise<void>
}
interface Claims {
  subject: string
  workspaceId: string
  email?: string
}

class IdentityError extends CodexSubscriptionError {}
class HttpError extends CodexSubscriptionError {
  readonly status: number
  readonly oauthCode: string | undefined
  constructor(status: number, oauthCode?: string) {
    super(TEMPORARY)
    this.status = status
    this.oauthCode = oauthCode
  }
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0
const headerCredential = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]+$/.test(value)

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fail("OpenAI management returned an invalid response")
  }
  return value as Record<string, unknown>
}
function optionalObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
}
function unknownFields(value: unknown, known: Set<string>): Record<string, unknown> {
  const fields = optionalObject(value)
  if (!fields) return {}
  // Null prototype + defineProperty keeps names such as "__proto__" as ordinary
  // JSON-owned data instead of invoking Object.prototype setters.
  const extra: Record<string, unknown> = Object.create(null)
  for (const [key, field] of Object.entries(fields)) {
    if (!known.has(key)) Object.defineProperty(extra, key, { value: field, enumerable: true, writable: true, configurable: true })
  }
  return extra
}

function creditBalance(value: unknown): CodexCreditBalance | undefined {
  const fields = optionalObject(value)
  if (!fields) return undefined
  const result: CodexCreditBalance = {}
  // Codex's CreditStatusDetails maps has_credits/unlimited and a nullable string
  // balance. Preserve valid decimal precision; numeric input normalizes to text.
  const raw =
    typeof fields.balance === "string"
      ? fields.balance.trim()
      : typeof fields.balance === "number"
        ? String(fields.balance)
        : ""
  if (
    /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw) &&
    Number.isFinite(Number(raw)) &&
    Number(raw) >= 0
  )
    result.balance = raw
  if (typeof fields.unlimited === "boolean") result.unlimited = fields.unlimited
  if (typeof fields.hasCredits === "boolean") result.hasCredits = fields.hasCredits
  return Object.keys(result).length ? result : undefined
}

function clearTokens(profile: Profile): void {
  delete profile.accessToken
  delete profile.refreshToken
  delete profile.idToken
  delete profile.expiresAt
  profile.status = "reauth-required"
  profile.view = {}
  profile.models = []
}

/** Explicit allowlist: disk/server records never become arbitrary public state objects. */
function publicView(view: unknown): View {
  const fields = optionalObject(view)
  if (!fields) return {}
  const result: View = {}
  if (typeof fields.plan === "string") result.plan = fields.plan
  const available = count(fields.availableCount)
  if (available !== undefined) result.availableCount = available
  const balance = creditBalance(fields.creditBalance)
  if (balance) result.creditBalance = balance
  const updated = count(fields.usageUpdatedAt)
  if (updated !== undefined) result.usageUpdatedAt = updated
  if (Array.isArray(fields.credits)) {
    const credits: CodexCredit[] = []
    for (const raw of fields.credits) {
      const credit = optionalObject(raw)
      if (!credit || !text(credit.id) || !text(credit.status) || !text(credit.resetType)) continue
      const entry: CodexCredit = {
        id: credit.id,
        status: credit.status,
        resetType: credit.resetType,
      }
      if (typeof credit.title === "string") entry.title = credit.title
      if (typeof credit.expiresAt === "number" && Number.isFinite(credit.expiresAt))
        entry.expiresAt = credit.expiresAt
      credits.push(entry)
    }
    result.credits = credits
  }
  if (Array.isArray(fields.windows)) {
    const windows: CodexUsageWindow[] = []
    for (const raw of fields.windows) {
      const window = optionalObject(raw)
      if (
        !window ||
        typeof window.name !== "string" ||
        typeof window.usedPercent !== "number" ||
        !Number.isFinite(window.usedPercent)
      )
        continue
      const entry: CodexUsageWindow = { name: window.name, usedPercent: window.usedPercent }
      if (typeof window.scopeName === "string" && window.scopeName.trim())
        entry.scopeName = window.scopeName
      if (typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt))
        entry.resetsAt = window.resetsAt
      const limitSeconds = count(window.limitSeconds)
      if (limitSeconds !== undefined && limitSeconds > 0) entry.limitSeconds = limitSeconds
      windows.push(entry)
    }
    result.windows = windows
  }
  if (typeof fields.message === "string") result.message = fields.message
  return result
}

/**
 * Create the Neo Codex subscription account service.
 *
 * @param options legacy-compatible `directory` plus trusted process injection.
 *   The directory must be the existing `coding-plans/openai-codex` location;
 *   this service never migrates or reformats unrelated fields.
 */
export function createCodexSubscription(options: CodexSubscriptionOptions): CodexSubscription {
  const directory = resolve(options.directory)
  const path = join(directory, "management.json")
  const nested = options.trustedTestDependencies ?? {}
  const injectedFetch = nested.fetch ?? options.fetch
  const injectedNow = nested.now ?? options.now
  const pollIntervalOverride = nested.pollIntervalMs ?? options.pollIntervalMs
  const attemptTimeoutOverride = nested.attemptTimeoutMs ?? options.attemptTimeoutMs
  const transport = injectedFetch ? undefined : createSystemFetch()
  const fetcher: typeof fetch = injectedFetch ?? transport!.fetch
  const now = injectedNow ?? Date.now
  let initialized: Promise<void> | undefined
  let pending: Login | undefined
  let closed = false
  let message: string | undefined
  let closePromise: Promise<void> | undefined
  const polls = new Set<Promise<void>>()
  const liveExecutionEpoch = createLiveExecutionEpoch()

  /** Directory protection happens before any lock is acquired. Errors stay fixed and path/token free. */
  const initialize = (): Promise<void> =>
    (initialized ??= ensurePrivateDirectory(directory).catch(() => {
      throw fail(STORE_READ_FAILED)
    }))

  async function read(): Promise<Document> {
    try {
      const stat = await lstat(path)
      if (stat.isSymbolicLink() || !stat.isFile()) throw fail(STORE_READ_FAILED)
      await restrictPrivateFile(path)
      const value = object(JSON.parse(await readFile(path, "utf8")))
      if (value.version !== 1 || !Array.isArray(value.redemptions)) throw fail(STORE_READ_FAILED)
      if (value.profile) {
        const profile = object(value.profile)
        if (
          !["connected", "reauth-required"].includes(String(profile.status)) ||
          !text(profile.accountId) ||
          !text(profile.subject) ||
          !text(profile.workspaceId) ||
          !text(profile.sessionId) ||
          !optionalObject(profile.view)
        )
          throw fail(STORE_READ_FAILED)
      }
      if (value.attempt) {
        const attempt = object(value.attempt)
        if (!text(attempt.id) || typeof attempt.expiresAt !== "number") throw fail(STORE_READ_FAILED)
      }
      for (const raw of value.redemptions) {
        const redemption = object(raw)
        if (
          !text(redemption.accountId) ||
          !text(redemption.requestId) ||
          !text(redemption.creditId)
        )
          throw fail(STORE_READ_FAILED)
      }
      return value as unknown as Document
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
        return { version: 1, redemptions: [] }
      throw fail(STORE_READ_FAILED)
    }
  }

  const save = async (doc: Document): Promise<void> => {
    try {
      await writeFileAtomic(path, JSON.stringify(doc), {
        mode: 0o600,
        ...(process.platform === "win32" ? { prepareTemp: protectWindowsPath } : {}),
      })
    } catch {
      throw fail(STORE_WRITE_FAILED)
    }
  }

  async function locked<T>(work: (doc: Document) => Promise<T>): Promise<T> {
    await initialize()
    // Lock diagnostics from the OS layer may contain the private directory path.
    // Translate both acquisition and release failures to one fixed public error.
    const lease = await acquireSessionLock({ lockPath: join(directory, "management.lock"), deadlineMs: 90_000 }).catch(() => {
      throw fail(LOCK_FAILED)
    })
    let result: T | undefined
    let failure: unknown
    let failed = false
    try {
      result = await work(await read())
    } catch (error) {
      failed = true
      failure = error
    }
    let releaseFailed = false
    try {
      await lease.release()
    } catch {
      releaseFailed = true
    }
    if (releaseFailed) throw fail(LOCK_FAILED)
    if (failed) throw failure
    return result as T
  }

  async function request(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    try {
      // Headers can throw with the rejected value in the error message, so
      // construction belongs inside the same redaction boundary as transport.
      const headers = new Headers(init.headers)
      headers.set("User-Agent", USER_AGENT)
      const deadline = AbortSignal.timeout(15_000)
      const combined = signal ? AbortSignal.any([deadline, signal]) : deadline
      return await fetcher(url, { ...init, headers, redirect: "error", signal: combined })
    } catch {
      if (signal?.aborted) throw abortReason(signal)
      throw fail(TEMPORARY)
    }
  }

  async function json(response: Response): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> | undefined
    try {
      body = object(await response.json())
    } catch {
      /* Upstream bodies are never exposed. */
    }
    if (!response.ok) {
      const code =
        typeof body?.error === "string" ? body.error : optionalObject(body?.error)?.code ?? body?.code
      throw new HttpError(response.status, typeof code === "string" ? code.toLowerCase() : undefined)
    }
    if (!body) throw fail("OpenAI management returned an invalid response")
    return body
  }

  const jsonPost = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })

  async function metadata(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const data = await json(await request(`${ISSUER}/.well-known/openid-configuration`, {}, signal))
    if (data.issuer !== ISSUER) throw new IdentityError("OpenAI management identity could not be verified")
    return data
  }

  function endpoint(value: unknown): string {
    try {
      const url = new URL(String(value))
      if (
        url.protocol === "https:" &&
        url.origin === ISSUER &&
        !url.username &&
        !url.password &&
        !url.hash
      )
        return url.href
    } catch {
      /* Reject below. */
    }
    throw new IdentityError("OpenAI management identity could not be verified")
  }

  async function identity(idToken: string, signal?: AbortSignal): Promise<Claims> {
    const meta = await metadata(signal)
    const jwks = await json(await request(endpoint(meta.jwks_uri), {}, signal))
    try {
      const { payload } = await jwtVerify(
        idToken,
        createLocalJWKSet(jwks as unknown as JSONWebKeySet),
        {
          issuer: ISSUER,
          audience: CLIENT_ID,
          algorithms: ["RS256", "ES256"],
          requiredClaims: ["sub", "exp"],
          currentDate: new Date(now()),
        },
      )
      const workspaceId = optionalObject(payload["https://api.openai.com/auth"])?.chatgpt_account_id
      if (
        !text(payload.sub) ||
        !headerCredential(workspaceId) ||
        (payload.azp !== undefined && payload.azp !== CLIENT_ID)
      )
        throw new Error()
      return {
        subject: payload.sub,
        workspaceId,
        ...(typeof payload.email === "string" ? { email: payload.email } : {}),
      }
    } catch {
      throw new IdentityError("OpenAI management identity could not be verified")
    }
  }

  function tokenFields(data: Record<string, unknown>): {
    accessToken: string
    expiresAt: number
    refreshToken?: string
    idToken?: string
  } {
    if (
      !headerCredential(data.access_token) ||
      (data.token_type !== undefined && data.token_type !== "Bearer") ||
      (data.expires_in !== undefined &&
        (typeof data.expires_in !== "number" ||
          !Number.isFinite(data.expires_in) ||
          data.expires_in <= 0))
    )
      throw fail("OpenAI management returned invalid credentials")
    return {
      accessToken: data.access_token,
      expiresAt: now() + (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000,
      ...(text(data.refresh_token) ? { refreshToken: data.refresh_token } : {}),
      ...(text(data.id_token) ? { idToken: data.id_token } : {}),
    }
  }

  async function access(doc: Document, profile: Profile, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (profile.status !== "connected" || !profile.accessToken)
      throw fail(SIGN_IN_AGAIN)
    if (!headerCredential(profile.accessToken) || !headerCredential(profile.workspaceId))
      throw fail("OpenAI management credentials are invalid. Sign in again.")
    if (profile.expiresAt && profile.expiresAt > now() + 60_000) return
    if (!profile.refreshToken) {
      clearTokens(profile)
      await save(doc)
      throw fail(SIGN_IN_AGAIN)
    }
    try {
      const response = await json(
        await request(
          TOKEN,
          {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "refresh_token",
              client_id: CLIENT_ID,
              refresh_token: profile.refreshToken,
            }),
          },
          signal,
        ),
      )
      const next = tokenFields(response)
      // Rotation is durable before secondary JWKS I/O can fail. The new access
      // token is installed only after any returned identity has been validated.
      if (next.refreshToken) {
        profile.refreshToken = next.refreshToken
        await save(doc)
      }
      if (next.idToken) {
        const claims = await identity(next.idToken, signal)
        if (claims.subject !== profile.subject || claims.workspaceId !== profile.workspaceId)
          throw new IdentityError("OpenAI management account did not match")
      }
      // Refresh rotation above may already be durable, but cancellation must
      // never install the new access/expiry pair after the caller aborted.
      signal?.throwIfAborted()
      Object.assign(profile, next)
      await save(doc)
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal)
      if (error instanceof HttpError && error.status < 500 && error.oauthCode === "invalid_client")
        throw fail(CLIENT_REJECTED)
      if (
        error instanceof IdentityError ||
        (error instanceof HttpError &&
          error.status >= 400 &&
          error.status < 500 &&
          (error.status === 401 || TERMINAL_REFRESH_ERRORS.has(error.oauthCode ?? "")))
      ) {
        clearTokens(profile)
        await save(doc)
        throw fail(SIGN_IN_AGAIN)
      }
      throw fail(TEMPORARY)
    }
  }

  function selected(doc: Document): Profile {
    if (!doc.profile) throw fail(SIGN_IN_REQUIRED)
    return doc.profile
  }

  const authHeaders = (profile: Profile): Record<string, string> => ({
    Authorization: `Bearer ${profile.accessToken}`,
    "ChatGPT-Account-Id": profile.workspaceId,
  })

  function matchAccount(data: Record<string, unknown>, profile: Profile): void {
    if (data.account_id !== undefined && data.account_id !== profile.workspaceId)
      throw fail(ACCOUNT_MISMATCH)
  }

  function windowName(seconds: unknown, fallback: string): string {
    if (typeof seconds !== "number" || seconds <= 0) return fallback
    if (seconds % 86400 === 0) return `${seconds / 86400} days`
    if (seconds % 3600 === 0) return `${seconds / 3600} hours`
    return `${Math.round(seconds / 60)} minutes`
  }

  function windows(data: Record<string, unknown>): CodexUsageWindow[] {
    const out: CodexUsageWindow[] = []
    const add = (raw: unknown, scopeName: string | undefined = undefined) => {
      const limit = optionalObject(raw)
      for (const [key, fallback] of [
        ["primary_window", "Primary window"],
        ["secondary_window", "Secondary window"],
      ] as const) {
        const window = optionalObject(limit?.[key])
        if (
          !window ||
          typeof window.used_percent !== "number" ||
          !Number.isFinite(window.used_percent) ||
          window.used_percent < 0
        )
          continue
        const resetsAt =
          typeof window.reset_at === "number" && Number.isFinite(window.reset_at)
            ? window.reset_at * 1000
            : typeof window.reset_after_seconds === "number" &&
                Number.isFinite(window.reset_after_seconds)
              ? now() + window.reset_after_seconds * 1000
              : undefined
        const limitSeconds = count(window.limit_window_seconds)
        const entry: CodexUsageWindow = {
          name: (scopeName ? `${scopeName}: ` : "") + windowName(window.limit_window_seconds, fallback),
          usedPercent: window.used_percent,
        }
        if (scopeName) entry.scopeName = scopeName
        if (resetsAt !== undefined) entry.resetsAt = resetsAt
        if (limitSeconds !== undefined && limitSeconds > 0) entry.limitSeconds = limitSeconds
        out.push(entry)
      }
    }
    add(data.rate_limit)
    if (Array.isArray(data.additional_rate_limits))
      for (const raw of data.additional_rate_limits) {
        const extra = optionalObject(raw)
        if (extra)
          add(
            extra.rate_limit,
            typeof extra.limit_name === "string" ? extra.limit_name.trim() : undefined,
          )
      }
    return out
  }

  function creditRows(data: Record<string, unknown>): CodexCredit[] {
    if (!Array.isArray(data.credits)) throw fail("OpenAI reset-card details are unavailable")
    return data.credits.map((raw) => {
      const credit = object(raw)
      if (!text(credit.id) || !text(credit.status) || !text(credit.reset_type))
        throw fail("OpenAI reset-card details are unavailable")
      const expiresAt = typeof credit.expires_at === "string" ? Date.parse(credit.expires_at) : undefined
      return {
        id: credit.id,
        status: credit.status,
        resetType: credit.reset_type,
        ...(typeof credit.title === "string" ? { title: credit.title } : {}),
        ...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
      }
    })
  }

  async function view(doc: Document, profile: Profile): Promise<void> {
    await access(doc, profile)
    const preserved = unknownFields(profile.view, VIEW_KNOWN_KEYS)
    try {
      const usage = await json(await request(`${BACKEND}/usage`, { headers: authHeaders(profile) }))
      matchAccount(usage, profile)
      const rawCredits = optionalObject(usage.credits)
      const balance = creditBalance({
        balance: rawCredits?.balance,
        hasCredits: rawCredits?.has_credits,
        unlimited: rawCredits?.unlimited,
      })
      const next: View = {
        ...preserved,
        ...(typeof usage.plan_type === "string" ? { plan: usage.plan_type } : {}),
        windows: windows(usage),
        usageUpdatedAt: now(),
        ...(balance ? { creditBalance: balance } : {}),
      }
      const available = count(optionalObject(usage.rate_limit_reset_credits)?.available_count)
      if (available !== undefined) next.availableCount = available
      try {
        const details = await json(
          await request(`${BACKEND}/rate-limit-reset-credits`, { headers: authHeaders(profile) }),
        )
        matchAccount(details, profile)
        next.credits = creditRows(details)
        const detailAvailable = count(details.available_count)
        if (detailAvailable !== undefined) next.availableCount = detailAvailable
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) throw error
        if (error instanceof CodexSubscriptionError && error.message === ACCOUNT_MISMATCH) throw error
        next.message = "Reset-card details are unavailable. The account count may still be shown."
      }
      profile.view = next
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        clearTokens(profile)
        await save(doc)
        throw fail(SIGN_IN_AGAIN)
      }
      // Unknown data stays unknown; never present old observations as a fresh result.
      const safeMessage = error instanceof CodexSubscriptionError ? error.message : TEMPORARY
      profile.view = { ...preserved, message: safeMessage }
      await save(doc)
      if (error instanceof HttpError) throw fail(TEMPORARY)
      throw error instanceof CodexSubscriptionError ? error : fail(TEMPORARY)
    }
  }

  async function finishLogin(login: Login): Promise<void> {
    if (login.timer) clearTimeout(login.timer)
    if (pending === login) pending = undefined
    await locked(async (doc) => {
      if (doc.attempt?.id === login.id) {
        delete doc.attempt
        await save(doc)
      }
    })
  }

  async function poll(login: Login, interval: number): Promise<void> {
    try {
      while (!login.controller.signal.aborted && now() < login.expiresAt) {
        const active = await locked(async (doc) => doc.attempt?.id === login.id)
        if (!active) return
        const response = await request(
          `${DEVICE}/token`,
          jsonPost({ device_auth_id: login.deviceAuthId, user_code: login.userCode }),
          login.controller.signal,
        )
        if (response.status === 403 || response.status === 404) {
          await delay(interval, undefined, { signal: login.controller.signal })
          continue
        }
        const code = await json(response)
        if (!text(code.authorization_code) || !text(code.code_verifier))
          throw fail(SIGN_IN_FAILED)
        const data = await json(
          await request(
            TOKEN,
            {
              method: "POST",
              body: new URLSearchParams({
                grant_type: "authorization_code",
                client_id: CLIENT_ID,
                code: code.authorization_code,
                code_verifier: code.code_verifier,
                redirect_uri: `${ISSUER}/deviceauth/callback`,
              }),
            },
            login.controller.signal,
          ),
        )
        const tokens = tokenFields(data)
        if (!tokens.idToken || !tokens.refreshToken)
          throw fail("OpenAI device sign-in returned incomplete credentials")
        const claims = await identity(tokens.idToken, login.controller.signal)
        await locked(async (doc) => {
          if (
            login.controller.signal.aborted ||
            closed ||
            doc.attempt?.id !== login.id ||
            now() >= login.expiresAt
          )
            throw fail(SIGN_IN_CANCELLED)
          const accountId = createHash("sha256")
            .update(`${ISSUER}\0${CLIENT_ID}\0${claims.subject}\0${claims.workspaceId}`)
            .digest("hex")
          if (doc.profile && doc.profile.accountId !== accountId)
            throw fail(
              "OpenAI management account did not match. Sign out before connecting another account.",
            )
          const existing = doc.profile && doc.profile.accountId === accountId ? doc.profile : undefined
          // Keep only unknown fields of an existing profile; known identity and
          // credential fields are always rebuilt from this login.
          doc.profile = {
            ...unknownFields(existing, PROFILE_KNOWN_KEYS),
            accountId,
            ...claims,
            ...tokens,
            sessionId: randomUUID(),
            status: "connected",
            view: {},
            models: [],
          }
          delete doc.attempt
          await save(doc)
        })
        message = undefined
        return
      }
      if (!login.controller.signal.aborted && pending === login && now() >= login.expiresAt)
        message = SIGN_IN_EXPIRED
    } catch {
      if (!login.controller.signal.aborted && pending === login) message = SIGN_IN_GENERIC_FAILED
    } finally {
      await finishLogin(login).catch(() => {
        message = SIGN_IN_SAVE_FAILED
      })
    }
  }

  const authorize = (accountId: string, signal?: AbortSignal): Promise<CodexAuthorizeResult> =>
    locked(async (doc) => {
      const profile = selected(doc)
      if (profile.accountId !== accountId) throw fail(ACCOUNT_MISMATCH)
      await access(doc, profile, signal)
      signal?.throwIfAborted()
      return {
        accessToken: profile.accessToken!,
        accountId: profile.workspaceId,
        authEpoch: liveExecutionEpoch(profile),
      }
    })

  async function performClose(): Promise<void> {
    closed = true
    try {
      const login = pending
      if (login) {
        login.controller.abort()
        if (login.timer) clearTimeout(login.timer)
        pending = undefined
        await locked(async (doc) => {
          if (doc.attempt?.id === login.id) {
            delete doc.attempt
            await save(doc)
          }
        })
      }
    } finally {
      await Promise.allSettled(polls)
      await transport?.close()
    }
  }

  const service: CodexSubscription = {
    hasActiveLogin: () => pending !== undefined || polls.size > 0,
    state: (): Promise<OpenAiManagementState> =>
      locked(async (doc) => {
        const profile = doc.profile
        const active = !!doc.attempt && doc.attempt.expiresAt > now()
        const login: CodexLogin | undefined =
          active && pending && pending.id === doc.attempt?.id && pending.userCode
            ? { userCode: pending.userCode, verificationUrl: VERIFY }
            : undefined
        return {
          status: active ? "pending" : (profile?.status ?? "disconnected"),
          ...(profile
            ? {
                accountId: profile.accountId,
                ...(typeof profile.email === "string" ? { email: profile.email } : {}),
                ...publicView(profile.view),
              }
            : {}),
          ...(login ? { login } : {}),
          ...(message ? { message } : {}),
        }
      }),
    async start() {
      if (closed) throw fail(SERVICE_CLOSED)
      if (pending) throw fail(SIGN_IN_PENDING)
      message = undefined
      const login: Login = {
        id: randomUUID(),
        expiresAt: now() + (attemptTimeoutOverride ?? 900_000),
        controller: new AbortController(),
      }
      pending = login
      try {
        await locked(async (doc) => {
          if (doc.attempt && doc.attempt.expiresAt > now()) throw fail(SIGN_IN_PENDING)
          if (login.controller.signal.aborted || closed) throw fail(SIGN_IN_CANCELLED)
          doc.attempt = { id: login.id, expiresAt: login.expiresAt }
          await save(doc)
        })
        const data = await json(
          await request(`${DEVICE}/usercode`, jsonPost({ client_id: CLIENT_ID }), login.controller.signal),
        )
        const userCode = data.user_code ?? data.usercode
        if (!text(data.device_auth_id) || !text(userCode))
          throw fail("OpenAI device sign-in returned invalid details")
        if (login.controller.signal.aborted || pending !== login || closed)
          throw fail(SIGN_IN_CANCELLED)
        login.deviceAuthId = data.device_auth_id
        login.userCode = userCode
        if (typeof data.expires_in === "number" && data.expires_in > 0)
          login.expiresAt = Math.min(login.expiresAt, now() + data.expires_in * 1000)
        const rawInterval = Number(data.interval)
        const interval =
          pollIntervalOverride ??
          (Number.isFinite(rawInterval) && rawInterval > 0
            ? Math.max(1000, rawInterval * 1000)
            : 5000)
        login.timer = setTimeout(
          () => {
            if (pending === login) {
              message = SIGN_IN_EXPIRED
              login.controller.abort()
            }
          },
          Math.max(1, login.expiresAt - now()),
        )
        login.timer.unref()
        // Cancellation can release the user-visible attempt before its final
        // credential write settles. Keep that work joined to this process.
        const job = poll(login, interval)
        login.job = job
        polls.add(job)
        void job
          .finally(() => polls.delete(job))
          .catch(() => {})
      } catch (error) {
        await finishLogin(login).catch(() => {})
        throw error instanceof CodexSubscriptionError
          ? error
          : fail("OpenAI management sign-in could not start")
      }
    },
    async cancel() {
      message = undefined
      const login = pending
      if (login) {
        login.controller.abort()
        if (login.timer) clearTimeout(login.timer)
        pending = undefined
      }
      try {
        await locked(async (doc) => {
          // Explicit cancellation also clears an unexpired attempt persisted by
          // a previous process (or an orphaned attempt after a crash). A live
          // poll in another process observes its missing id and stops cleanly.
          if (doc.attempt) {
            delete doc.attempt
            await save(doc)
          }
        })
      } finally {
        if (login?.job) await login.job.catch(() => {})
      }
    },
    refresh: () =>
      locked(async (doc) => {
        const profile = selected(doc)
        await view(doc, profile)
        await save(doc)
        message = undefined
      }),
    authorize,
    token: authorize,
    async signOut(expectedAccountId?: string) {
      let aborted: Login | undefined
      try {
        await locked(async (doc) => {
          const profile = doc.profile
          if (expectedAccountId !== undefined && profile?.accountId !== expectedAccountId)
            throw fail("Codex account changed")
          const login = pending
          if (login) {
            aborted = login
            login.controller.abort()
            if (login.timer) clearTimeout(login.timer)
            pending = undefined
          }
          let revoked = !profile?.refreshToken
          try {
            if (profile?.refreshToken) {
              const meta = await metadata()
              const response = await request(endpoint(meta.revocation_endpoint), {
                method: "POST",
                body: new URLSearchParams({
                  token: profile.refreshToken,
                  token_type_hint: "refresh_token",
                  client_id: CLIENT_ID,
                }),
              })
              revoked = response.status === 200
            }
          } catch {
            /* Local sign-out always completes. */
          } finally {
            delete doc.profile
            delete doc.attempt
            await save(doc)
          }
          message = revoked ? undefined : SIGN_OUT_UNCONFIRMED
        })
      } finally {
        if (aborted?.job) await aborted.job.catch(() => {})
      }
    },
    close: () => (closePromise ??= performClose()),
  }
  return service
}

/** Legacy-shaped factory alias for the P4 transition; same options and behavior as {@link createCodexSubscription}. */
export const createCodexManagement = createCodexSubscription

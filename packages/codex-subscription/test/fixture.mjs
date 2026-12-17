import { createHash } from "node:crypto"
import * as fsp from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onTestFinished } from "vitest"
import { SignJWT, exportJWK, generateKeyPair } from "jose"
import { createCodexSubscription } from "../src/index.ts"

export const ISSUER = "https://auth.openai.com"
export const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
export const DEVICE = `${ISSUER}/api/accounts/deviceauth`
export const TOKEN = `${ISSUER}/oauth/token`
export const VERIFY = `${ISSUER}/codex/device`
export const BACKEND = "https://chatgpt.com/backend-api/wham"
export const METADATA_URL = `${ISSUER}/.well-known/openid-configuration`
export const JWKS_URL = `${ISSUER}/oauth/jwks`
export const REVOCATION_URL = `${ISSUER}/oauth/revoke`
export const BASE_TIME = 1_800_000_000_000
export const USER_AGENT = "I-harness-codex-management"

export async function scratch(prefix = "neo-codex-subscription-") {
  const dir = await fsp.mkdtempDisposable(join(tmpdir(), prefix))
  onTestFinished(() => dir.remove())
  return dir.path
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

export function accountIdFor(subject, workspaceId) {
  return sha256(`${ISSUER}\0${CLIENT_ID}\0${subject}\0${workspaceId}`)
}

export function readJson(path) {
  return fsp.readFile(path, "utf8").then((text) => JSON.parse(text))
}

export function writeJson(path, value, mode) {
  return fsp.writeFile(path, JSON.stringify(value), mode === undefined ? undefined : { mode })
}

export async function waitFor(predicate, { timeout = 4000, interval = 5, label = "condition" } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

/** Generate a local-only test key pair and a stateful, offline fake Codex service. */
export async function createFixture(options = {}) {
  const algorithm = options.algorithm ?? "RS256"
  const { privateKey, publicKey } = options.keys ?? (await generateKeyPair(algorithm, { extractable: true }))
  const publicJwk = { ...(await exportJWK(publicKey)), kid: "fixture-key", alg: algorithm, use: "sig" }
  const clock = { value: options.startAt ?? BASE_TIME }
  const identity = {
    subject: options.subject ?? "fixture-subject-value",
    workspaceId: options.workspaceId ?? "fixture-workspace-value",
    email: options.email ?? "fixture@example.test",
  }
  const otherIdentity = {
    subject: options.otherSubject ?? "fixture-other-subject",
    workspaceId: options.otherWorkspaceId ?? "fixture-other-workspace",
    email: "other@example.test",
  }
  const tokens = {
    access: options.accessToken ?? "fixture-access-token-one",
    refresh: options.refreshToken ?? "fixture-refresh-token-one",
    nextAccess: options.nextAccessToken ?? "fixture-access-token-two",
    nextRefresh: options.nextRefreshToken ?? "fixture-refresh-token-two",
  }
  let idTokenValue = await issueIdToken()
  const current = {
    get idToken() {
      return idTokenValue
    },
    set idToken(value) {
      idTokenValue = value
      current.idTokenCustom = true
    },
    idTokenCustom: false,
    refreshCount: 0,
    devicePollCount: 0,
    usercodeCalls: 0,
    tokenCalls: 0,
  }
  const knownRefreshTokens = new Set([tokens.refresh, tokens.nextRefresh])

  async function issueIdToken(overrides = {}) {
    const subject = overrides.subject === undefined ? identity.subject : overrides.subject
    const workspaceId = overrides.workspaceId === undefined ? identity.workspaceId : overrides.workspaceId
    const email = overrides.email === undefined ? identity.email : overrides.email
    const issuer = overrides.issuer ?? ISSUER
    const audience = overrides.audience ?? CLIENT_ID
    const azp = "azp" in overrides ? overrides.azp : CLIENT_ID
    const expiresIn = overrides.expiresIn ?? 3600
    const seconds = Math.floor((overrides.now ?? clock.value) / 1000)
    const payload = {
      ...(email !== null && email !== undefined ? { email } : {}),
      ...(workspaceId !== null && workspaceId !== undefined
        ? { "https://api.openai.com/auth": overrides.authClaim ?? { chatgpt_account_id: workspaceId } }
        : {}),
      ...(azp !== undefined ? { azp } : {}),
      ...(overrides.claims ?? {}),
    }
    let jwt = new SignJWT(payload)
      .setProtectedHeader({ alg: overrides.alg ?? algorithm, kid: "fixture-key" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt(seconds)
    if (overrides.noSubject !== true) jwt = jwt.setSubject(subject)
    if (overrides.noExp !== true) jwt = jwt.setExpirationTime(seconds + expiresIn)
    return jwt.sign(overrides.key ?? privateKey)
  }
  const metadata = {
    issuer: ISSUER,
    jwks_uri: JWKS_URL,
    revocation_endpoint: REVOCATION_URL,
    token_endpoint: TOKEN,
    authorization_endpoint: `${ISSUER}/oauth/authorize`,
  }
  const defaultUsage = () => ({
    account_id: identity.workspaceId,
    plan_type: "plus",
    rate_limit: {
      primary_window: { used_percent: 12.5, limit_window_seconds: 1800 },
    },
    credits: { balance: "12.50", unlimited: false, has_credits: true },
    rate_limit_reset_credits: { available_count: 2 },
  })
  const defaultCredits = () => ({
    account_id: identity.workspaceId,
    available_count: 3,
    credits: [
      {
        id: "credit-1",
        status: "available",
        reset_type: "codex_rate_limits",
        title: "Reset card",
        expires_at: "2027-01-01T00:00:00.000Z",
      },
      { id: "credit-2", status: "used", reset_type: "codex_rate_limits" },
    ],
  })

  const routes = {
    metadata: () => Response.json(metadata),
    jwks: () => Response.json({ keys: [publicJwk] }),
    usercode: () => {
      current.usercodeCalls += 1
      return Response.json({
        device_auth_id: "fixture-device-id",
        user_code: "ABCD-EFGH",
        expires_in: 900,
        interval: 1,
      })
    },
    deviceToken: () =>
      Response.json({ authorization_code: "fixture-code", code_verifier: "fixture-verifier" }),
    token: async (call) => {
      current.tokenCalls += 1
      const grant = call.params?.get("grant_type")
      if (grant === "authorization_code") {
        if (
          call.params.get("client_id") !== CLIENT_ID ||
          call.params.get("code") !== "fixture-code" ||
          call.params.get("code_verifier") !== "fixture-verifier" ||
          call.params.get("redirect_uri") !== `${ISSUER}/deviceauth/callback`
        )
          return Response.json({ error: "invalid_request" }, { status: 400 })
        return Response.json({
          access_token: tokens.access,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: tokens.refresh,
          id_token: current.idToken,
        })
      }
      if (grant === "refresh_token") {
        if (
          call.params.get("client_id") !== CLIENT_ID ||
          !knownRefreshTokens.has(call.params.get("refresh_token"))
        )
          return Response.json({ error: "invalid_grant" }, { status: 400 })
        current.refreshCount += 1
        if (!current.idTokenCustom) idTokenValue = await issueIdToken()
        return Response.json({
          access_token: tokens.nextAccess,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: tokens.nextRefresh,
          id_token: idTokenValue,
        })
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 })
    },
    usage: () => Response.json(defaultUsage()),
    credits: () => Response.json(defaultCredits()),
    revoke: () => new Response(null, { status: 200 }),
  }

  const calls = []
  const counts = {}
  function routeFor(href) {
    if (href === METADATA_URL) return "metadata"
    if (href === JWKS_URL) return "jwks"
    if (href === `${DEVICE}/usercode`) return "usercode"
    if (href === `${DEVICE}/token`) return "deviceToken"
    if (href === TOKEN) return "token"
    if (href === `${BACKEND}/usage`) return "usage"
    if (href === `${BACKEND}/rate-limit-reset-credits`) return "credits"
    if (href === REVOCATION_URL) return "revoke"
    return "unknown"
  }
  async function fetch(input, init = {}) {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const method = init.method ?? "GET"
    const headers = new Headers(init.headers)
    let params
    let json
    if (init.body instanceof URLSearchParams) params = new URLSearchParams(init.body)
    else if (typeof init.body === "string") {
      if ((headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
        try {
          json = JSON.parse(init.body)
        } catch {
          /* Keep undefined; the tested service must not echo invalid bodies anyway. */
        }
      } else {
        params = new URLSearchParams(init.body)
      }
    }
    const route = routeFor(href)
    counts[route] = (counts[route] ?? 0) + 1
    const call = {
      route,
      index: counts[route],
      url: href,
      method,
      headers,
      rawBody: init.body,
      params,
      json,
      redirect: init.redirect,
      signal: init.signal,
      init,
    }
    calls.push(call)
    const handler = routes[route]
    if (!handler) return new Response(JSON.stringify({ error: "unexpected_fixture_route" }), { status: 404 })
    return handler(call)
  }

  const fixture = {
    algorithm,
    keys: { privateKey, publicKey },
    privateKey,
    publicKey,
    publicJwk,
    identity,
    otherIdentity,
    tokens,
    clock,
    current,
    calls,
    counts,
    routes,
    metadata,
    fetch,
    now: () => clock.value,
    setNow(value) {
      clock.value = value
    },
    advance(ms) {
      clock.value += ms
    },
    issueIdToken,
    accountId: accountIdFor(identity.subject, identity.workspaceId),
    otherAccountId: accountIdFor(otherIdentity.subject, otherIdentity.workspaceId),
    defaultUsage,
    defaultCredits,
    service(directory, serviceOptions = {}) {
      return openService(fixture, directory, serviceOptions)
    },
  }
  return fixture
}

/** Create a service wired to the offline fixture; its owned/injected transport is never real fetch. */
export function openService(fixture, directory, options = {}) {
  const service = createCodexSubscription({
    directory,
    trustedTestDependencies: {
      fetch: options.fetch ?? fixture.fetch,
      now: options.now ?? (() => fixture.clock.value),
      pollIntervalMs: options.pollIntervalMs ?? 2,
      attemptTimeoutMs: options.attemptTimeoutMs ?? 60_000,
    },
  })
  onTestFinished(async () => {
    await service.close().catch(() => {})
  })
  return service
}

/** Run the default fake device login and wait until the account is connected and the poll has settled. */
export async function login(fixture, directory, options = {}) {
  const service = fixture.service(directory, options)
  await service.start()
  await waitFor(
    async () => (await service.state()).status === "connected" && !service.hasActiveLogin(),
    { label: "fixture login" },
  )
  return service
}

export function seedProfile(fixture, overrides = {}) {
  return {
    accountId: fixture.accountId,
    subject: fixture.identity.subject,
    workspaceId: fixture.identity.workspaceId,
    email: fixture.identity.email,
    sessionId: "fixture-session-id",
    status: "connected",
    accessToken: fixture.tokens.access,
    refreshToken: fixture.tokens.refresh,
    idToken: fixture.current.idToken,
    expiresAt: fixture.clock.value + 3_600_000,
    view: {},
    models: [],
    ...overrides,
  }
}

export function seedDocument(fixture, profile = seedProfile(fixture), extra = {}) {
  return { version: 1, redemptions: [], ...(profile ? { profile } : {}), ...extra }
}

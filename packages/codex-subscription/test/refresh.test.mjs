import { expect, it } from "vitest"
import * as fsp from "node:fs/promises"
import { join } from "node:path"
import {
  BACKEND,
  CLIENT_ID,
  USER_AGENT,
  createFixture,
  login,
  readJson,
  scratch,
  seedDocument,
  seedProfile,
  waitFor,
  writeJson,
} from "./fixture.mjs"

const MANAGEMENT = "management.json"
const TEMPORARY_MESSAGE = "OpenAI management is temporarily unavailable. Try again."
const SIGN_IN_AGAIN_MESSAGE = "Sign in to OpenAI management again"
const CLIENT_REJECTED_MESSAGE =
  "OpenAI management client configuration was rejected. Check the registered client configuration."

function assertNoSecrets(state, fixture, secrets = []) {
  const json = JSON.stringify(state)
  for (const secret of [
    fixture.tokens.access,
    fixture.tokens.refresh,
    fixture.tokens.nextAccess,
    fixture.tokens.nextRefresh,
    fixture.current.idToken,
    fixture.identity.subject,
    fixture.identity.workspaceId,
    ...secrets,
  ]) {
    if (typeof secret === "string" && secret.length) expect(json.includes(secret)).toBe(false)
  }
  for (const key of ["accessToken", "refreshToken", "idToken", "expiresAt", "subject", "workspaceId", "sessionId"]) {
    expect(Object.keys(state)).not.toContain(key)
  }
}

it("authorize/token return a short-lived capability only for the matching account and never enter safe state", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const service = await login(fixture, directory)
  const callsAfterLogin = fixture.calls.length
  const first = await service.authorize(fixture.accountId, new AbortController().signal)
  expect(Object.keys(first).sort()).toEqual(["accessToken", "accountId", "authEpoch"])
  expect(first.accessToken).toBe(fixture.tokens.access)
  expect(first.accountId).toBe(fixture.identity.workspaceId)
  expect(typeof first.authEpoch).toBe("string")
  expect(first.authEpoch.length).toBeGreaterThan(10)
  const second = await service.token(fixture.accountId)
  expect(second.accessToken).toBe(first.accessToken)
  expect(second.accountId).toBe(first.accountId)
  expect(second.authEpoch).toBe(first.authEpoch)
  expect(fixture.calls.length).toBe(callsAfterLogin)

  await expect(service.authorize("another-account")).rejects.toThrow("OpenAI management account did not match")
  await expect(service.token(undefined)).rejects.toThrow("OpenAI management account did not match")
  const state = await service.state()
  expect(state).toEqual({
    status: "connected",
    accountId: fixture.accountId,
    email: fixture.identity.email,
  })
  assertNoSecrets(state, fixture, [first.authEpoch])
  expect(JSON.stringify(state)).not.toContain(first.accessToken)
  expect(JSON.stringify(state)).not.toContain(first.authEpoch)

  const controller = new AbortController()
  controller.abort()
  const aborted = await service.authorize(fixture.accountId, controller.signal).then(
    () => null,
    (error) => error,
  )
  expect(aborted?.name).toBe("AbortError")

  const emptyDirectory = await scratch()
  const emptyService = fixture.service(emptyDirectory)
  await expect(emptyService.authorize(fixture.accountId)).rejects.toThrow(
    "Connect an OpenAI management account first",
  )
})

it("refreshes an expiring access token, durably rotates the refresh token before identity I/O, and validates the new ID token", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  const before = await service.authorize(fixture.accountId)
  const originalDoc = await readJson(managementPath)
  const originalExpiry = fixture.clock.value + 3_600_000
  fixture.advance(3_600_000)

  const defaultMetadata = fixture.routes.metadata
  let observedDuringIdentity
  fixture.routes.metadata = async (call) => {
    observedDuringIdentity = await readJson(managementPath)
    return defaultMetadata(call)
  }
  const result = await service.authorize(fixture.accountId)
  expect(result.accessToken).toBe(fixture.tokens.nextAccess)
  expect(result.accountId).toBe(fixture.identity.workspaceId)
  expect(result.authEpoch).toBe(before.authEpoch)

  expect(observedDuringIdentity.profile.refreshToken).toBe(fixture.tokens.nextRefresh)
  expect(observedDuringIdentity.profile.accessToken).toBe(fixture.tokens.access)
  expect(observedDuringIdentity.profile.expiresAt).toBe(originalExpiry)
  expect(observedDuringIdentity.profile.idToken).toBe(originalDoc.profile.idToken)

  const after = await readJson(managementPath)
  expect(after.profile.accessToken).toBe(fixture.tokens.nextAccess)
  expect(after.profile.refreshToken).toBe(fixture.tokens.nextRefresh)
  expect(after.profile.expiresAt).toBe(fixture.clock.value + 3_600_000)
  expect(after.profile.idToken).toBe(fixture.current.idToken)
  expect(after.profile.status).toBe("connected")
  expect(fixture.current.refreshCount).toBe(1)

  const refreshCall = fixture.calls.find(
    (call) => call.route === "token" && call.params?.get("grant_type") === "refresh_token",
  )
  expect(refreshCall.method).toBe("POST")
  expect(refreshCall.headers.get("authorization")).toBeNull()
  expect(Object.fromEntries(refreshCall.params)).toEqual({
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    refresh_token: fixture.tokens.refresh,
  })
  const state = await service.state()
  assertNoSecrets(state, fixture, [before.authEpoch])
  expect(JSON.stringify(state)).not.toContain(fixture.tokens.nextAccess)
})

it("clears tokens durably when a refreshed ID token names another account, preserving unknown fields", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  const seeded = await readJson(managementPath)
  seeded.topExtra = { keep: [1, "two"] }
  seeded.redemptions = [
    { accountId: "legacy-account", requestId: "legacy-request", creditId: "legacy-credit", extra: true },
  ]
  seeded.profile.extraProfile = { keep: "profile" }
  await writeJson(managementPath, seeded)
  fixture.advance(3_600_000)
  fixture.current.idToken = await fixture.issueIdToken({
    workspaceId: fixture.otherIdentity.workspaceId,
  })
  const defaultMetadata = fixture.routes.metadata
  let observedDuringIdentity
  fixture.routes.metadata = async (call) => {
    observedDuringIdentity = await readJson(managementPath)
    return defaultMetadata(call)
  }
  const error = await service.authorize(fixture.accountId).then(
    () => null,
    (caught) => caught,
  )
  expect(error.message).toBe(SIGN_IN_AGAIN_MESSAGE)
  expect(error.message).not.toContain(fixture.tokens.nextAccess)
  // The rotated refresh token was already durable before secondary identity I/O.
  expect(observedDuringIdentity.profile.refreshToken).toBe(fixture.tokens.nextRefresh)
  expect(observedDuringIdentity.profile.accessToken).toBe(fixture.tokens.access)

  const after = await readJson(managementPath)
  expect(after.topExtra).toEqual({ keep: [1, "two"] })
  expect(after.redemptions).toEqual(seeded.redemptions)
  expect(after.profile.extraProfile).toEqual({ keep: "profile" })
  expect(after.profile.status).toBe("reauth-required")
  expect(after.profile.accessToken).toBeUndefined()
  expect(after.profile.refreshToken).toBeUndefined()
  expect(after.profile.idToken).toBeUndefined()
  expect(after.profile.expiresAt).toBeUndefined()
  expect(after.profile.view).toEqual({})
  expect(after.profile.models).toEqual([])
  const state = await service.state()
  expect(state).toEqual({
    status: "reauth-required",
    accountId: fixture.accountId,
    email: fixture.identity.email,
  })
  assertNoSecrets(state, fixture)
  const tokenCallsBefore = fixture.current.tokenCalls
  await expect(service.authorize(fixture.accountId)).rejects.toThrow(SIGN_IN_AGAIN_MESSAGE)
  await expect(service.refresh()).rejects.toThrow(SIGN_IN_AGAIN_MESSAGE)
  expect(fixture.current.tokenCalls).toBe(tokenCallsBefore)
})

it("keeps stored refresh material on transient errors and invalid_client, and clears it on terminal invalid_grant", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  fixture.advance(3_600_000)
  const before = await fsp.readFile(managementPath, "utf8")

  fixture.routes.token = () =>
    Response.json({ error: "server_secret_canary", error_description: "refresh token secret" }, { status: 503 })
  let error = await service.authorize(fixture.accountId).then(
    () => null,
    (caught) => caught,
  )
  expect(error.message).toBe(TEMPORARY_MESSAGE)
  expect(error.message).not.toContain("server_secret_canary")
  expect(await fsp.readFile(managementPath, "utf8")).toBe(before)

  fixture.routes.token = async () => {
    throw new Error("network canary " + fixture.tokens.refresh)
  }
  error = await service.authorize(fixture.accountId).then(
    () => null,
    (caught) => caught,
  )
  expect(error.message).toBe(TEMPORARY_MESSAGE)
  expect(error.message).not.toContain(fixture.tokens.refresh)
  expect(await fsp.readFile(managementPath, "utf8")).toBe(before)

  fixture.routes.token = () => Response.json({ error: "invalid_client" }, { status: 400 })
  error = await service.authorize(fixture.accountId).then(
    () => null,
    (caught) => caught,
  )
  expect(error.message).toBe(CLIENT_REJECTED_MESSAGE)
  expect(await fsp.readFile(managementPath, "utf8")).toBe(before)

  fixture.routes.token = () =>
    Response.json({ error: "invalid_grant", error_description: "upstream secret canary" }, { status: 400 })
  error = await service.authorize(fixture.accountId).then(
    () => null,
    (caught) => caught,
  )
  expect(error.message).toBe(SIGN_IN_AGAIN_MESSAGE)
  expect(error.message).not.toContain("upstream secret canary")
  const after = await readJson(managementPath)
  expect(after.profile.status).toBe("reauth-required")
  expect(after.profile.refreshToken).toBeUndefined()
  expect(after.profile.accessToken).toBeUndefined()
  expect(after.profile.idToken).toBeUndefined()
  const state = await service.state()
  expect(state.status).toBe("reauth-required")
  assertNoSecrets(state, fixture)
})

it.each([
  { status: 400, code: "invalid_grant" },
  { status: 400, code: "invalid_refresh_token" },
  { status: 400, code: "token_expired" },
  { status: 400, code: "refresh_token_expired" },
  { status: 400, code: "refresh_token_invalidated" },
  { status: 400, code: "refresh_token_reused" },
  { status: 401, code: "unauthorized" },
  { status: 403, code: "refresh_token_expired" },
])("treats $status $code as terminal during refresh and clears all tokens durably", async ({ status, code }) => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  const seeded = await readJson(managementPath)
  seeded.profile.extra = "keep"
  await writeJson(managementPath, seeded)
  fixture.advance(3_600_000)
  fixture.routes.token = () => Response.json({ error: code }, { status })
  await expect(service.authorize(fixture.accountId)).rejects.toThrow(SIGN_IN_AGAIN_MESSAGE)
  const after = await readJson(managementPath)
  expect(after.profile.status).toBe("reauth-required")
  expect(after.profile.extra).toBe("keep")
  expect(after.profile.accessToken).toBeUndefined()
  expect(after.profile.refreshToken).toBeUndefined()
  expect(after.profile.idToken).toBeUndefined()
  expect(after.profile.expiresAt).toBeUndefined()
})

it("clears tokens and never calls the token endpoint when an expired profile has no refresh token", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const profile = seedProfile(fixture, {
    expiresAt: fixture.clock.value - 1,
    refreshToken: undefined,
    extra: "keep",
  })
  delete profile.refreshToken
  await writeJson(join(directory, MANAGEMENT), seedDocument(fixture, profile))
  const service = fixture.service(directory)
  await expect(service.authorize(fixture.accountId)).rejects.toThrow(SIGN_IN_AGAIN_MESSAGE)
  expect(fixture.calls.filter((call) => call.route === "token")).toHaveLength(0)
  const after = await readJson(join(directory, MANAGEMENT))
  expect(after.profile.status).toBe("reauth-required")
  expect(after.profile.extra).toBe("keep")
  expect(after.profile.accessToken).toBeUndefined()
})

it("respects an aborted authorize signal during refresh without installing a new access token", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  const beforeDoc = await readJson(managementPath)
  fixture.advance(3_600_000)
  const defaultToken = fixture.routes.token
  let seenSignal
  fixture.routes.token = ({ signal }) => {
    seenSignal = signal
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  }
  const controller = new AbortController()
  const pending = service.authorize(fixture.accountId, controller.signal)
  await waitFor(
    () =>
      fixture.calls.filter(
        (call) => call.route === "token" && call.params?.get("grant_type") === "refresh_token",
      ).length === 1,
    { label: "refresh request" },
  )
  controller.abort()
  const error = await pending.then(
    () => null,
    (caught) => caught,
  )
  expect(seenSignal.aborted).toBe(true)
  expect(error?.name).toBe("AbortError")
  const afterAbort = await readJson(managementPath)
  expect(afterAbort.profile.accessToken).toBe(beforeDoc.profile.accessToken)
  expect(afterAbort.profile.refreshToken).toBe(beforeDoc.profile.refreshToken)
  expect(afterAbort.profile.expiresAt).toBe(beforeDoc.profile.expiresAt)
  expect(afterAbort.profile.status).toBe("connected")

  fixture.routes.token = defaultToken
  const recovered = await service.authorize(fixture.accountId)
  expect(recovered.accessToken).toBe(fixture.tokens.nextAccess)
  expect((await readJson(managementPath)).profile.refreshToken).toBe(fixture.tokens.nextRefresh)
})

it("keeps only the durable refresh rotation when the signal aborts while parsing a refresh response without id_token", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  const beforeDoc = await readJson(managementPath)
  fixture.advance(3_600_000)
  const controller = new AbortController()
  fixture.routes.token = () => {
    const response = Response.json({
      access_token: fixture.tokens.nextAccess,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: fixture.tokens.nextRefresh,
    })
    const parse = response.json.bind(response)
    response.json = async () => {
      const body = await parse()
      controller.abort()
      return body
    }
    return response
  }
  const error = await service.authorize(fixture.accountId, controller.signal).then(
    () => null,
    (caught) => caught,
  )
  expect(error?.name).toBe("AbortError")
  const afterAbort = await readJson(managementPath)
  expect(afterAbort.profile.refreshToken).toBe(fixture.tokens.nextRefresh)
  expect(afterAbort.profile.accessToken).toBe(beforeDoc.profile.accessToken)
  expect(afterAbort.profile.expiresAt).toBe(beforeDoc.profile.expiresAt)
  expect(afterAbort.profile.status).toBe("connected")
  const recovered = await service.authorize(fixture.accountId)
  expect(recovered.accessToken).toBe(fixture.tokens.nextAccess)
})

it("refreshes usage through both legacy endpoints and exposes only the allowlisted safe view", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const service = await login(fixture, directory)
  fixture.routes.usage = () =>
    Response.json({
      account_id: fixture.identity.workspaceId,
      plan_type: "plus",
      rate_limit: {
        primary_window: {
          used_percent: 12.5,
          reset_at: 1_800_000_100,
          limit_window_seconds: 1800,
        },
        secondary_window: {
          used_percent: 40,
          reset_after_seconds: 120,
          limit_window_seconds: 604800,
        },
      },
      additional_rate_limits: [
        {
          limit_name: " Codex mini ",
          rate_limit: {
            primary_window: { used_percent: 5, limit_window_seconds: 86400 },
          },
        },
      ],
      credits: { balance: "12.50", unlimited: false, has_credits: true },
      rate_limit_reset_credits: { available_count: 2 },
      secret_upstream_canary: "USAGE-CANARY-4a9",
    })
  fixture.routes.credits = () =>
    Response.json({
      account_id: fixture.identity.workspaceId,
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
      secret_upstream_canary: "CREDITS-CANARY-7b2",
    })

  await service.refresh()
  const state = await service.state()
  expect(state).toEqual({
    status: "connected",
    accountId: fixture.accountId,
    email: fixture.identity.email,
    plan: "plus",
    availableCount: 3,
    creditBalance: { balance: "12.50", unlimited: false, hasCredits: true },
    usageUpdatedAt: fixture.clock.value,
    windows: [
      {
        name: "30 minutes",
        usedPercent: 12.5,
        resetsAt: 1_800_000_100_000,
        limitSeconds: 1800,
      },
      {
        name: "7 days",
        usedPercent: 40,
        resetsAt: fixture.clock.value + 120_000,
        limitSeconds: 604800,
      },
      {
        name: "Codex mini: 1 days",
        usedPercent: 5,
        scopeName: "Codex mini",
        limitSeconds: 86400,
      },
    ],
    credits: [
      {
        id: "credit-1",
        status: "available",
        resetType: "codex_rate_limits",
        title: "Reset card",
        expiresAt: Date.parse("2027-01-01T00:00:00.000Z"),
      },
      { id: "credit-2", status: "used", resetType: "codex_rate_limits" },
    ],
  })
  const json = JSON.stringify(state)
  expect(json).not.toContain("USAGE-CANARY-4a9")
  expect(json).not.toContain("CREDITS-CANARY-7b2")
  assertNoSecrets(state, fixture)

  for (const route of ["usage", "credits"]) {
    const call = fixture.calls.find((entry) => entry.route === route)
    expect(call.url).toBe(`${BACKEND}/${route === "usage" ? "usage" : "rate-limit-reset-credits"}`)
    expect(call.method).toBe("GET")
    expect(call.headers.get("authorization")).toBe(`Bearer ${fixture.tokens.access}`)
    expect(call.headers.get("chatgpt-account-id")).toBe(fixture.identity.workspaceId)
    expect(call.headers.get("user-agent")).toBe(USER_AGENT)
    expect(call.redirect).toBe("error")
    expect(call.signal).toBeInstanceOf(AbortSignal)
  }
  const doc = await readJson(join(directory, MANAGEMENT))
  expect(doc.profile.status).toBe("connected")
  expect(JSON.stringify(doc.profile.view)).not.toContain("CANARY")
  expect(JSON.stringify(doc.profile.view)).not.toContain("secret_upstream")
})

it("keeps usage count on reset-card detail failure, replaces stale observations with a message on usage failure, and clears tokens on 401", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  await service.refresh()
  expect((await service.state()).plan).toBe("plus")

  fixture.routes.credits = () =>
    new Response(JSON.stringify({ error: "CREDITS-DOWN-CANARY" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    })
  await service.refresh()
  const detailFailure = await service.state()
  expect(detailFailure).toMatchObject({
    status: "connected",
    plan: "plus",
    availableCount: 2,
    message: "Reset-card details are unavailable. The account count may still be shown.",
  })
  expect(detailFailure.credits).toBeUndefined()
  expect(detailFailure.windows).toHaveLength(1)
  expect(JSON.stringify(detailFailure)).not.toContain("CREDITS-DOWN-CANARY")
  assertNoSecrets(detailFailure, fixture)

  fixture.routes.usage = () =>
    new Response(JSON.stringify({ error: "USAGE-500-CANARY", detail: fixture.tokens.access }), {
      status: 500,
      headers: { "content-type": "application/json" },
    })
  const usageError = await service.refresh().then(
    () => null,
    (caught) => caught,
  )
  expect(usageError.message).toBe(TEMPORARY_MESSAGE)
  expect(usageError.message).not.toContain("USAGE-500-CANARY")
  expect(usageError.message).not.toContain(fixture.tokens.access)
  const failed = await service.state()
  expect(failed).toEqual({
    status: "connected",
    accountId: fixture.accountId,
    email: fixture.identity.email,
    message: TEMPORARY_MESSAGE,
  })
  assertNoSecrets(failed, fixture)
  expect((await readJson(managementPath)).profile.accessToken).toBe(fixture.tokens.access)

  fixture.routes.usage = () => Response.json({ error: "unauthorized" }, { status: 401 })
  const unauthorized = await service.refresh().then(
    () => null,
    (caught) => caught,
  )
  expect(unauthorized.message).toBe(SIGN_IN_AGAIN_MESSAGE)
  const reauth = await service.state()
  expect(reauth).toEqual({
    status: "reauth-required",
    accountId: fixture.accountId,
    email: fixture.identity.email,
  })
  assertNoSecrets(reauth, fixture)
  const after = await readJson(managementPath)
  expect(after.profile.status).toBe("reauth-required")
  expect(after.profile.accessToken).toBeUndefined()
  expect(after.profile.refreshToken).toBeUndefined()
  expect(after.profile.idToken).toBeUndefined()
  expect(after.profile.expiresAt).toBeUndefined()
})

it("reports fixed account-mismatch errors for usage and credit details without replacing stored tokens", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const service = await login(fixture, directory)
  fixture.routes.usage = () =>
    Response.json({
      account_id: "different-workspace",
      plan_type: "plus",
      secret_upstream_canary: "MISMATCH-CANARY",
    })
  const first = await service.refresh().then(
    () => null,
    (caught) => caught,
  )
  expect(first.message).toBe("OpenAI management account did not match")
  const afterUsageMismatch = await service.state()
  expect(afterUsageMismatch).toEqual({
    status: "connected",
    accountId: fixture.accountId,
    email: fixture.identity.email,
    message: "OpenAI management account did not match",
  })
  expect(JSON.stringify(afterUsageMismatch)).not.toContain("MISMATCH-CANARY")
  assertNoSecrets(afterUsageMismatch, fixture)
  expect((await readJson(join(directory, MANAGEMENT))).profile.accessToken).toBe(fixture.tokens.access)

  fixture.routes.usage = () => Response.json(fixture.defaultUsage())
  fixture.routes.credits = () =>
    Response.json({ account_id: "different-workspace", credits: [], secret_upstream_canary: "DETAIL-MISMATCH" })
  const second = await service.refresh().then(
    () => null,
    (caught) => caught,
  )
  expect(second.message).toBe("OpenAI management account did not match")
  const afterDetailMismatch = await service.state()
  expect(afterDetailMismatch.message).toBe("OpenAI management account did not match")
  // Legacy discards partial fresh usage observations when the account mismatch aborts refresh.
  expect(afterDetailMismatch.plan).toBeUndefined()
  expect(afterDetailMismatch.windows).toBeUndefined()
  expect(afterDetailMismatch.credits).toBeUndefined()
  expect(JSON.stringify(afterDetailMismatch)).not.toContain("DETAIL-MISMATCH")
})

it("refreshes the access token before usage and sends the new bearer to the backend", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const service = await login(fixture, directory)
  fixture.advance(3_600_000)
  let observedAuthorization
  fixture.routes.usage = (call) => {
    observedAuthorization = call.headers.get("authorization")
    return Response.json(fixture.defaultUsage())
  }
  await service.refresh()
  expect(observedAuthorization).toBe(`Bearer ${fixture.tokens.nextAccess}`)
  const doc = await readJson(join(directory, MANAGEMENT))
  expect(doc.profile.accessToken).toBe(fixture.tokens.nextAccess)
  expect(doc.profile.refreshToken).toBe(fixture.tokens.nextRefresh)
  expect((await service.state()).plan).toBe("plus")
  assertNoSecrets(await service.state(), fixture)
})

it("rejects refresh without an account and never performs backend I/O", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const service = fixture.service(directory)
  await expect(service.refresh()).rejects.toThrow("Connect an OpenAI management account first")
  expect(fixture.calls.filter((call) => call.url.includes(BACKEND))).toHaveLength(0)
})

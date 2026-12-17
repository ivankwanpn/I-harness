import { expect, it } from "vitest"
import * as fsp from "node:fs/promises"
import { join } from "node:path"
import {
  BACKEND,
  CLIENT_ID,
  DEVICE,
  ISSUER,
  METADATA_URL,
  TOKEN,
  USER_AGENT,
  VERIFY,
  createFixture,
  login,
  readJson,
  scratch,
  seedDocument,
  waitFor,
  writeJson,
} from "./fixture.mjs"

const ALLOWED_STATE_KEYS = new Set([
  "status",
  "accountId",
  "email",
  "plan",
  "login",
  "availableCount",
  "creditBalance",
  "usageUpdatedAt",
  "credits",
  "windows",
  "message",
])
const FORBIDDEN_KEYS = new Set([
  "accessToken",
  "refreshToken",
  "idToken",
  "expiresAt",
  "subject",
  "workspaceId",
  "sessionId",
  "headers",
  "profile",
  "attempt",
])

function collectKeys(value, keys = []) {
  if (!value || typeof value !== "object") return keys
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys)
    return keys
  }
  for (const [key, nested] of Object.entries(value)) {
    keys.push(key)
    collectKeys(nested, keys)
  }
  return keys
}

function assertSafeState(state, fixture, extraSecrets = []) {
  for (const key of Object.keys(state)) expect(ALLOWED_STATE_KEYS.has(key), key).toBe(true)
  const json = JSON.stringify(state)
  const secrets = [
    fixture.tokens.access,
    fixture.tokens.refresh,
    fixture.tokens.nextAccess,
    fixture.tokens.nextRefresh,
    fixture.current.idToken,
    fixture.identity.subject,
    fixture.identity.workspaceId,
    ...extraSecrets,
  ].filter((value) => typeof value === "string" && value.length > 0)
  for (const secret of secrets) expect(json.includes(secret), "safe state leaked a secret").toBe(false)
  for (const key of collectKeys(state)) {
    // A reset card's own expiry is allowed; credential/token expiry and internals are not.
    if (key === "expiresAt") expect(json).not.toContain(`"expiresAt":${fixture.clock.value + 3_600_000}`)
    else expect(FORBIDDEN_KEYS.has(key), key).toBe(false)
  }
}

it("starts disconnected without reading or exposing any credential", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const service = fixture.service(directory)
  expect(service.hasActiveLogin()).toBe(false)
  const state = await service.state()
  expect(state).toEqual({ status: "disconnected" })
  assertSafeState(state, fixture)
  expect(await fsp.readdir(directory)).toContain("management.lock")
})

it("runs the legacy device flow, retries 403/404 polls, and installs a v1-compatible profile", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.routes.deviceToken = (call) =>
    call.index === 1
      ? new Response(null, { status: 403 })
      : call.index === 2
        ? new Response(null, { status: 404 })
        : Response.json({ authorization_code: "fixture-code", code_verifier: "fixture-verifier" })
  const service = fixture.service(directory)
  await service.start()
  await waitFor(
    async () => (await service.state()).status === "connected" && !service.hasActiveLogin(),
    { label: "device login" },
  )
  const state = await service.state()
  expect(state).toEqual({
    status: "connected",
    accountId: fixture.accountId,
    email: fixture.identity.email,
  })

  const usercode = fixture.calls.filter((call) => call.route === "usercode")
  expect(usercode).toHaveLength(1)
  expect(usercode[0].url).toBe(`${DEVICE}/usercode`)
  expect(usercode[0].method).toBe("POST")
  expect(usercode[0].json).toEqual({ client_id: CLIENT_ID })
  expect(usercode[0].headers.get("user-agent")).toBe(USER_AGENT)
  expect(usercode[0].headers.get("authorization")).toBeNull()
  expect(usercode[0].redirect).toBe("error")
  expect(usercode[0].signal).toBeInstanceOf(AbortSignal)

  const polls = fixture.calls.filter((call) => call.route === "deviceToken")
  expect(polls).toHaveLength(3)
  for (const poll of polls) {
    expect(poll.url).toBe(`${DEVICE}/token`)
    expect(poll.method).toBe("POST")
    expect(poll.json).toEqual({ device_auth_id: "fixture-device-id", user_code: "ABCD-EFGH" })
    expect(poll.headers.get("authorization")).toBeNull()
  }

  const exchange = fixture.calls.filter(
    (call) => call.route === "token" && call.params?.get("grant_type") === "authorization_code",
  )
  expect(exchange).toHaveLength(1)
  expect(exchange[0].url).toBe(TOKEN)
  expect(exchange[0].method).toBe("POST")
  expect(exchange[0].redirect).toBe("error")
  expect(exchange[0].headers.get("authorization")).toBeNull()
  expect(Object.fromEntries(exchange[0].params)).toEqual({
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code: "fixture-code",
    code_verifier: "fixture-verifier",
    redirect_uri: `${ISSUER}/deviceauth/callback`,
  })

  const metadataCalls = fixture.calls.filter((call) => call.route === "metadata")
  expect(metadataCalls.length).toBeGreaterThanOrEqual(1)
  expect(metadataCalls[0].url).toBe(METADATA_URL)
  expect(metadataCalls[0].method).toBe("GET")
  expect(metadataCalls[0].headers.get("authorization")).toBeNull()
  expect(fixture.calls.some((call) => call.route === "jwks")).toBe(true)
  expect(fixture.calls.some((call) => call.url.includes(BACKEND))).toBe(false)

  const managementPath = join(directory, "management.json")
  const raw = await fsp.readFile(managementPath, "utf8")
  const doc = JSON.parse(raw)
  expect(raw).toBe(JSON.stringify(doc))
  expect(doc.version).toBe(1)
  expect(doc.redemptions).toEqual([])
  expect(doc.attempt).toBeUndefined()
  expect(doc.profile).toMatchObject({
    accountId: fixture.accountId,
    subject: fixture.identity.subject,
    workspaceId: fixture.identity.workspaceId,
    email: fixture.identity.email,
    status: "connected",
    accessToken: fixture.tokens.access,
    refreshToken: fixture.tokens.refresh,
    idToken: fixture.current.idToken,
    expiresAt: fixture.clock.value + 3_600_000,
    view: {},
    models: [],
  })
  expect(typeof doc.profile.sessionId).toBe("string")
  assertSafeState(state, fixture, [doc.profile.sessionId])
  expect(JSON.stringify(state)).not.toContain(doc.profile.sessionId)
})

it("shows pending without login details until the server issues a usercode, then only safe login fields", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const release = Promise.withResolvers()
  fixture.routes.usercode = async () => {
    await release.promise
    return Response.json({
      device_auth_id: "fixture-device-id",
      user_code: "WXYZ-1234",
      expires_in: 900,
      interval: 1,
    })
  }
  fixture.routes.deviceToken = () => new Response(null, { status: 403 })
  const service = fixture.service(directory, { pollIntervalMs: 2 })
  const starting = service.start()
  await waitFor(() => fixture.counts.usercode === 1, { label: "usercode request" })

  const before = await service.state()
  expect(before).toEqual({ status: "pending" })
  expect(service.hasActiveLogin()).toBe(true)
  assertSafeState(before, fixture)
  const pendingDoc = await readJson(join(directory, "management.json"))
  expect(pendingDoc.attempt.id).toMatch(/^[0-9a-f-]{36}$/)
  expect(pendingDoc.attempt.expiresAt).toBe(fixture.clock.value + 60_000)
  expect(pendingDoc.profile).toBeUndefined()
  await expect(service.start()).rejects.toThrow("OpenAI management sign-in is already pending")

  release.resolve()
  await starting
  await waitFor(async () => (await service.state()).login !== undefined, { label: "usercode visible" })
  const pending = await service.state()
  expect(pending).toEqual({
    status: "pending",
    login: { userCode: "WXYZ-1234", verificationUrl: VERIFY },
  })
  assertSafeState(pending, fixture)
  const doc = await readJson(join(directory, "management.json"))
  assertSafeState(pending, fixture, [doc.attempt.id, "fixture-device-id"])

  await service.cancel()
  expect(service.hasActiveLogin()).toBe(false)
  expect(await service.state()).toEqual({ status: "disconnected" })
  const after = await readJson(join(directory, "management.json"))
  expect(after.attempt).toBeUndefined()
  expect(after.profile).toBeUndefined()
  expect(after.version).toBe(1)
  expect(after.redemptions).toEqual([])
})

it("lets a new service cancel an unexpired attempt left by a previous process and start a fresh login", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.routes.deviceToken = () => new Response(null, { status: 403 })
  const orphan = { id: "attempt-from-stopped-process", expiresAt: fixture.clock.value + 60_000, extra: "kept-until-cancel" }
  await fsp.mkdir(directory, { recursive: true })
  await writeJson(join(directory, "management.json"), { version: 1, redemptions: [], attempt: orphan, topUnknown: true })
  const service = fixture.service(directory, { pollIntervalMs: 10_000 })
  expect(service.hasActiveLogin()).toBe(false)
  expect(await service.state()).toEqual({ status: "pending" })
  await service.cancel()
  expect(await service.state()).toEqual({ status: "disconnected" })
  const cleared = await readJson(join(directory, "management.json"))
  expect(cleared.attempt).toBeUndefined()
  expect(cleared.topUnknown).toBe(true)
  expect(cleared.redemptions).toEqual([])
  await service.start()
  await waitFor(async () => (await service.state()).login !== undefined, { label: "fresh login after recovery cancel" })
  expect(await service.state()).toMatchObject({ status: "pending", login: { userCode: "ABCD-EFGH" } })
  await service.cancel()
  expect(await service.state()).toEqual({ status: "disconnected" })
  await service.close()
})

it("refuses start for another live attempt or after close and cleans up failed start", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const foreignAttempt = {
    id: "foreign-attempt",
    expiresAt: fixture.clock.value + 60_000,
    extra: { keep: ["attempt", 1] },
  }
  await fsp.mkdir(directory, { recursive: true })
  await writeJson(join(directory, "management.json"), {
    version: 1,
    redemptions: [],
    attempt: foreignAttempt,
  })
  const service = fixture.service(directory)
  expect(await service.state()).toEqual({ status: "pending" })
  await expect(service.start()).rejects.toThrow("OpenAI management sign-in is already pending")
  expect(service.hasActiveLogin()).toBe(false)
  expect((await readJson(join(directory, "management.json"))).attempt).toEqual(foreignAttempt)

  const closedService = fixture.service(directory)
  await closedService.close()
  await expect(closedService.start()).rejects.toThrow("OpenAI management service is closed")

  const failedDirectory = await scratch()
  const failedService = fixture.service(failedDirectory)
  fixture.routes.usercode = () =>
    new Response(JSON.stringify({ error: "upstream-secret-canary-xyz", device_auth_id: "secret" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    })
  const failure = await failedService.start().then(
    () => null,
    (error) => error,
  )
  expect(failure.message).toBe("OpenAI management is temporarily unavailable. Try again.")
  expect(failure.message).not.toContain("upstream-secret-canary")
  expect(failedService.hasActiveLogin()).toBe(false)
  expect(await failedService.state()).toEqual({ status: "disconnected" })
  const failedDoc = await readJson(join(failedDirectory, "management.json"))
  expect(failedDoc.attempt).toBeUndefined()
  expect(failedDoc.profile).toBeUndefined()

  fixture.routes.usercode = () => Response.json({ user_code: "NO-DEVICE-ID" })
  await expect(failedService.start()).rejects.toThrow("OpenAI device sign-in returned invalid details")
  expect(failedService.hasActiveLogin()).toBe(false)
  expect((await readJson(join(failedDirectory, "management.json"))).attempt).toBeUndefined()
})

it("reports a generic sign-in failure on poll errors and refuses a different existing account", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.routes.deviceToken = () => Response.json({})
  const service = fixture.service(directory, { pollIntervalMs: 2 })
  await service.start()
  await waitFor(
    async () => {
      const state = await service.state()
      return state.status === "disconnected" && state.message === "OpenAI management sign-in failed. Please try again." && !service.hasActiveLogin()
    },
    { label: "generic sign-in failure" },
  )
  const failed = await service.state()
  expect(failed).toEqual({
    status: "disconnected",
    message: "OpenAI management sign-in failed. Please try again.",
  })
  assertSafeState(failed, fixture)
  const failedDoc = await readJson(join(directory, "management.json"))
  expect(failedDoc.attempt).toBeUndefined()
  expect(failedDoc.profile).toBeUndefined()

  const accountDirectory = await scratch()
  const first = await createFixture()
  const firstService = await login(first, accountDirectory)
  const firstDoc = await readJson(join(accountDirectory, "management.json"))
  await firstService.close()

  const second = await createFixture({ subject: "second-subject", workspaceId: "second-workspace" })
  const secondService = second.service(accountDirectory, { pollIntervalMs: 2 })
  await secondService.start()
  await waitFor(
    async () => {
      const state = await secondService.state()
      return state.status === "connected" && state.message === "OpenAI management sign-in failed. Please try again." && !secondService.hasActiveLogin()
    },
    { label: "different account rejection" },
  )
  const state = await secondService.state()
  expect(state.accountId).toBe(first.accountId)
  expect(state.email).toBe(first.identity.email)
  expect(state.accountId).not.toBe(second.accountId)
  assertSafeState(state, second, [firstDoc.profile.sessionId])
  const after = await readJson(join(accountDirectory, "management.json"))
  expect(after.profile.accountId).toBe(first.accountId)
  expect(after.profile.accessToken).toBe(first.tokens.access)
  expect(after.profile.refreshToken).toBe(first.tokens.refresh)
  expect(after.attempt).toBeUndefined()
})

it("explicit cancel clears a replaced or restarted persisted attempt; expiry timer and close abort, join and clear owned pending work", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.routes.deviceToken = () => new Response(null, { status: 403 })
  const service = fixture.service(directory, { pollIntervalMs: 10_000 })
  await service.start()
  await waitFor(async () => (await service.state()).login !== undefined, { label: "pending login" })
  const foreign = { id: "other-owner", expiresAt: fixture.clock.value + 60_000, extra: "keep" }
  await writeJson(join(directory, "management.json"), {
    version: 1,
    redemptions: [],
    attempt: foreign,
  })
  await service.cancel()
  expect(service.hasActiveLogin()).toBe(false)
  expect((await readJson(join(directory, "management.json"))).attempt).toBeUndefined()
  await service.close()

  const expiryFixture = await createFixture()
  const expiryDirectory = await scratch()
  expiryFixture.routes.deviceToken = () => new Response(null, { status: 403 })
  const expiryService = expiryFixture.service(expiryDirectory, {
    pollIntervalMs: 5,
    attemptTimeoutMs: 35,
  })
  await expiryService.start()
  await waitFor(
    async () => {
      const state = await expiryService.state()
      return (
        state.status === "disconnected" &&
        state.message === "OpenAI device sign-in expired. Please try again." &&
        !expiryService.hasActiveLogin()
      )
    },
    { label: "expiry cleanup" },
  )
  const expired = await expiryService.state()
  assertSafeState(expired, expiryFixture)
  expect((await readJson(join(expiryDirectory, "management.json"))).attempt).toBeUndefined()
  await expiryService.close()

  const closeFixture = await createFixture()
  const closeDirectory = await scratch()
  const pollStarted = Promise.withResolvers()
  let pollAborted = false
  let injectedCloseCalls = 0
  closeFixture.fetch.close = () => {
    injectedCloseCalls += 1
  }
  closeFixture.routes.deviceToken = ({ signal }) => {
    pollStarted.resolve()
    return new Promise((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          pollAborted = true
          reject(signal.reason)
        },
        { once: true },
      )
    })
  }
  const closeService = closeFixture.service(closeDirectory, { pollIntervalMs: 2 })
  await closeService.start()
  await pollStarted.promise
  await waitFor(async () => (await closeService.state()).login !== undefined, { label: "close pending" })
  const firstClose = closeService.close()
  const secondClose = closeService.close()
  expect(secondClose).toBe(firstClose)
  await Promise.all([firstClose, secondClose])
  await closeService.close()
  expect(pollAborted).toBe(true)
  expect(closeService.hasActiveLogin()).toBe(false)
  expect(await closeService.state()).toEqual({ status: "disconnected" })
  const closeDoc = await readJson(join(closeDirectory, "management.json"))
  expect(closeDoc.attempt).toBeUndefined()
  expect(closeDoc.profile).toBeUndefined()
  await expect(closeService.start()).rejects.toThrow("OpenAI management service is closed")
  expect(injectedCloseCalls).toBe(0)
})

it("accepts ES256 ID tokens through the same JWKS verification path", async () => {
  const fixture = await createFixture({ algorithm: "ES256" })
  const directory = await scratch()
  const service = await login(fixture, directory)
  const state = await service.state()
  expect(state.status).toBe("connected")
  expect(state.accountId).toBe(fixture.accountId)
  assertSafeState(state, fixture)
})

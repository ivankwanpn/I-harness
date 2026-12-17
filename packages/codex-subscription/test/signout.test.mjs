import { expect, it } from "vitest"
import { join } from "node:path"
import {
  CLIENT_ID,
  REVOCATION_URL,
  USER_AGENT,
  createFixture,
  login,
  readJson,
  scratch,
  seedDocument,
  writeJson,
} from "./fixture.mjs"

const MANAGEMENT = "management.json"
const REMOTE_UNCONFIRMED = "Signed out locally. Remote revocation was not confirmed."

function assertNoTokens(state, fixture, extra = []) {
  const json = JSON.stringify(state)
  for (const secret of [
    fixture.tokens.access,
    fixture.tokens.refresh,
    fixture.tokens.nextAccess,
    fixture.tokens.nextRefresh,
    fixture.current.idToken,
    fixture.identity.subject,
    fixture.identity.workspaceId,
    ...extra,
  ]) {
    if (typeof secret === "string" && secret.length) expect(json.includes(secret)).toBe(false)
  }
  expect(Object.keys(state)).not.toContain("accessToken")
  expect(Object.keys(state)).not.toContain("refreshToken")
}

it("revokes the refresh token through metadata revocation_endpoint and deletes only profile and attempt locally", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  const seeded = await readJson(managementPath)
  seeded.topExtra = { keep: ["signout", 1] }
  seeded.redemptions = [
    { accountId: "legacy-account", requestId: "legacy-request", creditId: "legacy-credit", extra: "keep" },
  ]
  seeded.profile.extraProfile = { keep: true }
  await writeJson(managementPath, seeded)
  const metadataBefore = fixture.counts.metadata ?? 0

  await service.signOut(fixture.accountId)
  const state = await service.state()
  expect(state).toEqual({ status: "disconnected" })
  assertNoTokens(state, fixture)

  const after = await readJson(managementPath)
  expect(after.version).toBe(1)
  expect(after.topExtra).toEqual({ keep: ["signout", 1] })
  expect(after.redemptions).toEqual(seeded.redemptions)
  expect(after.profile).toBeUndefined()
  expect(after.attempt).toBeUndefined()
  expect(after.extraProfile).toBeUndefined()

  const revocation = fixture.calls.filter((call) => call.route === "revoke")
  expect(revocation).toHaveLength(1)
  expect(revocation[0].url).toBe(REVOCATION_URL)
  expect(revocation[0].method).toBe("POST")
  expect(revocation[0].headers.get("user-agent")).toBe(USER_AGENT)
  expect(revocation[0].headers.get("authorization")).toBeNull()
  expect(revocation[0].redirect).toBe("error")
  expect(Object.fromEntries(revocation[0].params)).toEqual({
    token: fixture.tokens.refresh,
    token_type_hint: "refresh_token",
    client_id: CLIENT_ID,
  })
  expect(fixture.counts.metadata).toBeGreaterThan(metadataBefore)
})

it("always signs out locally with a fixed unconfirmed message when remote revocation fails or is non-200", async () => {
  const failures = [
    {
      name: "HTTP 500 with canary body",
      setup(fixture) {
        fixture.routes.revoke = () =>
          new Response(JSON.stringify({ error: "REVOKE-CANARY-91", token: fixture.tokens.refresh }), {
            status: 500,
            headers: { "content-type": "application/json" },
          })
      },
    },
    {
      name: "non-200 status",
      setup(fixture) {
        fixture.routes.revoke = () => new Response(null, { status: 302 })
      },
    },
    {
      name: "network rejection with canary",
      setup(fixture) {
        fixture.routes.revoke = async () => {
          throw new Error("revoke network canary " + fixture.tokens.refresh)
        }
      },
    },
    {
      name: "metadata fetch failure",
      setup(fixture) {
        fixture.routes.metadata = async () => {
          throw new Error("metadata network canary " + fixture.tokens.refresh)
        }
      },
    },
    {
      name: "metadata issuer mismatch",
      setup(fixture) {
        fixture.routes.metadata = () =>
          Response.json({
            issuer: "https://issuer.example.test",
            revocation_endpoint: REVOCATION_URL,
          })
      },
    },
    {
      name: "revocation_endpoint outside issuer",
      setup(fixture) {
        fixture.routes.metadata = () =>
          Response.json({
            issuer: fixture.metadata.issuer,
            jwks_uri: fixture.metadata.jwks_uri,
            revocation_endpoint: "https://evil.example.test/revoke",
          })
      },
    },
  ]
  for (const failure of failures) {
    const fixture = await createFixture()
    const directory = await scratch()
    const managementPath = join(directory, MANAGEMENT)
    const service = await login(fixture, directory)
    const seeded = await readJson(managementPath)
    seeded.topExtra = "keep"
    seeded.profile.extraProfile = "keep"
    await writeJson(managementPath, seeded)
    failure.setup(fixture)
    await service.signOut(fixture.accountId)
    const state = await service.state()
    expect(state, failure.name).toEqual({
      status: "disconnected",
      message: REMOTE_UNCONFIRMED,
    })
    assertNoTokens(state, fixture, ["REVOKE-CANARY-91", "revocation_endpoint"])
    expect(JSON.stringify(state)).not.toContain("network canary")
    const after = await readJson(managementPath)
    expect(after.profile, failure.name).toBeUndefined()
    expect(after.attempt, failure.name).toBeUndefined()
    expect(after.topExtra).toBe("keep")
    expect(fixture.calls.some((call) => call.url === "https://evil.example.test/revoke")).toBe(false)
  }
}, 30000)

it("does not call revocation without a refresh token and clears the local profile", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const profile = {
    accountId: fixture.accountId,
    subject: fixture.identity.subject,
    workspaceId: fixture.identity.workspaceId,
    sessionId: "session-id",
    status: "reauth-required",
    view: {},
    models: [],
    extra: "keep",
  }
  await writeJson(join(directory, MANAGEMENT), seedDocument(fixture, profile))
  const service = fixture.service(directory)
  await service.signOut(fixture.accountId)
  expect(await service.state()).toEqual({ status: "disconnected" })
  expect(fixture.calls.filter((call) => call.route === "metadata" || call.route === "revoke")).toHaveLength(0)
  const after = await readJson(join(directory, MANAGEMENT))
  expect(after.profile).toBeUndefined()
  expect(after.version).toBe(1)
  expect(after.redemptions).toEqual([])
})

it("rejects an expected account mismatch without touching the profile or calling revocation", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const service = await login(fixture, directory)
  fixture.routes.revoke = () => {
    throw new Error("revocation must not be requested")
  }
  await expect(service.signOut("some-other-account")).rejects.toThrow("Codex account changed")
  const state = await service.state()
  expect(state.status).toBe("connected")
  expect(state.accountId).toBe(fixture.accountId)
  const doc = await readJson(join(directory, MANAGEMENT))
  expect(doc.profile.accessToken).toBe(fixture.tokens.access)
  expect(doc.profile.refreshToken).toBe(fixture.tokens.refresh)
  expect(fixture.calls.filter((call) => call.route === "revoke")).toHaveLength(0)

  const emptyDirectory = await scratch()
  const emptyService = fixture.service(emptyDirectory)
  await expect(emptyService.signOut("some-account")).rejects.toThrow("Codex account changed")
  expect(await emptyService.state()).toEqual({ status: "disconnected" })
})

it("aborts a pending login, deletes its attempt, joins the poll and reports local sign-out", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const pollStarted = Promise.withResolvers()
  let pollAborted = false
  fixture.routes.deviceToken = ({ signal }) => {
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
  const service = fixture.service(directory, { pollIntervalMs: 2 })
  await service.start()
  await pollStarted.promise
  const docBefore = await readJson(join(directory, MANAGEMENT))
  expect(docBefore.attempt).toBeDefined()
  await service.signOut()
  expect(pollAborted).toBe(true)
  expect(service.hasActiveLogin()).toBe(false)
  expect(await service.state()).toEqual({ status: "disconnected" })
  const after = await readJson(join(directory, MANAGEMENT))
  expect(after.attempt).toBeUndefined()
  expect(after.profile).toBeUndefined()
  expect(fixture.calls.filter((call) => call.route === "revoke")).toHaveLength(0)
})

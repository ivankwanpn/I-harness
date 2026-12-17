import { expect, it } from "vitest"
import { generateKeyPair } from "jose"
import {
  ISSUER,
  JWKS_URL,
  METADATA_URL,
  REVOCATION_URL,
  createFixture,
  login,
  readJson,
  scratch,
  waitFor,
} from "./fixture.mjs"

const SIGN_IN_FAILED_MESSAGE = "OpenAI management sign-in failed. Please try again."

async function waitForSignInFailure(service) {
  await waitFor(
    async () => {
      const state = await service.state()
      return state.status === "disconnected" && state.message === SIGN_IN_FAILED_MESSAGE && !service.hasActiveLogin()
    },
    { label: "identity failure" },
  )
  return service.state()
}

const badIdTokens = [
  {
    name: "wrong issuer",
    token: async (fixture) => fixture.issueIdToken({ issuer: "https://issuer.example.test" }),
  },
  {
    name: "wrong audience",
    token: async (fixture) => fixture.issueIdToken({ audience: "another-client" }),
  },
  {
    name: "wrong azp",
    token: async (fixture) => fixture.issueIdToken({ azp: "another-client" }),
  },
  {
    name: "missing subject",
    token: async (fixture) => fixture.issueIdToken({ noSubject: true }),
  },
  {
    name: "missing exp",
    token: async (fixture) => fixture.issueIdToken({ noExp: true }),
  },
  {
    name: "expired token at injected clock",
    token: async (fixture) => fixture.issueIdToken({ now: fixture.clock.value - 7_200_000, expiresIn: 3600 }),
  },
  {
    name: "missing workspace claim",
    token: async (fixture) => fixture.issueIdToken({ authClaim: {} }),
  },
  {
    name: "non-header workspace credential",
    token: async (fixture) => fixture.issueIdToken({ authClaim: { chatgpt_account_id: "has space" } }),
  },
  {
    name: "malformed auth claim",
    token: async (fixture) => fixture.issueIdToken({ authClaim: "not-an-object" }),
  },
  {
    name: "signature from another key",
    token: async (fixture) => {
      const other = await generateKeyPair("RS256", { extractable: true })
      return fixture.issueIdToken({ key: other.privateKey })
    },
  },
  {
    name: "disallowed signing algorithm",
    token: async (fixture) => {
      const { privateKey } = await generateKeyPair("PS256", { extractable: true })
      return fixture.issueIdToken({ alg: "PS256", key: privateKey })
    },
  },
]

it.each(badIdTokens)("rejects an ID token with $name and leaves no profile or tokens", async ({ token }) => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.current.idToken = await token(fixture)
  const service = fixture.service(directory, { pollIntervalMs: 2 })
  await service.start()
  const state = await waitForSignInFailure(service)
  expect(JSON.stringify(state)).not.toContain(fixture.current.idToken)
  expect(JSON.stringify(state)).not.toContain(fixture.tokens.refresh)
  expect(fixture.calls.some((call) => call.route === "jwks")).toBe(true)
  const doc = await readJson(`${directory}/management.json`)
  expect(doc.profile).toBeUndefined()
  expect(doc.attempt).toBeUndefined()
})

it("allows optional azp and email claims and accepts a token response without optional token_type or expires_in", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.current.idToken = await fixture.issueIdToken({ azp: undefined, email: null })
  fixture.routes.token = () =>
    Response.json({
      access_token: fixture.tokens.access,
      refresh_token: fixture.tokens.refresh,
      id_token: fixture.current.idToken,
    })
  const service = await login(fixture, directory)
  const state = await service.state()
  expect(state).toEqual({ status: "connected", accountId: fixture.accountId })
  const doc = await readJson(`${directory}/management.json`)
  expect(doc.profile.expiresAt).toBe(fixture.clock.value + 3_600_000)
  expect(doc.profile.email).toBeUndefined()
  expect(doc.profile.refreshToken).toBe(fixture.tokens.refresh)
})

it("requires exact metadata issuer before fetching JWKS", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.routes.metadata = () =>
    Response.json({
      issuer: "https://issuer.example.test",
      jwks_uri: JWKS_URL,
      revocation_endpoint: REVOCATION_URL,
    })
  const service = fixture.service(directory, { pollIntervalMs: 2 })
  await service.start()
  await waitForSignInFailure(service)
  expect(fixture.calls.filter((call) => call.route === "jwks")).toHaveLength(0)
  expect(fixture.calls.filter((call) => call.route === "metadata")[0].url).toBe(METADATA_URL)
  const doc = await readJson(`${directory}/management.json`)
  expect(doc.profile).toBeUndefined()
  expect(doc.attempt).toBeUndefined()
})

it.each([
  ["another origin", "https://evil.example.test/jwks"],
  ["plain http on the issuer host", "http://auth.openai.com/oauth/jwks"],
  ["userinfo in the URL", "https://user:pass@auth.openai.com/oauth/jwks"],
  ["a fragment", "https://auth.openai.com/oauth/jwks#fragment"],
  ["a missing value", undefined],
])("refuses metadata jwks_uri with %s without requesting it", async (_name, jwksUri) => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.routes.metadata = () =>
    Response.json({
      issuer: ISSUER,
      jwks_uri: jwksUri,
      revocation_endpoint: REVOCATION_URL,
    })
  const service = fixture.service(directory, { pollIntervalMs: 2 })
  await service.start()
  await waitForSignInFailure(service)
  expect(fixture.calls.filter((call) => call.route === "jwks")).toHaveLength(0)
  if (typeof jwksUri === "string") {
    expect(fixture.calls.some((call) => call.url === jwksUri)).toBe(false)
  }
})

it.each([
  ["missing access token", (fixture) => ({ token_type: "Bearer", expires_in: 3600, refresh_token: "r", id_token: fixture.current.idToken })],
  ["non-header access token", (fixture) => ({ access_token: "bad token", token_type: "Bearer", expires_in: 3600, refresh_token: "r", id_token: fixture.current.idToken })],
  ["lowercase token_type", (fixture) => ({ access_token: "ok-access", token_type: "bearer", expires_in: 3600, refresh_token: "r", id_token: fixture.current.idToken })],
  ["non-Bearer token_type", (fixture) => ({ access_token: "ok-access", token_type: "MAC", expires_in: 3600, refresh_token: "r", id_token: fixture.current.idToken })],
  ["zero expires_in", (fixture) => ({ access_token: "ok-access", token_type: "Bearer", expires_in: 0, refresh_token: "r", id_token: fixture.current.idToken })],
  ["negative expires_in", (fixture) => ({ access_token: "ok-access", token_type: "Bearer", expires_in: -1, refresh_token: "r", id_token: fixture.current.idToken })],
  ["string expires_in", (fixture) => ({ access_token: "ok-access", token_type: "Bearer", expires_in: "3600", refresh_token: "r", id_token: fixture.current.idToken })],
  ["missing refresh token", (fixture) => ({ access_token: "ok-access", token_type: "Bearer", expires_in: 3600, id_token: fixture.current.idToken })],
  ["missing id token", () => ({ access_token: "ok-access", token_type: "Bearer", expires_in: 3600, refresh_token: "r" })],
  ["unparseable JSON body", () => new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } })],
])("rejects an authorization-code token response with %s and exposes only a generic message", async (_name, responseBody) => {
  const fixture = await createFixture()
  const directory = await scratch()
  fixture.routes.token = () => {
    const body = responseBody(fixture)
    return body instanceof Response ? body : Response.json(body)
  }
  const service = fixture.service(directory, { pollIntervalMs: 2 })
  await service.start()
  const state = await waitForSignInFailure(service)
  expect(JSON.stringify(state)).not.toContain("ok-access")
  const doc = await readJson(`${directory}/management.json`)
  expect(doc.profile).toBeUndefined()
  expect(doc.attempt).toBeUndefined()
})

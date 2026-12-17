import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import * as fsp from "node:fs/promises"
import { join } from "node:path"
import {
  BASE_TIME,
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
const READ_FAILED = "OpenAI management credential store could not be read"
const win = process.platform === "win32"

function powershell(command, env = {}) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ...env },
  }).trim()
}

function currentUserSid() {
  return powershell("[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value")
}

function sddl(target) {
  return powershell(
    'if ([System.IO.Directory]::Exists($env:NEO_ACL_TARGET)) { [System.IO.DirectoryInfo]::new($env:NEO_ACL_TARGET).GetAccessControl().GetSecurityDescriptorSddlForm("Access") } else { [System.IO.FileInfo]::new($env:NEO_ACL_TARGET).GetAccessControl().GetSecurityDescriptorSddlForm("Access") }',
    { NEO_ACL_TARGET: target },
  )
}

function expectOwnerOnlyProtected(value, sid, { inheritable = false } = {}) {
  const match = value.match(/D:([A-Z]*)(.*)$/)
  expect(match).not.toBeNull()
  const flags = match[1]
  const aces = [...match[2].matchAll(/\(([^)]*)\)/g)].map((entry) => entry[1].split(";"))
  expect(flags).toBe("P")
  expect(aces).toHaveLength(1)
  const [type, aceFlags, rights, , , trustee] = aces[0]
  expect(type).toBe("A")
  expect(rights).toContain("FA")
  expect(trustee).toBe(sid)
  if (inheritable) {
    expect(aceFlags).toContain("OI")
    expect(aceFlags).toContain("CI")
  }
}

async function expectReadFailure(service) {
  const error = await service.state().then(
    () => null,
    (caught) => caught,
  )
  expect(error).toBeInstanceOf(Error)
  expect(error.message).toBe(READ_FAILED)
  expect(error.message).not.toContain("CANARY")
  return error
}

function legacyDocument(fixture) {
  const doc = {
    version: 1,
    redemptions: [
      {
        accountId: "legacy-account",
        requestId: "legacy-request-id",
        creditId: "legacy-credit-id",
        legacyRedemptionExtra: { keep: true },
      },
    ],
    topExtra: { keep: ["top", 1] },
    attempt: { id: "expired-attempt", expiresAt: fixture.clock.value - 1000, extra: { keep: "attempt" } },
    profile: {
      accountId: fixture.accountId,
      subject: fixture.identity.subject,
      workspaceId: fixture.identity.workspaceId,
      email: fixture.identity.email,
      sessionId: "legacy-session-id",
      status: "connected",
      accessToken: fixture.tokens.access,
      refreshToken: fixture.tokens.refresh,
      idToken: fixture.current.idToken,
      expiresAt: fixture.clock.value + 3_600_000,
      view: {
        plan: "pro",
        availableCount: 2,
        creditBalance: { balance: "5.00", unlimited: false, hasCredits: true },
        usageUpdatedAt: fixture.clock.value - 1000,
        windows: [
          {
            name: "5 hours",
            usedPercent: 10,
            resetsAt: fixture.clock.value + 1000,
            limitSeconds: 18000,
          },
        ],
        credits: [
          {
            id: "credit-legacy",
            status: "available",
            resetType: "codex_rate_limits",
            title: "Legacy card",
            expiresAt: fixture.clock.value + 5000,
          },
        ],
        outcome: "reset",
        legacyViewExtra: { keep: true },
        message: "old safe message",
      },
      models: [{ id: "legacy-model", name: "Legacy", contextWindow: 12345 }],
      legacyProfileExtra: { keep: { deep: true } },
    },
  }
  return doc
}

it("loads a legacy v1 document, exposes only allowlisted state, and preserves unknown fields across authorize, usage refresh and sign-out", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const original = legacyDocument(fixture)
  await writeJson(managementPath, original)
  const service = fixture.service(directory)

  const initial = await service.state()
  expect(initial).toEqual({
    status: "connected",
    accountId: fixture.accountId,
    email: fixture.identity.email,
    plan: "pro",
    availableCount: 2,
    creditBalance: { balance: "5.00", unlimited: false, hasCredits: true },
    usageUpdatedAt: fixture.clock.value - 1000,
    windows: [
      { name: "5 hours", usedPercent: 10, resetsAt: fixture.clock.value + 1000, limitSeconds: 18000 },
    ],
    credits: [
      {
        id: "credit-legacy",
        status: "available",
        resetType: "codex_rate_limits",
        title: "Legacy card",
        expiresAt: fixture.clock.value + 5000,
      },
    ],
    message: "old safe message",
  })
  const initialJson = JSON.stringify(initial)
  for (const forbidden of [
    fixture.tokens.access,
    fixture.tokens.refresh,
    fixture.current.idToken,
    fixture.identity.subject,
    fixture.identity.workspaceId,
    "legacy-session-id",
    "legacy-model",
    "legacyProfileExtra",
    "legacyViewExtra",
    "topExtra",
    "legacyRedemptionExtra",
    "outcome",
    "attempt",
  ]) {
    expect(initialJson).not.toContain(forbidden)
  }

  const rawBeforeAuthorize = await fsp.readFile(managementPath, "utf8")
  const authorization = await service.authorize(fixture.accountId)
  expect(authorization.accessToken).toBe(fixture.tokens.access)
  expect(await fsp.readFile(managementPath, "utf8")).toBe(rawBeforeAuthorize)

  fixture.routes.usage = () =>
    Response.json({
      account_id: fixture.identity.workspaceId,
      plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 8 } },
      rate_limit_reset_credits: { available_count: 1 },
    })
  fixture.routes.credits = () =>
    Response.json({ account_id: fixture.identity.workspaceId, available_count: 4, credits: [] })
  await service.refresh()
  const refreshedDoc = await readJson(managementPath)
  expect(refreshedDoc.version).toBe(1)
  expect(refreshedDoc.topExtra).toEqual(original.topExtra)
  expect(refreshedDoc.redemptions).toEqual(original.redemptions)
  expect(refreshedDoc.attempt).toEqual(original.attempt)
  expect(refreshedDoc.profile.legacyProfileExtra).toEqual({ keep: { deep: true } })
  expect(refreshedDoc.profile.models).toEqual(original.profile.models)
  expect(refreshedDoc.profile.sessionId).toBe("legacy-session-id")
  expect(refreshedDoc.profile.subject).toBe(fixture.identity.subject)
  expect(refreshedDoc.profile.workspaceId).toBe(fixture.identity.workspaceId)
  expect(refreshedDoc.profile.accessToken).toBe(fixture.tokens.access)
  expect(refreshedDoc.profile.refreshToken).toBe(fixture.tokens.refresh)
  expect(refreshedDoc.profile.view.outcome).toBe("reset")
  expect(refreshedDoc.profile.view.legacyViewExtra).toEqual({ keep: true })
  expect(refreshedDoc.profile.view.plan).toBe("plus")
  expect(refreshedDoc.profile.view.availableCount).toBe(4)
  expect(refreshedDoc.profile.view.usageUpdatedAt).toBe(fixture.clock.value)
  expect(refreshedDoc.profile.view.message).toBeUndefined()
  expect(refreshedDoc.profile.view.windows).toEqual([
    { name: "Primary window", usedPercent: 8 },
  ])
  const refreshedState = await service.state()
  expect(refreshedState.plan).toBe("plus")
  expect(JSON.stringify(refreshedState)).not.toContain("legacyViewExtra")
  expect(JSON.stringify(refreshedState)).not.toContain("outcome")
  expect(JSON.stringify(refreshedState)).not.toContain("legacyProfileExtra")
  expect(JSON.stringify(refreshedState)).not.toContain(fixture.tokens.access)

  await service.signOut(fixture.accountId)
  const signedOutDoc = await readJson(managementPath)
  expect(signedOutDoc.version).toBe(1)
  expect(signedOutDoc.topExtra).toEqual(original.topExtra)
  expect(signedOutDoc.redemptions).toEqual(original.redemptions)
  expect(signedOutDoc.profile).toBeUndefined()
  expect(signedOutDoc.attempt).toBeUndefined()
  expect(await service.state()).toEqual({ status: "disconnected" })
})

it("creates the directory and file privately, keeps legacy JSON compact, and restricts an existing loose file on read", async () => {
  const fixture = await createFixture()
  const parent = await scratch()
  const directory = join(parent, "nested", "openai-codex")
  const sid = win ? currentUserSid() : undefined

  const missingService = fixture.service(directory)
  expect(await missingService.state()).toEqual({ status: "disconnected" })
  const directoryStat = await fsp.lstat(directory)
  expect(directoryStat.isDirectory()).toBe(true)
  expect(directoryStat.isSymbolicLink()).toBe(false)
  if (win) expectOwnerOnlyProtected(sddl(directory), sid, { inheritable: true })
  else expect(directoryStat.mode & 0o777).toBe(0o700)

  await missingService.start()
  await waitFor(
    async () => (await missingService.state()).status === "connected" && !missingService.hasActiveLogin(),
    { label: "private login" },
  )
  const managementPath = join(directory, MANAGEMENT)
  const raw = await fsp.readFile(managementPath, "utf8")
  expect(raw).toBe(JSON.stringify(JSON.parse(raw)))
  const fileStat = await fsp.lstat(managementPath)
  expect(fileStat.isFile()).toBe(true)
  if (win) expectOwnerOnlyProtected(sddl(managementPath), sid)
  else expect(fileStat.mode & 0o777).toBe(0o600)
  const names = await fsp.readdir(directory)
  expect(names.filter((name) => name.includes(".tmp"))).toEqual([])
  await missingService.close()

  const looseDirectory = await scratch()
  const loosePath = join(looseDirectory, MANAGEMENT)
  const seeded = seedDocument(fixture)
  await fsp.writeFile(loosePath, JSON.stringify(seeded), { mode: 0o644 })
  if (!win) expect((await fsp.lstat(loosePath)).mode & 0o777).toBe(0o644)
  const looseService = fixture.service(looseDirectory)
  expect((await looseService.state()).status).toBe("connected")
  if (win) expectOwnerOnlyProtected(sddl(loosePath), sid)
  else expect((await fsp.lstat(loosePath)).mode & 0o777).toBe(0o600)
  if (win) expectOwnerOnlyProtected(sddl(looseDirectory), sid, { inheritable: true })
  else expect((await fsp.lstat(looseDirectory)).mode & 0o777).toBe(0o700)
}, 30000)

it.each([
  ["corrupt JSON carrying a canary", "{not-json CANARY-7f3"],
  ["a JSON array", "[]"],
  ["a version other than 1", JSON.stringify({ version: 2, redemptions: [] })],
  ["missing redemptions", JSON.stringify({ version: 1 })],
  ["non-array redemptions", JSON.stringify({ version: 1, redemptions: "nope" })],
  [
    "a profile missing accountId",
    JSON.stringify({
      version: 1,
      redemptions: [],
      profile: { status: "connected", subject: "s", workspaceId: "w", sessionId: "id", view: {} },
    }),
  ],
  [
    "a profile with an invalid status",
    JSON.stringify({
      version: 1,
      redemptions: [],
      profile: {
        status: "pending",
        accountId: "a",
        subject: "s",
        workspaceId: "w",
        sessionId: "id",
        view: {},
      },
    }),
  ],
  [
    "a profile missing view",
    JSON.stringify({
      version: 1,
      redemptions: [],
      profile: { status: "connected", accountId: "a", subject: "s", workspaceId: "w", sessionId: "id" },
    }),
  ],
  ["an attempt missing id", JSON.stringify({ version: 1, redemptions: [], attempt: { expiresAt: 1 } })],
  [
    "an attempt with a non-number expiry",
    JSON.stringify({ version: 1, redemptions: [], attempt: { id: "x", expiresAt: "1" } }),
  ],
  [
    "a redemption missing creditId",
    JSON.stringify({
      version: 1,
      redemptions: [{ accountId: "a", requestId: "r" }],
    }),
  ],
])("refuses a store with %s using a fixed safe error and leaves the bytes unchanged", async (_name, raw) => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  await fsp.writeFile(managementPath, raw)
  const service = fixture.service(directory)
  const error = await expectReadFailure(service)
  expect(error.message).not.toContain(directory)
  expect(await fsp.readFile(managementPath, "utf8")).toBe(raw)
})

it("refuses a nonregular management.json and a symlinked or junction directory before locking", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  await fsp.mkdir(join(directory, MANAGEMENT))
  const nonregular = fixture.service(directory)
  await expectReadFailure(nonregular)
  expect((await fsp.lstat(join(directory, MANAGEMENT))).isDirectory()).toBe(true)

  const target = await scratch("neo-codex-target-")
  const targetPath = join(target, MANAGEMENT)
  const targetDoc = seedDocument(fixture)
  await writeJson(targetPath, targetDoc)
  const parent = await scratch()
  const link = join(parent, "profile-link")
  await fsp.symlink(target, link, win ? "junction" : "dir")
  const linked = fixture.service(link)
  const error = await expectReadFailure(linked)
  expect(error.message).not.toContain(link)
  expect(await readJson(targetPath)).toEqual(targetDoc)
  expect(await fsp.readdir(target)).not.toContain("management.lock")
})

it("refuses a symlinked management.json where the platform permits creating the link", async () => {
  const fixture = await createFixture()
  const targetDirectory = await scratch("neo-codex-file-target-")
  const targetPath = join(targetDirectory, MANAGEMENT)
  const doc = seedDocument(fixture)
  await writeJson(targetPath, doc)
  const directory = await scratch()
  const linkPath = join(directory, MANAGEMENT)
  try {
    await fsp.symlink(targetPath, linkPath, "file")
  } catch (error) {
    if (win && ["EPERM", "EACCES", "UNKNOWN"].includes(error?.code)) return
    throw error
  }
  const service = fixture.service(directory)
  await expectReadFailure(service)
  expect(await readJson(targetPath)).toEqual(doc)
})

it("serializes concurrent authorize calls across two service instances so only one refresh runs, and leaves no lock behind", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const serviceA = await login(fixture, directory)
  const seeded = await readJson(managementPath)
  seeded.topExtra = "keep"
  await writeJson(managementPath, seeded)
  const serviceB = fixture.service(directory)
  fixture.advance(3_600_000)
  const defaultToken = fixture.routes.token
  fixture.routes.token = async (call) => {
    await new Promise((resolve) => setTimeout(resolve, 30))
    return defaultToken(call)
  }
  const [first, second] = await Promise.all([
    serviceA.authorize(fixture.accountId),
    serviceB.authorize(fixture.accountId),
  ])
  expect(first.accessToken).toBe(fixture.tokens.nextAccess)
  expect(second.accessToken).toBe(fixture.tokens.nextAccess)
  expect(fixture.current.refreshCount).toBe(1)
  expect((await serviceA.authorize(fixture.accountId)).authEpoch).toBe(first.authEpoch)
  expect((await serviceB.authorize(fixture.accountId)).authEpoch).toBe(second.authEpoch)

  const raced = await Promise.allSettled([
    serviceA.signOut(fixture.accountId),
    serviceB.authorize(fixture.accountId),
  ])
  expect(raced[0].status).toBe("fulfilled")
  if (raced[1].status === "rejected") {
    expect([
      "Connect an OpenAI management account first",
      "Sign in to OpenAI management again",
    ]).toContain(raced[1].reason.message)
  }
  expect(await serviceA.state()).toEqual({ status: "disconnected" })
  const after = await readJson(managementPath)
  expect(after.profile).toBeUndefined()
  expect(after.topExtra).toBe("keep")
  // A follow-up operation proves the lock from both instances was released.
  await serviceA.signOut()
  await serviceB.state()
  expect((await fsp.readdir(directory)).filter((name) => name.includes(".tmp"))).toEqual([])
}, 30000)

it("holds the management lock across refresh so a concurrent sign-out waits, cancels pending login and keeps the file consistent", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  const seeded = await readJson(managementPath)
  seeded.topExtra = "keep"
  await writeJson(managementPath, seeded)
  fixture.advance(3_600_000)
  const refreshGate = Promise.withResolvers()
  const refreshStarted = Promise.withResolvers()
  fixture.routes.token = async (call) => {
    if (call.params?.get("grant_type") === "refresh_token") {
      refreshStarted.resolve()
      await refreshGate.promise
      return Response.json({
        access_token: fixture.tokens.nextAccess,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: fixture.tokens.nextRefresh,
        id_token: await fixture.issueIdToken(),
      })
    }
    return Response.json({ error: "unexpected_grant" }, { status: 400 })
  }
  const authorize = service.authorize(fixture.accountId)
  await refreshStarted.promise
  let signedOut = false
  const signOut = service.signOut(fixture.accountId).then(() => {
    signedOut = true
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(signedOut).toBe(false)
  refreshGate.resolve()
  const authorization = await authorize
  expect(authorization.accessToken).toBe(fixture.tokens.nextAccess)
  await signOut
  expect(signedOut).toBe(true)
  const doc = await readJson(managementPath)
  expect(doc.profile).toBeUndefined()
  expect(doc.attempt).toBeUndefined()
  expect(doc.topExtra).toBe("keep")
  expect(await service.state()).toEqual({ status: "disconnected" })
  const routes = fixture.calls.map((call) => call.route)
  expect(routes.indexOf("token")).toBeLessThan(routes.indexOf("revoke"))
}, 30000)

it("re-login for the same account refreshes known profile fields while keeping unknown profile fields", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const service = await login(fixture, directory)
  const seeded = await readJson(managementPath)
  const firstSession = seeded.profile.sessionId
  seeded.profile.legacyProfileExtra = { keep: true }
  seeded.topExtra = "keep"
  await writeJson(managementPath, seeded)
  await service.start()
  await waitFor(
    async () => (await service.state()).status === "connected" && !service.hasActiveLogin() && (await readJson(managementPath)).profile.sessionId !== firstSession,
    { label: "same-account re-login" },
  )
  const updated = await readJson(managementPath)
  expect(updated.profile.accountId).toBe(fixture.accountId)
  expect(updated.profile.legacyProfileExtra).toEqual({ keep: true })
  expect(updated.profile.attempt).toBeUndefined()
  expect(updated.topExtra).toBe("keep")
  expect(updated.attempt).toBeUndefined()
})

it("preserves JSON-owned __proto__ unknown fields on profile and view rebuilds", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const managementPath = join(directory, MANAGEMENT)
  const profile = seedProfile(fixture)
  Object.defineProperty(profile, "__proto__", { value: { keep: "profile" }, enumerable: true, writable: true, configurable: true })
  Object.defineProperty(profile.view, "__proto__", { value: { keep: "view" }, enumerable: true, writable: true, configurable: true })
  await writeJson(managementPath, seedDocument(fixture, profile))
  const service = fixture.service(directory)
  await service.refresh()
  let saved = JSON.parse(await fsp.readFile(managementPath, "utf8"))
  expect(Object.hasOwn(saved.profile, "__proto__")).toBe(true)
  expect(Object.getOwnPropertyDescriptor(saved.profile, "__proto__").value).toEqual({ keep: "profile" })
  expect(Object.hasOwn(saved.profile.view, "__proto__")).toBe(true)
  expect(Object.getOwnPropertyDescriptor(saved.profile.view, "__proto__").value).toEqual({ keep: "view" })
  await service.start()
  await waitFor(
    async () =>
      (await service.state()).status === "connected" &&
      !service.hasActiveLogin() &&
      (await readJson(managementPath)).profile.sessionId !== "fixture-session-id",
    { label: "reserved-key same-account re-login" },
  )
  saved = JSON.parse(await fsp.readFile(managementPath, "utf8"))
  expect(Object.hasOwn(saved.profile, "__proto__")).toBe(true)
  expect(Object.getOwnPropertyDescriptor(saved.profile, "__proto__").value).toEqual({ keep: "profile" })
  await service.close()
})

it("keeps unknown fields on an attempt that is not replaced", async () => {
  const fixture = await createFixture()
  const directory = await scratch()
  const attempt = { id: "foreign-pending", expiresAt: BASE_TIME + 60_000, extra: { keep: true } }
  await writeJson(
    join(directory, MANAGEMENT),
    seedDocument(fixture, seedProfile(fixture), { attempt }),
  )
  const service = fixture.service(directory)
  expect(await service.state()).toMatchObject({ status: "pending" })
  // refresh() serializes through the lock and saves usage without owning or replacing the attempt.
  await service.refresh()
  const after = await readJson(join(directory, MANAGEMENT))
  expect(after.attempt).toEqual(attempt)
  expect(after.profile.view.plan).toBe("plus")
})

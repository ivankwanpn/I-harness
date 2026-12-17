import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  compareReleaseCores,
  includeLists,
  inspectApplication,
  installerHashLimitBytes,
  loadOfficialPortableReceipt,
  officialUpgrade,
  officialV020,
  parseReleaseVersion,
  sameVersionUpdate,
  updatePlan,
} from '../scripts/build-installer.mjs'

const candidateVersion = '0.2.1-neo-rc.2'
const workerAsset = 'resources/app/src/worker.ps1'
const sha = (value) => createHash('sha256').update(value).digest('hex')
const parentDirectories = (names) => {
  const directories = new Set()
  for (const name of names) {
    const parts = name.split('/')
    for (let i = 1; i < parts.length; i += 1) directories.add(parts.slice(0, i).join('/'))
  }
  return [...directories].sort()
}

async function syntheticCandidate() {
  const official = await loadOfficialPortableReceipt()
  const payload = official.payloadPaths.filter(
    (name) =>
      !name.startsWith('resources/gateway/') && name !== 'resources/app/src/shared-ZSA3IIXA.mjs',
  )
  const newChunk = 'resources/app/src/shared-NEWCAND01.mjs'
  payload.push(newChunk)
  payload.push(workerAsset)
  payload.sort()
  const records = new Map(
    [...official.files.values()].map((file) => [file.path, { ...file }]),
  )
  records.set(newChunk, { path: newChunk, bytes: 128, sha256: 'a'.repeat(64) })
  records.set(workerAsset, { path: workerAsset, bytes: 75523, sha256: 'd'.repeat(64) })
  for (const name of [...records.keys()])
    if (!payload.includes(name)) records.delete(name)
  const app = {
    base: 'C:\\synthetic\\I-Harness',
    version: candidateVersion,
    source: { commit: 'b'.repeat(40), dirty: false, version: candidateVersion },
    payload,
    files: records,
    directories: parentDirectories(payload),
    payloadId: 'c'.repeat(64),
  }
  return { official, app, newChunk }
}

it('uses rc.2 as the current desktop package version and generic prerelease release input', async () => {
  const desktop = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  expect(desktop.version).toBe(candidateVersion)
  expect(parseReleaseVersion(desktop.version)).toEqual({
    version: candidateVersion,
    core: '0.2.1',
    quad: '0.2.1.0',
  })
  const { official, app } = await syntheticCandidate()
  for (const version of ['0.2.1-neo-rc.3', '0.2.1', '0.2.2', '0.3.0'])
    expect(officialUpgrade(app, official, version)?.[0].version, version).toBe('0.2.0')
})

it('parses semantic prerelease display versions with numeric Windows version fields', () => {
  expect(parseReleaseVersion(candidateVersion)).toEqual({
    version: candidateVersion,
    core: '0.2.1',
    quad: '0.2.1.0',
  })
  expect(parseReleaseVersion('0.2.0')).toEqual({
    version: '0.2.0',
    core: '0.2.0',
    quad: '0.2.0.0',
  })
  expect(parseReleaseVersion('12.34.56-beta.1')).toEqual({
    version: '12.34.56-beta.1',
    core: '12.34.56',
    quad: '12.34.56.0',
  })
  for (const invalid of [
    '',
    'v0.2.1',
    '0.2',
    '0.2.1-',
    '0.2.1-01',
    '0.2.1+meta',
    '65536.0.0',
    '0.2.1-rc..1',
  ])
    expect(() => parseReleaseVersion(invalid), invalid).toThrow()
})

it('compares numeric cores independently of the prerelease display string', () => {
  expect(compareReleaseCores('0.2.1', '0.2.0')).toBe(1)
  expect(compareReleaseCores('0.2.0', '0.2.1')).toBe(-1)
  expect(compareReleaseCores('0.2.1', '0.2.1')).toBe(0)
  expect(parseReleaseVersion(candidateVersion).core).toBe('0.2.1')
})

it('pins the complete official v0.2.0 portable receipt including the retired legacy gateway', async () => {
  const official = await loadOfficialPortableReceipt()
  expect(official.version).toBe('0.2.0')
  expect(official.layout).toBe(officialV020.layout)
  expect(official.payload).toBe(officialV020.payload)
  expect(official.receiptSha256).toBe(officialV020.receiptSha256)
  expect(official.sourceCommit).toBe(officialV020.sourceCommit)
  expect(official.payloadPaths).toHaveLength(3088)
  expect(official.files.size).toBe(3087)
  expect(official.files.get('resources/gateway/cli/package.json')?.bytes).toBe(73)
  const large = official.files.get(
    'resources/gateway/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
  )
  expect(large?.bytes).toBe(19018240)
  expect(large.bytes).toBeLessThanOrEqual(installerHashLimitBytes)
  await expect(
    loadOfficialPortableReceipt({ ...officialV020, receiptSha256: '0'.repeat(64) }),
  ).rejects.toThrow('Pinned official v0.2.0 receipt changed')
})

it('derives the complete added, retired, hash and directory plan from the official payload', async () => {
  const { official, app, newChunk } = await syntheticCandidate()
  const plan = officialUpgrade(app, official, candidateVersion)
  expect(plan).toHaveLength(1)
  const [update] = plan
  expect(update.version).toBe('0.2.0')
  expect(update.layout).toBe(official.layout)
  expect(update.payload).toBe(official.payload)
  expect(update.strictRetired).toBe(true)
  expect(update.added).toEqual([newChunk, workerAsset])
  expect(update.retired).toContain('resources/app/src/shared-ZSA3IIXA.mjs')
  expect(update.retired).toContain(
    'resources/gateway/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
  )
  const gateway = official.payloadPaths.filter((name) => name.startsWith('resources/gateway/'))
  expect(update.retired).toHaveLength(gateway.length + 1)
  expect(new Set(update.retired).size).toBe(update.retired.length)
  expect(update.retired.filter((name) => name.startsWith('resources/gateway/'))).toHaveLength(
    gateway.length,
  )
  for (const name of update.retired) {
    expect(app.payload).not.toContain(name)
    expect(update.hashes.get(name)).toBe(official.files.get(name.toLowerCase()).sha256)
  }
  expect(update.hashes.get('resources/app/src/shared-ZSA3IIXA.mjs')).toBe(
    official.files.get('resources/app/src/shared-zsa3iixa.mjs').sha256,
  )
  expect(update.hashes.get('resources/gateway/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll'))
    .toBe('06dab07cc386748513337a31672b1d5269fbc770a14ff403080575665bf0813f')
  expect(update.hashes.has(workerAsset)).toBe(false)
  expect(update.removedDirectories).toContain('resources/gateway')
  expect(update.removedDirectories).toContain('resources/gateway/node_modules')
  expect(update.removedDirectories).not.toContain('resources/app')
  expect(update.removedDirectories.indexOf('resources/gateway/node_modules')).toBeLessThan(
    update.removedDirectories.indexOf('resources/gateway'),
  )
  for (const directory of update.removedDirectories)
    expect(app.directories).not.toContain(directory)
})

it('refuses non-newer versions and tampered or incomplete official fingerprints', async () => {
  const { official, app } = await syntheticCandidate()
  expect(officialUpgrade(app, official, '0.2.0')).toBeUndefined()
  expect(officialUpgrade(app, official, '0.2.0-rc.1')).toBeUndefined()
  expect(officialUpgrade(app, official, '0.1.9')).toBeUndefined()
  const rc1 = { ...official, version: '0.2.1-neo-rc.1', layout: 'e'.repeat(64) }
  // rc.1 is not a baseline: same-core candidates never derive a plan from it,
  // and a numerically newer candidate is rejected before its fingerprint is used.
  expect(officialUpgrade(app, rc1, candidateVersion)).toBeUndefined()
  expect(() => officialUpgrade(app, rc1, '0.2.2')).toThrow('Only the official v0.2.0')
  expect(() => officialUpgrade(app, { ...official, layout: '0'.repeat(64) }, candidateVersion)).toThrow()
  expect(() => officialUpgrade(app, { ...official, payload: '0'.repeat(64) }, candidateVersion)).toThrow()
  expect(() => officialUpgrade(app, { ...official, files: new Map() }, candidateVersion)).toThrow(
    'not in the pinned receipt',
  )
  expect(() =>
    officialUpgrade({ ...app, payload: app.payload.filter((name) => name !== 'I-Harness.exe') }, official, candidateVersion),
  ).toThrow()
  expect(officialUpgrade({ ...app, source: { ...app.source, version: '0.2.0' } }, official, '0.2.0')).toBeUndefined()
})

it('keeps the legacy same-version migration table gated to 0.2.0 builds', () => {
  expect(sameVersionUpdate({ source: { version: candidateVersion }, payload: [] })).toBeUndefined()
  expect(sameVersionUpdate({ source: { version: '0.2.0' }, payload: [] })).toBeUndefined()
})

it('derives the rc.2 upgrade plan from the pinned official v0.2.0 receipt and adds worker.ps1', async () => {
  const { app } = await syntheticCandidate()
  const plans = await updatePlan(app, candidateVersion)
  expect(plans).toHaveLength(1)
  expect(plans[0].version).toBe('0.2.0')
  expect(plans[0].strictRetired).toBe(true)
  expect(plans[0].added).toContain(workerAsset)
  expect(plans[0].retired).toContain('resources/gateway/cli/package.json')
})

it('requires the staged Windows computer-use worker in the portable receipt and filesystem', async () => {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-release-app-'))
  try {
    const worker = await readFile(new URL('../../../packages/computer-use-windows/src/worker.ps1', import.meta.url))
    async function fixture(includeWorker) {
      await rm(root, { recursive: true, force: true })
      await mkdir(root, { recursive: true })
      const files = new Map([
        ['I-Harness.exe', Buffer.from('fixture exe')],
        ['resources/app/package.json', Buffer.from(JSON.stringify({ version: candidateVersion }))],
        ['resources/app/cli.mjs', Buffer.from("await import('./src/cli-engine.mjs')\n")],
        ...(includeWorker ? [[workerAsset, worker]] : []),
        ['resources/node/node.exe', Buffer.from('fixture node')],
      ])
      const entries = []
      for (const [name, data] of files) {
        await mkdir(path.dirname(path.join(root, name)), { recursive: true })
        await writeFile(path.join(root, name), data)
        entries.push({ path: name, bytes: data.length, sha256: sha(data) })
      }
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      const receipt = {
        format: 1,
        version: candidateVersion,
        source: { commit: 'b'.repeat(40), dirty: false, version: candidateVersion },
        node: { version: '24.22.3', platform: 'win32', arch: 'x64' },
        electron: '44.11.5',
        runtimeEntries: [],
        dependencies: [],
        rendererPackages: 0,
        workerPackages: 0,
        payloadSha256: sha(JSON.stringify(entries)),
        bytes: entries.reduce((total, entry) => total + entry.bytes, 0),
        runtimeBytes: 0,
        files: entries,
      }
      await writeFile(path.join(root, 'portable-receipt.json'), JSON.stringify(receipt, null, 2) + '\n')
    }
    await fixture(true)
    const inspected = await inspectApplication(root, candidateVersion)
    expect(inspected.files.get(workerAsset)).toMatchObject({
      bytes: worker.length,
      sha256: sha(worker),
    })
    await fixture(false)
    await expect(inspectApplication(root, candidateVersion)).rejects.toThrow(
      'Missing required file ' + workerAsset,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('generates strict hash checks for every retired official file and stages distinct additions', async () => {
  const { official, app, newChunk } = await syntheticCandidate()
  const update = officialUpgrade(app, official, candidateVersion)
  const lists = includeLists(app, update)
  const [plan] = update
  const count = (text, pattern) => (text.match(pattern) ?? []).length
  expect(count(lists.CHECK_RETIRED, /!insertmacro CheckBundle /g)).toBe(plan.retired.length)
  expect(count(lists.DELETE_RETIRED, /!insertmacro CheckBundle /g)).toBe(plan.retired.length)
  expect(count(lists.CHECK_RETIRED, /"verify"/g)).toBe(plan.retired.length)
  expect(count(lists.DELETE_RETIRED, /"remove"/g)).toBe(plan.retired.length)
  expect(lists.CHECK_RETIRED).not.toContain('"inspect"')
  const big = 'resources/gateway/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll'
  const expectedCheck =
    '!insertmacro CheckBundle "$INSTDIR\\' +
    big.split('/').join('\\') +
    '" "' +
    plan.hashes.get(big) +
    '" "verify"'
  expect(lists.CHECK_RETIRED).toContain(expectedCheck)
  expect(lists.DELETE_RETIRED).toContain(expectedCheck.replace('"verify"', '"remove"'))
  expect(lists.CHECK_RETIRED).toContain('${Else}\n!insertmacro Fail OwnerError 3\n${EndIf}')
  expect(lists.CHECK_PRIOR).toContain('$5 == "0.2.0"')
  expect(lists.CHECK_PRIOR).not.toContain(candidateVersion)
  expect(lists.CHECK_ADDITIONS).toContain('resources\\app\\src\\shared-NEWCAND01.mjs')
  expect(lists.CHECK_ADDITIONS).toContain('a'.repeat(64))
  expect(lists.CHECK_ADDITIONS).toContain('resources\\app\\src\\worker.ps1')
  expect(lists.CHECK_ADDITIONS).toContain('d'.repeat(64))
  expect(count(lists.CHECK_ADDITIONS, /!insertmacro CheckAddition /g)).toBe(2)
  expect(lists.INSTALL_FILES).toContain('InstallAddition "worker.ps1"')
  expect(lists.CHECK_SAME_LAYOUT).toBeUndefined()
  expect(lists.CHECK_RETIRED).not.toContain(newChunk)
  expect(lists.CHECK_RETIRED).not.toContain(workerAsset)
  expect(lists.DELETE_RETIRED_DIRECTORIES).toContain('RMDir "$INSTDIR\\resources\\gateway\\node_modules"')
  expect(lists.DELETE_RETIRED_DIRECTORIES).toContain('RMDir "$INSTDIR\\resources\\gateway"')
  expect(lists.DELETE_RETIRED_DIRECTORIES.indexOf('resources\\gateway\\node_modules')).toBeLessThan(
    lists.DELETE_RETIRED_DIRECTORIES.indexOf('RMDir "$INSTDIR\\resources\\gateway"'),
  )
  expect(lists.CHECK_RETIRED).toContain('resources\\gateway\\node_modules\\@aws-sdk\\client-bedrock-runtime\\LICENSE')
})

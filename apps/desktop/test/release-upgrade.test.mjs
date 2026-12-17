import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  baselineUpgrade,
  compareReleaseCores,
  compareReleaseVersions,
  includeLists,
  inspectApplication,
  installerHashLimitBytes,
  loadOfficialPortableReceipt,
  loadPortableBaselineReceipt,
  neoRc1Baseline,
  neoRc2Baseline,
  officialUpgrade,
  officialV020,
  parseReleaseVersion,
  sameVersionUpdate,
  updatePlan,
  upgradeBaselines,
} from '../scripts/build-installer.mjs'

const candidateVersion = '0.2.1-neo-rc.3'
const receiptName = 'portable-receipt.json'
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
const count = (text, pattern) => (text.match(pattern) ?? []).length

function expectedPlan(baseline, app) {
  const current = new Map(app.payload.map((name) => [name.toLowerCase(), name]))
  const old = new Map(baseline.payloadPaths.map((name) => [name.toLowerCase(), name]))
  const added = app.payload.filter((name) => !old.has(name.toLowerCase())).sort()
  const retired = baseline.payloadPaths.filter((name) => !current.has(name.toLowerCase())).sort()
  const changed = app.payload
    .filter(
      (name) =>
        name !== receiptName &&
        baseline.files.has(name.toLowerCase()) &&
        app.files.get(name)?.sha256 !== baseline.files.get(name.toLowerCase()).sha256,
    )
    .sort()
  const currentDirectories = new Set(app.directories)
  const removedDirectories = [...parentDirectories(baseline.payloadPaths)]
    .filter((directory) => !currentDirectories.has(directory))
    .sort(
      (a, b) =>
        b.split('/').length - a.split('/').length || (a < b ? -1 : a > b ? 1 : 0),
    )
  const hashes = new Map(
    retired.map((name) => [name, baseline.files.get(name.toLowerCase()).sha256]),
  )
  return { added, retired, changed, removedDirectories, hashes }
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
    layout: sha(JSON.stringify(payload)),
    payloadId: 'c'.repeat(64),
  }
  return { official, app, newChunk }
}

async function syntheticRc3Candidate() {
  const rc2 = await loadPortableBaselineReceipt(neoRc2Baseline)
  const droppedChunk = 'resources/app/src/shared-AYK2FNGK.mjs'
  const droppedDirectory = 'resources/app/licenses/worker-packages'
  const newChunk = 'resources/app/src/shared-NEWCAND01.mjs'
  const payload = rc2.payloadPaths.filter(
    (name) =>
      name !== droppedChunk && !name.startsWith(droppedDirectory + '/'),
  )
  payload.push(newChunk)
  payload.sort()
  const records = new Map()
  for (const name of payload) {
    if (name === receiptName) continue
    if (name === newChunk)
      records.set(name, { path: name, bytes: 128, sha256: 'a'.repeat(64) })
    else if (name === 'resources/app/package.json')
      records.set(name, { path: name, bytes: 260, sha256: 'd'.repeat(64) })
    else {
      const file = rc2.files.get(name.toLowerCase())
      if (!file) throw Error('Synthetic candidate is missing pinned file ' + name)
      records.set(name, { ...file })
    }
  }
  const app = {
    base: 'C:\\synthetic\\I-Harness',
    version: candidateVersion,
    source: { commit: 'b'.repeat(40), dirty: false, version: candidateVersion },
    payload,
    files: records,
    directories: parentDirectories(payload),
    layout: sha(JSON.stringify(payload)),
    payloadId: 'c'.repeat(64),
  }
  return { app, rc2, droppedChunk, droppedDirectory, newChunk }
}

async function sameLayoutCandidate() {
  const rc2 = await loadPortableBaselineReceipt(neoRc2Baseline)
  const payload = [...rc2.payloadPaths].sort()
  const records = new Map([...rc2.files.values()].map((file) => [file.path, { ...file }]))
  records.set('resources/app/package.json', {
    path: 'resources/app/package.json',
    bytes: 260,
    sha256: 'd'.repeat(64),
  })
  const app = {
    base: 'C:\\synthetic\\I-Harness',
    version: candidateVersion,
    source: { commit: 'b'.repeat(40), dirty: false, version: candidateVersion },
    payload,
    files: records,
    directories: parentDirectories(payload),
    layout: sha(JSON.stringify(payload)),
    payloadId: 'e'.repeat(64),
  }
  return { app, rc2 }
}

async function receiptFiles(directory, prefix = '') {
  const result = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix + entry.name
    if (entry.isDirectory()) result.push(...(await receiptFiles(path.join(directory, entry.name), relative + '/')))
    else if (entry.name.endsWith('.json')) result.push(relative)
  }
  return result
}

it('uses rc.3 as the current desktop package version and generic prerelease release input', async () => {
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

it('orders semantic versions including prereleases before stable releases', () => {
  expect(compareReleaseCores('0.2.1', '0.2.0')).toBe(1)
  expect(compareReleaseCores('0.2.0', '0.2.1')).toBe(-1)
  expect(compareReleaseCores('0.2.1', '0.2.1')).toBe(0)
  expect(compareReleaseVersions(candidateVersion, '0.2.1-neo-rc.2')).toBe(1)
  expect(compareReleaseVersions('0.2.1-neo-rc.2', '0.2.1-neo-rc.1')).toBe(1)
  expect(compareReleaseVersions('0.2.1-neo-rc.1', '0.2.1-neo-rc.2')).toBe(-1)
  expect(compareReleaseVersions('0.2.1-neo-rc.2', '0.2.1-neo-rc.3')).toBe(-1)
  expect(compareReleaseVersions('0.2.1-neo-rc.3', '0.2.1')).toBe(-1)
  expect(compareReleaseVersions('0.2.1', '0.2.1-neo-rc.9')).toBe(1)
  expect(compareReleaseVersions('0.2.0', '0.2.1-neo-rc.1')).toBe(-1)
  expect(compareReleaseVersions('0.2.1-neo-rc.3', '0.2.1-neo-rc.3')).toBe(0)
  expect(compareReleaseVersions('0.2.1-neo-rc.9', '0.2.1-neo-rc.10')).toBe(-1)
  expect(compareReleaseVersions('0.2.1-alpha.1', '0.2.1-alpha.beta')).toBe(-1)
  expect(compareReleaseVersions('0.2.1-alpha', '0.2.1-alpha.1')).toBe(-1)
  expect(compareReleaseVersions('0.2.1-beta.2', '0.2.1-beta.11')).toBe(-1)
  expect(compareReleaseVersions('1.0.0-rc.1', '1.0.0')).toBe(-1)
})

it('pins every supported previous release with a complete raw receipt and exact metadata', async () => {
  const expected = [
    {
      ...officialV020,
      totalFiles: 3088,
    },
    {
      ...neoRc1Baseline,
      version: '0.2.1-neo-rc.1',
      receiptSha256: 'f7c3775b6d08b39e04e64d0ce0cfb9f08010c5b5629cae3c62e6680c9dd48426',
      sourceCommit: '653ae8d85129ac0fcf8882bac759133617432ce8',
      layout: '6f9101c4bf11b8630e15790370fec7c3024aff13ac3c147828f075746cf4c984',
      payload: 'b4a8a5ab94c1264bb8581b291dd5a5d6e969225edbaef0f297f50563700eec9e',
      payloadFiles: 936,
      receiptFile: 'baselines/v0.2.1-neo-rc.1-receipt.json',
      totalFiles: 937,
    },
    {
      ...neoRc2Baseline,
      version: '0.2.1-neo-rc.2',
      receiptSha256: '32ab25454143932b625ad00553be10b5e04db56f4204aabc9ebb35c02800ea23',
      sourceCommit: 'ab26ddbbcb50ff2244646ecc468e9b4bf2de92f4',
      layout: '8ab3d3816d693212067fef3bd8d2034a5a4005456485ee73f284c921a5d36a5c',
      payload: '396c2678cd94108b4317cae5627a5e3e9b37fc1106241d063fbfe00515cce356',
      payloadFiles: 940,
      receiptFile: 'baselines/v0.2.1-neo-rc.2-receipt.json',
      totalFiles: 941,
    },
  ]
  expect(upgradeBaselines.map((spec) => spec.version)).toEqual([
    '0.2.0',
    '0.2.1-neo-rc.1',
    '0.2.1-neo-rc.2',
  ])
  expect(upgradeBaselines).toHaveLength(3)
  for (const [index, spec] of upgradeBaselines.entries()) {
    const { totalFiles, ...metadata } = expected[index]
    expect(spec).toEqual(metadata)
    expect(compareReleaseVersions(candidateVersion, spec.version)).toBe(1)
    const raw = await readFile(new URL('../installer/' + spec.receiptFile, import.meta.url))
    expect(sha(raw)).toBe(spec.receiptSha256)
    const loaded = await loadPortableBaselineReceipt(spec)
    expect(loaded.version).toBe(spec.version)
    expect(loaded.sourceCommit).toBe(spec.sourceCommit)
    expect(loaded.layout).toBe(spec.layout)
    expect(loaded.payload).toBe(spec.payload)
    expect(loaded.receiptSha256).toBe(spec.receiptSha256)
    expect(loaded.files.size).toBe(spec.payloadFiles)
    expect(loaded.payloadPaths).toHaveLength(totalFiles)
    expect(sha(JSON.stringify(loaded.payloadPaths))).toBe(spec.layout)
    expect(sha(JSON.stringify(loaded.receipt.files))).toBe(spec.payload)
  }
  const official = await loadOfficialPortableReceipt()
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

it('keeps the tracked receipt roster and next-release guidance in sync', async () => {
  const installer = new URL('../installer/', import.meta.url)
  const tracked = (await receiptFiles(fileURLToPath(installer))).sort()
  expect(tracked).toEqual(upgradeBaselines.map((spec) => spec.receiptFile).sort())
  // Every future official or prerelease publication must be appended here and
  // its clean receipt copied into baselines/ before packaging that release.
  const readme = await readFile(new URL('../installer/README.md', import.meta.url), 'utf8')
  expect(readme).toContain('upgradeBaselines')
  expect(readme).toContain('baselines/')
  expect(readme).toContain('Maintenance for the next release')
  expect(readme).toContain('v0.2.1-neo-rc.3')
  const build = await readFile(new URL('../../../docs/build.md', import.meta.url), 'utf8')
  expect(build).toContain('upgradeBaselines')
  expect(build).toContain('baselines/')
  expect(build).toContain(candidateVersion)
  const notes = await readFile(
    new URL('../../../docs/releases/v0.2.1-neo-rc.3.md', import.meta.url),
    'utf8',
  )
  expect(notes).toContain(candidateVersion)
  expect(notes).toContain('upgradeBaselines')
  // Every older published release note must have a pinned baseline. Bumping
  // the package version for the next release therefore fails this test until
  // that release's clean receipt is added to upgradeBaselines.
  const documented = (await readdir(new URL('../../../docs/releases/', import.meta.url)))
    .filter((name) => name.endsWith('.md'))
    .map((name) => name.replace(/^v/, '').replace(/\.md$/, ''))
  for (const version of documented) {
    if (version === candidateVersion) continue
    if (compareReleaseVersions(version, candidateVersion) < 0)
      expect(upgradeBaselines.map((spec) => spec.version), 'missing baseline for ' + version).toContain(version)
  }
})

it('rejects mutated pins and corrupt or semantically altered receipt files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-pinned-receipt-'))
  try {
    for (const spec of upgradeBaselines) {
      for (const [field, value] of [
        ['receiptSha256', '0'.repeat(64)],
        ['version', '9.9.9'],
        ['sourceCommit', '0'.repeat(40)],
        ['layout', '0'.repeat(64)],
        ['payload', '0'.repeat(64)],
        ['payloadFiles', spec.payloadFiles - 1],
      ])
        await expect(
          loadPortableBaselineReceipt({ ...spec, [field]: value }),
          spec.version + ' ' + field,
        ).rejects.toThrow()
    }
    const raw = await readFile(new URL('../installer/' + neoRc2Baseline.receiptFile, import.meta.url))
    const file = path.join(root, 'receipt.json')
    const spec = { ...neoRc2Baseline, receiptFile: 'receipt.json' }
    await writeFile(file, Buffer.concat([raw, Buffer.from('\n')]))
    await expect(loadPortableBaselineReceipt(spec, root)).rejects.toThrow(
      'Pinned 0.2.1-neo-rc.2 receipt changed',
    )
    const receipt = JSON.parse(raw.toString('utf8'))
    receipt.source.dirty = true
    const dirty = Buffer.from(JSON.stringify(receipt))
    await writeFile(file, dirty)
    await expect(
      loadPortableBaselineReceipt({ ...spec, receiptSha256: sha(dirty) }, root),
    ).rejects.toThrow()
    receipt.source.dirty = false
    receipt.files[0].sha256 = '0'.repeat(64)
    const altered = Buffer.from(JSON.stringify(receipt))
    await writeFile(file, altered)
    await expect(
      loadPortableBaselineReceipt({ ...spec, receiptSha256: sha(altered) }, root),
    ).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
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
  expect(update.changed).toEqual([])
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
  const rc1 = await loadPortableBaselineReceipt(neoRc1Baseline)
  expect(() => officialUpgrade(app, rc1, candidateVersion)).toThrow('Only the official v0.2.0')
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

it('builds rc.3 update plans from all three pinned baselines', async () => {
  const { app } = await syntheticRc3Candidate()
  const plans = await updatePlan(app, candidateVersion)
  expect(plans.map((plan) => plan.version)).toEqual([
    '0.2.0',
    '0.2.1-neo-rc.1',
    '0.2.1-neo-rc.2',
  ])
  for (const plan of plans) expect(plan.strictRetired).toBe(true)
})

it('derives added, retired, changed, removed-directory and hash plans for official, rc.1 and rc.2 to rc.3', async () => {
  const baselines = []
  for (const spec of upgradeBaselines) baselines.push(await loadPortableBaselineReceipt(spec))
  const { app, droppedChunk, droppedDirectory, newChunk } = await syntheticRc3Candidate()
  const plans = await updatePlan(app, candidateVersion)
  for (const baseline of baselines) {
    const update = plans.find((plan) => plan.version === baseline.version)
    expect(update, baseline.version).toBeDefined()
    const expected = expectedPlan(baseline, app)
    expect(update.added, baseline.version + ' added').toEqual(expected.added)
    expect(update.retired, baseline.version + ' retired').toEqual(expected.retired)
    expect(update.changed, baseline.version + ' changed').toEqual(expected.changed)
    expect(update.removedDirectories, baseline.version + ' removedDirs').toEqual(
      expected.removedDirectories,
    )
    expect(update.hashes.size, baseline.version + ' hashes').toBe(expected.hashes.size)
    for (const [name, hash] of expected.hashes)
      expect(update.hashes.get(name), baseline.version + ' hash ' + name).toBe(hash)
    expect(update.changed).toContain('resources/app/package.json')
    expect(update.changed).not.toContain(receiptName)
  }
  const byVersion = (version) => plans.find((plan) => plan.version === version)
  const officialPlan = byVersion('0.2.0')
  const rc1Plan = byVersion(neoRc1Baseline.version)
  const rc2Plan = byVersion(neoRc2Baseline.version)
  expect(officialPlan.retired).toContain(
    'resources/gateway/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
  )
  expect(officialPlan.hashes.get('resources/gateway/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll'))
    .toBe('06dab07cc386748513337a31672b1d5269fbc770a14ff403080575665bf0813f')
  expect(officialPlan.added).toContain(workerAsset)
  expect(officialPlan.added).toContain(newChunk)
  expect(officialPlan.removedDirectories).toContain('resources/gateway')
  const droppedLicense = [...baselines[1].files.values()]
    .map((file) => file.path)
    .find((name) => name.startsWith(droppedDirectory + '/'))
  const droppedNestedDirectory = rc2Plan?.removedDirectories?.[0]
  expect(droppedLicense).toBeTruthy()
  expect(rc1Plan.retired).toContain('resources/app/src/shared-BW5FTOO6.mjs')
  expect(rc1Plan.retired).toContain(droppedLicense)
  expect(rc1Plan.retired).not.toContain(workerAsset)
  expect(rc1Plan.added).toContain(workerAsset)
  expect(rc1Plan.added).toContain(newChunk)
  expect(rc1Plan.removedDirectories).toContain(droppedDirectory)
  expect(rc1Plan.hashes.get('resources/app/src/shared-BW5FTOO6.mjs')).toBe(
    baselines[1].files.get('resources/app/src/shared-bw5ftoo6.mjs').sha256,
  )
  expect(rc2Plan.retired).toContain(droppedChunk)
  expect(rc2Plan.added).toEqual([newChunk])
  expect(rc2Plan.changed).toEqual(['resources/app/package.json'])
  expect(rc2Plan.retired).not.toContain(workerAsset)
  expect(rc2Plan.hashes.get(droppedChunk)).toBe(
    baselines[2].files.get(droppedChunk.toLowerCase()).sha256,
  )
  expect(rc2Plan.hashes.size).toBeGreaterThan(1)
  expect(rc2Plan.removedDirectories).toContain(droppedDirectory)
  const nestedDropped = rc2Plan.removedDirectories.find(
    (directory) =>
      directory.startsWith(droppedDirectory + '/') &&
      directory.split('/').length > droppedDirectory.split('/').length,
  )
  expect(nestedDropped).toBeTruthy()
  expect(rc2Plan.removedDirectories.indexOf(nestedDropped)).toBeLessThan(
    rc2Plan.removedDirectories.indexOf(droppedDirectory),
  )
  expect(droppedNestedDirectory).toBeTruthy()
})

it('refuses older or equal candidates for every pinned baseline', async () => {
  const { app } = await syntheticRc3Candidate()
  const official = await loadOfficialPortableReceipt()
  const rc1 = await loadPortableBaselineReceipt(neoRc1Baseline)
  const rc2 = await loadPortableBaselineReceipt(neoRc2Baseline)
  for (const baseline of [official, rc1, rc2]) {
    expect(baselineUpgrade(app, baseline, baseline.version, baseline)).toBeUndefined()
    expect(baselineUpgrade(app, baseline, '0.2.0', baseline)).toBeUndefined()
    expect(baselineUpgrade(app, baseline, '0.1.9', baseline)).toBeUndefined()
  }
  // An rc.1 candidate is older than the rc.2 baseline; rc.2 is older than rc.3.
  expect(baselineUpgrade(app, rc2, '0.2.1-neo-rc.1', rc2)).toBeUndefined()
  expect(baselineUpgrade(app, rc2, '0.2.1-neo-rc.3', rc2)).toBeDefined()
  expect(baselineUpgrade(app, rc1, '0.2.1-neo-rc.1', rc1)).toBeUndefined()
  const rc3 = { ...rc2, version: candidateVersion }
  expect(baselineUpgrade(app, rc3, candidateVersion, rc3)).toBeUndefined()
  expect(baselineUpgrade(app, rc1, '0.2.0', rc1)).toBeUndefined()
  expect(() => baselineUpgrade(app, rc2, candidateVersion, rc1)).toThrow()
  expect(() => baselineUpgrade(app, rc1, candidateVersion, rc2)).toThrow()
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

it('emits layout and payload gated checks for every baseline, including an empty rc.2 retirement branch', async () => {
  const baselines = []
  for (const spec of upgradeBaselines) baselines.push(await loadPortableBaselineReceipt(spec))
  const { official, app, newChunk } = await syntheticCandidate()
  const { app: rc2Based } = await syntheticRc3Candidate()
  const plans = await updatePlan(rc2Based, candidateVersion)
  const lists = includeLists(rc2Based, plans)
  for (const baseline of baselines) {
    expect(lists.CHECK_PRIOR).toContain('$5 == "' + baseline.version + '"')
    for (const text of [lists.CHECK_RETIRED, lists.DELETE_RETIRED]) {
      const marker =
        '$FromLayout == "' + baseline.layout + '"\n${AndIf} $FromPayload == "' + baseline.payload + '"'
      expect(text).toContain(marker)
    }
    const directoryMarker =
      (baseline.version === '0.2.0' ? '${If}' : '${ElseIf}') +
      ' $FromLayout == "' +
      baseline.layout +
      '"\n${AndIf} $FromPayload == "' +
      baseline.payload + '"'
    expect(lists.DELETE_RETIRED_DIRECTORIES).toContain(directoryMarker)
  }
  // A changed path common to the candidate is overwritten, never staged as an
  // addition; the new chunk is staged only for the pinned origins that lack it.
  const freshAddition = 'shared-NEWCAND01.mjs'
  expect(includeLists(app, officialUpgrade(app, official, candidateVersion)).CHECK_ADDITIONS)
    .toContain(freshAddition)
  for (const baseline of baselines)
    expect(lists.CHECK_ADDITIONS).toContain(
      '${If} $FromLayout == "' +
        baseline.layout +
        '"\n${AndIf} $FromPayload == "' +
        baseline.payload +
        '"\n!insertmacro CheckAddition "resources\\app\\src\\' +
        freshAddition +
        '"',
    )
  expect(lists.INSTALL_FILES).not.toContain('CheckAddition "resources\\app\\package.json"')
  const installLines = lists.INSTALL_FILES.split('\n')
  const appPackage = installLines.indexOf(
    'File "/oname=package.json" "C:\\synthetic\\I-Harness\\resources\\app\\package.json"',
  )
  expect(appPackage).toBeGreaterThan(1)
  expect(installLines[appPackage - 1]).toBe('!insertmacro CheckError')
  expect(installLines[appPackage - 2]).toBe('SetOutPath "$INSTDIR\\resources\\app"')
  expect(
    lists.CHECK_ADDITIONS.split('\n').filter(
      (line) => line.startsWith('!insertmacro CheckAddition ') && line.includes('shared-NEWCAND01.mjs'),
    ),
  ).toHaveLength(3)
})

it('allows a same-layout rc.2 to rc.3 upgrade with CHECK_SAME_LAYOUT and changed-only payload', async () => {
  const { app, rc2 } = await sameLayoutCandidate()
  expect(app.layout).toBe(rc2.layout)
  const plans = await updatePlan(app, candidateVersion)
  const rc2Plan = plans.find((plan) => plan.version === rc2.version)
  expect(rc2Plan).toBeDefined()
  expect(rc2Plan.layout).toBe(rc2.layout)
  expect(rc2Plan.payload).toBe(rc2.payload)
  expect(rc2Plan.added).toEqual([])
  expect(rc2Plan.retired).toEqual([])
  expect(rc2Plan.changed).toEqual(['resources/app/package.json'])
  expect(rc2Plan.hashes.size).toBe(0)
  expect(rc2Plan.removedDirectories).toEqual([])
  const official = await loadOfficialPortableReceipt()
  const rc1 = await loadPortableBaselineReceipt(neoRc1Baseline)
  const lists = includeLists(app, plans)
  expect(lists.CHECK_PRIOR).toContain('$5 == "0.2.0"')
  expect(lists.CHECK_PRIOR).toContain('$5 == "0.2.1-neo-rc.1"')
  expect(lists.CHECK_PRIOR).toContain('$5 == "0.2.1-neo-rc.2"')
  expect(lists.CHECK_SAME_LAYOUT).toBeDefined()
  expect(lists.CHECK_SAME_LAYOUT).toContain('$4 == "' + rc2.payload + '"')
  expect(lists.CHECK_SAME_LAYOUT).toContain('$5 == "0.2.1-neo-rc.2"')
  expect(lists.CHECK_SAME_LAYOUT).not.toContain(official.payload)
  expect(lists.CHECK_SAME_LAYOUT).not.toContain(rc1.payload)
  const rc2RetireMarker =
    '$FromLayout == "' + rc2.layout + '"\n${AndIf} $FromPayload == "' + rc2.payload + '"'
  const afterRc2Branch = lists.CHECK_RETIRED.split(rc2RetireMarker)[1] ?? ''
  const rc2RetireBranch = afterRc2Branch.slice(0, afterRc2Branch.indexOf('${Else}'))
  expect(rc2RetireBranch).not.toContain('CheckBundle')
  expect(lists.DELETE_RETIRED_DIRECTORIES).toContain('${ElseIf} ' + rc2RetireMarker)
  // rc.2 already owns every candidate path, so none of its additions are staged.
  expect(lists.CHECK_ADDITIONS).not.toContain('$FromPayload == "' + rc2.payload + '"')
  expect(lists.CHECK_ADDITIONS).not.toContain('CheckAddition "resources\\app\\package.json"')
  const sameLayoutInstall = lists.INSTALL_FILES.split('\n')
  const appPackage = sameLayoutInstall.indexOf(
    'File "/oname=package.json" "C:\\synthetic\\I-Harness\\resources\\app\\package.json"',
  )
  expect(appPackage).toBeGreaterThan(1)
  expect(sameLayoutInstall[appPackage - 1]).toBe('!insertmacro CheckError')
  expect(sameLayoutInstall[appPackage - 2]).toBe('SetOutPath "$INSTDIR\\resources\\app"')
})

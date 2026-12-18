import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as installer from '../scripts/build-installer.mjs'

const { includeLists, inspectApplication, parseReleaseVersion } = installer
const candidateVersion = '0.2.1-neo-rc.3'
const workerAsset = 'resources/app/src/worker.ps1'
const sha = (value) => createHash('sha256').update(value).digest('hex')
const count = (text, pattern) => (text.match(pattern) ?? []).length
const parentDirectories = (names) => {
  const directories = new Set()
  for (const name of names) {
    const parts = name.split('/')
    for (let i = 1; i < parts.length; i += 1) directories.add(parts.slice(0, i).join('/'))
  }
  return [...directories].sort()
}

function syntheticCandidate() {
  const payload = [
    'I-Harness.exe',
    'resources/app/package.json',
    'resources/app/cli.mjs',
    workerAsset,
    'resources/node/node.exe',
    'portable-receipt.json',
  ].sort()
  const files = new Map(
    payload
      .filter((name) => name !== 'portable-receipt.json')
      .map((name) => [name, { path: name, bytes: 16, sha256: 'a'.repeat(64) }]),
  )
  return {
    base: 'C:\\synthetic\\I-Harness',
    version: candidateVersion,
    payload,
    files,
    directories: parentDirectories(payload),
    layout: sha(JSON.stringify(payload)),
    payloadId: 'b'.repeat(64),
    source: { commit: 'c'.repeat(40), dirty: false, version: candidateVersion },
  }
}

it('keeps the rc.3 desktop version and generic prerelease parsing', async () => {
  const desktop = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  expect(desktop.version).toBe(candidateVersion)
  expect(parseReleaseVersion(desktop.version)).toEqual({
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

it('has no receipt-gated upgrade table or pinned baseline exports', async () => {
  for (const removed of [
    'upgradeBaselines',
    'officialV020',
    'officialV020Rebuild04cb',
    'neoRc1Baseline',
    'neoRc2Baseline',
    'neoRc3Baseline',
    'loadPortableBaselineReceipt',
    'loadOfficialPortableReceipt',
    'baselineUpgrade',
    'officialUpgrade',
    'updatePlan',
    'sameVersionUpdate',
    'compareReleaseCores',
    'compareReleaseVersions',
    'installerHashLimitBytes',
  ])
    expect(installer[removed], removed).toBeUndefined()
  // Only the installer template and its documentation live here now; no
  // allowlist receipts or baselines/ directory remain product inputs.
  const entries = await readdir(new URL('../installer/', import.meta.url))
  expect(entries.sort()).toEqual(['README.md', 'desktop.nsi'])
})

it('uses an unrestricted overlay installer template with no old-file cleanup or version gates', async () => {
  const nsi = await readFile(new URL('../installer/desktop.nsi', import.meta.url), 'utf8')
  for (const forbidden of [
    'CHECK_PRIOR',
    'CHECK_RETIRED',
    'CHECK_SAME_LAYOUT',
    'CHECK_ADDITIONS',
    'DELETE_RETIRED',
    'FromLayout',
    'FromPayload',
    'VersionCompare',
    'main_version_core_loop',
    'CheckBundle',
    'CheckAddition',
    'InstallAddition',
  ])
    expect(nsi, forbidden).not.toContain(forbidden)
  expect(nsi).toContain('!include "${CHECK_INSTALL}"')
  expect(nsi).toContain('!include "${INSTALL_FILES}"')
  expect(nsi).not.toContain('!include "${DELETE_RETIRED}"')
  // Ownership validates only owner/location/state; Version/Layout/Payload are
  // written to the new marker but never reject a normal installed state.
  const ownership = nsi
    .slice(nsi.indexOf('Function ${prefix}CheckOwnership'), nsi.indexOf('!insertmacro Common ""'))
  expect(ownership).toContain('"Install" "Owner"')
  expect(ownership).toContain('"Install" "Location"')
  expect(ownership).toContain('"Install" "State"')
  expect(ownership).not.toContain('"Install" "Version"')
  expect(ownership).not.toContain('"Install" "Layout"')
  expect(ownership).not.toContain('"Install" "Payload"')
  expect(ownership).toContain('$3 == "Preserved"')
  expect(ownership).toContain('StrCpy $Prior 0')
  expect(ownership).toContain('$3 == "Updating"')
  // An interrupted overlay marker is resumed for install and refused by uninstall.
  expect(ownership).toContain('!if "${prefix}" == ""')
  expect(ownership).toContain('Never treat an interrupted installation as complete for uninstall.')
  // Overlay writes State=Updating while in progress and clears it only after
  // the complete payload, shortcut and registration have been written.
  expect(count(nsi, /WriteINIStr "\$NextMarker" "Install" "State" "Updating"/g)).toBe(1)
  expect(nsi.indexOf('!include "${INSTALL_FILES}"')).toBeLessThan(
    nsi.indexOf('StrCpy $Updating 0\n    Call WriteMarker'),
  )
  expect(nsi).toContain('RMDir "$INSTDIR"')
  expect(nsi).not.toContain('RMDir /r')
})

it('emits only current-payload overlay lists without any old-version allowlist or cleanup', () => {
  const app = syntheticCandidate()
  const lists = includeLists(app)
  expect(Object.keys(lists).sort()).toEqual([
    'CHECK_INSTALL',
    'CHECK_UNINSTALL',
    'DELETE_DIRECTORIES',
    'DELETE_FILES',
    'INSTALL_FILES',
  ])
  expect(includeLists.length).toBe(1)
  const all = Object.values(lists).join('\n')
  for (const forbidden of [
    'CHECK_RETIRED',
    'CHECK_PRIOR',
    'CHECK_SAME_LAYOUT',
    'CHECK_ADDITIONS',
    'DELETE_RETIRED',
    'CheckBundle',
    'CheckAddition',
    'InstallAddition',
    'shared-OLD',
    'resources\\gateway',
    'verify',
    'FromLayout',
    'FromPayload',
  ])
    expect(all, forbidden).not.toContain(forbidden)
  expect(count(all, /\$FromLayout|\$FromPayload/g)).toBe(0)
  // Every current payload path is overwritten with a plain File operation and
  // checked for type/lock before any write, including when replacing old files.
  expect(count(lists.INSTALL_FILES, /^File "\/oname=/gm)).toBe(app.payload.length)
  expect(count(lists.INSTALL_FILES, /!insertmacro CheckError/g)).toBe(
    app.payload.length + new Set(app.payload.map((name) => path.posix.dirname(name))).size,
  )
  expect(lists.INSTALL_FILES).toContain('File "/oname=cli.mjs" "C:\\synthetic\\I-Harness\\resources\\app\\cli.mjs"')
  expect(count(lists.DELETE_FILES, /^Delete "\$INSTDIR\\/gm)).toBe(app.payload.length)
  expect(lists.DELETE_FILES).not.toContain('resources\\gateway')
  expect(count(lists.DELETE_DIRECTORIES, /^RMDir /gm)).toBe(app.directories.length)
  expect(lists.DELETE_DIRECTORIES).not.toContain('RMDir /r')
  for (const file of app.payload) {
    const runtime = file.split('/').join('\\')
    expect(lists.CHECK_INSTALL).toContain('$INSTDIR\\' + runtime + '"')
    expect(lists.CHECK_UNINSTALL).toContain('$INSTDIR\\' + runtime + '"')
    expect(lists.DELETE_FILES).toContain('Delete "$INSTDIR\\' + runtime + '"')
  }
})

it('requires the staged Windows computer-use worker in the portable receipt and filesystem', async () => {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-release-app-'))
  try {
    const worker = await readFile(new URL('../../../packages/computer-use-windows/src/worker.ps1', import.meta.url))
    async function fixture(includeWorker, extra = {}) {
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
        ...extra,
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
    await fixture(true)
    await writeFile(path.join(root, 'untracked-old-file.txt'), 'leftover\n')
    await expect(inspectApplication(root, candidateVersion)).rejects.toThrow(
      'Untracked file in the application',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps current rc.3 docs on the unrestricted overlay policy and removes baseline references', async () => {
  const files = [
    ['../installer/README.md', 'installer README'],
    ['../../../docs/build.md', 'build docs'],
    ['../../../docs/portable.md', 'portable docs'],
  ]
  for (const [relative, label] of files) {
    const text = await readFile(new URL(relative, import.meta.url), 'utf8')
    expect(text, label).toContain(candidateVersion)
    expect(text, label).not.toContain('upgradeBaselines')
    expect(text, label).not.toContain('baselines/')
  }
  const readme = await readFile(new URL('../installer/README.md', import.meta.url), 'utf8')
  expect(readme).toContain('overlay')
  expect(readme).toContain('obsolete')
  const notes = await readFile(new URL('../../../docs/releases/v0.2.1-neo-rc.3.md', import.meta.url), 'utf8')
  expect(notes).toContain(candidateVersion)
  expect(notes).toContain('unrestricted')
  expect(notes).toContain('obsolete')
  expect(notes).toContain('upgradeBaselines') // records that the pinned mechanism was removed
  expect(notes).not.toContain('baselines/')
  expect(notes).toContain('{{SETUP_SHA256}}')
  expect(notes).toContain('{{PORTABLE_ZIP_SHA256}}')
})

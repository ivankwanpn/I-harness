import { expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as installer from '../scripts/build-installer.mjs'

const { includeLists, inspectApplication, parseReleaseVersion } = installer
const releaseVersion = '0.2.2'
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
    version: releaseVersion,
    payload,
    files,
    directories: parentDirectories(payload),
    layout: sha(JSON.stringify(payload)),
    payloadId: 'b'.repeat(64),
    source: { commit: 'c'.repeat(40), dirty: false, version: releaseVersion },
  }
}

it('uses the stable desktop version and preserves stable and prerelease parsing', async () => {
  const desktop = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  expect(desktop.version).toBe(releaseVersion)
  const notices = await readFile(new URL('../../../THIRD_PARTY_NOTICES', import.meta.url), 'utf8')
  expect(notices).toContain('I-Harness v' + releaseVersion + ' | Windows x64')
  expect(notices).toContain('`pdfjs-dist` ' + desktop.dependencies['pdfjs-dist'])
  expect(parseReleaseVersion('0.2.2-neo-rc.16')).toEqual({
    version: '0.2.2-neo-rc.16',
    core: '0.2.2',
    quad: '0.2.2.0',
  })
  for (const suffix of ['', '.local.1', '.local.2', '.local.3']) {
    const version = '0.2.2-neo-rc.2' + suffix
    expect(parseReleaseVersion(version)).toEqual({
      version,
      core: '0.2.2',
      quad: '0.2.2.0',
    })
  }
  expect(parseReleaseVersion(desktop.version)).toEqual({
    version: releaseVersion,
    core: '0.2.2',
    quad: '0.2.2.0',
  })
  expect(parseReleaseVersion('0.2.1')).toEqual({
    version: '0.2.1',
    core: '0.2.1',
    quad: '0.2.1.0',
  })
  expect(parseReleaseVersion('0.2.1-neo-rc.5')).toEqual({
    version: '0.2.1-neo-rc.5',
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
  // Only the installer template, its documentation and the installer-only
  // process helper live here now; no allowlist receipts remain product inputs.
  const entries = await readdir(new URL('../installer/', import.meta.url))
  expect(entries.sort()).toEqual(['README.md', 'close-running.ps1', 'desktop.nsi'])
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

it('embeds the installer-only process helper, closes owned processes before payload checks, and relaunches only after success', async () => {
  const nsi = await readFile(new URL('../installer/desktop.nsi', import.meta.url), 'utf8')
  const helper = await readFile(new URL('../installer/close-running.ps1', import.meta.url), 'utf8')
  const builder = await readFile(new URL('../scripts/build-installer.mjs', import.meta.url), 'utf8')
  expect(builder).toContain("path.join(desktop, 'installer/close-running.ps1')")
  expect(builder).toContain('PROCESS_HELPER: processHelper')
  expect(nsi).toContain('Var WasRunning')
  const main = nsi.slice(nsi.indexOf('Section "I-Harness" Main'), nsi.indexOf('Section "Uninstall"'))
  const init = main.indexOf('StrCpy $WasRunning 0')
  const ownership = main.indexOf('Call CheckOwnership')
  const embed = main.indexOf('File "/oname=close-running.ps1" "${PROCESS_HELPER}"')
  const runHelper = main.indexOf('nsExec::ExecToStack')
  const shortcut = main.indexOf('Call CheckShortcut')
  const uninstallerCheck = main.indexOf('Push "$INSTDIR\\Uninstall.exe"')
  const payloadCheck = main.indexOf('!include "${CHECK_INSTALL}"')
  expect(init).toBeGreaterThan(-1)
  expect(ownership).toBeGreaterThan(-1)
  expect(embed).toBeGreaterThan(ownership)
  expect(runHelper).toBeGreaterThan(embed)
  expect(shortcut).toBeGreaterThan(runHelper)
  expect(uninstallerCheck).toBeGreaterThan(runHelper)
  expect(payloadCheck).toBeGreaterThan(runHelper)
  expect(main.slice(ownership, embed)).toContain('${If} $Prior == 1')
  expect(main.slice(0, runHelper)).toContain('InitPluginsDir')
  expect(main.slice(0, runHelper)).toContain('SetOutPath "$PLUGINSDIR"')
  expect(main).toContain(
    'nsExec::ExecToStack \'"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\\close-running.ps1" -InstallDir "$INSTDIR" -Action Close\'',
  )
  const helperBranch = main.slice(runHelper, shortcut)
  expect(helperBranch).toContain('Pop $0')
  expect(helperBranch).toContain('Pop $1')
  expect(helperBranch).toContain('${If} $0 == 0')
  expect(helperBranch).toContain('StrCpy $WasRunning 0')
  expect(count(helperBranch, /\$\{ElseIf\} \$0 == [12]/g)).toBe(2)
  expect(count(helperBranch, /StrCpy \$WasRunning 1/g)).toBe(2)
  expect(helperBranch).toContain('!insertmacro Fail BusyError 4')
  // The helper is installer-only and never enters the app receipt lists.
  const candidate = syntheticCandidate()
  expect(candidate.payload).not.toContain('close-running.ps1')
  expect(candidate.payload).not.toContain('resources/close-running.ps1')
  // Relaunch only after all payload, registry and marker completion work.
  const relaunch = main.indexOf('Exec \'"$INSTDIR\\I-Harness.exe"\'')
  expect(relaunch).toBeGreaterThan(main.indexOf('!include "${INSTALL_FILES}"'))
  expect(relaunch).toBeGreaterThan(main.indexOf('WriteRegStr HKCU "${KEY}" "DisplayVersion"'))
  expect(relaunch).toBeGreaterThan(main.indexOf('StrCpy $Updating 0\n    Call WriteMarker'))
  expect(relaunch).toBeLessThan(main.indexOf('SetErrorLevel 0'))
  const relaunchGuard = main.lastIndexOf('${If} $WasRunning == 1', relaunch)
  expect(relaunchGuard).toBeGreaterThan(main.indexOf('StrCpy $Updating 0\n    Call WriteMarker'))
  expect(main.slice(relaunchGuard, relaunch)).not.toContain('${EndIf}')
  expect(count(main, /^\s*Exec /gm)).toBe(1)
  expect(nsi).toContain('CreateMutexW')
  // Helper contract: strict path boundary, graceful then verified force close,
  // sanitized output and explicit exit codes.
  expect(helper).toContain("[string]$Action = 'Close'")
  expect(helper).toContain('[double]$GracefulTimeoutSeconds = 12')
  expect(helper).toContain('Get-NormalizedInstallDirectory')
  expect(helper).toContain("$prefix = $Directory + '\\'")
  expect(helper).toContain('StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)')
  expect(helper).toContain('CloseMainWindow()')
  expect(helper).toContain('resources\\app\\src\\desktop-background.cjs')
  expect(helper).toContain("-ArgumentList '--prepare-update' -WindowStyle Hidden")
  expect(helper).toMatch(/elseif \(\$trayAware\) \{\s*\$message = 'busy'\s*\$exitCode = 4\s*\} else \{/)
  expect(helper).toContain('Test-OwnedLiveProcess')
  expect(helper).toContain('Stop-Process -Id $entry.ProcessId -Force -ErrorAction Stop')
  expect(helper).toContain("$Action -eq 'Status'")
  expect(helper).toContain('Write-Output $message')
  expect(helper).not.toContain('Stop-Process -Name')
})

it('closes only owned helper processes with a timeout, keeps unrelated copies alive, and exits 0 when none remain', async () => {
  const root = mkdtempSync(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-close-running-'))
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const ping = path.join(systemRoot, 'System32', 'ping.exe')
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const helper = fileURLToPath(new URL('../installer/close-running.ps1', import.meta.url))
  const install = path.join(root, 'install', 'I-Harness')
  const unrelated = path.join(root, 'other-install', 'I-Harness.exe')
  const children = []
  const runHelper = (action, extra = []) =>
    spawnSync(
      powershell,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        helper,
        '-InstallDir',
        install,
        '-Action',
        action,
        ...extra,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 30_000 },
    )
  const alive = (child) => child.exitCode === null && child.signalCode === null
  const waitForExit = (child, milliseconds = 6000) =>
    new Promise((resolve) => {
      if (!alive(child)) return resolve(true)
      const timer = setTimeout(() => resolve(!alive(child)), milliseconds)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
  try {
    mkdirSync(path.join(install, 'resources', 'node'), { recursive: true })
    mkdirSync(path.dirname(unrelated), { recursive: true })
    copyFileSync(ping, path.join(install, 'I-Harness.exe'))
    copyFileSync(ping, path.join(install, 'resources', 'node', 'node.exe'))
    copyFileSync(ping, unrelated)
    for (const executable of [
      path.join(install, 'I-Harness.exe'),
      path.join(install, 'resources', 'node', 'node.exe'),
      unrelated,
    ]) {
      const child = spawn(executable, ['-n', '30', '127.0.0.1'], {
        cwd: path.dirname(executable),
        stdio: 'ignore',
        windowsHide: true,
      })
      expect(typeof child.pid, executable).toBe('number')
      children.push(child)
    }
    const [mainChild, nodeChild, unrelatedChild] = children
    let running = runHelper('Status')
    for (let attempt = 0; attempt < 30 && running.status !== 1; attempt += 1) {
      await sleep(100)
      running = runHelper('Status')
    }
    expect(running.status).toBe(1)
    expect(running.stdout.trim()).toBe('running')
    expect(alive(mainChild)).toBe(true)
    expect(alive(nodeChild)).toBe(true)
    expect(alive(unrelatedChild)).toBe(true)

    const closed = runHelper('Close', ['-GracefulTimeoutSeconds', '0'])
    expect(closed.status, closed.stderr).toBe(2)
    expect(closed.stdout.trim()).toBe('terminated')
    expect(closed.stderr).toBe('')
    expect(await waitForExit(mainChild)).toBe(true)
    expect(await waitForExit(nodeChild)).toBe(true)
    expect(alive(mainChild)).toBe(false)
    expect(alive(nodeChild)).toBe(false)
    // A harmless copy outside the install directory is never selected.
    expect(alive(unrelatedChild)).toBe(true)
    expect(() => process.kill(unrelatedChild.pid, 0)).not.toThrow()

    const none = runHelper('Close')
    expect(none.status).toBe(0)
    expect(none.stdout.trim()).toBe('none')
    const status = runHelper('Status')
    expect(status.status).toBe(0)
    expect(status.stdout.trim()).toBe('none')
    // Invalid input/action is a sanitized failure, never a false success.
    const invalid = runHelper('Mystery')
    expect(invalid.status).toBe(4)
    expect(invalid.stdout.trim()).toBe('error')
  } finally {
    for (const child of children) {
      if (!alive(child)) continue
      try {
        child.kill()
      } catch {
      }
    }
    await sleep(300)
    for (const child of children) {
      if (!alive(child)) continue
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
    }
    await sleep(200)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 30_000)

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
        ['resources/app/package.json', Buffer.from(JSON.stringify({ version: releaseVersion }))],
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
        version: releaseVersion,
        source: { commit: 'b'.repeat(40), dirty: false, version: releaseVersion },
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
    const inspected = await inspectApplication(root, releaseVersion)
    expect(inspected.files.get(workerAsset)).toMatchObject({
      bytes: worker.length,
      sha256: sha(worker),
    })
    await fixture(false)
    await expect(inspectApplication(root, releaseVersion)).rejects.toThrow(
      'Missing required file ' + workerAsset,
    )
    await fixture(true)
    await writeFile(path.join(root, 'untracked-old-file.txt'), 'leftover\n')
    await expect(inspectApplication(root, releaseVersion)).rejects.toThrow(
      'Untracked file in the application',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps stable release docs on the unrestricted overlay policy and removes baseline references', async () => {
  const files = [
    ['../installer/README.md', 'installer README'],
    ['../../../docs/build.md', 'build docs'],
    ['../../../docs/portable.md', 'portable docs'],
  ]
  for (const [relative, label] of files) {
    const text = await readFile(new URL(relative, import.meta.url), 'utf8')
    expect(text, label).toContain(releaseVersion)
    expect(text, label).not.toContain('upgradeBaselines')
    expect(text, label).not.toContain('baselines/')
  }
  const readme = await readFile(new URL('../installer/README.md', import.meta.url), 'utf8')
  expect(readme).toContain('overlay')
  expect(readme).toContain('obsolete')
  // The archive hashes depend on the build's commit. The tagged source
  // links to its checksum file so the tag and the packaged tree can match.
  const notesPath = 'releases/v' + releaseVersion + '.md'
  const build = await readFile(new URL('../../../docs/build.md', import.meta.url), 'utf8')
  const portable = await readFile(new URL('../../../docs/portable.md', import.meta.url), 'utf8')
  expect(build).toContain('docs/' + notesPath)
  expect(portable).toContain(notesPath)
  expect(readme).toContain('../../../docs/' + notesPath)
  for (const text of [build, portable, readme]) {
    expect(text).not.toContain('releases/v0.2.1-neo-rc.3.md')
    expect(text).not.toContain('releases/v0.2.1-neo-rc.4.md')
    expect(text).not.toContain('releases/v0.2.1-neo-rc.5.md')
  }

  const current = await readFile(new URL('../../../docs/' + notesPath, import.meta.url), 'utf8')
  expect(current).toContain('# I-Harness v' + releaseVersion + '（Windows x64 正式版）')
  const stable = await readFile(new URL('../../../docs/releases/v0.2.1.md', import.meta.url), 'utf8')
  expect(sha(stable.replace(/\r\n/g, '\n'))).toBe('f8db802901e3a46af2edc85f854148b6050d7b1824c7e192f5aec08f8a7f3eee')
  expect(current).toContain('/releases/tag/v0.2.1')
  for (const version of [releaseVersion, '0.2.1']) {
    expect(readme).toContain(`](https://github.com/ivankwanpn/I-harness/releases/tag/v${version})`)
  }
  const download = 'https://github.com/ivankwanpn/I-harness/releases/download/v' + releaseVersion + '/'
  for (const name of [
    'I-Harness-Setup-' + releaseVersion + '.exe',
    'I-Harness-' + releaseVersion + '-windows-x64-portable.zip',
    'release-manifest.json',
    'SHA256SUMS.txt',
  ]) {
    const link = download + name
    expect(readme).toContain('](' + link + ')')
    expect(current.split('](' + link + ')')).toHaveLength(3)
  }
  const [zh, en] = current.split('## English')
  for (const [section, label, name] of [
    [zh, 'SHA-256 校驗碼', 'SHA256SUMS.txt'],
    [zh, '發行清單', 'release-manifest.json'],
    [en, 'SHA-256 checksums', 'SHA256SUMS.txt'],
    [en, 'Release manifest', 'release-manifest.json'],
  ]) {
    expect(section).toContain(`[${label}](${download}${name})`)
  }
  for (const item of ['未簽章', '## English', 'unsigned', 'unrestricted', 'obsolete', 'upgradeBaselines', 'PTC', 'Team'])
    expect(current).toContain(item)
  expect(current).toContain('/btw')
  expect(current).not.toMatch(/baselines\/|\{\{[^}]*SHA256\}\}/)
})

it('preserves the published RC4 and RC3 release notes and asset checksums', async () => {
  const notes = await readFile(new URL('../../../docs/releases/v0.2.1-neo-rc.4.md', import.meta.url), 'utf8')
  expect(sha(notes)).toBe('bb8972e76a4af053604ee6d20c5b16700d1cf144da2be910d56e35e8dd74a00a')
  expect(notes).toContain('0.2.1-neo-rc.4')
  expect(notes).toContain('unrestricted')
  expect(notes).toContain('obsolete')
  expect(notes).toContain('upgradeBaselines') // records that the pinned mechanism was removed
  expect(notes).not.toContain('baselines/')
  expect(notes).toContain('# I-Harness v0.2.1-neo-rc.4（Windows x64 預先發佈版）')
  expect(notes).toContain('## English')
  for (const [label, actual] of [
    ['SETUP_SHA256', 'a33edca5463fa88b7cd567cf74d3ea5619377f31717a644d73299026b4981ab4'],
    ['PORTABLE_ZIP_SHA256', '560cf1b4f47ec78b88a80adcbbc1df2070b63cb6df40783ace2edde1328cd768'],
    ['RELEASE_MANIFEST_SHA256', 'f2ce9023ae990c54f9417a1dc9394b753327ba3d88b18a7cf45e3dbf8477b7e8'],
    ['SHA256SUMS_SHA256', 'ac068f84e2242d51fdab0b796a1e2a9a065be816566dc93f70335418052301a3'],
  ]) {
    // Packaging fills each hash once in the Traditional Chinese and once in the English table.
    expect(count(notes, new RegExp(actual, 'g')), label).toBe(2)
    expect(notes).not.toContain('{{' + label + '}}')
  }
  expect(notes).toMatch(
    /\| `I-Harness-Setup-0\.2\.1-neo-rc\.4\.exe` \| `(?:\{\{SETUP_SHA256\}\}|[0-9a-f]{64})` \|/,
  )
  expect(notes).toMatch(
    /\| `I-Harness-0\.2\.1-neo-rc\.4-windows-x64-portable\.zip` \| `(?:\{\{PORTABLE_ZIP_SHA256\}\}|[0-9a-f]{64})` \|/,
  )
  // Release notes must keep the scoped/bounded claims and limitations explicit.
  for (const marker of [
    'scoped GA',
    'run_confined_snapshot_check',
    'IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE',
    'fake SSE',
    'nativeProgrammatic',
    'STATE_RETENTION_PLAN_INELIGIBLE',
    'TeamBoardControl',
    'no current renderer UI',
  ])
    expect(notes, marker).toContain(marker)

  // Historical rc.3 notes, asset names and checksums stay byte-for-byte unchanged.
  const oldNotes = await readFile(new URL('../../../docs/releases/v0.2.1-neo-rc.3.md', import.meta.url))
  expect(createHash('sha256').update(oldNotes).digest('hex')).toBe(
    '3179a5b3f1b52def592bf26de2277ee6dc9fadbea830d00ac25fab3898cd29e3',
  )
  const oldText = oldNotes.toString('utf8')
  expect(oldText).toContain('# I-Harness v0.2.1-neo-rc.3（Windows x64 預先發佈版）')
  expect(oldText).toContain('| `I-Harness-Setup-0.2.1-neo-rc.3.exe` | `f05ddbe2847a9119deade934103253fffb784cb26244041bb801c8f6719f98ad` |')
  expect(oldText).toContain('| `I-Harness-0.2.1-neo-rc.3-windows-x64-portable.zip` | `97255132a15c76398f3ec3fa201bf301e2ede6355611dd06bf1d4f52d15a2ab2` |')
})

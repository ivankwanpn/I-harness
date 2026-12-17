// Repeat --previous to exercise all published layouts with the same test installer.
// Build a test-only installer here. Never accept an existing installer as input.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const repo = fileURLToPath(new URL('../', import.meta.url))
const receiptName = 'portable-receipt.json'
const marker = '.ih-neo-install.ini'
const uninstaller = 'Uninstall.exe'
const desktop = 'I-Harness.exe'
const node = 'resources/node/node.exe'
const cli = 'resources/app/cli.mjs'
const digest = /^[\da-f]{64}$/i
const usage =
  'Usage: node audit/check-installer.mjs <portable> [--previous <portable>]... [--out] <fresh local directory>'

function absolute(value) {
  assert.match(value, /^[a-z]:[\\/]/i, 'Expected a local absolute path')
  const file = value.replaceAll('/', '\\').replace(/\\$/, '')
  for (const part of file.slice(3).split('\\')) {
    assert(part && !/[<>:"|?*\x00-\x1f]|[. ]$/.test(part), 'Invalid Windows path component')
    assert(!/^(?:aux|nul|con|prn|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part), 'Device path')
  }
  return file
}

function contains(parent, child) {
  const rel = path.relative(parent, child)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\')
}

function inputs() {
  assert(process.platform === 'win32' && process.arch === 'x64', 'Requires Windows x64')
  const option = { type: 'string', multiple: true }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: option, previous: option },
  })
  const [app, ...outputs] = [...positionals, ...(values.out ?? [])]
  assert(positionals.length && app && outputs.length === 1, usage)
  const sources = values.previous ?? []
  assert(sources.length <= 4 && sources.every(Boolean), usage)
  const root = absolute(outputs[0])
  assert(
    path.dirname(root) !== path.parse(root).root,
    'Choose a test folder below an existing local directory',
  )
  const portable = absolute(path.resolve(app))
  const previous = sources.map((value) => absolute(path.resolve(value)))
  const portables = [portable, ...previous]
  for (const [i, input] of portables.entries()) {
    for (const other of portables.slice(0, i))
      assert(!contains(input, other) && !contains(other, input), 'Use separate portables')
  }
  for (const input of [...portables, repo]) {
    assert(!contains(input, root) && !contains(root, input), 'Keep the QA root separate from the inputs')
  }
  return { root, portable, previous }
}

const { root: container, portable, previous } = inputs()
// PowerShell initializes AppData even with -NoProfile. Its user profile must
// be a sibling of the empty test directory that the compiler will claim.
assert.equal(path.relative(path.dirname(container), realpathSync.native(path.dirname(container))), '')
if (!exists(container)) mkdirSync(container)
const identityOfContainer = lstatSync(container)
assert(identityOfContainer.isDirectory() && !identityOfContainer.isSymbolicLink())
assert.equal(readdirSync(container).length, 0, 'Test container must be empty')
const root = path.join(container, 'setup')
const dir = path.join(root, 'I-Harness')
const shortcut = path.join(root, 'shortcuts', 'I-Harness.lnk')
const shortcutEntry = '../shortcuts/I-Harness.lnk'
const owner = path.join(root, '.ih-setup-test-owner.ini')
const home = path.join(container, 'h')
mkdirSync(home)
const temp = path.join(root, 't')
const windows = process.env.SystemRoot
const system = path.join(windows, 'System32')
const powershell = path.join(system, 'WindowsPowerShell/v1.0/powershell.exe')

// No inherited profile, application configuration, Node options or user PATH.
// Keep the output empty until the builder has claimed it.
const env = {
  SystemRoot: windows,
  WINDIR: windows,
  PATH: [system, windows, path.dirname(powershell)].join(';'),
  USERPROFILE: home,
  HOME: home,
  APPDATA: path.join(home, 'roaming'),
  LOCALAPPDATA: path.join(home, 'local'),
  IH_NEO_HOME: path.join(home, 'neo'),
  IH_NEO_DESKTOP_HOME: path.join(home, 'desktop'),
  IH_CONFIG_DIR: path.join(home, 'config'),
  TEMP: home,
  TMP: home,
}

function run(exe, args, cwd, environment, timeout = 60_000) {
  return execFileSync(exe, args, {
    cwd,
    env: environment,
    windowsHide: true,
    timeout,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function ps(script, extra, timeout) {
  return run(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'\n" + script],
    repo,
    { ...env, ...extra },
    timeout,
  )
}

// lstat alone misses non-symlink reparse points. Check each ancestor from
// the volume down, and inspect directories before descending into them.
function checkDirectory(folder, recursive = false) {
  ps(
    String.raw`
    function Check-Entry([string]$p) {
      $attributes = [IO.File]::GetAttributes($p)
      if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Reparse point: $p" }
      return (($attributes -band [IO.FileAttributes]::Directory) -ne 0)
    }
    function Check-Tree([string]$p) {
      foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($p)) {
        if (Check-Entry $child) { Check-Tree $child }
      }
    }
    $p = [IO.Path]::GetPathRoot($env:QA_DIR)
    if ([IO.DriveInfo]::new($p).DriveType -eq [IO.DriveType]::Network) { throw 'Use a local volume' }
    if (!(Check-Entry $p)) { throw "Missing volume: $p" }
    foreach ($part in $env:QA_DIR.Substring($p.Length).Split('\')) {
      if ($part) { $p = [IO.Path]::Combine($p, $part) }
      if (!(Check-Entry $p)) { throw "Expected a directory: $p" }
    }
    if ($env:QA_RECURSIVE -eq '1') { Check-Tree $p }
  `,
    { QA_DIR: folder, QA_RECURSIVE: recursive ? '1' : '0' },
  )
  assert.equal(path.relative(folder, realpathSync.native(folder)), '', 'Unexpected directory resolution')
  const stat = lstatSync(folder, { bigint: true })
  assert(stat.isDirectory() && !stat.isSymbolicLink(), 'Expected a plain directory')
  return [stat.dev, stat.ino]
}

function exists(file) {
  return !!lstatSync(file, { throwIfNoEntry: false })
}

const buffer = Buffer.allocUnsafe(1024 * 1024)
function fingerprint(file) {
  const stat = lstatSync(file)
  assert(stat.isFile() && !stat.isSymbolicLink(), 'Expected a plain file: ' + file)
  if (contains(container, file)) assert.equal(stat.nlink, 1, 'Hard link in QA tree: ' + file)
  assert.equal(path.relative(file, realpathSync.native(file)), '', 'Unexpected file resolution: ' + file)
  const hash = createHash('sha256')
  const fd = openSync(file, 'r')
  try {
    let count
    while ((count = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count))
  } finally {
    closeSync(fd)
  }
  return { bytes: stat.size, sha256: hash.digest('hex') }
}

function inventory(base) {
  const files = new Map()
  function visit(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name)
      if (entry.isDirectory()) visit(file)
      else files.set(path.relative(base, file).replaceAll('\\', '/'), fingerprint(file))
    }
  }
  visit(base)
  return files
}

function compare(actual, expected, stage) {
  for (const [file, record] of expected)
    assert.deepEqual(actual.get(file), record, stage + ' changed or missing: ' + file)
  for (const file of actual.keys()) assert(expected.has(file), stage + ' unexpected file: ' + file)
}

const digestList = (items) => createHash('sha256').update(JSON.stringify(items)).digest('hex')

function verifyPortable(base) {
  checkDirectory(base)
  const receiptFile = path.join(base, receiptName)
  assert(exists(receiptFile), 'Expected a portable directory with ' + receiptName)
  checkDirectory(base, true)
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'))
  assert.equal(receipt.format, 1)
  assert.match(
    receipt.version,
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/,
    'Expected a semantic release version in the receipt',
  )
  assert.equal(receipt.source.version, receipt.version)
  assert.equal(receipt.source.dirty, false, 'Expected a portable built from committed sources')
  assert.match(receipt.source.commit, /^[0-9a-f]{40}$/)
  assert.equal(receipt.node.platform, 'win32')
  assert.equal(receipt.node.arch, 'x64')
  assert(Array.isArray(receipt.files))
  const payloadSha256 = digestList(receipt.files)
  assert.equal(receipt.payloadSha256, payloadSha256, 'Incorrect portable payload digest')
  // Only open entries from the real tree, never paths supplied by JSON.
  const files = inventory(base)
  const listed = new Map([[receiptName, files.get(receiptName)]])
  const names = new Set([receiptName, marker, uninstaller.toLowerCase()])
  let total = 0
  for (const { path: name, bytes, sha256 } of receipt.files) {
    assert(!names.has(name.toLowerCase()), 'Duplicate or reserved receipt entry: ' + name)
    names.add(name.toLowerCase())
    assert(Number.isSafeInteger(bytes) && bytes >= 0)
    assert.match(sha256, digest)
    listed.set(name, { bytes, sha256 })
    total += bytes
  }
  assert.equal(receipt.bytes, total)
  compare(files, listed, 'Portable')
  const pkg = 'resources/app/package.json'
  for (const file of [desktop, node, cli, pkg]) assert(files.get(file)?.bytes, 'Missing runtime: ' + file)
  assert.equal(JSON.parse(readFileSync(path.join(base, pkg), 'utf8')).version, receipt.version)
  // Only the candidate must ship the bundled computer-use worker. Historical
  // pinned baselines (for example v0.2.1-neo-rc.1) predate that asset and are
  // verified against their complete pinned receipts instead.
  if (base === portable) {
    const worker = 'resources/app/src/worker.ps1'
    assert(files.get(worker)?.bytes, 'Missing bundled computer-use worker: ' + worker)
    const source = fingerprint(path.join(repo, 'packages/computer-use-windows/src/worker.ps1'))
    assert.equal(files.get(worker).sha256, source.sha256, 'Bundled computer-use worker differs from source')
  }
  for (const name of files.keys())
    assert(path.join(dir, name).length < 260, 'Choose a shorter QA directory for ' + name)
  // NSIS Layout includes the receipt. Payload is the digest of its file list only.
  return {
    base,
    files,
    payloadSha256,
    layout: digestList([...files.keys()].sort()),
    receiptSha256: files.get(receiptName).sha256,
    version: receipt.version,
    source: receipt.source,
  }
}

checkDirectory(path.dirname(root))
if (exists(root)) {
  checkDirectory(root)
  assert.equal(readdirSync(root).length, 0, 'QA directory must be empty')
}
const current = verifyPortable(portable)
const { files: payload, payloadSha256, layout, version } = current
// Identify each published 0.2.0 independently of the builder's migration table.
const releases = [
  {
    layout: 'da8c5a075f593347b9238735d63d172664129c2e8563608797c1bcec517d0417',
    payloadSha256: 'f0b09e6db91a88323968fd93f40176783d0cb282311ecdc5d256f92a0eef258f',
    bundle: 'resources/app/src/shared-QTCIZYZL.mjs',
    files: 3081,
  },
  {
    layout: 'a466674355213f23b393a0dd63f4fe93be42637cdc577aaf131613e8a6a28d49',
    payloadSha256: '9c50d47b7736f2797c3d6679f4202aa0169a284a458ffbaf32f526d8a2f31212',
    bundle: 'resources/app/src/shared-NNKKNOKH.mjs',
    files: 3081,
  },
  {
    layout: 'a52bdbdbeb07731bb9556ecc428aec60621a1d555758d8ea28b51bbc76e5d3b9',
    payloadSha256: '7eee87a9f34a26ec9d2d50e5d0207c1226fd5ad8b9d54f7d87b3799f634ced08',
    bundle: 'resources/app/src/shared-GJJ3GSE4.mjs',
    files: 3085,
  },
  {
    layout: '883bd6efe09e9e564f07f5fee51d7840dc12f96f1e4b40dede396992fbb84ca3',
    payloadSha256: '44b1a40991f8cca5502830541b46f6a06c5a089b276e99ab5fba0a18211adfc0',
    bundle: 'resources/app/src/shared-WZ5AJLZV.mjs',
    files: 3085,
  },
]
// Independent pins for every previous release admitted by Setup. These are
// intentionally duplicated here rather than imported from the builder so QA can
// catch a builder table or receipt mistake. `files` counts the receipt too.
const pinnedBaselines = [
  {
    version: '0.2.0',
    layout: '628c1905944940d13df1681200068454fee9aaa112724611b376e02778782b3a',
    payloadSha256: '996da5856e54ff7b9849101273fa5b2a0ad8e3f9d5aa308158af15bff81a5288',
    receiptSha256: 'b3cab3a9f103a5d9dffdd2a780b298d8a7b751d46a17b38ad1379901ac4246fe',
    sourceCommit: 'a6101b8074ef345172c6dc4f3c893859db0e06ec',
    files: 3088,
    payloadFiles: 3087,
  },
  {
    version: '0.2.1-neo-rc.1',
    layout: '6f9101c4bf11b8630e15790370fec7c3024aff13ac3c147828f075746cf4c984',
    payloadSha256: 'b4a8a5ab94c1264bb8581b291dd5a5d6e969225edbaef0f297f50563700eec9e',
    receiptSha256: 'f7c3775b6d08b39e04e64d0ce0cfb9f08010c5b5629cae3c62e6680c9dd48426',
    sourceCommit: '653ae8d85129ac0fcf8882bac759133617432ce8',
    files: 937,
    payloadFiles: 936,
  },
  {
    version: '0.2.1-neo-rc.2',
    layout: '8ab3d3816d693212067fef3bd8d2034a5a4005456485ee73f284c921a5d36a5c',
    payloadSha256: '396c2678cd94108b4317cae5627a5e3e9b37fc1106241d063fbfe00515cce356',
    receiptSha256: '32ab25454143932b625ad00553be10b5e04db56f4204aabc9ebb35c02800ea23',
    sourceCommit: 'ab26ddbbcb50ff2244646ecc468e9b4bf2de92f4',
    files: 941,
    payloadFiles: 940,
  },
]
const releaseVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/
function compareReleaseVersions(left, right) {
  const a = releaseVersionPattern.exec(left)
  const b = releaseVersionPattern.exec(right)
  assert(a && b, 'Expected semantic release versions')
  for (let i = 1; i <= 3; i += 1) {
    const x = Number(a[i])
    const y = Number(b[i])
    if (x !== y) return x < y ? -1 : 1
  }
  const aPre = a[4]
  const bPre = b[4]
  if (aPre === undefined || bPre === undefined) {
    if (aPre === bPre) return 0
    return aPre === undefined ? 1 : -1
  }
  const aParts = aPre.split('.')
  const bParts = bPre.split('.')
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i += 1) {
    const x = aParts[i]
    const y = bParts[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      const nx = BigInt(x)
      const ny = BigInt(y)
      if (nx !== ny) return nx < ny ? -1 : 1
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function planUpgrade(base) {
  const prior = verifyPortable(base)
  const retired = [...prior.files.keys()].filter((name) => !payload.has(name)).sort()
  const added = [...payload.keys()].filter((name) => !prior.files.has(name)).sort()
  let otherRelease
  let strictRetired = false
  const baseline = pinnedBaselines.find((item) => item.version === prior.version)
  if (version === '0.2.0') {
    const release = releases.find((item) => item.layout === prior.layout)
    assert(release, 'Expected a published 0.2.0 layout')
    assert.equal(prior.payloadSha256, release.payloadSha256, 'Wrong payload for the published layout')
    assert.equal(prior.files.size, release.files, 'Expected the published 0.2.0 payload and receipt')
    const src = 'resources/app/src/'
    const workspaceBuild = prior.files.has(src + 'shared-WZ5AJLZV.mjs')
    const retiredPaths = [
      release.bundle,
      src + 'shared-BW33JB4G.mjs',
      src + 'shared-BGDZPUXW.mjs',
      src + 'shared-EPE4EQOA.mjs',
      src + 'shared-TAS3XOIW.mjs',
    ]
    const addedPaths = [
      'resources/app/licenses/DSH-WEB-LICENSE.txt',
      src + 'shared-AHTACFRF.mjs',
      src + 'shared-CCFA6MV6.mjs',
      src + 'shared-JVUXD5MH.mjs',
      src + 'shared-LLM7K4GC.mjs',
      src + 'shared-NITEP5WI.mjs',
      src + 'shared-QAKUMVGC.mjs',
      src + 'shared-ZSA3IIXA.mjs',
    ]
    const hasRouter = prior.files.has(src + 'workspace-router.cjs')
    if (!workspaceBuild) {
      retiredPaths.push(
        src + (hasRouter ? 'shared-XDTILVK4.mjs' : 'shared-YHDJGDBY.mjs'),
        src + 'shared-IP6B6MWQ.mjs',
        src + 'shared-LACX25Q5.mjs',
        src + 'shared-UKZBWDVI.mjs',
      )
      addedPaths.push(
        src + 'shared-4W4CRSNW.mjs',
        src + 'shared-7MDOCIKR.mjs',
        src + 'shared-JQ5FEV2N.mjs',
        src + 'shared-KN4S2XFC.mjs',
      )
    }
    if (!hasRouter)
      addedPaths.push(
        src + 'access-dialog.cjs',
        src + 'access-dialog.html',
        src + 'access-preload.cjs',
        src + 'workspace-router.cjs',
      )
    assert.deepEqual(retired, retiredPaths.sort())
    assert.deepEqual(added, addedPaths.sort())
    otherRelease = releases[(releases.indexOf(release) + 1) % releases.length]
    assert(!payload.has(otherRelease.bundle))
  } else if (baseline) {
    // A candidate may upgrade only the exact complete receipt pinned for that
    // previous release. Rebuilt or private variants with the same version but
    // another source commit, receipt, layout, payload or file count fail closed.
    assert(
      compareReleaseVersions(version, baseline.version) > 0,
      'Candidate ' + version + ' must be strictly newer than pinned ' + baseline.version,
    )
    assert.equal(prior.source.commit, baseline.sourceCommit, 'Expected pinned ' + baseline.version + ' source')
    assert.equal(prior.source.dirty, false, 'Expected pinned ' + baseline.version + ' committed source')
    assert.equal(prior.receiptSha256, baseline.receiptSha256, 'Expected pinned ' + baseline.version + ' receipt')
    assert.equal(prior.layout, baseline.layout, 'Expected pinned ' + baseline.version + ' layout')
    assert.equal(prior.payloadSha256, baseline.payloadSha256, 'Expected pinned ' + baseline.version + ' payload')
    assert.equal(prior.files.size, baseline.files, 'Expected the complete pinned ' + baseline.version + ' file set')
    assert.equal(
      prior.files.size - 1,
      baseline.payloadFiles,
      'Expected pinned ' + baseline.version + ' payload file count',
    )
    assert.notEqual(payloadSha256, prior.payloadSha256, 'Candidate must change payload')
    // The candidate layout may equal the previous layout (rc.2 -> rc.3). The
    // changed payload still has to be exercised through CHECK_SAME_LAYOUT.
    assert(
      pinnedBaselines.every(
        (item) => item.layout !== 'f'.repeat(64) && item.payloadSha256 !== 'e'.repeat(64),
      ),
      'Synthetic other-release values collide with a pinned baseline',
    )
    const bundle = [
      'resources/app/src/shared-QAKEEPZZ.mjs',
      'resources/app/src/shared-QAKEEPYA.mjs',
      'resources/app/src/shared-QAKEEPYB.mjs',
    ].find((name) => !prior.files.has(name) && !payload.has(name))
    assert(bundle, 'Missing an unowned synthetic fixture path')
    otherRelease = {
      layout: 'f'.repeat(64),
      payloadSha256: 'e'.repeat(64),
      bundle,
    }
    assert.notEqual(otherRelease.layout, layout)
    assert.notEqual(otherRelease.layout, prior.layout)
    assert.notEqual(otherRelease.payloadSha256, payloadSha256)
    assert.notEqual(otherRelease.payloadSha256, prior.payloadSha256)
    strictRetired = true
  } else {
    assert.fail(
      'Expected a pinned previous release receipt; unknown or private build ' + prior.version,
    )
  }
  const distinct = new Set([...retired, ...added].map((name) => name.toLowerCase()))
  assert.equal(distinct.size, retired.length + added.length, 'Expected distinct Windows paths')
  const changed = []
  for (const [name, file] of prior.files) {
    if (name !== receiptName && payload.has(name) && file.sha256 !== payload.get(name).sha256)
      changed.push(name)
  }
  assert(changed.length || retired.length, 'Expected a payload change besides the receipt')
  assert.notEqual(prior.payloadSha256, payloadSha256)
  const parentDirectories = (names) => {
    const directories = new Set()
    for (const name of names) {
      const parts = name.split('/')
      for (let i = 1; i < parts.length; i += 1) directories.add(parts.slice(0, i).join('/'))
    }
    return directories
  }
  const priorDirectories = parentDirectories(prior.files.keys())
  const currentDirectories = parentDirectories(payload.keys())
  const oldOnlyDirs = [...priorDirectories].filter((name) => !currentDirectories.has(name))
  return { prior, retired, added, changed, otherRelease, strictRetired, oldOnlyDirs }
}
const plans = previous.map(planUpgrade)
assert.equal(new Set(plans.map(({ prior }) => prior.layout)).size, plans.length, 'Duplicate previous layout')
if (!exists(root)) mkdirSync(root)
const identity = checkDirectory(root)
assert.equal(readdirSync(root).length, 0, 'QA directory must be empty')

function checkRoot() {
  assert.deepEqual(checkDirectory(root, true), identity, 'QA root was replaced')
}

function build() {
  const programFiles = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
  const args = [
    'apps/desktop/scripts/build-installer.mjs',
    '--app-dir',
    portable,
    '--out-dir',
    root,
    '--test-root',
    root,
  ]
  const buildEnv = {
    ...env,
    ProgramFiles: process.env.ProgramFiles,
    'ProgramFiles(x86)': process.env['ProgramFiles(x86)'],
    PATH: [env.PATH, ...programFiles.map((p) => path.join(p, 'NSIS'))].join(';'),
  }
  const stdout = run(process.execPath, args, repo, buildEnv, 0)
  assert(!/[\r\n]/.test(stdout), 'Expected a single installer JSON line')
  const result = JSON.parse(stdout)
  assert.equal(result.testOnly, true, 'Refusing a production installer')
  assert.equal(result.version, version)
  assert.equal(result.payloadSha256, payloadSha256)
  assert.equal(result.receiptSha256, payload.get(receiptName).sha256)
  const bound = absolute(result.testRoot)
  assert.equal(path.relative(root, bound), '', 'Installer bound to another root')
  const output = absolute(result.output)
  assert(contains(root, output) && /\.exe$/i.test(output), 'Installer outside QA directory')
  assert.match(result.sha256, digest)
  checkRoot()
  const physical = realpathSync.native(root)
  assert.equal(realpathSync.native(bound), physical, 'Installer bound to another physical directory')
  assert(contains(physical, realpathSync.native(output)), 'Installer resolves outside the QA directory')
  assert(!exists(dir) && !exists(shortcut), 'Build populated the installation before the test')
  const proof = fingerprint(owner)
  assert(proof.bytes, 'Missing test owner marker')
  const setup = fingerprint(output)
  assert(setup.bytes, 'Empty test installer')
  assert.equal(setup.sha256, result.sha256.toLowerCase(), 'Test installer hash mismatch')
  return { output, proof, setup }
}

const { output, proof, setup } = build()
mkdirSync(temp)
env.TEMP = env.TMP = temp

const results = {}
const languages = []
const settings = new Map()
function seedSettings() {
  checkDirectory(home, true)
  // Protect both the explicit profile paths and the defaults under the synthetic user home.
  for (const [folder, name, content] of [
    [env.IH_CONFIG_DIR, 'settings.json', '{"llm":{"providers":{}}}\r\n'],
    [env.IH_NEO_DESKTOP_HOME, 'Preferences', '{"intl":{"accept_languages":"zh-TW,en"}}\r\n'],
    [env.IH_NEO_HOME, 'AGENTS.md', 'Synthetic user instructions for installer QA.\r\n'],
    [path.join(home, '.i-harness'), 'settings.json', '{"llm":{"providers":{}}}\n'],
    [path.join(home, '.ih-neo', 'desktop'), 'Preferences', '{"intl":{"accept_languages":"en"}}\n'],
  ]) {
    mkdirSync(folder, { recursive: true })
    const file = path.join(folder, name)
    writeFileSync(file, content, { flag: 'wx' })
    settings.set(file, fingerprint(file))
  }
}

function checkLanguage(tag) {
  const contents = checkUpgradeMarker(current, tag)
  assert(contents.includes('Language=' + tag + '\r\n'))
  languages.push(tag)
}

// Use the raw NSIS command line. _?= consumes the entire unquoted suffix,
// including spaces. Launch directly and read the actual NSIS exit code.
// The read handle denies writes and deletes until that same process exits.
function invoke(stage, { uninstall, lock, language, refuse = false, stopBeforePayload, prior } = {}) {
  assert(!Object.hasOwn(results, stage), 'Duplicate installer stage: ' + stage)
  checkRoot()
  assert.deepEqual(fingerprint(owner), proof, 'Test owner marker changed')
  assert.deepEqual(fingerprint(output), setup, 'Test installer changed')
  if (stopBeforePayload) {
    assert(plans.length > 0 && !uninstall && refuse, 'Expected an isolated upgrade')
    assert(
      plans.some((plan) => plan.prior === prior),
      'Expected a verified previous portable',
    )
    checkUpgradeMarker(prior)
  }
  const installArgs =
    '/S' + (stopBeforePayload ? ' /STOPBEFOREPAYLOAD' : '') + (language ? ' /LANG=' + language : '')
  let exe = output
  if (uninstall) {
    const source = path.join(dir, uninstaller)
    assert.deepEqual(fingerprint(source), uninstall, 'Uninstaller changed')
    // Mirror NSIS's temporary child and wait for its exit instead of racing its launcher.
    exe = path.join(temp, 'remove-' + uninstall.sha256 + '.exe')
    if (!exists(exe)) copyFileSync(source, exe, constants.COPYFILE_EXCL)
    assert.deepEqual(fingerprint(exe), uninstall, 'Temporary uninstaller mismatch')
  }
  const status = ps(
    `
    $handle = $null
    $child = $null
    try {
      if ($env:QA_LOCK) {
        $handle = [IO.File]::Open($env:QA_LOCK, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
      }
      $start = [Diagnostics.ProcessStartInfo]::new()
      $start.FileName = $env:QA_EXE
      $start.Arguments = $env:QA_ARGS
      $start.WorkingDirectory = $env:QA_DIR
      $start.UseShellExecute = $false
      $start.CreateNoWindow = $true
      $child = [Diagnostics.Process]::Start($start)
      if (!$child.WaitForExit(300000)) {
        $child.Kill()
        throw 'NSIS timed out'
      }
      [Console]::WriteLine($child.ExitCode)
    } finally {
      if ($child) { $child.Dispose() }
      if ($handle) { $handle.Dispose() }
    }
  `,
    {
      QA_EXE: exe,
      QA_ARGS: uninstall ? '/S _?=' + dir : installArgs,
      QA_DIR: root,
      QA_LOCK: lock ? path.join(dir, lock) : '',
    },
    320_000,
  )
  assert.match(status, /^\d+$/, stage + ' did not return a normal exit code')
  const code = Number(status)
  assert(refuse ? code > 0 && code < 65536 : code === 0, stage + ' unexpected exit code ' + code)
  results[stage] = code
  checkRoot()
  if (settings.size) {
    checkDirectory(home, true)
    for (const [file, expected] of settings)
      assert.deepEqual(fingerprint(file), expected, stage + ' changed user settings: ' + path.basename(file))
  }
  return code
}

const keep = new Map()
function keepFile(name) {
  const file = path.join(dir, name)
  assert(contains(dir, file) && !payload.has(name), 'QA fixture conflicts with payload: ' + name)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, 'Synthetic user file ' + name + '\r\n', { flag: 'wx' })
  keep.set(name, fingerprint(file))
}

function installedFiles() {
  const files = inventory(dir)
  const link = fingerprint(shortcut)
  assert(link.bytes, 'Missing shortcut')
  // Read the existing .lnk without saving it or launching the target.
  ps(
    `
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($env:QA_LINK)
    if ($link.TargetPath -ne $env:QA_TARGET) { throw 'Incorrect shortcut target' }
  `,
    { QA_LINK: shortcut, QA_TARGET: path.join(dir, desktop) },
  )
  files.set(shortcutEntry, link)
  return files
}

function installed(stage, expectedPayload = payload) {
  const files = installedFiles()
  const expected = new Map([...expectedPayload, ...keep])
  for (const name of [marker, uninstaller, shortcutEntry]) {
    assert(files.get(name)?.bytes, stage + ' missing ' + name)
    expected.set(name, files.get(name))
  }
  compare(files, expected, stage)
  return files
}

function checkCli() {
  const runtime = path.join(dir, node)
  const args = ['--no-experimental-sqlite', path.join(dir, cli), 'help']
  const help = run(runtime, args, home, { ...env, PATH: path.dirname(runtime) })
  assert.match(help, /^ih-neo ask\b/m)
  assert.match(help, /^ih-neo typecheck\b/m)
}

function checkUpgradeMarker(app, language = 'zh-Hans', from) {
  assert.deepEqual(fingerprint(owner), proof, 'Test owner marker changed')
  const token = /^\[Test\]\r\nToken=([0-9a-f]{32})\r\n$/.exec(readFileSync(owner, 'utf8'))?.[1]
  assert(token, 'Missing isolated setup token')
  const text = readFileSync(path.join(dir, marker), 'utf16le')
  // Windows may insert one line break after the UTF-16 BOM on the first INI
  // write. Keep the original bytes when reconstructing an upgrade fixture.
  const [section, ...fields] = text.replace(/^\ufeff\r\n/, '\ufeff').split('\r\n')
  assert.equal(section, '\ufeff[Install]')
  assert.deepEqual(
    fields.filter(Boolean).sort(),
    [
      'Language=' + language,
      'Owner=I-Harness.Test.' + token,
      'Location=' + dir,
      'Version=' + app.version,
      'Layout=' + app.layout,
      'Payload=' + app.payloadSha256,
      ...(from ? ['State=Updating', 'FromLayout=' + from.layout, 'FromPayload=' + from.payloadSha256] : []),
    ].sort(),
    'Incorrect installed marker',
  )
  return text
}

function checkUpgrade({ prior, changed, retired, added, otherRelease, strictRetired, oldOnlyDirs }, index) {
  const prefix = plans.length > 1 ? 'previous' + (index + 1) + '.' : ''
  const step = (stage, options) => invoke(prefix + stage, options)
  // The official v0.2.0 payload retires thousands of gateway files and adds
  // more than a hundred new files. Hashing/content checks still cover every
  // entry in one upgrade; live lock and collision cases use representative
  // paths so the isolated QA run stays bounded.
  const largestRetired = [...retired].sort((a, b) => prior.files.get(b).bytes - prior.files.get(a).bytes)
  const retiredSamples = strictRetired
    ? [
        ...new Set(
          [
            retired.find((name) => name.startsWith('resources/app/src/shared-')),
            largestRetired.find((name) => name.endsWith('.dll')),
            largestRetired.find((name) => name.endsWith('.node')),
            retired[0],
            retired[Math.floor(retired.length / 2)],
            retired.at(-1),
          ].filter(Boolean),
        ),
      ]
    : retired
  const addedSamples = strictRetired
    ? [
        ...new Set(
          [
            added[0],
            added[Math.floor(added.length / 2)],
            added.at(-1),
            [...added].sort((a, b) => payload.get(b).bytes - payload.get(a).bytes)[0],
            added.find((name) => name.includes('/node_modules/koffi/') && name.endsWith('README.md')),
            added.find((name) => name.startsWith('resources/app/licenses/')),
          ].filter(Boolean),
        ),
      ]
    : added
  const report = {
    previousPayloadSha256: prior.payloadSha256,
    previousReceiptSha256: prior.files.get(receiptName).sha256,
    previousLayout: prior.layout,
    layout,
    changedFiles: changed.length,
    retiredFiles: retired.length,
    addedFiles: added.length,
    ...(strictRetired
      ? {
          retiredSample: retiredSamples,
          addedSample: addedSamples,
          removedDirectories: oldOnlyDirs.length,
          previousVersion: prior.version,
          version,
        }
      : { retired, added }),
    preservedSettings: settings.size,
    ...(prefix && { resultPrefix: prefix }),
  }

  function verifiedTarget(name, expected) {
    const target = path.join(dir, name)
    assert(contains(dir, target) && expected, 'Unexpected fixture path: ' + name)
    assert.deepEqual(fingerprint(target), expected, 'Unexpected upgrade target: ' + name)
    return target
  }
  // Stage replacements so no in-place write can propagate to either portable.
  function replace(name, create, expected = fresh.get(name)) {
    assert(fresh.has(name))
    const target = verifiedTarget(name, expected)
    const staged = path.join(temp, 'previous.tmp')
    create(staged)
    renameSync(staged, target)
  }
  function copyMissing(app, name) {
    const target = path.join(dir, name)
    assert(contains(dir, target) && app.files.has(name) && !exists(target), 'Unexpected file: ' + name)
    mkdirSync(path.dirname(target), { recursive: true })
    copyFileSync(path.join(app.base, name), target, constants.COPYFILE_EXCL)
    verifiedTarget(name, app.files.get(name))
  }
  function putMarker(text, expected) {
    replace(marker, (file) => writeFileSync(file, text, { encoding: 'utf16le', flag: 'wx' }), expected)
  }
  function checkRetiredDirectories(stage) {
    if (!strictRetired) return
    if (oldOnlyDirs.length === 0) return
    const keptDirectories = new Set()
    for (const name of keep.keys()) {
      const parts = name.split('/')
      for (let i = 1; i < parts.length; i += 1) keptDirectories.add(parts.slice(0, i).join('/'))
    }
    let removed = 0
    let kept = 0
    for (const folder of oldOnlyDirs) {
      const target = path.join(dir, ...folder.split('/'))
      assert(contains(dir, target), 'Old directory escaped the installation: ' + folder)
      if (keptDirectories.has(folder)) {
        assert(exists(target), stage + ' removed a directory that still holds user files: ' + folder)
        kept += 1
      } else {
        assert(!exists(target), stage + ' left an empty retired directory: ' + folder)
        removed += 1
      }
    }
    assert(kept > 0, stage + ' did not preserve user files inside a retired directory')
  }
  function restorePrevious() {
    checkDirectory(prior.base, true)
    checkRoot()
    const ini = checkUpgradeMarker(current)
    for (const name of added) unlinkSync(verifiedTarget(name, fresh.get(name)))
    for (const name of retired) copyMissing(prior, name)
    for (const name of [...changed, receiptName]) {
      replace(name, (file) => copyFileSync(path.join(prior.base, name), file, constants.COPYFILE_EXCL))
    }
    putMarker(
      ini
        .replace('\r\nVersion=' + version, '\r\nVersion=' + prior.version)
        .replace('\r\nLayout=' + layout, '\r\nLayout=' + prior.layout)
        .replace('\r\nPayload=' + payloadSha256, '\r\nPayload=' + prior.payloadSha256),
    )
    // A portable has no uninstaller. Use inert bytes so a skipped WriteUninstaller is detectable.
    replace(uninstaller, (file) => writeFileSync(file, 'Previous test uninstaller\r\n', { flag: 'wx' }))
    checkUpgradeMarker(prior)
    const restored = installed(prefix + 'previous', prior.files)
    assert.notDeepEqual(restored.get(uninstaller), fresh.get(uninstaller))
    return restored
  }

  // All rejected calls must leave the complete fixture intact, including the
  // old receipt, marker, shortcut, synthetic files and any empty directories.
  function reject(stage, before, { lock, uninstall } = {}) {
    const entries = digestList(readdirSync(dir, { recursive: true }).sort())
    const code = step(stage, { lock, uninstall, refuse: true })
    assert.equal(code, lock ? 4 : 3, prefix + stage + ' unexpected refusal code')
    compare(installedFiles(), before, prefix + stage)
    assert.equal(digestList(readdirSync(dir, { recursive: true }).sort()), entries, stage + ' changed paths')
  }
  function rejectMarker(stage, before, text, invalid, { alsoUninstall = false } = {}) {
    assert.notEqual(invalid, text)
    putMarker(invalid, before.get(marker))
    assert.equal(readFileSync(path.join(dir, marker), 'utf16le'), invalid)
    const mixed = new Map(before).set(marker, fingerprint(path.join(dir, marker)))
    reject(stage, mixed)
    if (alsoUninstall) {
      // Only run the uninstaller written by this setup, never the inert old fixture.
      const expected = fresh.get(uninstaller)
      assert(expected?.bytes, 'Missing fresh uninstaller fingerprint')
      assert.deepEqual(mixed.get(uninstaller), expected, 'Unexpected fixture uninstaller')
      reject(stage + 'Uninstall', mixed, { uninstall: expected })
    }
    putMarker(text, mixed.get(marker))
    verifiedTarget(marker, before.get(marker))
  }
  function rejectMixed(stage, app, before, wrongPayload) {
    // Vary only the payload ID, leaving the complete matching layout in place.
    const text = checkUpgradeMarker(app)
    const invalid = text.replace('\r\nPayload=' + app.payloadSha256, '\r\nPayload=' + wrongPayload)
    rejectMarker(stage, before, text, invalid)
  }
  function rejectRetiredLocks(stage, before) {
    for (const [i, name] of retiredSamples.entries())
      reject(stage + (i ? i + 1 : ''), before, { lock: name })
  }
  function withFileAside(before, name, check) {
    const original = before.get(name)
    const target = verifiedTarget(name, original)
    const saved = path.join(temp, 'held-fixture.tmp')
    assert(!exists(saved))
    renameSync(target, saved)
    const remaining = new Map(before)
    remaining.delete(name)
    check(remaining, target)
    assert(!exists(target), 'Unexpected file before fixture restoration: ' + name)
    assert.deepEqual(fingerprint(saved), original, 'Held fixture changed: ' + name)
    renameSync(saved, target)
    verifiedTarget(name, original)
  }
  function rejectCollisions(before, resume = false) {
    const snapshot = new Map(before)
    if (resume) checkDirectory(portable, true)
    for (const [i, name] of addedSamples.entries()) {
      const stage = (resume ? 'rejectResumeCollision' : 'rejectUpgradeCollision') + (i ? i + 1 : '')
      const target = path.join(dir, name)
      assert(contains(dir, target) && !exists(target), 'Unexpected addition: ' + name)
      // Equal size is insufficient evidence that Setup previously extracted this file.
      writeFileSync(target, Buffer.alloc(payload.get(name).bytes, 0x51), { flag: 'wx' })
      const foreign = fingerprint(target)
      assert.notDeepEqual(foreign, payload.get(name))
      reject(stage, new Map(snapshot).set(name, foreign))
      const saved = path.join(retained, prefix + stage + '.bin')
      assert(!exists(saved))
      renameSync(verifiedTarget(name, foreign), saved)
      assert.deepEqual(fingerprint(saved), foreign)

      // Leave a different sampled addition missing on each run. Previously
      // installed additions must be accepted only at their exact new hash;
      // the final retry installs every remaining addition.
      if (resume && i < addedSamples.length - 1) {
        copyMissing(current, name)
        snapshot.set(name, payload.get(name))
      }
    }
  }

  checkRoot()
  const initialMarker = checkUpgradeMarker(current)
  if (otherRelease) {
    // The other release's unique bundle name is unowned in this installation.
    assert(!prior.files.has(otherRelease.bundle))
    keepFile(otherRelease.bundle)
    rejectMixed('rejectNewLayoutOldPayload', current, installed(prefix + 'current'), prior.payloadSha256)
  }
  const before = restorePrevious()
  if (otherRelease) {
    rejectMixed('rejectOldLayoutWrongPayload', prior, before, payloadSha256)
    rejectMixed('rejectOtherReleasePayload', prior, before, otherRelease.payloadSha256)
  }
  if (strictRetired) {
    // Every official file absent from the candidate is required and checked
    // against its pinned digest before the first byte is written. Exercise a
    // small source bundle and the largest retired native DLL directly; the
    // single successful upgrade below validates the complete retirement set.
    const bundle =
      retiredSamples.find((name) => name.startsWith('resources/app/src/shared-')) ??
      retiredSamples[0]
    const dll = retiredSamples.find((name) => name.endsWith('.dll'))
    for (const [i, name] of [bundle, dll].filter(Boolean).entries()) {
      withFileAside(before, name, (fixture, target) => {
        const expected = prior.files.get(name)
        writeFileSync(target, Buffer.alloc(expected.bytes, 0x51), { flag: 'wx' })
        const foreign = fingerprint(target)
        assert.equal(foreign.bytes, expected.bytes)
        assert.notEqual(foreign.sha256, expected.sha256)
        reject('rejectTamperedRetired' + (i ? 'Dll' : 'Bundle'), fixture.set(name, foreign))
        unlinkSync(verifiedTarget(name, foreign))
      })
    }
    if (bundle)
      withFileAside(before, bundle, (fixture) => reject('rejectMissingRetired', fixture))
    const priorMarker = checkUpgradeMarker(prior)
    rejectMarker(
      'rejectForeignPriorVersion',
      before,
      priorMarker,
      priorMarker.replace('\r\nVersion=' + prior.version, '\r\nVersion=9.9.9'),
    )
  }
  rejectCollisions(before)
  reject('rejectLockedUpgrade', before, { lock: changed.at(-1) ?? receiptName })
  rejectRetiredLocks('rejectLockedRetired', before)

  // No /LANG override. Reinstall must carry the old language into the new marker.
  step('upgrade')
  const after = installed(prefix + 'upgrade')
  for (const name of retired) assert(!exists(path.join(dir, name)), 'Upgrade left the old bundle: ' + name)
  checkRetiredDirectories(prefix + 'upgrade')
  for (const name of [marker, uninstaller])
    assert.deepEqual(after.get(name), fresh.get(name), 'Upgrade did not restore ' + name)
  checkCli()

  if (version !== '0.2.0' && !strictRetired) return report
  const ready = restorePrevious()
  const language = 'zh-Hant'
  const code = step('stopBeforePayload', { stopBeforePayload: true, prior, language, refuse: true })
  assert.equal(code, 5, 'Expected simulated setup write failure')
  const stopped = installed(prefix + 'interrupted upgrade', prior.files)
  const updating = checkUpgradeMarker(current, language, prior)
  for (const name of added) assert(!exists(path.join(dir, name)), 'Setup wrote an addition early: ' + name)
  assert.deepEqual(
    stopped.get(uninstaller),
    fresh.get(uninstaller),
    'Setup did not write the new uninstaller',
  )
  assert.deepEqual(
    stopped.get(shortcutEntry),
    ready.get(shortcutEntry),
    'Interrupted upgrade changed the shortcut',
  )

  const fromLayout = '\r\nFromLayout=' + prior.layout
  const fromPayload = '\r\nFromPayload=' + prior.payloadSha256
  // Keep both valid origin fields. Neither operation may treat this as a completed install.
  const state = '\r\nState=Updating'
  const missingState = updating.replace(state, '')
  const emptyState = updating.replace(state, '\r\nState=')
  rejectMarker('rejectMissingState', stopped, updating, missingState, { alsoUninstall: true })
  rejectMarker('rejectEmptyState', stopped, updating, emptyState, { alsoUninstall: true })
  rejectMarker('rejectMissingFromLayout', stopped, updating, updating.replace(fromLayout, ''))
  const wrongFromLayout = prior.layout === layout ? otherRelease.layout : layout
  assert.notEqual(wrongFromLayout, prior.layout)
  const invalidOrigin = updating.replace(fromLayout, '\r\nFromLayout=' + wrongFromLayout)
  rejectMarker('rejectInvalidFromLayout', stopped, updating, invalidOrigin)
  rejectMarker('rejectMissingFromPayload', stopped, updating, updating.replace(fromPayload, ''))
  // The synthetic file at the other release's path would fail its hash check
  // and could mask an installer that accepts mismatched origin fields.
  withFileAside(stopped, otherRelease.bundle, (fixture) => {
    const wrongLayout = updating.replace(fromLayout, '\r\nFromLayout=' + otherRelease.layout)
    const wrongPayload = updating.replace(fromPayload, '\r\nFromPayload=' + otherRelease.payloadSha256)
    rejectMarker('rejectOtherFromLayout', fixture, updating, wrongLayout)
    rejectMarker('rejectOtherFromPayload', fixture, updating, wrongPayload)
  })
  rejectRetiredLocks('rejectLockedResumeRetired', stopped)

  // Verify a distinct retired path of the previous release and a missing file
  // that cleanup may already have removed on resume.
  const replaced = strictRetired
    ? (retiredSamples.find((name) => name.startsWith('resources/app/src/shared-')) ?? retired[0])
    : releases.find((item) => item.layout === prior.layout)?.bundle
  const removed = retired.find((name) => name !== replaced && name.startsWith('resources/gateway/')) ??
    retired.find((name) => name !== replaced)
  if (!strictRetired) assert(replaced && removed, 'Expected distinct retired paths for interruption QA')
  if (replaced)
    withFileAside(stopped, replaced, (fixture, target) => {
      const expected = prior.files.get(replaced)
      writeFileSync(target, Buffer.alloc(expected.bytes, 0x51), { flag: 'wx' })
      const foreign = fingerprint(target)
      assert.equal(foreign.bytes, expected.bytes)
      assert.notEqual(foreign.sha256, expected.sha256)
      reject('rejectResumeRetiredCollision', fixture.set(replaced, foreign))
      unlinkSync(verifiedTarget(replaced, foreign))
    })
  rejectCollisions(stopped, true)

  // Cleanup may already have removed one or more old files before a later interruption.
  if (removed) {
    unlinkSync(verifiedTarget(removed, prior.files.get(removed)))
    assert(!exists(path.join(dir, removed)))
    if (replaced && replaced !== removed)
      verifiedTarget(replaced, prior.files.get(replaced))
  } else if (replaced) {
    unlinkSync(verifiedTarget(replaced, prior.files.get(replaced)))
    assert(!exists(path.join(dir, replaced)))
  }
  // Retry without overriding the language recorded at the point of interruption.
  step('resumeUpgrade')
  const recovered = installed(prefix + 'resumeUpgrade')
  checkUpgradeMarker(current, language)
  for (const name of retired) assert(!exists(path.join(dir, name)), 'Recovery left the old bundle: ' + name)
  checkRetiredDirectories(prefix + 'resumeUpgrade')
  assert.deepEqual(recovered.get(uninstaller), fresh.get(uninstaller), 'Recovery changed the uninstaller')
  checkCli()

  if (index + 1 < plans.length) {
    // Reset just the fixture-specific state for the next run under the same test token.
    checkRoot()
    putMarker(initialMarker, recovered.get(marker))
    verifiedTarget(marker, fresh.get(marker))
    unlinkSync(verifiedTarget(otherRelease.bundle, keep.get(otherRelease.bundle)))
    keep.delete(otherRelease.bundle)
  }
  return report
}

// Retain the unowned directory as evidence and provide a new empty one.
mkdirSync(dir)
const foreign = path.join(dir, 'third-party.txt')
const original = 'Synthetic third-party file\r\n'
writeFileSync(foreign, original, { flag: 'wx' })
invoke('rejectUnowned', { refuse: true })
assert.deepEqual(readdirSync(dir), [path.basename(foreign)], 'Unowned directory was modified')
assert.equal(readFileSync(foreign, 'utf8'), original)
assert(!exists(shortcut), 'Refused installation left a shortcut')
const retained = path.join(root, 'unowned')
assert(!exists(retained))
renameSync(dir, retained)
mkdirSync(dir)

invoke('install', { language: 'zh-Hans' })
const fresh = installed('install')
checkLanguage('zh-Hans')
checkCli()

checkRoot()
const extras = new Set(['qa-keep.txt', 'resources/app/qa-keep.txt'])
for (const plan of plans) {
  if (plan.strictRetired) {
    // Keep user files beside retired modules and inside an old-only directory
    // tree. The remaining old-only directories must disappear when empty.
    const sourceBundle = plan.retired.find((name) => name.startsWith('resources/app/src/'))
    const gateway = plan.retired.find((name) => name.startsWith('resources/gateway/node_modules/'))
    if (sourceBundle) extras.add(path.posix.join(path.posix.dirname(sourceBundle), 'shared-QAKEEPAA.mjs'))
    if (gateway) {
      extras.add(path.posix.join(path.posix.dirname(gateway), 'shared-QAKEEPAA.mjs'))
      extras.add('resources/gateway/shared-QAKEEPAA.mjs')
    }
    if (plan.oldOnlyDirs.length) {
      const keptFolder = [...plan.oldOnlyDirs].sort(
        (a, b) => b.split('/').length - a.split('/').length || (a < b ? -1 : a > b ? 1 : 0),
      )[0]
      extras.add(path.posix.join(keptFolder, 'shared-QAKEEPAA.mjs'))
    }
  } else {
    for (const name of plan.retired)
      extras.add(path.posix.join(path.posix.dirname(name), 'shared-QAKEEPAA.mjs'))
  }
}
for (const name of extras) {
  assert(
    plans.every(({ prior }) => !prior.files.has(name)),
    'QA fixture conflicts with old payload: ' + name,
  )
  keepFile(name)
}
if (plans.length) seedSettings()
const upgrades = plans.map(checkUpgrade)
invoke('reinstall', { language: 'en' })
checkLanguage('en')
const baseline = installed('reinstall')
const uninstall = baseline.get(uninstaller)

invoke('rejectLockedReinstall', { lock: desktop, refuse: true })
compare(installed('rejectLockedReinstall'), baseline, 'Locked reinstall')
invoke('rejectLockedUninstall', { uninstall, lock: desktop, refuse: true })
compare(installed('rejectLockedUninstall'), baseline, 'Locked uninstall')
invoke('rejectLockedUninstaller', { uninstall, lock: uninstaller, refuse: true })
compare(installed('rejectLockedUninstaller'), baseline, 'Locked uninstaller')
checkCli()

const other = path.join(root, 'other.lnk')
const own = path.join(root, 'own.lnk')
renameSync(shortcut, own)
ps(
  `
  $link=(New-Object -ComObject WScript.Shell).CreateShortcut($env:QA_LINK)
  $link.TargetPath=$env:QA_TARGET
  $link.Save()
`,
  { QA_LINK: shortcut, QA_TARGET: path.join(dir, node) },
)
const foreignLink = fingerprint(shortcut)
invoke('rejectForeignLinkReinstall', { refuse: true })
invoke('rejectForeignLinkUninstall', { uninstall, refuse: true })
assert.deepEqual(fingerprint(shortcut), foreignLink)
renameSync(shortcut, other)
renameSync(own, shortcut)
compare(installed('original link restored'), baseline, 'Foreign shortcut')
invoke('uninstall', { uninstall })
assert(!exists(shortcut), 'Uninstall left the shortcut')
function checkPreserved() {
  const kept = new Map(keep)
  kept.set(marker, fingerprint(path.join(dir, marker)))
  const preserved = readFileSync(path.join(dir, marker), 'utf16le')
  assert(preserved.includes('State=Preserved'))
  assert(!preserved.includes('\r\nFromLayout='), 'Uninstall retained an upgrade origin')
  assert(!preserved.includes('\r\nFromPayload='), 'Uninstall retained an upgrade payload')
  compare(inventory(dir), kept, 'Preserve unrelated files')
  assert(!exists(shortcut))
}
checkPreserved()
invoke('installAgain', { language: 'zh-Hant' })
checkLanguage('zh-Hant')
const again = installed('install after removal')
invoke('removeAgain', { uninstall: again.get(uninstaller) })
checkPreserved()
const remaining = inventory(dir)
for (const { prior } of plans)
  compare(verifyPortable(prior.base).files, prior.files, 'Previous portable source ' + prior.layout)
if (plans.length) compare(verifyPortable(portable).files, payload, 'New portable source')
assert.equal(readFileSync(path.join(retained, path.basename(foreign)), 'utf8'), original)
assert.deepEqual(fingerprint(output), setup, 'Compiled test installer changed')
console.log(
  JSON.stringify({
    version,
    testRoot: root,
    output,
    sha256: setup.sha256,
    payloadSha256,
    receiptSha256: payload.get(receiptName).sha256,
    files: payload.size - 1,
    results,
    languages,
    ...(upgrades.length === 1 && { upgrade: upgrades[0] }),
    ...(upgrades.length > 1 && { upgrades }),
    uninstallerRetained: remaining.has(uninstaller),
  }),
)

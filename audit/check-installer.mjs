// Repeat --previous to exercise overlay upgrades from published or arbitrary owned
// installations with the same test installer. Never accept an existing installer as input.
// Setup is unrestricted: it overwrites its complete current payload and leaves all
// obsolete/unknown/user files alone. QA asserts that behavior and the remaining guards.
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
  rmSync,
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
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/
const usage =
  'Usage: node audit/check-installer.mjs <portable> [--previous <portable-or-installed-dir>]... [--out] <fresh local directory>'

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
  assert(sources.length <= 8 && sources.every(Boolean), usage)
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
      assert(!contains(input, other) && !contains(other, input), 'Use separate inputs')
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
  assert.match(receipt.version, versionPattern, 'Expected a semantic release version in the receipt')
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
  if (receipt.version.split('-')[0] !== '0.2.0') {
    const worker = 'resources/app/src/worker.ps1'
    assert(files.get(worker)?.bytes, 'Missing bundled computer-use worker: ' + worker)
    const source = fingerprint(path.join(repo, 'packages/computer-use-windows/src/worker.ps1'))
    assert.equal(files.get(worker).sha256, source.sha256, 'Bundled computer-use worker differs from source')
  }
  for (const name of files.keys())
    assert(path.join(dir, name).length < 260, 'Choose a shorter QA directory for ' + name)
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

// A --previous input can be an extracted portable or a real owned installation
// carrying its receipt plus local extras (marker, Uninstall, user files). Only
// receipt-listed files are copied to the QA fixture; extra local files are
// allowed, and local modification of a listed file is caught here.
function loadPrevious(base) {
  checkDirectory(base)
  checkDirectory(base, true)
  const receiptFile = path.join(base, receiptName)
  assert(exists(receiptFile), 'Expected a previous portable/install with ' + receiptName)
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'))
  assert.equal(receipt.format, 1)
  assert.match(receipt.version, versionPattern, 'Expected a semantic release version in previous receipt')
  assert.equal(receipt.source.version, receipt.version)
  assert.equal(receipt.source.dirty, false, 'Expected previous receipt built from committed sources')
  assert.match(receipt.source.commit, /^[0-9a-f]{40}$/)
  assert(Array.isArray(receipt.files))
  assert.equal(receipt.payloadSha256, digestList(receipt.files), 'Incorrect previous payload digest')
  const files = new Map()
  const names = new Set([receiptName, marker, uninstaller.toLowerCase()])
  let total = 0
  for (const { path: name, bytes, sha256 } of receipt.files) {
    assert(!names.has(name.toLowerCase()), 'Duplicate or reserved previous receipt entry: ' + name)
    names.add(name.toLowerCase())
    assert(Number.isSafeInteger(bytes) && bytes >= 0)
    assert.match(sha256, digest)
    const absoluteFile = path.join(base, ...name.split('/'))
    assert(contains(base, absoluteFile), 'Previous receipt path escaped its directory: ' + name)
    assert(exists(absoluteFile), 'Missing file from previous receipt: ' + name)
    const actual = fingerprint(absoluteFile)
    assert.equal(actual.bytes, bytes, 'Previous file size changed: ' + name)
    assert.equal(actual.sha256, sha256.toLowerCase(), 'Previous file hash changed: ' + name)
    files.set(name, actual)
    total += bytes
  }
  assert.equal(receipt.bytes, total)
  const receiptSha256 = fingerprint(receiptFile).sha256
  const layout = digestList([...files.keys(), receiptName].sort())
  return {
    kind: 'portable',
    base,
    files,
    version: receipt.version,
    layout,
    payloadSha256: receipt.payloadSha256,
    receiptSha256,
    source: receipt.source,
  }
}

const current = verifyPortable(portable)
const previousFixtures = previous.map((base, index) => ({
  name: 'previous' + (index + 1),
  prefix: 'previous' + (index + 1) + '.',
  kind: 'portable',
  language: 'zh-Hans',
  prior: loadPrevious(base),
}))

for (const input of previous)
  assert.equal(path.relative(path.dirname(input), realpathSync.native(path.dirname(input))), '')

if (!exists(root)) mkdirSync(root)
const identityOfRoot = checkDirectory(root)
assert.equal(readdirSync(root).length, 0, 'QA directory must be empty')

function checkRoot() {
  assert.deepEqual(checkDirectory(root, true), identityOfRoot, 'QA root was replaced')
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
  assert.equal(result.version, current.version)
  assert.equal(result.payloadSha256, current.payloadSha256)
  assert.equal(result.receiptSha256, current.files.get(receiptName).sha256)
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
  return { output, proof, setup, result }
}

const { output, proof, setup } = build()
mkdirSync(temp)
env.TEMP = env.TMP = temp
let token = /^\[Test\]\r\nToken=([0-9a-f]{32})\r\n$/.exec(readFileSync(owner, 'utf8'))?.[1]
assert(token, 'Missing isolated setup token')

const results = {}
const languages = []
const settings = new Map()
function seedSettings() {
  checkDirectory(home, true)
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

// Use the raw NSIS command line. _?= consumes the entire unquoted suffix,
// including spaces. Launch directly and read the actual NSIS exit code.
// The read handle denies writes and deletes until that same process exits.
function invoke(stage, { uninstall, lock, language, refuse = false, stopBeforePayload } = {}) {
  assert(!Object.hasOwn(results, stage), 'Duplicate installer stage: ' + stage)
  checkRoot()
  assert.deepEqual(fingerprint(owner), proof, 'Test owner marker changed')
  assert.deepEqual(fingerprint(output), setup, 'Test installer changed')
  const installArgs =
    '/S' + (stopBeforePayload ? ' /STOPBEFOREPAYLOAD' : '') + (language ? ' /LANG=' + language : '')
  let exe = output
  if (uninstall) {
    const source = path.join(dir, uninstaller)
    assert.deepEqual(fingerprint(source), uninstall, 'Uninstaller changed')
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
const extras = new Map([
  ['qa-keep.txt', Buffer.from('Synthetic user file qa-keep.txt\r\n')],
  ['resources/app/qa-keep.txt', Buffer.from('Synthetic user file resources/app/qa-keep.txt\r\n')],
  ['resources/obsolete/old-extra.bin', Buffer.from('Synthetic obsolete directory file\r\n')],
])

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

function installed(stage, expectedPayload = current.files) {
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

function markerState() {
  const text = readFileSync(path.join(dir, marker), 'utf16le')
  // Windows may insert one line break after the UTF-16 BOM on the first INI
  // write. Keep decoding tolerant of that original NSIS representation.
  const [section, ...fields] = text.replace(/^\ufeff\r\n/, '\ufeff').split('\r\n')
  assert.equal(section, '\ufeff[Install]')
  const map = new Map()
  for (const field of fields.filter(Boolean)) {
    const at = field.indexOf('=')
    assert(at > 0, 'Malformed installed marker field: ' + field)
    map.set(field.slice(0, at), field.slice(at + 1))
  }
  assert.equal(map.get('Owner'), 'I-Harness.Test.' + token)
  assert.equal(map.get('Location'), dir)
  return map
}

function assertMarker(expected, { state, legacyFrom } = {}) {
  const actual = markerState()
  const wanted = new Map([
    ['Language', expected.language ?? 'zh-Hans'],
    ['Owner', 'I-Harness.Test.' + token],
    ['Location', dir],
    ['Version', expected.version ?? current.version],
    ['Layout', expected.layout ?? current.layout],
    ['Payload', expected.payload ?? current.payloadSha256],
  ])
  if (state) wanted.set('State', state)
  if (legacyFrom) {
    wanted.set('FromLayout', legacyFrom.layout)
    wanted.set('FromPayload', legacyFrom.payload)
  }
  assert.deepEqual(
    [...actual.entries()].sort(),
    [...wanted.entries()].sort(),
    'Incorrect installed marker',
  )
}

function writeMarkerFile({ version, layout, payload, language, state, from }) {
  const lines = [
    '\ufeff[Install]',
    'Language=' + language,
    'Owner=I-Harness.Test.' + token,
    'Location=' + dir,
    'Version=' + version,
    'Layout=' + layout,
    'Payload=' + payload,
  ]
  if (state) {
    lines.push('State=' + state)
    if (from) lines.push('FromLayout=' + from.layout, 'FromPayload=' + from.payload)
  }
  writeFileSync(path.join(dir, marker), lines.join('\r\n') + '\r\n', { encoding: 'utf16le' })
}

function writeExtras() {
  for (const [name, data] of extras) {
    const target = path.join(dir, ...name.split('/'))
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, data, { flag: 'wx' })
    assert.deepEqual(fingerprint(target), keep.get(name))
  }
}

function materialize(plan) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const [name, record] of plan.prior.files) {
    const target = path.join(dir, ...name.split('/'))
    mkdirSync(path.dirname(target), { recursive: true })
    copyFileSync(path.join(plan.prior.base, ...name.split('/')), target, constants.COPYFILE_EXCL)
    assert.deepEqual(fingerprint(target), record, 'Materialized prior file changed: ' + name)
  }
  writeExtras()
  writeMarkerFile({
    version: plan.prior.version,
    layout: plan.prior.layout,
    payload: plan.prior.payloadSha256,
    language: plan.language,
    state: plan.initialState,
    from: plan.legacyFrom,
  })
  // A real installed directory has an uninstaller; use inert bytes so an
  // overlay that fails to replace it is detectable.
  writeFileSync(path.join(dir, uninstaller), 'Previous test uninstaller\r\n', { flag: 'wx' })
}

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
assertMarker({ language: 'zh-Hans' })
languages.push('zh-Hans')
checkCli()
// Create synthetic arbitrary owned installations under the QA container.
// They are not derived from any pinned receipt: one is an unknown/tampered
// older rebuild, the other is a newer-version interrupted marker with legacy
// From fields. The unrestricted overlay must accept both.
function syntheticPlan(name, definition) {
  const base = path.join(container, 'fixtures', name, 'I-Harness')
  mkdirSync(base, { recursive: true })
  const files = new Map()
  for (const [file, data] of Object.entries(definition.files)) {
    const target = path.join(base, ...file.split('/'))
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, data, { flag: 'wx' })
    files.set(file, fingerprint(target))
  }
  return {
    name: 'synthetic-' + name,
    prefix: 'synthetic' + name[0].toUpperCase() + name.slice(1) + '.',
    kind: 'synthetic',
    language: definition.language,
    initialState: definition.state,
    legacyFrom: definition.from,
    prior: {
      kind: 'synthetic',
      base,
      files,
      version: definition.version,
      layout: definition.layout,
      payloadSha256: definition.payload,
      receiptSha256: null,
      source: null,
    },
  }
}

const syntheticPlans = [
  syntheticPlan('unknown', {
    version: '0.0.0-unknown.private.1',
    layout: 'f'.repeat(64),
    payload: 'e'.repeat(64),
    language: 'en',
    files: {
      'I-Harness.exe': Buffer.from('Synthetic unknown rebuilt executable\r\n'),
      'resources/app/package.json': Buffer.from(
        JSON.stringify({ name: '@ih-neo/desktop', version: '0.0.0-unknown.private.1' }) + '\n',
      ),
      'resources/app/cli.mjs': Buffer.from("throw new Error('obsolete synthetic CLI')\n"),
      'resources/app/src/worker.ps1': Buffer.from('# obsolete synthetic worker\n'),
      'resources/node/node.exe': Buffer.from('obsolete synthetic node\n'),
      'resources/app/src/shared-OBSOLETE-UNKNOWN.mjs': Buffer.from('export const obsolete = true\n'),
      'resources/gateway/cli/package.json': Buffer.from('{"name":"legacy-gateway","version":"0.0.0"}\n'),
      'resources/gateway/old-bridge.dll': Buffer.from('obsolete gateway bytes\n'),
    },
  }),
  syntheticPlan('interrupted', {
    version: '9.9.9-newer.private.2026',
    layout: '1'.repeat(64),
    payload: '2'.repeat(64),
    language: 'zh-Hans',
    state: 'Updating',
    from: { layout: '3'.repeat(64), payload: '4'.repeat(64) },
    files: {
      'I-Harness.exe': Buffer.from('Synthetic newer interrupted executable\r\n'),
      'resources/app/package.json': Buffer.from(
        JSON.stringify({ name: '@ih-neo/desktop', version: '9.9.9-newer.private.2026' }) + '\n',
      ),
      'resources/app/old-interrupted-only.txt': Buffer.from('Obsolete from interrupted marker\n'),
      'resources/legacy-old/obsolete.bin': Buffer.from('Obsolete legacy directory file\n'),
    },
  }),
]
const plans = [...previousFixtures, ...syntheticPlans]
for (const plan of plans) plan.resumeTest = plan === plans[0] || plan.name === 'synthetic-interrupted'

for (const [name, data] of extras) {
  keep.set(name, { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })
  assert(!current.files.has(name), 'QA extra conflicts with candidate payload: ' + name)
  for (const plan of plans)
    assert(!plan.prior.files.has(name), 'QA extra conflicts with ' + plan.name + ' payload: ' + name)
}
seedSettings()

function reject(stage, before, { lock } = {}) {
  const entries = digestList(readdirSync(dir, { recursive: true }).sort())
  const code = invoke(stage, { lock, refuse: true })
  assert.equal(code, lock ? 4 : 3, stage + ' unexpected refusal code')
  compare(installedFiles(), before, stage)
  assert.equal(digestList(readdirSync(dir, { recursive: true }).sort()), entries, stage + ' changed paths')
}

// Foreign owner/location and unknown marker states are still refused. The
// valid fresh installation is restored byte-for-byte after each rejection.
{
  const markerFile = path.join(dir, marker)
  const originalMarker = readFileSync(markerFile)
  const validText = originalMarker.toString('utf16le')
  for (const [stage, invalid] of [
    ['rejectForeignOwner', validText.replace('Owner=I-Harness.Test.' + token, 'Owner=I-Harness.Neo.User.v1')],
    ['rejectForeignLocation', validText.replace('Location=' + dir, 'Location=' + path.join(root, 'other-location'))],
    ['rejectUnknownMarkerState', validText.replace(/\r?\n$/, '\r\nState=Mystery\r\n')],
  ]) {
    assert.notEqual(invalid, validText, stage + ' fixture did not change the marker')
    writeFileSync(markerFile, Buffer.from(invalid, 'utf16le'))
    const before = installedFiles()
    reject(stage, before)
    writeFileSync(markerFile, originalMarker)
    compare(installedFiles(), fresh, stage + ' did not restore the fresh installation')
  }
}

function expectedAfterPlan(plan) {
  const expected = new Map(current.files)
  for (const [name, record] of plan.prior.files)
    if (!current.files.has(name)) expected.set(name, record)
  return expected
}

function checkUpgrade(plan, index) {
  const prefix = plan.prefix ?? ''
  const step = (stage, options) => invoke(prefix + stage, options)
  const prior = plan.prior
  materialize(plan)
  const before = installed(prefix + 'previous', new Map(prior.files))
  if (plan.initialState === 'Updating')
    assertMarker(
      {
        version: prior.version,
        layout: prior.layout,
        payload: prior.payloadSha256,
        language: plan.language,
      },
      { state: 'Updating', legacyFrom: plan.legacyFrom },
    )
  else
    assertMarker({
      version: prior.version,
      layout: prior.layout,
      payload: prior.payloadSha256,
      language: plan.language,
    })
  // Existing modified payload paths are overlayed, but a live lock still refuses.
  reject(prefix + 'rejectLockedUpgrade', before, { lock: 'resources/app/package.json' })
  const expected = expectedAfterPlan(plan)
  const obsolete = [...prior.files.keys()].filter((name) => !current.files.has(name))
  assert(obsolete.length > 0 || plan.kind === 'portable', 'Expected obsolete fixture files')

  if (plan.resumeTest) {
    const missing = step('stopBeforePayload', {
      stopBeforePayload: true,
      language: 'zh-Hant',
      refuse: true,
    })
    assert.equal(missing, 5, 'Expected simulated setup write failure')
    // The interrupted marker names only the new completed-version payload
    // plus State=Updating. Legacy From fields and old-layout gating are gone.
    assertMarker({ language: 'zh-Hant' }, { state: 'Updating' })
    const interrupted = installed(prefix + 'interrupted', new Map(prior.files))
    assert.deepEqual(interrupted.get(uninstaller), fresh.get(uninstaller), 'Setup did not write the new uninstaller')
    assert.notDeepEqual(interrupted.get(uninstaller), before.get(uninstaller))
    // The new uninstaller must refuse the interrupted State=Updating marker.
    {
      const entries = digestList(readdirSync(dir, { recursive: true }).sort())
      const code = step('rejectUninstallInterrupted', {
        uninstall: fresh.get(uninstaller),
        refuse: true,
      })
      assert.equal(code, 3, 'Interrupted uninstaller refusal code')
      compare(installedFiles(), interrupted, 'Interrupted uninstall')
      assert.equal(digestList(readdirSync(dir, { recursive: true }).sort()), entries, 'Interrupted uninstall changed paths')
    }
    step('resumeUpgrade')
    const recovered = installed(prefix + 'resumeUpgrade', expected)
    // Resume keeps the language recorded at the point of interruption.
    assertMarker({ language: 'zh-Hant' })
    assert.deepEqual(recovered.get(uninstaller), fresh.get(uninstaller), 'Recovery changed the uninstaller')
    languages.push('zh-Hant')
    // Restore the next plan's initial state is done by materialize(); finish after checks.
    checkCli()
  } else {
    step('upgrade')
    const after = installed(prefix + 'upgrade', expected)
    assertMarker({ language: plan.language })
    assert.deepEqual(after.get(uninstaller), fresh.get(uninstaller), 'Upgrade did not replace the uninstaller')
    for (const name of current.files.keys()) {
      const file = path.join(dir, ...name.split('/'))
      assert.deepEqual(fingerprint(file), current.files.get(name), 'Upgrade did not install current payload: ' + name)
    }
    for (const [name, record] of new Map([...prior.files].filter(([n]) => !current.files.has(n))))
      assert.deepEqual(fingerprint(path.join(dir, ...name.split('/'))), record, 'Upgrade altered obsolete file: ' + name)
    checkCli()
  }

  return {
    source: plan.name,
    kind: plan.kind,
    previousVersion: prior.version,
    previousLayout: prior.layout,
    previousPayloadSha256: prior.payloadSha256,
    previousReceiptSha256: prior.receiptSha256,
    previousFileCount: prior.files.size,
    currentFileCount: current.files.size,
    obsoleteFilesRemaining: obsolete.length,
    resumeTest: plan.resumeTest,
  }
}

const upgrades = plans.map(checkUpgrade)
const lastPlan = plans.at(-1)
const lastPriorOnly = new Map(
  [...lastPlan.prior.files].filter(([name]) => !current.files.has(name)),
)
const leftovers = new Map([...lastPriorOnly, ...keep])
const dirtyExpected = new Map([...current.files, ...lastPriorOnly])
installed('afterUpgrades', dirtyExpected)

invoke('reinstall', { language: 'en' })
assertMarker({ language: 'en' })
languages.push('en')
const baseline = installed('reinstall', dirtyExpected)
assert.deepEqual(baseline.get(uninstaller), fresh.get(uninstaller), 'Reinstall changed the uninstaller')
checkCli()
const uninstall = baseline.get(uninstaller)

invoke('rejectLockedReinstall', { lock: desktop, refuse: true })
compare(installedFiles(), baseline, 'Locked reinstall')
invoke('rejectLockedUninstall', { uninstall, lock: desktop, refuse: true })
compare(installedFiles(), baseline, 'Locked uninstall')
invoke('rejectLockedUninstaller', { uninstall, lock: uninstaller, refuse: true })
compare(installedFiles(), baseline, 'Locked uninstaller')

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
compare(installedFiles(), baseline, 'Foreign shortcut restored')
invoke('uninstall', { uninstall })
assert(!exists(shortcut), 'Uninstall left the shortcut')

function checkPreserved() {
  const preserved = inventory(dir)
  assert(!exists(shortcut), 'Preserved folder still has a shortcut')
  assert(!exists(path.join(dir, uninstaller)), 'Preserved folder still has an uninstaller')
  for (const name of current.files.keys())
    assert(!exists(path.join(dir, ...name.split('/'))), 'Uninstall left current payload: ' + name)
  const markerRecord = preserved.get(marker)
  assert(markerRecord?.bytes, 'Missing non-authorizing preserved marker')
  const text = readFileSync(path.join(dir, marker), 'utf16le')
  assert(text.includes('\r\nState=Preserved\r\n') || text.includes('\nState=Preserved\r\n'), 'Marker is not Preserved')
  assert(!text.includes('State=Updating'), 'Uninstall retained Updating state')
  assert(!text.includes('FromLayout='), 'Uninstall retained an upgrade origin')
  assert(!text.includes('FromPayload='), 'Uninstall retained an upgrade payload')
  preserved.delete(marker)
  compare(preserved, leftovers, 'Preserve obsolete and unrelated files')
}

checkPreserved()

// A Preserved marker still protects user files: a personal file occupying a
// candidate payload path refuses a fresh install without changing anything.
{
  const collisionName = 'resources/app/cli.mjs'
  const collisionFile = path.join(dir, ...collisionName.split('/'))
  assert(!exists(collisionFile))
  mkdirSync(path.dirname(collisionFile), { recursive: true })
  const collisionData = Buffer.from('User-owned colliding file\r\n')
  writeFileSync(collisionFile, collisionData, { flag: 'wx' })
  const collisionFingerprint = fingerprint(collisionFile)
  const beforeCollision = inventory(dir)
  const code = invoke('rejectPreservedCollision', { refuse: true })
  assert.equal(code, 3, 'Preserved collision refusal code')
  assert.deepEqual(inventory(dir), beforeCollision, 'Preserved collision refusal changed files')
  assert.deepEqual(fingerprint(collisionFile), collisionFingerprint)
  unlinkSync(collisionFile)
}

invoke('installAgain', { language: 'zh-Hant' })
assertMarker({ language: 'zh-Hant' })
languages.push('zh-Hant')
const again = installed('install after removal', dirtyExpected)
assert.deepEqual(again.get(uninstaller), fresh.get(uninstaller))
checkCli()
invoke('removeAgain', { uninstall: again.get(uninstaller) })
checkPreserved()

// Source fixtures, candidate portable and test installer must be untouched.
for (const plan of plans) {
  for (const [name, record] of plan.prior.files)
    assert.deepEqual(
      fingerprint(path.join(plan.prior.base, ...name.split('/'))),
      record,
      plan.name + ' source fixture changed: ' + name,
    )
  if (plan.kind === 'portable') {
    const again = loadPrevious(plan.prior.base)
    assert.deepEqual(again.files, plan.prior.files, plan.name + ' source receipt set changed')
  }
}
const rechecked = verifyPortable(portable)
compare(rechecked.files, current.files, 'Candidate portable source')
assert.deepEqual(fingerprint(output), setup, 'Compiled test installer changed')

console.log(
  JSON.stringify({
    version: current.version,
    testRoot: root,
    output,
    sha256: setup.sha256,
    payloadSha256: current.payloadSha256,
    receiptSha256: current.files.get(receiptName).sha256,
    files: current.files.size - 1,
    overlay: true,
    results,
    languages,
    upgrades,
    uninstallerRetained: exists(path.join(dir, uninstaller)),
  }),
)

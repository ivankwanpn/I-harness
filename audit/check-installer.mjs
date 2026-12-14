// node audit/check-installer.mjs <portable> [--out] <fresh local path>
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
const usage = 'Usage: node audit/check-installer.mjs <portable> [--out] <fresh local directory>'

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
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string', multiple: true } },
  })
  const [app, ...outputs] = [...positionals, ...(values.out ?? [])]
  assert(positionals.length && app && outputs.length === 1, usage)
  const root = absolute(outputs[0])
  assert(
    path.dirname(root) !== path.parse(root).root,
    'Choose a test folder below an existing local directory',
  )
  const portable = absolute(path.resolve(app))
  for (const input of [portable, repo]) {
    assert(!contains(input, root) && !contains(root, input), 'Keep the QA root separate from the inputs')
  }
  return { root, portable }
}

const { root: container, portable } = inputs()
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
  if (contains(root, file)) assert.equal(stat.nlink, 1, 'Hard link in QA tree: ' + file)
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

function verifyPortable() {
  checkDirectory(portable)
  const receiptFile = path.join(portable, receiptName)
  assert(exists(receiptFile), 'Expected a portable directory with ' + receiptName)
  checkDirectory(portable, true)
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'))
  const { version } = JSON.parse(readFileSync(path.join(repo, 'apps/desktop/package.json'), 'utf8'))
  assert.equal(receipt.format, 1)
  assert.equal(receipt.version, version)
  assert.equal(receipt.source.version, version)
  assert.equal(receipt.node.platform, 'win32')
  assert.equal(receipt.node.arch, 'x64')
  assert(Array.isArray(receipt.files))
  const payloadSha256 = createHash('sha256').update(JSON.stringify(receipt.files)).digest('hex')
  assert.equal(receipt.payloadSha256, payloadSha256, 'Incorrect portable payload digest')
  // Only open entries from the real tree, never paths supplied by JSON.
  const files = inventory(portable)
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
  for (const file of [desktop, node, cli]) assert(files.get(file)?.bytes, 'Missing runtime: ' + file)
  for (const name of files.keys())
    assert(path.join(dir, name).length < 260, 'Choose a shorter QA directory for ' + name)
  return { files, version, payloadSha256 }
}

checkDirectory(path.dirname(root))
if (exists(root)) {
  checkDirectory(root)
  assert.equal(readdirSync(root).length, 0, 'QA directory must be empty')
}
const { files: payload, version, payloadSha256 } = verifyPortable()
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
  const stdout = run(process.execPath, args, repo, buildEnv, 900_000)
  assert(!/[\r\n]/.test(stdout), 'Expected a single installer JSON line')
  const result = JSON.parse(stdout)
  assert.equal(result.testOnly, true, 'Refusing a production installer')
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

// Use the raw NSIS command line. _?= consumes the entire unquoted suffix,
// including spaces. Launch directly and read the actual NSIS exit code.
// The read handle denies writes and deletes until that same process exits.
const results = {}
const languages = []
function checkLanguage(tag) {
  const contents = readFileSync(path.join(dir, marker)).toString('utf16le')
  assert(contents.includes('Language=' + tag + '\r\n'))
  languages.push(tag)
}
function invoke(stage, { uninstall, lock, language, refuse = false } = {}) {
  checkRoot()
  assert.deepEqual(fingerprint(owner), proof, 'Test owner marker changed')
  assert.deepEqual(fingerprint(output), setup, 'Test installer changed')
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
      QA_ARGS: uninstall ? '/S _?=' + dir : language ? '/S /LANG=' + language : '/S',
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
}

const keep = new Map()
function installed(stage) {
  const files = inventory(dir)
  const expected = new Map([...payload, ...keep])
  for (const name of [marker, uninstaller]) {
    assert(files.get(name)?.bytes, stage + ' missing ' + name)
    expected.set(name, files.get(name))
  }
  compare(files, expected, stage)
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
  files.set('../shortcuts/I-Harness.lnk', link)
  return files
}

function checkCli() {
  const runtime = path.join(dir, node)
  const args = ['--no-experimental-sqlite', path.join(dir, cli), 'help']
  const help = run(runtime, args, home, { ...env, PATH: path.dirname(runtime) })
  assert.match(help, /^ih-neo ask\b/m)
  assert.match(help, /^ih-neo typecheck\b/m)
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
installed('install')
checkLanguage('zh-Hans')
checkCli()

checkRoot()
for (const name of ['qa-keep.txt', 'resources/app/qa-keep.txt']) {
  const file = path.join(dir, name)
  writeFileSync(file, 'Synthetic user file ' + name + '\r\n', { flag: 'wx' })
  keep.set(name, fingerprint(file))
}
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
  assert(readFileSync(path.join(dir, marker)).toString('utf16le').includes('State=Preserved'))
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
assert.equal(readFileSync(path.join(retained, path.basename(foreign)), 'utf8'), original)
assert.deepEqual(fingerprint(output), setup, 'Compiled test installer changed')
console.log(
  JSON.stringify({
    version,
    testRoot: root,
    output,
    sha256: setup.sha256,
    payloadSha256,
    files: payload.size - 1,
    results,
    languages,
    uninstallerRetained: remaining.has(uninstaller),
  }),
)

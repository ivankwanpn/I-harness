// node audit/check-installer.mjs <portable> [--previous <same-version portable>] [--out] <fresh local path>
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
const usage =
  'Usage: node audit/check-installer.mjs <portable> [--previous <portable>] [--out] <fresh local directory>'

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
  assert(!values.previous || (values.previous.length === 1 && values.previous[0]), usage)
  const root = absolute(outputs[0])
  assert(
    path.dirname(root) !== path.parse(root).root,
    'Choose a test folder below an existing local directory',
  )
  const portable = absolute(path.resolve(app))
  const previous = values.previous && absolute(path.resolve(values.previous[0]))
  if (previous)
    assert(!contains(portable, previous) && !contains(previous, portable), 'Use two separate portables')
  for (const input of [portable, previous, repo].filter(Boolean)) {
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

const { version } = JSON.parse(readFileSync(path.join(repo, 'apps/desktop/package.json'), 'utf8'))
const digestList = (items) => createHash('sha256').update(JSON.stringify(items)).digest('hex')

function verifyPortable(base) {
  checkDirectory(base)
  const receiptFile = path.join(base, receiptName)
  assert(exists(receiptFile), 'Expected a portable directory with ' + receiptName)
  checkDirectory(base, true)
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'))
  assert.equal(receipt.format, 1)
  assert.equal(receipt.version, version)
  assert.equal(receipt.source.version, version)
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
  assert.equal(JSON.parse(readFileSync(path.join(base, pkg), 'utf8')).version, version)
  for (const name of files.keys())
    assert(path.join(dir, name).length < 260, 'Choose a shorter QA directory for ' + name)
  // NSIS Layout includes the receipt. Payload is the digest of its file list only.
  return { files, payloadSha256, layout: digestList([...files.keys()].sort()) }
}

checkDirectory(path.dirname(root))
if (exists(root)) {
  checkDirectory(root)
  assert.equal(readdirSync(root).length, 0, 'QA directory must be empty')
}
const current = verifyPortable(portable)
const { files: payload, payloadSha256, layout } = current
const prior = previous && verifyPortable(previous)
const changed = []
let retired, added
if (prior) {
  // Verify the published release independently of the installer's migration table.
  const oldOnly = [...prior.files.keys()].filter((name) => !payload.has(name))
  const newOnly = [...payload.keys()].filter((name) => !prior.files.has(name))
  if (version === '0.2.0') {
    assert.equal(prior.layout, 'da8c5a075f593347b9238735d63d172664129c2e8563608797c1bcec517d0417')
    assert.equal(prior.payloadSha256, 'f0b09e6db91a88323968fd93f40176783d0cb282311ecdc5d256f92a0eef258f')
    assert.equal(prior.files.size, 3081, 'Expected the original 0.2.0 payload and receipt')
    assert.deepEqual(oldOnly, ['resources/app/src/shared-QTCIZYZL.mjs'])
    assert.equal(newOnly.length, 1, 'Expected a single new shared bundle')
    assert.match(newOnly[0], /^resources\/app\/src\/shared-[A-Z0-9]{8}\.mjs$/)
  }
  if (prior.layout !== layout) {
    assert(oldOnly.length === 1 && newOnly.length === 1, 'Review unexpected installer layout changes')
    retired = oldOnly[0]
    added = newOnly[0]
    assert.equal(path.posix.dirname(retired), path.posix.dirname(added), 'Expected a rename in place')
    assert.notEqual(retired.toLowerCase(), added.toLowerCase(), 'Expected distinct Windows paths')
  }
  for (const [name, file] of prior.files) {
    if (name !== receiptName && name !== retired && file.sha256 !== payload.get(name).sha256)
      changed.push(name)
  }
  assert(changed.length || retired, 'Expected a payload change besides the receipt')
  assert.notEqual(prior.payloadSha256, payloadSha256)
}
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
  const contents = readFileSync(path.join(dir, marker)).toString('utf16le')
  assert(contents.includes('Language=' + tag + '\r\n'))
  languages.push(tag)
}

// Use the raw NSIS command line. _?= consumes the entire unquoted suffix,
// including spaces. Launch directly and read the actual NSIS exit code.
// The read handle denies writes and deletes until that same process exits.
function invoke(stage, { uninstall, lock, language, refuse = false, stopBeforePayload = false } = {}) {
  checkRoot()
  assert.deepEqual(fingerprint(owner), proof, 'Test owner marker changed')
  assert.deepEqual(fingerprint(output), setup, 'Test installer changed')
  if (stopBeforePayload) {
    assert(prior && version === '0.2.0' && !uninstall && refuse, 'Expected an isolated upgrade')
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
}

const keep = new Map()
function installed(stage, expectedPayload = payload) {
  const files = inventory(dir)
  const expected = new Map([...expectedPayload, ...keep])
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
  files.set(shortcutEntry, link)
  return files
}

function checkCli() {
  const runtime = path.join(dir, node)
  const args = ['--no-experimental-sqlite', path.join(dir, cli), 'help']
  const help = run(runtime, args, home, { ...env, PATH: path.dirname(runtime) })
  assert.match(help, /^ih-neo ask\b/m)
  assert.match(help, /^ih-neo typecheck\b/m)
}

function checkUpgradeMarker(app, language = 'zh-Hans', updating = false) {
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
      'Version=' + version,
      'Layout=' + app.layout,
      'Payload=' + app.payloadSha256,
      ...(updating ? ['State=Updating'] : []),
    ].sort(),
    'Incorrect installed marker',
  )
  return text
}

function checkUpgrade(fresh) {
  seedSettings()
  checkRoot()
  // Only replace verified QA files. Always create a new file first so that no
  // in-place write can propagate through a hard link to either portable.
  function replace(name, create, expected = fresh.get(name)) {
    const target = path.join(dir, name)
    assert(contains(dir, target) && fresh.has(name))
    assert.deepEqual(fingerprint(target), expected, 'Unexpected upgrade target: ' + name)
    const staged = path.join(temp, 'previous.tmp')
    create(staged)
    renameSync(staged, target)
  }
  function putMarker(text, expected) {
    replace(marker, (file) => writeFileSync(file, text, { encoding: 'utf16le', flag: 'wx' }), expected)
  }
  function rejectMixed(stage, app, wrongPayload) {
    // Leave the complete matching layout in place and vary only its payload ID.
    const text = checkUpgradeMarker(app)
    const original = fingerprint(path.join(dir, marker))
    putMarker(text.replace('\r\nPayload=' + app.payloadSha256, '\r\nPayload=' + wrongPayload), original)
    checkUpgradeMarker({ ...app, payloadSha256: wrongPayload })
    const mixed = installed(stage + ' fixture', app.files)
    // The file inventory covers contents. Include empty directories in this check too.
    const entries = digestList(readdirSync(dir, { recursive: true }).sort())
    invoke(stage, { refuse: true })
    assert.equal(results[stage], 3, 'Expected rejection of mixed marker: ' + stage)
    compare(installed(stage, app.files), mixed, stage)
    assert.equal(digestList(readdirSync(dir, { recursive: true }).sort()), entries, stage + ' changed paths')
    putMarker(text, mixed.get(marker))
    assert.deepEqual(fingerprint(path.join(dir, marker)), original)
  }
  function restorePrevious() {
    checkDirectory(previous, true)
    checkRoot()
    const ini = checkUpgradeMarker(current)
    for (const name of [...changed, receiptName]) {
      replace(name, (file) => copyFileSync(path.join(previous, name), file, constants.COPYFILE_EXCL))
    }
    putMarker(
      ini
        .replace('\r\nLayout=' + layout, '\r\nLayout=' + prior.layout)
        .replace('\r\nPayload=' + payloadSha256, '\r\nPayload=' + prior.payloadSha256),
    )
    // A portable has no uninstaller. Use inert bytes so a skipped WriteUninstaller is detectable.
    replace(uninstaller, (file) => writeFileSync(file, 'Previous test uninstaller\r\n', { flag: 'wx' }))
    checkUpgradeMarker(prior)
  }

  if (version === '0.2.0') rejectMixed('rejectNewLayoutOldPayload', current, prior.payloadSha256)
  restorePrevious()
  if (retired) {
    const oldFile = path.join(dir, retired)
    assert(contains(dir, oldFile) && !exists(oldFile), 'Unexpected old bundle destination')
    copyFileSync(path.join(previous, retired), oldFile, constants.COPYFILE_EXCL)

    // In the old layout the new bundle path belongs to the user. Check the
    // entire installation before moving only our synthetic collision aside.
    replace(added, (file) => writeFileSync(file, '// Unrelated user module\r\n', { flag: 'wx' }))
    const collision = path.join(dir, added)
    const foreignFile = fingerprint(collision)
    assert.notDeepEqual(foreignFile, payload.get(added))
    const occupied = new Map(prior.files).set(added, foreignFile)
    const original = installed('previous with collision', occupied)
    invoke('rejectUpgradeCollision', { refuse: true })
    assert.equal(results.rejectUpgradeCollision, 3, 'Expected an unowned destination to block the upgrade')
    compare(installed('rejectUpgradeCollision', occupied), original, 'Upgrade collision')
    const saved = path.join(retained, 'collision.mjs')
    assert(!exists(saved))
    renameSync(collision, saved)
    assert.deepEqual(fingerprint(saved), foreignFile)
  }

  if (version === '0.2.0') rejectMixed('rejectOldLayoutWrongPayload', prior, payloadSha256)
  const before = installed('previous', prior.files)
  assert.notDeepEqual(before.get(uninstaller), fresh.get(uninstaller))

  function rejectLocked(stage, lock) {
    invoke(stage, { lock, refuse: true })
    assert.equal(results[stage], 4, 'Expected the locked payload to block the upgrade: ' + lock)
    compare(installed(stage, prior.files), before, stage)
  }
  // A lock on a file being replaced must also prevent early deletion of the retired bundle.
  rejectLocked('rejectLockedUpgrade', changed.at(-1) ?? receiptName)
  if (retired) rejectLocked('rejectLockedRetired', retired)

  // No /LANG override. Reinstall must carry the old language into the new marker.
  invoke('upgrade')
  if (retired) assert(!exists(path.join(dir, retired)), 'Upgrade left the old bundle: ' + retired)
  const after = installed('upgrade')
  for (const name of [marker, uninstaller])
    assert.deepEqual(after.get(name), fresh.get(name), 'Upgrade did not restore ' + name)
  checkCli()

  if (version !== '0.2.0') return
  // Recreate the old tree in the same token-bound installation for a separate recovery run.
  restorePrevious()
  const oldFile = path.join(dir, retired)
  assert(contains(dir, oldFile) && !exists(oldFile), 'Expected the retired bundle to be absent')
  replace(added, (file) => copyFileSync(path.join(previous, retired), file, constants.COPYFILE_EXCL))
  renameSync(path.join(dir, added), oldFile)
  const ready = installed('previous before interruption', prior.files)
  assert.notDeepEqual(ready.get(uninstaller), fresh.get(uninstaller))

  const language = 'zh-Hant'
  invoke('stopBeforePayload', { stopBeforePayload: true, language, refuse: true })
  assert.equal(results.stopBeforePayload, 5, 'Expected simulated setup write failure')
  const stopped = installed('interrupted upgrade', prior.files)
  checkUpgradeMarker(current, language, true)
  assert(!exists(path.join(dir, added)), 'Setup wrote the new bundle before the interruption')
  // Only the marker and uninstaller may have changed. Include the old receipt and shortcut.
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

  const destination = path.join(dir, added)
  const occupied = path.join(retained, 'interrupted-collision.mjs')
  assert(!exists(occupied) && !exists(destination))
  writeFileSync(destination, '// Created after setup stopped\r\n', { flag: 'wx' })
  const foreign = fingerprint(destination)
  const conflict = new Map(prior.files).set(added, foreign)
  const afterStop = installed('interrupted with collision', conflict)
  invoke('rejectResumeCollision', { refuse: true })
  assert.equal(results.rejectResumeCollision, 3)
  compare(installed('rejectResumeCollision', conflict), afterStop, 'Interrupted upgrade collision')
  renameSync(destination, occupied)
  assert.deepEqual(fingerprint(occupied), foreign)
  // A later interruption can also leave the correct new bundle in place.
  copyFileSync(path.join(portable, added), destination, constants.COPYFILE_EXCL)
  assert.deepEqual(fingerprint(destination), payload.get(added))

  // Retry without overriding the saved language.
  invoke('resumeUpgrade')
  const recovered = installed('resumeUpgrade')
  checkUpgradeMarker(current, language)
  assert(!exists(oldFile), 'Recovery left the old bundle: ' + retired)
  assert.deepEqual(recovered.get(uninstaller), fresh.get(uninstaller), 'Recovery changed the uninstaller')
  checkCli()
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
const extras = ['qa-keep.txt', 'resources/app/qa-keep.txt']
if (retired) extras.push(path.posix.join(path.posix.dirname(retired), 'shared-QAKEEPAA.mjs'))
for (const name of extras) {
  assert(!prior?.files.has(name) && !payload.has(name), 'QA fixture conflicts with payload: ' + name)
  const file = path.join(dir, name)
  writeFileSync(file, 'Synthetic user file ' + name + '\r\n', { flag: 'wx' })
  keep.set(name, fingerprint(file))
}
if (prior) checkUpgrade(fresh)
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
if (prior) {
  compare(verifyPortable(previous).files, prior.files, 'Previous portable source')
  compare(verifyPortable(portable).files, payload, 'New portable source')
}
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
    ...(prior && {
      upgrade: {
        previousPayloadSha256: prior.payloadSha256,
        previousReceiptSha256: prior.files.get(receiptName).sha256,
        previousLayout: prior.layout,
        layout,
        changedFiles: changed.length,
        retired,
        added,
        preservedSettings: settings.size,
      },
    }),
    uninstallerRetained: remaining.has(uninstaller),
  }),
)

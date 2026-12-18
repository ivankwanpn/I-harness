import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const run = promisify(execFile)
const desktop = fileURLToPath(new URL('../', import.meta.url))
const receiptName = 'portable-receipt.json'
const sha = (value) => createHash('sha256').update(value).digest('hex')
const json = async (file) => JSON.parse(await readFile(file, 'utf8'))
export async function sha256File(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

const releaseVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/

/** Parse a semver release string into its display, numeric core and Windows quad forms. */
export function parseReleaseVersion(version) {
  assert.equal(typeof version, 'string', 'Expected a release version string')
  const match = releaseVersionPattern.exec(version)
  assert(match, 'Expected x.y.z with an optional semantic prerelease suffix: ' + version)
  const parts = [match[1], match[2], match[3]]
  assert(
    parts.every((part) => Number(part) <= 65535),
    'Version components exceed the Windows numeric version range',
  )
  return { version, core: parts.join('.'), quad: [...parts, '0'].join('.') }
}

export function validateName(name) {
  assert(typeof name === 'string' && name.length > 0, 'Empty payload path')
  for (const part of name.split('/')) {
    assert(/^[-\w. @+()[\]$]+$/.test(part) && !/[. ]$/.test(part), 'Invalid payload path: ' + name)
    assert(!/^(?:aux|con|prn|nul|lpt[0-9]|com[0-9])(?:\.|$)/i.test(part), 'Reserved device name')
  }
  assert(!/^(?:uninstall\.exe|\.ih-neo-install\.ini)(?:\/|$)/i.test(name), 'Reserved installer file')
}

export async function inspectApplication(appDir, version) {
  const base = await realpath(appDir)
  const manifest = await json(path.join(base, receiptName))
  assert.equal(manifest.format, 1)
  assert.equal(manifest.version, version)
  assert.equal(manifest.source.version, version)
  assert.equal(manifest.source.dirty, false, 'Build the portable from committed sources')
  assert.match(manifest.source.commit, /^[0-9a-f]{40}$/)
  assert.equal(manifest.node.platform, 'win32')
  assert.equal(manifest.node.arch, 'x64')
  assert.equal(manifest.payloadSha256, sha(JSON.stringify(manifest.files)))
  const files = new Map()
  const names = new Set()
  const directories = new Set()
  let total = 0
  for (const item of manifest.files) {
    validateName(item.path)
    const key = item.path.toLowerCase()
    assert(!names.has(key) && key !== receiptName, 'Duplicate payload entry')
    names.add(key)
    files.set(item.path, item)
    total += item.bytes
  }
  assert.equal(total, manifest.bytes)
  for (const file of [
    'I-Harness.exe',
    'resources/app/package.json',
    'resources/app/cli.mjs',
    'resources/app/src/worker.ps1',
    'resources/node/node.exe',
  ])
    assert(files.get(file)?.bytes, 'Missing required file ' + file)
  const seen = new Set()
  // Walk real directories. Do not open a filename obtained solely from the receipt.
  async function visit(folder) {
    for (const dirent of await readdir(folder, { withFileTypes: true })) {
      const absolute = path.join(folder, dirent.name)
      const name = path.relative(base, absolute).split(path.sep).join('/')
      validateName(name)
      const info = await lstat(absolute)
      if (info.isDirectory() && !info.isSymbolicLink()) {
        directories.add(name)
        await visit(absolute)
      } else {
        assert(info.isFile() && !info.isSymbolicLink(), 'Unexpected filesystem entry: ' + name)
        if (name === receiptName) continue
        const expected = files.get(name)
        assert(expected, 'Untracked file in the application: ' + name)
        assert.equal(info.size, expected.bytes, name)
        assert.equal(await sha256File(absolute), expected.sha256, 'File mismatch: ' + name)
        seen.add(name)
      }
    }
  }
  await visit(base)
  assert.equal(seen.size, files.size, 'Missing payload files')
  assert.equal((await json(path.join(base, 'resources/app/package.json'))).version, version)
  const receipt = path.join(base, receiptName)
  const payload = [...files.keys(), receiptName].sort()
  return {
    base,
    version: manifest.version,
    payload,
    files,
    directories: [...directories].sort(),
    total: total + (await lstat(receipt)).size,
    layout: sha(JSON.stringify(payload)),
    payloadId: manifest.payloadSha256,
    receiptSha256: await sha256File(receipt),
    source: manifest.source,
  }
}

function safePath(file) {
  const absolute = path.resolve(file)
  assert(
    /^[A-Za-z]:\\/.test(absolute) && !/[$"%\r\n]/.test(absolute),
    'Choose a local path without NSIS metacharacters',
  )
  return absolute
}
async function compiler(override) {
  const places = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
  // NSIS also installs a forwarder above Bin. Await the compiler itself so
  // staging files stay in place through the final compression and CRC pass.
  const candidates = override
    ? [override]
    : places.flatMap((p) => [
        path.join(p, 'NSIS', 'Bin', 'makensis.exe'),
        path.join(p, 'NSIS', 'makensis.exe'),
      ])
  for (const candidate of candidates) {
    const exe = safePath(candidate)
    if (!(await lstat(exe).catch(() => null))?.isFile()) continue
    const version = (await run(exe, ['/VERSION'], { windowsHide: true })).stdout.trim()
    assert(/^v?3\.\d+/.test(version), 'NSIS 3 required')
    return { exe, version }
  }
  throw Error('Install NSIS 3 or supply the full path with --nsis')
}

/**
 * Build the file lists for an unrestricted overlay installation. Setup writes
 * this build's complete payload over an existing owned installation and never
 * cleans up files from a previous version: unknown, modified and obsolete files
 * remain untouched. The uninstaller removes only this build's current payload.
 */
export function includeLists(app) {
  const runtime = (name) =>
    name
      .split('/')
      .join('\\')
      .replaceAll('$', () => '$$')
  const checks = (prefix) =>
    [
      ...app.directories.map((d) => 'Push "$INSTDIR\\' + runtime(d) + '"\nCall ' + prefix + 'CheckDirectory'),
      ...app.payload.map((p) => 'Push "$INSTDIR\\' + runtime(p) + '"\nCall ' + prefix + 'CheckFile'),
    ].join('\n')
  const install = []
  let output
  for (const file of app.payload) {
    const dir = path.posix.dirname(file)
    if (output !== dir) {
      output = dir
      install.push(
        'SetOutPath "$INSTDIR' + (dir === '.' ? '' : '\\' + runtime(dir)) + '"',
        '!insertmacro CheckError',
      )
    }
    const leaf = runtime(path.posix.basename(file))
    const source = path.join(app.base, file)
    install.push('File "/oname=' + leaf + '" "' + source + '"', '!insertmacro CheckError')
  }
  const remove = app.payload.map((p) => 'Delete "$INSTDIR\\' + runtime(p) + '"\n!insertmacro CheckError')
  const folders = app.directories.toReversed().map((p) => 'RMDir "$INSTDIR\\' + runtime(p) + '"')
  return {
    CHECK_INSTALL: checks(''),
    CHECK_UNINSTALL: checks('un.'),
    INSTALL_FILES: install.join('\n'),
    DELETE_FILES: remove.join('\n'),
    DELETE_DIRECTORIES: folders.join('\n'),
  }
}

export async function buildInstaller({ appDir, outDir, nsis, testRoot }) {
  assert(process.platform === 'win32' && process.arch === 'x64', 'Windows x64 is required')
  const { version } = await json(path.join(desktop, 'package.json'))
  const release = parseReleaseVersion(version)
  const make = await compiler(nsis)
  const app = await inspectApplication(safePath(appDir), version)
  safePath(app.base)
  const out = safePath(outDir)
  assert(
    !path
      .resolve(out)
      .toLowerCase()
      .startsWith(app.base.toLowerCase() + '\\') && out.toLowerCase() !== app.base.toLowerCase(),
    'Output must be outside the application',
  )
  await mkdir(out, { recursive: true })
  assert.equal(path.relative(await realpath(out), out), '', 'Use a physical output directory')
  const testing = testRoot !== undefined
  const file = (testing ? 'I-Harness-Test-Setup-' : 'I-Harness-Setup-') + version + '.exe'
  const output = path.join(out, file)
  assert(
    !(await lstat(output).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })),
    'Refusing to overwrite an installer',
  )
  const maxRoot = Math.min(
    ...app.payload.map((p) => 258 - p.length),
    ...app.directories.map((p) => 247 - p.length),
  )
  const processHelper = safePath(path.join(desktop, 'installer/close-running.ps1'))
  assert((await lstat(processHelper).catch(() => null))?.isFile(), 'Missing installer process helper')
  const defs = {
    APP_VERSION: version,
    APP_VERSION_CORE: release.core,
    APP_VERSION_QUAD: release.quad,
    PAYLOAD_ID: app.payloadId,
    LAYOUT_ID: app.layout,
    SIZE_KIB: Math.ceil(app.total / 1024),
    MAX_ROOT: maxRoot,
    PROCESS_HELPER: processHelper,
  }
  if (testing) {
    assert.equal(path.relative(out, safePath(testRoot)), '', 'Test output and root must coincide')
    assert.equal((await readdir(out)).length, 0, 'An isolated installer needs an empty test directory')
    assert(path.join(out, 'I-Harness').length <= maxRoot, 'Test root is too long')
    defs.TEST_TOKEN = randomBytes(16).toString('hex')
    defs.TEST_ROOT = out
    await writeFile(
      path.join(out, '.ih-setup-test-owner.ini'),
      '[Test]\r\nToken=' + defs.TEST_TOKEN + '\r\n',
      { flag: 'wx' },
    )
  }
  const stage = await mkdtempDisposable(path.join(out, '.nsis-'))
  const identity = await lstat(stage.path, { bigint: true })
  try {
    for (const [key, body] of Object.entries(includeLists(app))) {
      defs[key] = path.join(stage.path, key + '.nsh')
      await writeFile(defs[key], body + '\n', { flag: 'wx' })
    }
    const artifact = path.join(stage.path, file)
    defs.OUTPUT_EXE = artifact
    const args = [
      '/NOCONFIG',
      '/WX',
      '/V2',
      '/INPUTCHARSET',
      'UTF8',
      ...Object.entries(defs).map(([k, v]) => '/D' + k + '=' + v),
      path.join(desktop, 'installer/desktop.nsi'),
    ]
    await run(make.exe, args, { windowsHide: true, maxBuffer: 2000000 })
    const sha256 = await sha256File(artifact)
    await copyFile(artifact, output, constants.COPYFILE_EXCL)
    assert.equal(await sha256File(output), sha256)
    return {
      output,
      version,
      numericVersion: release.core,
      windowsVersion: release.quad,
      sha256,
      source: app.source,
      files: app.payload.length,
      payloadSha256: app.payloadId,
      receiptSha256: app.receiptSha256,
      maxRoot,
      compiler: make.version,
      testOnly: testing,
      ...(testing && { testRoot: out }),
    }
  } finally {
    const now = await lstat(stage.path, { bigint: true })
    assert(
      now.isDirectory() &&
        !now.isSymbolicLink() &&
        identity.ino === now.ino &&
        identity.dev === now.dev &&
        path.relative(out, path.dirname(await realpath(stage.path))) === '',
      'Temporary directory changed',
    )
    await stage.remove()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = { type: 'string' }
  const { values } = parseArgs({
    options: { 'app-dir': value, 'out-dir': value, nsis: value, 'test-root': value },
  })
  assert(values['app-dir'] && values['out-dir'], 'Supply --app-dir PORTABLE and --out-dir OUTPUT')
  try {
    console.log(
      JSON.stringify(
        await buildInstaller({
          appDir: values['app-dir'],
          outDir: values['out-dir'],
          nsis: values.nsis,
          testRoot: values['test-root'],
        }),
      ),
    )
  } catch (e) {
    console.error(e.stderr?.trim() || e.stdout?.trim() || e.message)
    process.exitCode = 1
  }
}

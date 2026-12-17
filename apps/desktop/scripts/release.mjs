// Package a clean, already-assembled Windows x64 portable as release assets:
// portable ZIP, NSIS Setup, release manifest and SHA-256 checksums.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import {
  buildInstaller,
  inspectApplication,
  parseReleaseVersion,
  sha256File,
} from './build-installer.mjs'

const run = promisify(execFile)
const desktop = fileURLToPath(new URL('../', import.meta.url))
const receiptName = 'portable-receipt.json'

function safePath(file) {
  const absolute = path.resolve(file)
  assert(
    /^[A-Za-z]:\\/.test(absolute) && !/[$"%\r\n]/.test(absolute),
    'Choose a local path without NSIS metacharacters',
  )
  return absolute
}

async function exists(file) {
  return Boolean(await lstat(file).catch((error) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  }))
}

export async function packageRelease({ portable, out, nsis, notes }) {
  assert(process.platform === 'win32' && process.arch === 'x64', 'Windows x64 is required')
  const { version } = JSON.parse(await readFile(path.join(desktop, 'package.json'), 'utf8'))
  const release = parseReleaseVersion(version)
  const app = await inspectApplication(safePath(portable), version)
  assert.equal(path.basename(app.base), 'I-Harness', 'The portable folder must be named I-Harness')
  const outDir = safePath(out)
  assert(
    outDir.toLowerCase() !== app.base.toLowerCase() &&
      !outDir.toLowerCase().startsWith(app.base.toLowerCase() + '\\'),
    'Release output must be outside the application',
  )
  if (await exists(outDir)) {
    const info = await lstat(outDir)
    assert(info.isDirectory() && !info.isSymbolicLink(), 'Release output must be a physical directory')
    assert.equal((await readdir(outDir)).length, 0, 'Release output directory must be empty')
  } else {
    await mkdir(path.dirname(outDir), { recursive: true })
    assert.equal(path.relative(await realpath(path.dirname(outDir)), path.dirname(outDir)), '')
    await mkdir(outDir)
  }

  const zipName = `I-Harness-${version}-windows-x64-portable.zip`
  const setupName = `I-Harness-Setup-${version}.exe`
  const manifestName = 'release-manifest.json'
  const sumsName = 'SHA256SUMS.txt'
  const zipFile = path.join(outDir, zipName)
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  await run(
    tar,
    ['-a', '-cf', zipFile, '-C', path.dirname(app.base), path.basename(app.base)],
    { windowsHide: true, maxBuffer: 2_000_000 },
  )
  const listed = (await run(tar, ['-tf', zipFile], { windowsHide: true, maxBuffer: 64_000_000 })).stdout
    .split(/\r?\n/)
    .filter(Boolean)
  assert(listed.length > 0, 'Portable ZIP is empty')
  for (const entry of listed) {
    assert(
      entry === 'I-Harness/' || entry.startsWith('I-Harness/'),
      'Portable ZIP entry escaped its root: ' + entry,
    )
    assert(!entry.split('/').includes('..'), 'Portable ZIP contains a parent path')
  }
  assert(
    listed.some((entry) => entry === 'I-Harness/I-Harness.exe'),
    'Portable ZIP is missing I-Harness.exe',
  )
  const zipSha256 = await sha256File(zipFile)
  const zipBytes = (await lstat(zipFile)).size

  const installer = await buildInstaller({ appDir: app.base, outDir, ...(nsis ? { nsis } : {}) })
  assert.equal(installer.output, path.join(outDir, setupName))
  assert.equal(installer.version, version)
  assert.equal(installer.source.commit, app.source.commit)
  assert.equal(installer.source.dirty, false)

  const receipt = JSON.parse(await readFile(path.join(app.base, receiptName), 'utf8'))
  const manifest = {
    schemaVersion: 1,
    product: 'I-Harness',
    version,
    channel: release.version.includes('-') ? 'prerelease' : 'stable',
    platform: 'win32',
    arch: 'x64',
    signed: false,
    tag: `v${version}`,
    sourceCommit: app.source.commit,
    packagedProductCommit: app.source.commit,
    sourceDirty: app.source.dirty,
    electronVersion: receipt.electron,
    nodeVersion: receipt.node.version,
    payloadId: app.payloadId,
    receiptSha256: app.receiptSha256,
    payloadFiles: app.payload.length - 1,
    filesIncludingReceipt: app.payload.length,
    payloadBytes: receipt.bytes,
    assets: [
      { name: setupName, bytes: (await lstat(installer.output)).size, sha256: installer.sha256 },
      { name: zipName, bytes: zipBytes, sha256: zipSha256 },
    ],
  }
  const manifestFile = path.join(outDir, manifestName)
  const manifestBody = Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
  await writeFile(manifestFile, manifestBody, { flag: 'wx' })
  const manifestSha256 = createHash('sha256').update(manifestBody).digest('hex')
  const sumsBody = [
    `${installer.sha256}  ${setupName}`,
    `${zipSha256}  ${zipName}`,
    `${manifestSha256}  ${manifestName}`,
    '',
  ].join('\n')
  await writeFile(path.join(outDir, sumsName), sumsBody, { flag: 'wx' })
  const sumsSha256 = createHash('sha256').update(sumsBody).digest('hex')

  let notesUpdated = false
  if (notes) {
    const notesFile = safePath(notes)
    const original = await readFile(notesFile, 'utf8')
    const filled = original
      .replaceAll('{{SETUP_SHA256}}', installer.sha256)
      .replaceAll('{{PORTABLE_ZIP_SHA256}}', zipSha256)
      .replaceAll('{{RELEASE_MANIFEST_SHA256}}', manifestSha256)
      .replaceAll('{{SHA256SUMS_SHA256}}', sumsSha256)
    assert(!/\{\{(?:SETUP|PORTABLE_ZIP|RELEASE_MANIFEST|SHA256SUMS)_SHA256\}\}/.test(filled), 'Unresolved release notes checksum placeholder')
    if (filled !== original) {
      await writeFile(notesFile, filled)
      notesUpdated = true
    }
  }

  return {
    version,
    numericVersion: release.core,
    windowsVersion: release.quad,
    outputDirectory: outDir,
    sourceCommit: app.source.commit,
    artifacts: [
      { name: setupName, bytes: (await lstat(installer.output)).size, sha256: installer.sha256 },
      { name: zipName, bytes: zipBytes, sha256: zipSha256 },
      { name: manifestName, bytes: manifestBody.length, sha256: manifestSha256 },
      { name: sumsName, bytes: Buffer.byteLength(sumsBody), sha256: sumsSha256 },
    ],
    notesUpdated,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = { type: 'string' }
  const { values } = parseArgs({
    options: { portable: value, out: value, nsis: value, notes: value },
  })
  assert(
    values.portable && values.out,
    'Supply --portable PORTABLE (clean committed build) and --out OUTPUT',
  )
  try {
    console.log(JSON.stringify(await packageRelease(values)))
  } catch (error) {
    console.error(error.stderr?.trim() || error.stdout?.trim() || error.message)
    process.exitCode = 1
  }
}

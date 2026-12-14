import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { checked, fail } from './errors.ts'
import { absolutePath, directoryInfo, readRegular, regular, unchanged } from './files.ts'
import { digest, savedRelease } from './release.ts'
import type { NodeInstallHost, NodeInstallation, NodeRelease } from './types.ts'

async function bundledNpm(directory: string, release: NodeRelease, signal: AbortSignal) {
  const root = path.join(directory, 'npm')
  const hash = createHash('sha256')
  let remainingBytes = 128 * 1024 * 1024
  let remainingEntries = 20_000
  let hasManifest = false
  let hasCli = false
  let hasLibrary = false

  async function walk(folder: string, prefix: string) {
    signal.throwIfAborted()
    await directoryInfo(folder)
    const entries = await readdir(folder, { withFileTypes: true })
    remainingEntries -= entries.length
    if (remainingEntries < 0) fail('TOO_LARGE')
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const relative = prefix + entry.name
      const file = path.join(folder, entry.name)
      if (entry.isDirectory()) {
        await walk(file, relative + '/')
        continue
      }
      if (!entry.isFile()) fail('INVALID_INSTALLATION')
      const bytes = await readRegular(file, remainingBytes, signal)
      remainingBytes -= bytes.length
      // Include paths and fixed-length content digests so boundaries are unambiguous.
      hash.update(relative).update('\0').update(createHash('sha256').update(bytes).digest())
      if (relative === 'package.json') {
        if (bytes.length > 64 * 1024) fail('INVALID_INSTALLATION')
        const pkg = JSON.parse(bytes.toString('utf8'))
        hasManifest =
          pkg?.name === 'npm' && pkg.version === release.npmVersion && pkg.bin?.npm === 'bin/npm-cli.js'
      }
      if (relative === 'bin/npm-cli.js') hasCli = bytes.length > 0
      if (relative === 'lib/cli.js') hasLibrary = bytes.length > 0
    }
  }

  await walk(root, '')
  if (!hasManifest || !hasCli || !hasLibrary) fail('INVALID_INSTALLATION')
  return Object.freeze({ cli: path.join(root, 'bin/npm-cli.js'), treeSha256: hash.digest('hex') })
}

export async function measure(
  host: NodeInstallHost,
  directory: string,
  release: NodeRelease,
  signal: AbortSignal,
  pin?: { sha256: string; treeSha256: string },
): Promise<NodeInstallation> {
  return checked(signal, 'INVALID_INSTALLATION', async () => {
    await directoryInfo(directory)
    const bin = path.join(directory, 'bin')
    await directoryInfo(bin)
    if ((await readdir(directory)).length !== 2 || (await readdir(bin)).length !== 1)
      fail('INVALID_INSTALLATION')
    const file = path.join(bin, 'node')
    const stats = await regular(file)
    if (!stats.size || (process.platform !== 'win32' && !(stats.mode & 0o100n))) fail('INVALID_INSTALLATION')
    const npm = await bundledNpm(directory, release, signal)
    if (pin && pin.treeSha256 !== npm.treeSha256) fail('INVALID_INSTALLATION')
    signal.throwIfAborted()
    const inspected = await host.inspect(file, signal, pin?.sha256)
    signal.throwIfAborted()
    const { platform, arch, machine, sha256 } = inspected
    if (
      platform !== 'linux' ||
      arch !== release.arch ||
      machine !== (arch === 'x64' ? 62 : 183) ||
      !absolutePath(inspected.file) ||
      path.relative(inspected.file, file) !== '' ||
      !digest(sha256) ||
      (pin && sha256 !== pin.sha256) ||
      !unchanged(stats, await regular(file))
    )
      fail('INVALID_INSTALLATION')
    const node = Object.freeze({ file, platform, arch, machine, sha256 })
    return Object.freeze({ directory, release, node, npm })
  })
}

/** Rebuild all paths from the trusted destination. Never follow file paths supplied in a receipt. */
export async function reopen(
  host: NodeInstallHost,
  saved: NodeInstallation,
  signal: AbortSignal,
): Promise<NodeInstallation> {
  signal.throwIfAborted()
  try {
    const { directory, node, npm } = saved
    const pin = { sha256: node.sha256, treeSha256: npm.treeSha256 }
    const release = savedRelease(saved.release)
    if (
      !absolutePath(directory) ||
      node.file !== path.join(directory, 'bin/node') ||
      node.platform !== 'linux' ||
      node.arch !== release.arch ||
      node.machine !== (release.arch === 'x64' ? 62 : 183) ||
      !digest(pin.sha256) ||
      npm.cli !== path.join(directory, 'npm/bin/npm-cli.js') ||
      !digest(pin.treeSha256)
    )
      fail('INVALID_INSTALLATION')
    return await measure(host, directory, release, signal, pin)
  } catch {
    signal.throwIfAborted()
    fail('INVALID_INSTALLATION')
  }
}

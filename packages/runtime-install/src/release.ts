import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { resolve } from 'node:path'
import { checked, fail } from './errors.ts'
import { absolutePath, readRegular } from './files.ts'
import type { NodeInstallHost, NodeInstallRequest, NodeRelease, NodeSource } from './types.ts'

const dist = 'https://nodejs.org/dist/'
const versionPattern = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/
const maxArchive = 128 * 1024 * 1024

export function digest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function artifact({ version, arch, format = 'tar.xz' }: NodeInstallRequest | NodeRelease) {
  if (typeof version !== 'string') fail('INVALID_REQUEST')
  const number = version.replace(/^v/, '')
  if (
    !versionPattern.test(number) ||
    (arch !== 'x64' && arch !== 'arm64') ||
    (format !== 'tar.xz' && format !== 'tar.gz')
  )
    fail('INVALID_REQUEST')
  const root = `node-v${number}-linux-${arch}`
  const archiveName = `${root}.${format}`
  return {
    version: number,
    arch,
    format,
    root,
    archiveName,
    url: `${dist}v${number}/${archiveName}`,
  } as const
}

function release(info: ReturnType<typeof artifact>, npmVersion: unknown, sha256: unknown): NodeRelease {
  if (typeof npmVersion !== 'string' || !versionPattern.test(npmVersion) || !digest(sha256))
    fail('INVALID_RELEASE')
  return Object.freeze({ ...info, npmVersion, sha256 })
}

export function savedRelease(saved: NodeRelease): NodeRelease {
  const info = artifact(saved)
  if (Object.entries(info).some(([key, value]) => saved[key as keyof NodeRelease] !== value))
    fail('INVALID_INSTALLATION')
  return release(info, saved.npmVersion, saved.sha256)
}

export function selection(request: NodeInstallRequest) {
  if (!request || typeof request !== 'object') fail('INVALID_REQUEST')
  const { source, directory } = request
  const kind = source?.kind
  if (
    !absolutePath(directory, { allowTrailingSeparator: true }) ||
    Object.keys(request).some((k) => !['directory', 'source', 'version', 'arch', 'format'].includes(k)) ||
    (kind !== 'official' && kind !== 'local') ||
    Object.keys(source).some((k) => k !== 'kind' && !(kind === 'local' && k === 'file'))
  )
    fail('INVALID_REQUEST')
  const chosen: NodeSource = kind === 'local' ? { kind, file: source.file } : { kind }
  if (chosen.kind === 'local' && !absolutePath(chosen.file)) fail('INVALID_LOCAL_FILE')
  return { info: artifact(request), source: Object.freeze(chosen), directory: resolve(directory) }
}

async function official(host: NodeInstallHost, url: string, limit: number, signal: AbortSignal) {
  return checked(signal, 'SOURCE_UNAVAILABLE', async () => {
    const response = await host.fetchOfficial(url, { redirect: 'error', signal })
    const body = response.body
    if (
      signal.aborted ||
      !body ||
      response.status !== 200 ||
      response.redirected ||
      (response.url && response.url !== url)
    ) {
      await body?.cancel()
      fail('SOURCE_UNAVAILABLE')
    }
    if (Number(response.headers.get('content-length')) > limit) {
      await body.cancel()
      fail('TOO_LARGE')
    }
    const reader = body.getReader()
    const abort = addAbortListener(signal, () => {
      void reader.cancel().catch(() => {})
    })
    try {
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        signal.throwIfAborted()
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > limit) {
          await reader.cancel()
          fail('TOO_LARGE')
        }
        if (value.byteLength) chunks.push(value)
      }
      if (!size) fail('SOURCE_UNAVAILABLE')
      return Buffer.concat(chunks, size)
    } finally {
      abort[Symbol.dispose]()
      reader.releaseLock()
    }
  })
}

export async function resolveRelease(
  host: NodeInstallHost,
  info: ReturnType<typeof artifact>,
  signal: AbortSignal,
): Promise<NodeRelease> {
  const bytes = await official(host, dist + 'index.json', 2 * 1024 * 1024, signal)
  const index: unknown = JSON.parse(bytes.toString('utf8'))
  if (!Array.isArray(index)) fail('INVALID_RELEASE')
  const matches = index.filter((entry) => entry?.version === 'v' + info.version)
  const row = matches[0]
  if (
    matches.length !== 1 ||
    !Array.isArray(row.files) ||
    !row.files.includes('linux-' + info.arch) ||
    typeof row.npm !== 'string' ||
    !versionPattern.test(row.npm)
  )
    fail('INVALID_RELEASE')

  const sums = await official(host, `${dist}v${info.version}/SHASUMS256.txt`, 64 * 1024, signal)
  let sha256: string | undefined
  for (const line of sums.toString('utf8').split(/\r?\n/)) {
    if (!line) continue
    const match = /^([a-f0-9]{64})[ \t]+\*?(\S+)$/.exec(line)
    if (!match) fail('INVALID_RELEASE')
    if (match[2] !== info.archiveName) continue
    if (sha256 !== undefined) fail('INVALID_RELEASE')
    sha256 = match[1]
  }
  return release(info, row.npm, sha256)
}

export async function verifiedArchive(
  host: NodeInstallHost,
  source: NodeSource,
  release: NodeRelease,
  signal: AbortSignal,
) {
  const bytes =
    source.kind === 'official'
      ? await official(host, release.url, maxArchive, signal)
      : await checked(signal, 'INVALID_LOCAL_FILE', () => readRegular(source.file, maxArchive, signal))
  if (!bytes.length || createHash('sha256').update(bytes).digest('hex') !== release.sha256)
    fail('CHECKSUM_MISMATCH')
  return bytes
}

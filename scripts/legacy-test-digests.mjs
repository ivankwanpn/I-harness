import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const qa = (file) =>
  /(?:^|\/)(?:tests?|e2e|__tests__|fixtures)\//.test(file) || /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(file)
export const source = (file) => /\.(?:[cm]?[jt]sx?|py)$/.test(file)
export const legacyModule = (file) =>
  source(file) && file.startsWith('baseline/') && (qa(file) || file.startsWith('baseline/scripts/'))
export const digest = (data) => createHash('sha256').update(data.replaceAll('\r\n', '\n').trim()).digest('hex')

// Rebuild with node scripts/legacy-test-digests.mjs in a Neo repository containing this commit.
// Only the generator needs the original baseline tree. Tests use the checked-in digests.
function snapshot() {
  const revision = '80618eeb08fd5cf82a8be7646f828f50ace97c7f'
  const git = (args, input) =>
    execFileSync('git', args, {
      cwd: new URL('../', import.meta.url),
      input,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    })
  const ids = git(['ls-tree', '-r', '-z', '--format=%(objectname)%x09%(path)', revision, 'baseline'])
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.split('\t'))
    .filter(([, file]) => legacyModule(file))
    .map(([id]) => id)
  if (!ids.length) throw new Error('Missing legacy QA modules')

  // Git reports byte lengths, so decode each blob only after locating its boundaries.
  const blobs = git(['cat-file', '--batch'], ids.join('\n') + '\n')
  const hashes = new Set()
  let offset = 0
  for (const id of ids) {
    const end = blobs.indexOf(10, offset)
    const [oid, type, size] = blobs.toString('ascii', offset, end).split(' ')
    const start = end + 1
    offset = start + Number(size)
    if (oid !== id || type !== 'blob' || blobs[offset] !== 10) throw new Error('Invalid legacy blob')
    hashes.add(digest(blobs.toString('utf8', start, offset)))
    offset++
  }
  return [...hashes].sort()
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const fixture = new URL('../test/fixtures/legacy-module-digests.json', import.meta.url)
  writeFileSync(fixture, JSON.stringify(snapshot(), null, 2) + '\n')
}

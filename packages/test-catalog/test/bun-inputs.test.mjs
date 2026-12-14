import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { identifyTestInputs, testInputFingerprint } from '@ih-neo/test-catalog'

function fingerprint(files, algorithm = 'sha1') {
  const inputs = identifyTestInputs(Object.keys(files)).map((path) => {
    const bytes = files[path]
    const oid = createHash(algorithm)
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex')
    return { path, oid }
  })
  return testInputFingerprint(inputs)
}

const manifest = { 'package.json': Buffer.from('{}') }
const text = Buffer.from('{"lockfileVersion":1}\n')
const binary = Buffer.from([0x00, 0xff, 0x80])

test.each([
  ['bun.lock', text],
  ['bun.lockb', binary],
])('selects %s as the only lock and preserves its workspace path', (name, bytes) => {
  expect(identifyTestInputs(['package.json', name])).toEqual([name, 'package.json'])
  const a = 'apps/a/' + name
  const b = 'apps/b/' + name
  expect(identifyTestInputs([b, a, a])).toEqual([a, b])
  expect(fingerprint({ [a]: bytes })).not.toBe(fingerprint({ [b]: bytes }))
})

test.each(['sha1', 'sha256'])('tracks both Bun locks by exact Git blob bytes with %s', (algorithm) => {
  const files = { ...manifest, 'bun.lock': text, 'bun.lockb': binary }
  const before = fingerprint(files, algorithm)
  const crlf = Buffer.from('{"lockfileVersion":1}\r\n')
  // These distinct bytes would decode to the same UTF-8 replacement characters.
  const changed = Buffer.from([0x00, 0xfe, 0x80])
  expect(fingerprint({ ...files, 'bun.lock': crlf }, algorithm)).not.toBe(before)
  expect(fingerprint({ ...files, 'bun.lockb': changed }, algorithm)).not.toBe(before)
  expect(fingerprint({ ...manifest, 'bun.lock': text }, algorithm)).not.toBe(before)
  expect(fingerprint({ ...manifest, 'bun.lockb': binary }, algorithm)).not.toBe(before)
})

test('a Bun lock change invalidates the fingerprint even with an npm lock', () => {
  const files = { ...manifest, 'package-lock.json': Buffer.from('{}'), 'bun.lock': text }
  expect(fingerprint({ ...files, 'bun.lock': Buffer.from('{}') })).not.toBe(fingerprint(files))
})

test('lookalikes and ignored trees do not supply a Bun lock', () => {
  const ignored = ['bun.lock.bak', 'bun.lockb.tmp', 'BUN.LOCK', '../bun.lock', 'node_modules/a/bun.lockb']
  expect(identifyTestInputs(['package.json', ...ignored])).toEqual(['package.json'])
  expect(fingerprint(manifest)).toBe(fingerprint({ ...manifest, 'node_modules/a/bun.lockb': binary }))
})

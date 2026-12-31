import assert from 'node:assert/strict'
import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'

const targets = [
  ['THIRD_PARTY_NOTICES', 1],
  ['apps/desktop/installer/README.md', 16],
  ['apps/desktop/package.json', 1],
  ['apps/desktop/test/release-upgrade.test.mjs', 1],
]
const rc = /^((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})-neo-rc\.(0|[1-9]\d*)$/
const { O_RDONLY, O_RDWR, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants

function replacement(bytes, count, from, to) {
  assert(isUtf8(bytes), 'expected UTF-8')
  const text = bytes.toString()
  assert(!text.includes(to), `already contains ${to}`)
  let found = 0
  const next = text.replaceAll(from, (match, offset) => {
    // Allow the tag, installer, ZIP and notes affixes, not parts of longer versions.
    const left = /(?:^|[^\w.+-])(?:v|I-Harness-(?:Setup-)?)?$/.test(text.slice(0, offset))
    const right = /^(?:\.exe|\.md|-windows-x64-portable\.zip)?(?:$|[^\w.+-])/.test(text.slice(offset + match.length))
    assert(left && right, `version substring collision at ${from}`)
    found += 1
    return to
  })
  assert(found === count, `expected ${count} occurrences of ${from}, found ${found}`)
  return Buffer.from(next)
}

function inspectPath(root, name) {
  let file = root
  for (const part of name.split('/')) {
    assert(fs.lstatSync(file).isDirectory(), `linked or invalid directory: ${file}`)
    file = path.join(file, part)
  }
  const info = fs.lstatSync(file, { bigint: true })
  assert(info.isFile() && info.nlink === 1n, 'expected a single-link regular file')
  return info
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino
const unchanged = (a, b) =>
  sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

function readOrUpdate(root, name, change) {
  const info = inspectPath(root, name)
  const flags = (change ? O_RDWR : O_RDONLY) | O_NOFOLLOW | O_NONBLOCK
  const fd = fs.openSync(path.join(root, name), flags)
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    assert(opened.isFile() && opened.nlink === 1n && sameFile(info, opened), 'file changed while opening')
    const bytes = fs.readFileSync(fd)
    assert(
      unchanged(info, inspectPath(root, name)) && BigInt(bytes.length) === info.size,
      'file changed while reading',
    )
    if (change) {
      assert(unchanged(info, change.info) && bytes.equals(change.bytes), 'file changed since preflight')
      // Increasing canonical RCs never shrink. Overwrite at zero on the checked descriptor without truncating.
      const { next } = change
      assert(fs.writeSync(fd, next, 0, next.length, 0) === next.length, 'short write')
    }
    return { info, bytes }
  } finally {
    fs.closeSync(fd)
  }
}

// Keep the checked paths and byte snapshots private to this plan. There is no cross-file rollback.
export function prepareReleaseUpdate(root, from, to) {
  const oldRC = rc.exec(from)
  const newRC = rc.exec(to)
  assert(oldRC && newRC, 'expected x.y.z-neo-rc.N versions')
  assert(oldRC[1] === newRC[1] && BigInt(oldRC[2]) < BigInt(newRC[2]), 'expected an increasing RC on the same version')
  assert(oldRC[1].split('.').every((n) => Number(n) <= 65535), 'version exceeds the Windows numeric range')
  assert(!from.includes(to) && !to.includes(from), 'version substring collision')

  const plan = targets.map(([name, count]) => {
    try {
      const snapshot = readOrUpdate(root, name)
      return { name, ...snapshot, next: replacement(snapshot.bytes, count, from, to) }
    } catch (error) {
      throw Error(`Preflight failed at ${name}: ${error.message}. No files written.`)
    }
  })
  return function write() {
    const completed = []
    for (const change of plan) {
      const { name, info, next } = change
      try {
        readOrUpdate(root, name, change)
        const result = readOrUpdate(root, name)
        assert(sameFile(info, result.info) && next.equals(result.bytes), 'read-back mismatch')
        completed.push(name)
      } catch (error) {
        throw Error(
          `Stopped at ${name}: ${error.message}. Inspect this file; no rollback.\n` +
          `Verified ${completed.length}/${plan.length}: ${completed.join(', ') || 'none'}`,
        )
      }
    }
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    const [from, to, flag] = args
    assert(args.length === 2 || (args.length === 3 && flag === '--write'),
      'Usage: node scripts/update-release-version.mjs FROM TO [--write]')
    const write = prepareReleaseUpdate(path.resolve(import.meta.dirname, '..'), from, to)
    if (flag === '--write') write()
    console.log(`${flag ? 'Updated' : 'Dry run'}: ${from} -> ${to}`)
    for (const [name, count] of targets) console.log(`${name}: ${count}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

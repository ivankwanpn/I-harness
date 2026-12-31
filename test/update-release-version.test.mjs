import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { prepareReleaseUpdate } from '../scripts/update-release-version.mjs'

const from = '1.2.3-neo-rc.9'
const to = '1.2.3-neo-rc.10'
const notice = 'THIRD_PARTY_NOTICES'
const installer = 'apps/desktop/installer/README.md'
const manifest = 'apps/desktop/package.json'
const upgrade = 'apps/desktop/test/release-upgrade.test.mjs'

function contents(version) {
  return {
    [notice]: `\uFEFFI-Harness v${version} | Windows x64\r\n`,
    [installer]: [
      `[v${version}](tag/v${version})`,
      `[Setup](download/v${version}/I-Harness-Setup-${version}.exe)`,
      `[ZIP](download/v${version}/I-Harness-${version}-windows-x64-portable.zip)`,
      `[說明](releases/v${version}.md#english) \`${version}\`\r\n`,
    ].join('\r\n').repeat(2),
    [manifest]: `{\r\n\t"name": "desktop", "version" : "${version}"\r\n}`,
    [upgrade]: `const releaseVersion = '${version}'\nconst stable = '1.2.2'\n`,
    'README.md': `Outside the allowlist: ${from} and ${to}\n`,
  }
}
const before = contents(from)
const after = contents(to)

function fixture() {
  const temp = fs.mkdtempDisposableSync(path.join(tmpdir(), 'ih-neo-version-'))
  onTestFinished(() => temp.remove())
  const file = (name) => path.join(temp.path, name)
  for (const [name, text] of Object.entries(before)) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true })
    fs.writeFileSync(file(name), text)
  }
  const read = () =>
    Object.fromEntries(Object.keys(before).map((name) => [name, fs.readFileSync(file(name), 'utf8')]))
  // Exercise the actual CLI, but never point it at the checkout or rely on the caller's cwd.
  const script = file('scripts/update-release-version.mjs')
  fs.mkdirSync(path.dirname(script))
  fs.copyFileSync(new URL('../scripts/update-release-version.mjs', import.meta.url), script)
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    windowsHide: true,
  })
  return { root: temp.path, file, read, run }
}

it('previews by default and writes only the 19 replacements, preserving BOM, CRLF and final newlines', () => {
  const { run, read } = fixture()
  const preview = run(from, to)
  expect(preview.status, preview.stderr).toBe(0)
  expect(preview.stdout).toContain('Dry run')
  expect(preview.stdout).toContain(`${installer}: 16`)
  expect(read()).toEqual(before)

  const result = run(from, to, '--write')
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('Updated')
  expect(read()).toEqual(after)
})

it('requires exactly two versions with at most one trailing --write', () => {
  const { run, read } = fixture()
  for (const args of [[from], ['--write', from, to], [from, to, '--force'], [from, to, '--write', '--write']]) {
    const result = run(...args)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Usage:')
  }
  expect(read()).toEqual(before)
})

it.each([
  [from, from, /increasing/],
  [from, '1.2.3-neo-rc.8', /increasing/],
  [from, '1.2.4-neo-rc.10', /same version/],
  [`v${from}`, to, /expected x.y.z/],
  [from, '1.2.3-neo-rc.010', /expected x.y.z/],
  [from, `${to}.local.1`, /expected x.y.z/],
  [from, `${from}0`, /substring collision/],
])('rejects unsupported versions %s -> %s', (oldVersion, newVersion, reason) => {
  const { root } = fixture()
  expect(() => prepareReleaseUpdate(root, oldVersion, newVersion)).toThrow(reason)
})

it('preflights even the last file for a mixed version before any writes in either mode', () => {
  const { file, read, run } = fixture()
  fs.appendFileSync(file(upgrade), `// ${to}\n`)
  const original = read()
  for (const args of [[from, to], [from, to, '--write']]) {
    const result = run(...args)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`${upgrade}: already contains ${to}`)
    expect(read()).toEqual(original)
  }
})

it.each([
  [installer, `${from} `.repeat(15), /expected 16.*found 15/],
  [manifest, `${from} ${from}`, /expected 1.*found 2/],
  [upgrade, 'no version', /expected 1.*found 0/],
  [notice, `1${from}`, /substring collision/],
  [notice, `${from}0`, /substring collision/],
  [upgrade, `${from}.local.1`, /substring collision/],
  [upgrade, `${from}+build`, /substring collision/],
])('rejects unexpected counts or partial tokens in %s: %s', (name, text, reason) => {
  const { root, file } = fixture()
  fs.writeFileSync(file(name), text)
  expect(() => prepareReleaseUpdate(root, from, to)).toThrow(reason)
})

it('rejects a linked parent even if the destination has exactly the expected contents', () => {
  const { root, file, read } = fixture()
  const dir = path.dirname(file(upgrade))
  fs.renameSync(dir, file('elsewhere'))
  fs.symlinkSync(file('elsewhere'), dir, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => prepareReleaseUpdate(root, from, to)).toThrow(/linked or invalid directory/)
  expect(read()).toEqual(before)
})

it.skipIf(process.platform === 'win32')('rejects a symlink at the target itself', () => {
  const { root, file } = fixture()
  fs.renameSync(file(notice), file('elsewhere'))
  fs.symlinkSync(file('elsewhere'), file(notice))
  expect(() => prepareReleaseUpdate(root, from, to)).toThrow(/single-link regular file/)
})

it('checks for new hard links again just before writing', () => {
  const { root, file, read } = fixture()
  const write = prepareReleaseUpdate(root, from, to)
  fs.linkSync(file(notice), file('alias'))
  expect(write).toThrow(/single-link regular file/)
  expect(read()).toEqual(before)
})

it('stops on a stale file, reports the verified prefix and preserves the concurrent edit and later files', () => {
  const { root, file, read } = fixture()
  const write = prepareReleaseUpdate(root, from, to)
  const edited = before[manifest].replace('desktop', 'changed')
  fs.writeFileSync(file(manifest), edited)
  expect(write).toThrow(/package\.json: file changed since preflight.*Verified 2\/4: THIRD_PARTY_NOTICES, apps\/desktop\/installer\/README\.md/s)
  expect(read()).toEqual({ ...before, [notice]: after[notice], [installer]: after[installer], [manifest]: edited })
})

it('does not count a write until read-back matches every byte, including non-version text', () => {
  const { root, read } = fixture()
  const write = prepareReleaseUpdate(root, from, to)
  const originalWrite = fs.writeSync
  const spy = vi.spyOn(fs, 'writeSync').mockImplementationOnce((fd, bytes, ...args) => {
    const damaged = Buffer.from(bytes)
    damaged[damaged.length - 1] = 0x21
    return originalWrite(fd, damaged, ...args)
  })
  try {
    expect(write).toThrow(/THIRD_PARTY_NOTICES: read-back mismatch.*Verified 0\/4/s)
  } finally {
    spy.mockRestore()
  }
  expect(read()).toEqual({ ...before, [notice]: after[notice].slice(0, -1) + '!' })
})

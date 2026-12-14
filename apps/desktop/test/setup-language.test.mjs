import { constants, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'

const helper = readFileSync(new URL('../src/setup-language.cjs', import.meta.url), 'utf8')
const preload = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
const user = 'I-Harness.Neo.User.v1'
const qa = 'I-Harness.Test.0123456789abcdef0123456789abcdef'
const ini = (owner, language) => '[Install]\r\nOwner=' + owner + '\r\nLanguage=' + language + '\r\n'

// Keep even the symlink and replacement cases entirely in memory.
function marker(bytes, overrides = {}) {
  const info = { dev: 1n, ino: 2n, nlink: 1n, size: BigInt(bytes.length), isFile: () => true }
  const fs = {
    constants,
    lstatSync: () => info,
    openSync: vi.fn(() => 3),
    fstatSync: () => info,
    readSync: vi.fn((fd, target) => bytes.copy(target)),
    closeSync: vi.fn(),
    ...overrides,
  }
  const module = { exports: {} }
  runInNewContext(helper, { module, Buffer, require: (name) => (name === 'node:fs' ? fs : undefined) })
  return { fs, read: module.exports.readInstallMarker }
}

function bridge(argv) {
  const world = {}
  const contextBridge = { exposeInMainWorld: (key, value) => (world[key] = value) }
  runInNewContext(preload, { process: { argv }, require: () => ({ contextBridge }) })
  return world.neo
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('reads Unicode production and ASCII QA markers, preserving the installed flag without a language', () => {
  for (const [owner, encoding] of [
    [user, 'utf16le'],
    [qa, 'ascii'],
  ]) {
    for (const language of ['zh-Hant', 'zh-Hans', 'en']) {
      const bom = encoding === 'utf16le' ? '\ufeff' : ''
      const { read, fs } = marker(Buffer.from(bom + ini(owner, language), encoding))
      expect(read('marker')).toEqual({ installed: true, language })
      expect(fs.closeSync).toHaveBeenCalledWith(3)
    }
  }
  expect(marker(Buffer.from('[Install]\nOwner=' + user)).read('marker')).toEqual({
    installed: true,
    language: 'zh-Hant',
  })
})

it('ignores untrusted, ambiguous or malformed language choices', () => {
  for (const content of [
    ini('Other', 'en'),
    ini(qa.slice(0, -1), 'en'),
    ini(qa.slice(0, -1) + 'F', 'en'),
    ini(user, 'en-US'),
    ini(user, 'en') + 'Language=zh-Hans',
    ini(user, 'en') + 'Owner=Other',
    ini(user, 'en').replace('[Install]', '[Other]'),
    '[Install]\nOwner=' + user + '\n[Other]\nLanguage=en',
    Buffer.from(ini(user, 'en'), 'utf16le'),
    Buffer.concat([Buffer.from('\ufeff' + ini(user, 'en'), 'utf16le'), Buffer.of(0)]),
  ]) {
    expect(marker(Buffer.from(content)).read('marker').language).toBe('zh-Hant')
  }
})

it('skips dev, missing, linked and oversized files and rejects replacement before reading', () => {
  const bytes = Buffer.from(ini(user, 'en'))
  const absent = marker(bytes, {
    lstatSync: vi.fn(() => {
      throw Error('missing')
    }),
  })
  expect(absent.read(false)).toEqual({ installed: false, language: 'zh-Hant' })
  expect(absent.fs.lstatSync).not.toHaveBeenCalled()
  expect(absent.read('marker')).toEqual({ installed: false, language: 'zh-Hant' })
  const link = marker(bytes, { lstatSync: () => ({ isFile: () => false }) })
  const large = marker(Buffer.alloc(4097))
  for (const { read, fs } of [link, large]) {
    expect(read('marker').language).toBe('zh-Hant')
    expect(fs.openSync).not.toHaveBeenCalled()
  }
  const changed = marker(bytes, { fstatSync: () => ({ dev: 1n, ino: 3n, size: BigInt(bytes.length) }) })
  expect(changed.read('marker').language).toBe('zh-Hant')
  expect(changed.fs.readSync).not.toHaveBeenCalled()
  expect(changed.fs.closeSync).toHaveBeenCalledWith(3)
})

it('uses the setup language for the first label and after clearing preferences', async () => {
  const neo = bridge(['app', '--ih-setup-language=en', '--other=value'])
  expect(neo.argv).toBeUndefined()
  expect(bridge(['--ih-setup-language=en-US']).setupLanguage).toBe('zh-Hant')
  expect(bridge([]).setupLanguage).toBe('zh-Hant')
  const prefs = new Map()
  const storage = {
    getItem: (key) => prefs.get(key) ?? null,
    setItem: (key, value) => prefs.set(key, value),
  }
  vi.stubGlobal('window', Object.assign(new EventTarget(), { neo }))
  vi.stubGlobal('document', { documentElement: {} })
  vi.stubGlobal('localStorage', storage)
  const ui = await import('../src/ui-language.mjs')
  expect(ui.ui('開啟工作區')).toBe('Open workspace')
  const dispose = ui.initializeLanguage()
  expect(document.documentElement.lang).toBe('en')
  expect(prefs.size).toBe(0)
  for (const key of [ui.preferenceKey, null]) {
    ui.setLanguage('zh-Hans')
    expect(ui.ui('開啟工作區')).toBe('打开工作区')
    prefs.clear()
    window.dispatchEvent(Object.assign(new Event('storage'), { key }))
    expect(ui.locale()).toBe('en')
    expect(document.documentElement.lang).toBe('en')
  }
  dispose()
})

it('honors saved Traditional Chinese and falls back to setup if storage is unavailable', async () => {
  const neo = bridge(['--ih-setup-language=zh-Hans'])
  vi.stubGlobal('window', Object.assign(new EventTarget(), { neo }))
  vi.stubGlobal('localStorage', { getItem: () => 'zh-Hant' })
  const ui = await import('../src/ui-language.mjs')
  expect(ui.locale()).toBe('zh-Hant')
  vi.stubGlobal('localStorage', {
    getItem() {
      throw Error('unavailable')
    },
  })
  const dispose = ui.initializeLanguage()
  expect(ui.locale()).toBe('zh-Hans')
  dispose()
})

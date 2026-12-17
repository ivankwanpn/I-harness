import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { beforeAll, expect, it, onTestFinished } from 'vitest'
import { protectWindowsPath } from '@ih-neo/private-files'
import {
  CredentialRefError,
  CredentialShadowedError,
  createCredentialStore,
  createProviderAuthResolver,
} from '@ih-neo/credential-refs'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const posix = process.platform !== 'win32'
const winIt = posix ? it.skip : it

beforeAll(() => {
  const tsc = require.resolve('typescript/lib/tsc.js')
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: packageRoot, encoding: 'utf8', windowsHide: true })
}, 30000)

async function scratch() {
  const dir = await fsp.mkdtempDisposable(join(tmpdir(), 'neo-credential-refs-'))
  onTestFinished(() => dir.remove())
  return dir.path
}

function storeAt(root, options = {}) {
  const warnings = []
  const documentPath = join(root, 'credentials.json')
  const store = createCredentialStore(documentPath, {
    env: options.env ?? {},
    warn: options.warn ?? ((message) => warnings.push(message)),
    ...(options.protectWindowsPath && { protectWindowsPath: options.protectWindowsPath }),
  })
  return { store, warnings, documentPath }
}

function powershell(command, env = {}) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
  }).trim()
}

function sddl(target) {
  return powershell(
    'if ([System.IO.Directory]::Exists($env:NEO_ACL_TARGET)) { [System.IO.DirectoryInfo]::new($env:NEO_ACL_TARGET).GetAccessControl().GetSecurityDescriptorSddlForm("Access") } else { [System.IO.FileInfo]::new($env:NEO_ACL_TARGET).GetAccessControl().GetSecurityDescriptorSddlForm("Access") }',
    { NEO_ACL_TARGET: target },
  )
}

function expectOwnerOnlyProtected(value, sid) {
  const match = value.match(/D:([A-Z]*)(.*)$/)
  expect(match).not.toBeNull()
  expect(match[1]).toBe('P')
  const aces = [...match[2].matchAll(/\(([^)]*)\)/g)].map((entry) => entry[1].split(';'))
  expect(aces).toHaveLength(1)
  expect(aces[0][0]).toBe('A')
  expect(aces[0][2]).toContain('FA')
  expect(aces[0][5]).toBe(sid)
}

it('treats a missing document as a silent empty store and does not create it on read or absent unset', async () => {
  const root = await scratch()
  const { store, warnings, documentPath } = storeAt(root, { env: { PRESENT: 'from-env' } })
  expect(store.describe(['PRESENT', 'API_KEY'])).toEqual({
    PRESENT: { configured: true, source: 'env', writable: false },
    API_KEY: { configured: false, source: 'file', writable: true },
  })
  expect(store.resolve('PRESENT')).toBe('from-env')
  expect(store.resolve('API_KEY')).toBeUndefined()
  await store.unset('API_KEY')
  expect(existsSync(documentPath)).toBe(false)
  expect(warnings).toEqual([])
})

it('sets, describes redacted info, resolves internally, unsets and persists the historical pretty-2 refs document', async () => {
  const root = await scratch()
  const { store, warnings, documentPath } = storeAt(root)
  await store.set('API_KEY', 'sk-live-secret-123')
  await store.set('OTHER_KEY', 'other-secret-456')
  const raw = await fsp.readFile(documentPath, 'utf8')
  expect(raw).toBe(JSON.stringify({ refs: { API_KEY: 'sk-live-secret-123', OTHER_KEY: 'other-secret-456' } }, null, 2))
  expect(JSON.parse(raw)).toEqual({ refs: { API_KEY: 'sk-live-secret-123', OTHER_KEY: 'other-secret-456' } })
  expect(raw.endsWith('\n')).toBe(false)

  const info = store.describe(['API_KEY', 'OTHER_KEY', 'MISSING'])
  expect(info).toEqual({
    API_KEY: { configured: true, source: 'file', writable: true },
    OTHER_KEY: { configured: true, source: 'file', writable: true },
    MISSING: { configured: false, source: 'file', writable: true },
  })
  expect(JSON.stringify(info)).not.toContain('sk-live-secret-123')
  expect(JSON.stringify(info)).not.toContain('other-secret-456')
  expect(Object.keys(info.API_KEY)).toEqual(['configured', 'source', 'writable'])
  expect(store.resolve('API_KEY')).toBe('sk-live-secret-123')
  expect(store.resolve('MISSING')).toBeUndefined()

  await store.unset('API_KEY')
  expect(store.resolve('API_KEY')).toBeUndefined()
  expect(JSON.parse(await fsp.readFile(documentPath, 'utf8'))).toEqual({ refs: { OTHER_KEY: 'other-secret-456' } })
  await store.unset('API_KEY')
  await store.unset('OTHER_KEY')
  expect(JSON.parse(await fsp.readFile(documentPath, 'utf8'))).toEqual({ refs: {} })
  expect(warnings).toEqual([])
})

it('preserves existing valid refs, keeps its own store working, and drops unknown top-level fields on rewrite', async () => {
  const root = await scratch()
  const documentPath = join(root, 'credentials.json')
  await fsp.writeFile(
    documentPath,
    JSON.stringify({ version: 7, refs: { KEEP: 'keep-secret', OLD: 'old-secret' }, extra: { nested: true } }),
  )
  const { store, warnings } = storeAt(root)
  await store.set('NEW', 'new-secret')
  expect(JSON.parse(await fsp.readFile(documentPath, 'utf8'))).toEqual({
    refs: { KEEP: 'keep-secret', OLD: 'old-secret', NEW: 'new-secret' },
  })
  expect(store.resolve('KEEP')).toBe('keep-secret')
  expect(store.resolve('OLD')).toBe('old-secret')
  expect(store.resolve('NEW')).toBe('new-secret')
  expect(warnings).toEqual([])
})

it('lets a non-empty env shadow the file, ignores empty/whitespace env, and rejects shadowed writes with stable errors', async () => {
  const root = await scratch()
  const documentPath = join(root, 'credentials.json')
  await fsp.writeFile(documentPath, JSON.stringify({ refs: { BOTH: 'file-value', FILE_ONLY: 'file-only-value', WHITESPACE_ENV: 'stale' } }))
  const { store, warnings } = storeAt(root, {
    env: { BOTH: 'env-value', FILE_ONLY: '', WHITESPACE_ENV: '   ', EMPTY_ENV: ' \t ' },
  })
  expect(store.describe(['BOTH', 'FILE_ONLY', 'WHITESPACE_ENV', 'EMPTY_ENV'])).toEqual({
    BOTH: { configured: true, source: 'env', writable: false },
    FILE_ONLY: { configured: true, source: 'file', writable: true },
    WHITESPACE_ENV: { configured: true, source: 'file', writable: true },
    EMPTY_ENV: { configured: false, source: 'file', writable: true },
  })
  expect(store.resolve('BOTH')).toBe('env-value')
  expect(store.resolve('FILE_ONLY')).toBe('file-only-value')
  expect(store.resolve('WHITESPACE_ENV')).toBe('stale')
  expect(store.resolve('EMPTY_ENV')).toBeUndefined()

  const before = await fsp.readFile(documentPath, 'utf8')
  for (const operation of [() => store.set('BOTH', 'replacement-secret'), () => store.unset('BOTH')]) {
    const error = await operation().then(() => null, (cause) => cause)
    expect(error).toBeInstanceOf(CredentialShadowedError)
    expect(error.name).toBe('CredentialShadowedError')
    expect(error.code).toBe('credential-rejected')
    expect(error.message).toContain('BOTH')
    expect(error.message).not.toContain('replacement-secret')
    expect(error.message).not.toContain('env-value')
    expect(error.message).not.toContain('file-value')
  }
  expect(await fsp.readFile(documentPath, 'utf8')).toBe(before)

  await store.set('EMPTY_ENV', 'now-in-file')
  expect(store.resolve('EMPTY_ENV')).toBe('now-in-file')
  expect(warnings).toEqual([])
})

it('rejects invalid refs and values with stable error names/codes without echoing the supplied secret', async () => {
  const root = await scratch()
  const { store, documentPath } = storeAt(root)
  for (const ref of ['', '1BAD', 'A-B', 'A B', 'bad.ref', null, undefined, 42]) {
    for (const action of [() => store.describe([ref]), () => store.resolve(ref), () => store.set(ref, 'super-secret-value'), () => store.unset(ref)]) {
      const error = await Promise.resolve().then(action).then(() => null, (cause) => cause)
      expect(error).toBeInstanceOf(CredentialRefError)
      expect(error.name).toBe('CredentialRefError')
      expect(error.code).toBe('credential-invalid-ref')
      if (typeof ref === 'string' && ref.length > 0) expect(error.message).not.toContain('super-secret-value')
    }
  }
  for (const value of ['', '   ', '\t\n', 123, null, { secret: 'super-secret-value' }]) {
    const error = await store.set('API_KEY', value).then(() => null, (cause) => cause)
    expect(error).toBeInstanceOf(CredentialRefError)
    expect(error.code).toBe('credential-invalid-ref')
    expect(error.message).not.toContain('super-secret-value')
  }
  expect(existsSync(documentPath)).toBe(false)
})

it('drops empty/non-string entries with key-only warnings and degrades corrupt or non-object documents without leaking secrets', async () => {
  const root = await scratch()
  const documentPath = join(root, 'credentials.json')
  const secret = 'do-not-leak-this-secret-42'
  const cases = [
    ['corrupt JSON', `{"refs":{"API_KEY":"${secret}"`, 'unreadable or corrupt'],
    ['array root', `["${secret}"]`, 'root is not an object'],
    ['string root', JSON.stringify(secret), 'root is not an object'],
    ['null refs', `{"refs":null,"x":"${secret}"}`, 'refs is not an object'],
    ['array refs', `{"refs":["${secret}"]}`, 'refs is not an object'],
  ]
  for (const [label, content, reason] of cases) {
    await fsp.writeFile(documentPath, content)
    const { store, warnings } = storeAt(root)
    expect(store.describe(['API_KEY']), label).toEqual({ API_KEY: { configured: false, source: 'file', writable: true } })
    expect(store.resolve('API_KEY'), label).toBeUndefined()
    expect(warnings.length, label).toBeGreaterThanOrEqual(1)
    for (const message of warnings) {
      expect(message, label).toContain(documentPath)
      expect(message, label).toContain(reason)
      expect(message, label).not.toContain(secret)
    }
  }

  await fsp.writeFile(
    documentPath,
    JSON.stringify({
      refs: {
        GOOD: 'good-secret',
        EMPTY: '   ',
        NUMBER: 123456,
        OBJECT: { nested: 'nested-secret' },
        NULL: null,
      },
    }),
  )
  const { store, warnings } = storeAt(root)
  expect(store.describe(['GOOD', 'EMPTY', 'NUMBER', 'OBJECT', 'NULL'])).toEqual({
    GOOD: { configured: true, source: 'file', writable: true },
    EMPTY: { configured: false, source: 'file', writable: true },
    NUMBER: { configured: false, source: 'file', writable: true },
    OBJECT: { configured: false, source: 'file', writable: true },
    NULL: { configured: false, source: 'file', writable: true },
  })
  expect(store.resolve('GOOD')).toBe('good-secret')
  expect(store.resolve('EMPTY')).toBeUndefined()
  expect(warnings.length).toBeGreaterThanOrEqual(4)
  for (const key of ['EMPTY', 'NUMBER', 'OBJECT', 'NULL']) {
    expect(warnings.some((message) => message.includes(key) && message.includes('dropping entry'))).toBe(true)
  }
  const combined = warnings.join('\n')
  for (const leaked of ['good-secret', 'nested-secret', '123456']) expect(combined).not.toContain(leaked)
  const described = JSON.stringify(store.describe(['GOOD', 'EMPTY', 'NUMBER', 'OBJECT', 'NULL']))
  expect(described).not.toContain('good-secret')
  expect(described).not.toContain('nested-secret')
})

it('degrades a non-file document with a warning and keeps missing-file reads silent', async () => {
  const root = await scratch()
  const directory = join(root, 'credentials.json')
  await fsp.mkdir(directory)
  const { store, warnings } = storeAt(root)
  expect(store.resolve('API_KEY')).toBeUndefined()
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(directory)
  expect(warnings[0]).toContain('is not a regular file')
})

it('reads an unreadable POSIX file as empty with a warning (when the host enforces mode 000)', async () => {
  if (!posix || typeof process.getuid !== 'function' || process.getuid() === 0) return
  const root = await scratch()
  const documentPath = join(root, 'credentials.json')
  await fsp.writeFile(documentPath, JSON.stringify({ refs: { API_KEY: 'unreadable-secret' } }), { mode: 0o600 })
  await fsp.chmod(documentPath, 0o000)
  try {
    const { store, warnings } = storeAt(root)
    if ((await fsp.readFile(documentPath, 'utf8').catch(() => null)) !== null) return
    expect(store.resolve('API_KEY')).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('unreadable or corrupt')
    expect(warnings[0]).not.toContain('unreadable-secret')
  } finally {
    await fsp.chmod(documentPath, 0o600)
  }
})

it('refuses symbolic-link documents on read and write without modifying the link or its target', async (context) => {
  const root = await scratch()
  const target = join(root, 'outside.json')
  const documentPath = join(root, 'credentials.json')
  const outside = JSON.stringify({ refs: { API_KEY: 'outside-target-secret' } })
  await fsp.writeFile(target, outside)
  try {
    await fsp.symlink(target, documentPath)
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
      context.skip()
      return
    }
    throw error
  }
  const { store, warnings } = storeAt(root)
  expect(store.describe(['API_KEY'])).toEqual({ API_KEY: { configured: false, source: 'file', writable: true } })
  expect(store.resolve('API_KEY')).toBeUndefined()
  expect(warnings).toHaveLength(2)
  expect(warnings.join('\n')).toContain('is a symbolic link')
  expect(warnings.join('\n')).not.toContain('outside-target-secret')

  const writeError = await store.set('API_KEY', 'new-secret').then(() => null, (cause) => cause)
  expect(writeError).toBeTruthy()
  expect(writeError.code).toBe('PRIVATE_FILES_SYMLINK')
  await store.unset('API_KEY')
  expect(await fsp.readFile(target, 'utf8')).toBe(outside)
  expect((await fsp.lstat(documentPath)).isSymbolicLink()).toBe(true)
  expect((await fsp.readdir(root)).filter((name) => name.endsWith('.tmp'))).toEqual([])
})

it('serialises concurrent writes per resolved document path so every key survives, and writes private POSIX modes', async () => {
  const root = await scratch()
  const nested = join(root, 'nested')
  const documentPath = join(nested, 'credentials.json')
  const warningsA = []
  const warningsB = []
  const storeA = createCredentialStore(documentPath, { env: {}, warn: (message) => warningsA.push(message) })
  const sub = join(root, 'sub')
  await fsp.mkdir(sub)
  const alternate = join(root, 'sub', '..', 'nested', 'credentials.json')
  const storeB = createCredentialStore(alternate, { env: {}, warn: (message) => warningsB.push(message) })
  const namesA = Array.from({ length: 10 }, (_, index) => `KEY_A_${index}`)
  const namesB = Array.from({ length: 6 }, (_, index) => `KEY_B_${index}`)
  await Promise.all([
    ...namesA.map((name, index) => storeA.set(name, `secret-a-${index}`)),
    ...namesB.map((name, index) => storeB.set(name, `secret-b-${index}`)),
  ])
  for (const [index, name] of namesA.entries()) expect(storeB.resolve(name)).toBe(`secret-a-${index}`)
  for (const [index, name] of namesB.entries()) expect(storeA.resolve(name)).toBe(`secret-b-${index}`)
  const parsed = JSON.parse(await fsp.readFile(documentPath, 'utf8'))
  expect(Object.keys(parsed.refs).sort()).toEqual([...namesA, ...namesB].sort())
  expect(await fsp.readdir(nested)).toEqual(['credentials.json'])
  if (posix) {
    expect((await fsp.stat(documentPath)).mode & 0o7777).toBe(0o600)
    expect((await fsp.stat(nested)).mode & 0o7777).toBe(0o700)
  }
  expect(warningsA).toEqual([])
  expect(warningsB).toEqual([])
})

it('handles ref names that collide with Object.prototype keys as ordinary data', async () => {
  const root = await scratch()
  const { store, warnings, documentPath } = storeAt(root)
  const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty']
  for (const [index, name] of names.entries()) await store.set(name, `value-${index}`)
  for (const [index, name] of names.entries()) expect(store.resolve(name)).toBe(`value-${index}`)
  const info = store.describe(names)
  for (const [index, name] of names.entries()) {
    expect(Object.hasOwn(info, name)).toBe(true)
    expect(info[name]).toEqual({ configured: true, source: 'file', writable: true })
  }
  expect(store.describe(['toString'])).toEqual({ toString: { configured: true, source: 'file', writable: true } })
  const file = JSON.parse(await fsp.readFile(documentPath, 'utf8'))
  expect(Object.keys(file.refs).sort()).toEqual([...names].sort())
  expect(store.resolve('valueOf')).toBeUndefined()
  expect(warnings).toEqual([])
})

it('projects provider auth refs safely without leaking the key through describe', async () => {
  const root = await scratch()
  const { store } = storeAt(root, { env: { ENV_KEY: 'env-secret' } })
  await store.set('FILE_KEY', 'file-secret')
  const resolver = createProviderAuthResolver(store)
  const context = { providerId: 'demo', purpose: 'inference' }
  expect(await resolver.describe({ kind: 'ambient' })).toEqual({ configured: true, source: 'ambient', writable: false })
  expect(await resolver.resolve({ kind: 'ambient' }, context)).toEqual({ kind: 'ambient' })
  expect(await resolver.describe({ kind: 'oauth-account-ref', accountId: 'acct-1' })).toEqual({
    configured: false,
    source: 'oauth',
    writable: false,
  })
  expect(await resolver.resolve({ kind: 'oauth-account-ref', accountId: 'acct-1' }, context)).toBeUndefined()
  expect(await resolver.describe({ kind: 'api-key-ref', ref: 'ENV_KEY' })).toEqual({
    configured: true,
    source: 'env',
    writable: false,
  })
  expect(await resolver.resolve({ kind: 'api-key-ref', ref: 'ENV_KEY' }, context)).toEqual({
    kind: 'api-key',
    value: 'env-secret',
  })
  const fileDescription = await resolver.describe({ kind: 'api-key-ref', ref: 'FILE_KEY' })
  expect(fileDescription).toEqual({ configured: true, source: 'file', writable: true })
  expect(JSON.stringify(fileDescription)).not.toContain('file-secret')
  expect(await resolver.resolve({ kind: 'api-key-ref', ref: 'FILE_KEY' }, context)).toEqual({
    kind: 'api-key',
    value: 'file-secret',
  })
  expect(await resolver.describe({ kind: 'api-key-ref', ref: 'ABSENT_KEY' })).toEqual({
    configured: false,
    source: 'file',
    writable: true,
  })
  expect(await resolver.resolve({ kind: 'api-key-ref', ref: 'ABSENT_KEY' }, context)).toBeUndefined()
})

winIt('protects the saved credential file with a real current-user-only Windows DACL through private-files', async () => {
  const root = await scratch()
  const { store, warnings, documentPath } = storeAt(root)
  await store.set('API_KEY', 'windows-secret')
  const sid = powershell('[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
  expectOwnerOnlyProtected(sddl(documentPath), sid)
  expect(store.resolve('API_KEY')).toBe('windows-secret')
  expect(warnings).toEqual([])
})

winIt('protects the temporary before content is written on Windows', async () => {
  const root = await scratch()
  let observedTemp
  let observedContent
  const warnings = []
  const documentPath = join(root, 'credentials.json')
  const store = createCredentialStore(documentPath, {
    env: {},
    warn: (message) => warnings.push(message),
    async protectWindowsPath(tempPath) {
      observedTemp = tempPath
      observedContent = await fsp.readFile(tempPath, 'utf8')
      await protectWindowsPath(tempPath)
    },
  })
  await store.set('API_KEY', 'windows-secret')
  expect(path.dirname(observedTemp)).toBe(root)
  expect(path.basename(observedTemp)).toMatch(/^\.credentials\.json\.[0-9a-f]{24}\.tmp$/)
  expect(observedContent).toBe('')
  const sid = powershell('[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
  expectOwnerOnlyProtected(sddl(documentPath), sid)
  expect(warnings).toEqual([])
})

winIt('warns through the injected callback and preserves legacy best-effort saving when DACL protection fails', async () => {
  const root = await scratch()
  const { store, warnings, documentPath } = storeAt(root, {
    protectWindowsPath: async () => {
      throw new Error('simulated DACL failure')
    },
  })
  await store.set('API_KEY', 'warning-safe-secret')
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain('could not be ACL-protected')
  expect(warnings[0]).toContain('simulated DACL failure')
  expect(warnings[0]).not.toContain('warning-safe-secret')
  expect(store.resolve('API_KEY')).toBe('warning-safe-secret')
  expect(JSON.parse(await fsp.readFile(documentPath, 'utf8'))).toEqual({ refs: { API_KEY: 'warning-safe-secret' } })
  expect((await fsp.readdir(root)).filter((name) => name.endsWith('.tmp'))).toEqual([])
})

it('runs from raw TypeScript source and the built dist entry under plain Node 24', async () => {
  const root = await scratch()
  const rawEntry = pathToFileURL(join(packageRoot, 'src', 'index.ts')).href
  const rawDocument = join(root, 'raw', 'credentials.json')
  const script = [
    "import assert from 'node:assert/strict'",
    "import fs from 'node:fs/promises'",
    `const api = await import(${JSON.stringify(rawEntry)})`,
    `const store = api.createCredentialStore(${JSON.stringify(rawDocument)}, { env: {} })`,
    "const warnings = []",
    `const warned = api.createCredentialStore(${JSON.stringify(rawDocument)}, { env: {}, warn: (m) => warnings.push(m) })`,
    "assert.deepEqual(warned.describe(['RAW_KEY']), { RAW_KEY: { configured: false, source: 'file', writable: true } })",
    "assert.deepEqual(warnings, [])",
    "await store.set('RAW_KEY', 'raw-secret-value')",
    "assert.deepEqual(store.describe(['RAW_KEY']), { RAW_KEY: { configured: true, source: 'file', writable: true } })",
    "assert.equal(store.resolve('RAW_KEY'), 'raw-secret-value')",
    "assert.equal(JSON.stringify(store.describe(['RAW_KEY'])).includes('raw-secret-value'), false)",
    "assert.deepEqual(JSON.parse(await fs.readFile(" + JSON.stringify(rawDocument) + ", 'utf8')), { refs: { RAW_KEY: 'raw-secret-value' } })",
    "await store.unset('RAW_KEY')",
    "assert.equal(store.resolve('RAW_KEY'), undefined)",
    "const invalid = await store.set('bad-ref', 'hidden-secret').then(() => null, (e) => e)",
    "assert(invalid instanceof api.CredentialRefError && invalid.code === 'credential-invalid-ref')",
  ].join('\n')
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', windowsHide: true })

  const built = await import(pathToFileURL(join(packageRoot, 'dist', 'index.js')).href)
  for (const name of [
    'createCredentialStore',
    'createProviderAuthResolver',
    'CredentialRefError',
    'CredentialShadowedError',
  ]) expect(typeof built[name], name).toBe('function')
  const distDocument = join(root, 'dist', 'credentials.json')
  const store = built.createCredentialStore(distDocument, { env: {} })
  await store.set('DIST_KEY', 'dist-secret')
  expect(store.resolve('DIST_KEY')).toBe('dist-secret')
  expect(readFileSync(distDocument, 'utf8')).toBe(JSON.stringify({ refs: { DIST_KEY: 'dist-secret' } }, null, 2))
})

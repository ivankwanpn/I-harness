import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { beforeAll, expect, it } from 'vitest'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)

beforeAll(() => {
  const tsc = require.resolve('typescript/lib/tsc.js')
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
}, 30000)

it('builds a dependency-free executable ESM entry with declarations', async () => {
  const built = await import(pathToFileURL(join(packageRoot, 'dist', 'index.js')).href)
  for (const name of [
    'CuaError',
    'NativeError',
    'ConsentStore',
    'assertMethod',
    'createComputerUseRegistry',
    'createConsentPort',
    'createCua',
    'decideInputGap',
    'disruptionLevel',
    'isSystemInputMethod',
    'normalizeInputGap',
    'normalizeModifiers',
    'resolveWindowPoint',
    'systemInputAvailable',
  ]) {
    expect(typeof built[name], name).toBe('function')
  }
  expect(built.KEYBOARD_METHODS).toEqual(['typeText', 'paste', 'pressKey', 'sendKeyEvent'])
  expect(built.SYSTEM_INPUT_METHODS).toEqual([
    'mouseMove',
    'toggleMouse',
    'click',
    'drag',
    'pressKey',
    'sendKeyEvent',
  ])
  expect(built.ALWAYS_SYSTEM_INPUT_METHODS).toEqual(['typeText', 'paste', 'scroll'])
  expect(built.isSystemInputMethod('typeText')).toBe(true)
  expect(built.isSystemInputMethod('click')).toBe(false)
  expect(built.isSystemInputMethod('click', true)).toBe(true)

  // Importing and using the pure core creates no provider, approval or OS side effect.
  const registry = built.createComputerUseRegistry()
  expect(registry.provider).toBeUndefined()
  const store = new built.ConsentStore()
  expect(store.authorize({ id: 'app-1', name: 'Example' }, { conversationId: 'c1' })).toEqual({
    decision: 'ask',
  })
  expect(
    built.resolveWindowPoint(
      { window: { width: 200, height: 100 }, observed: true },
      { x: 500, y: 500, relative: true },
    ),
  ).toEqual({ x: 100, y: 50 })

  const source = readFileSync(join(packageRoot, 'dist', 'index.js'), 'utf8')
  expect(source).not.toMatch(/@ih-neo|@i-harness|node:/)
  const declarations = readFileSync(join(packageRoot, 'dist', 'index.d.ts'), 'utf8')
  expect(declarations).toContain('createCua')
  expect(declarations).toContain('NativeCuaPort')
  expect(declarations).toContain('ALWAYS_SYSTEM_INPUT_METHODS')
  expect(declarations).toContain('isSystemInputMethod')
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  expect(manifest.dependencies).toBeUndefined()
  expect(manifest.files).toEqual(['dist', 'LICENSE-DSH'])
  expect(existsSync(join(packageRoot, 'LICENSE-DSH'))).toBe(true)
})

it('runs the built entry under a fresh Node process without loading TypeScript sources', () => {
  const script = [
    "const api = await import('./dist/index.js')",
    "const registry = api.createComputerUseRegistry()",
    "const store = new api.ConsentStore()",
    "const released = registry.register('example')",
    'const before = registry.provider',
    'released()',
    "const answer = store.authorize({ id: 'app-1', name: 'Example' }, { conversationId: 'c1' })",
    'console.log(JSON.stringify({ before, after: registry.provider ?? null, answer }))',
  ].join('\n')
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  expect(JSON.parse(output.trim())).toEqual({
    before: 'example',
    after: null,
    answer: { decision: 'ask' },
  })
})

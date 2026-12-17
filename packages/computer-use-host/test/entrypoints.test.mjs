import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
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

it('builds an executable ESM entry and declarations with only the core public dependency', async () => {
  const built = await import(pathToFileURL(join(packageRoot, 'dist', 'index.js')).href)
  for (const name of [
    'createComputerUseHost',
    'createComputerUseInputGate',
    'createComputerUseToolPackage',
    'createControlledComputerUseToolPackage',
    'COMPUTER_USE_CONTROL_TOOLS',
    'CONTROL_ACTIONS',
    'ComputerUseHostError',
    'CuaHostError',
    'HOST_ERROR_MESSAGES',
    'COMPUTER_USE_TOOLS',
    'MAX_SESSION_TOKENS',
    'sanitizeError',
  ]) {
    expect(typeof built[name], name).not.toBe('undefined')
  }
  expect(built.COMPUTER_USE_TOOLS.map((tool) => tool.definition.name)).toEqual([
    'cua_observe',
    'cua_click',
    'cua_type_text',
    'cua_press_key',
    'cua_scroll',
  ])
  const host = built.createComputerUseHost()
  expect(host.providerAvailable).toBe(false)
  expect(await host.getCapabilities()).toEqual({ available: false, reason: 'PROVIDER_UNAVAILABLE' })
  expect(built.createComputerUseToolPackage({ host })).toBeUndefined()
  expect(await host.dispose()).toBeUndefined()

  const distFiles = readdirSync(join(packageRoot, 'dist')).filter((name) => name.endsWith('.js'))
  expect(distFiles.length).toBeGreaterThan(0)
  for (const file of distFiles) {
    const source = readFileSync(join(packageRoot, 'dist', file), 'utf8')
    expect(source, file).not.toMatch(/@i-harness|@ih-neo\/local-session|@ih-neo\/contracts|node:fs|node:child_process|koffi|electron/)
    const specifiers = [...source.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map((match) => match[1])
    for (const specifier of specifiers) {
      expect(specifier === 'node:crypto' || specifier === '@ih-neo/computer-use' || specifier.startsWith('./'), specifier).toBe(true)
    }
  }
  const declarations = readFileSync(join(packageRoot, 'dist', 'index.d.ts'), 'utf8')
  expect(declarations).toContain('createComputerUseHost')
  expect(declarations).toContain('createComputerUseInputGate')
  expect(declarations).toContain('createComputerUseToolPackage')
  expect(declarations).toContain('createControlledComputerUseToolPackage')
  expect(declarations).toContain('ComputerUseSession')
  const typeDeclarations = readFileSync(join(packageRoot, 'dist', 'types.d.ts'), 'utf8')
  expect(typeDeclarations).toContain('invoke(elementId')
  expect(typeDeclarations).toContain('mouseMove(input')
  expect(typeDeclarations).toContain('revokeSystemInput')
  expect(typeDeclarations).toContain('computer-use-control')
  expect(declarations).toContain('ComputerUseHostError')
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  expect(manifest.dependencies).toEqual({ '@ih-neo/computer-use': 'workspace:*' })
  expect(manifest.files).toEqual(['dist'])
  expect(manifest.publishConfig.exports['.'].default).toBe('./dist/index.js')
  expect(manifest.publishConfig.exports['.'].types).toBe('./dist/index.d.ts')
  expect(existsSync(join(packageRoot, 'dist', 'index.js'))).toBe(true)
})

it('runs the built host and tool package under a fresh Node process without loading the local-session app', () => {
  const script = [
    "const api = await import('./dist/index.js')",
    'const host = api.createComputerUseHost()',
    'const report = await host.getCapabilities()',
    'const toolPackage = api.createComputerUseToolPackage({ host }) ?? null',
    'const unavailable = await host.openSession({ sessionId: "s", conversationId: "c" }).then(() => null, (error) => ({ code: error.code, outcomeUnknown: error.outcomeUnknown }))',
    'await host.dispose()',
    'console.log(JSON.stringify({ report, toolPackage, tools: api.COMPUTER_USE_TOOLS.map((tool) => tool.definition.name), unavailable }))',
  ].join('\n')
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  expect(JSON.parse(output.trim())).toEqual({
    report: { available: false, reason: 'PROVIDER_UNAVAILABLE' },
    toolPackage: null,
    tools: ['cua_observe', 'cua_click', 'cua_type_text', 'cua_press_key', 'cua_scroll'],
    unavailable: { code: 'PROVIDER_UNAVAILABLE', outcomeUnknown: false },
  })
})

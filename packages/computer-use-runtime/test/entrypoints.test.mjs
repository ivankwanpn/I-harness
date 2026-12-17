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

it('builds an executable ESM entry and declarations from public dependencies only', async () => {
  const built = await import(pathToFileURL(join(packageRoot, 'dist', 'index.js')).href)
  for (const name of [
    'createReadOnlyComputerUseRuntime',
    'createControlledComputerUseRuntime',
    'createDesktopControlledComputerUseRuntime',
    'COMPUTER_USE_CONTROL_EXTENSION_METADATA',
    'COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION',
    'READ_ONLY_OBSERVE_ACTIONS',
    'CUA_SCREENSHOT_PUBLISH_UNAVAILABLE',
    'CUA_SCREENSHOT_PUBLISH_UNAVAILABLE_MESSAGE',
    'CUA_SCREENSHOT_PUBLISH_FAILED',
    'CUA_SCREENSHOT_PUBLISH_FAILED_MESSAGE',
  ]) {
    expect(typeof built[name], name).not.toBe('undefined')
  }
  expect([...built.READ_ONLY_OBSERVE_ACTIONS]).toEqual([
    'getCapabilities',
    'listApps',
    'findApps',
    'getApp',
    'listWindows',
    'getAccessibilityTree',
    'getScreenshot',
  ])
  expect(typeof built.createDesktopComputerUseRuntime).toBe('function')
  expect(typeof built.createDesktopControlledComputerUseRuntime).toBe('function')

  const distFiles = readdirSync(join(packageRoot, 'dist')).filter((name) => name.endsWith('.js'))
  expect(distFiles.length).toBeGreaterThan(0)
  for (const file of distFiles) {
    const source = readFileSync(join(packageRoot, 'dist', file), 'utf8')
    expect(source, file).not.toMatch(
      /@i-harness|@ih-neo\/local-session|@ih-neo\/contracts|node:child_process|koffi|electron|node:fs(?!\/promises)/,
    )
    const specifiers = [...source.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map((match) => match[1])
    for (const specifier of specifiers) {
      expect(
        specifier === '@ih-neo/computer-use-host' ||
          specifier === '@ih-neo/computer-use-windows' ||
          specifier === '@ih-neo/computer-use' ||
          specifier === 'node:crypto' ||
          specifier === 'node:async_hooks' ||
          specifier === 'node:path' ||
          specifier === 'node:fs/promises' ||
          specifier.startsWith('./'),
        specifier,
      ).toBe(true)
    }
  }
  const declarations = readFileSync(join(packageRoot, 'dist', 'index.d.ts'), 'utf8')
  expect(declarations).toContain('createReadOnlyComputerUseRuntime')
  expect(declarations).toContain('ReadOnlyComputerUseRuntime')
  expect(declarations).toContain('ApplicationAccessInfo')
  expect(declarations).toContain('PresentApplicationAccess')
  expect(declarations).toContain('createDesktopComputerUseRuntime')
  expect(declarations).toContain('createControlledComputerUseRuntime')
  expect(declarations).toContain('createDesktopControlledComputerUseRuntime')
  expect(declarations).toContain('ControlledComputerUseRuntime')
  expect(declarations).toContain('PresentSystemInputAccess')
  expect(declarations).toContain('COMPUTER_USE_CONTROL_EXTENSION_METADATA')
  expect(declarations).toContain('createFileComputerUseGrantStore')
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  expect(manifest.dependencies).toEqual({
    '@ih-neo/computer-use': 'workspace:*',
    '@ih-neo/computer-use-host': 'workspace:*',
    '@ih-neo/computer-use-windows': 'workspace:*',
  })
  expect(manifest.files).toEqual(['dist'])
  expect(manifest.publishConfig.exports['.'].default).toBe('./dist/index.js')
  expect(manifest.publishConfig.exports['.'].types).toBe('./dist/index.d.ts')
  expect(existsSync(join(packageRoot, 'dist', 'index.js'))).toBe(true)
})

it('runs the built runtime under a fresh Node process with an injected fake port only', () => {
  const script = [
    "const api = await import('./dist/index.js')",
    'let nativeCalls = 0',
    'let disposeCalls = 0',
    'let prompts = 0',
    'const native = {',
    '  async getCapabilities() { nativeCalls += 1; return { platform: "fixture", methods: ["listApps"], appLevelAccessibility: false, systemInput: false, keyboard: [], browser: false, coordinateSpace: "screenshot-pixels", sessionLocked: false } },',
    '  async listApps() { nativeCalls += 1; return [{ id: "fixture", name: "Fixture", identity: null, isRunning: true }] },',
    '  async findApps() { nativeCalls += 1; return [] },',
    '  async resolveApp() { nativeCalls += 1; return { id: "fixture", name: "Fixture" } },',
    '  async selectApp() { nativeCalls += 1; return "handle" },',
    '  async launchApp() { nativeCalls += 1; return { dispatched: true } },',
    '  async listWindows() { nativeCalls += 1; return [] },',
    '  async windowSize() { nativeCalls += 1; return { width: 1, height: 1 } },',
    '  async activate() { nativeCalls += 1; return { dispatched: true } },',
    '  async show() { nativeCalls += 1; return { dispatched: true } },',
    '  async readAccessibility() { nativeCalls += 1; return { nodes: [] } },',
    '  async screenshot() { nativeCalls += 1; return { attachment: "never", width: 1, height: 1 } },',
    '  async dispatch() { nativeCalls += 1; return { dispatched: true } },',
    '  async dispose() { disposeCalls += 1 },',
    '}',
    'const runtime = api.createReadOnlyComputerUseRuntime({ native, presentApplicationAccess: async () => { prompts += 1; return true } })',
    'const constructed = { enabled: runtime.enabled, nativeCalls, prompts, tools: runtime.toolPackage.tools.map((tool) => tool.definition.name), actions: [...runtime.toolPackage.tools[0].definition.inputSchema.properties.action.enum] }',
    'const disposers = []',
    'const service = await runtime.toolPackage.mount({ signal: new AbortController().signal, onDispose: (release) => disposers.push(release) })',
    'const context = { sessionId: "fresh-node", signal: new AbortController().signal }',
    'const capabilities = JSON.parse((await service.execute("cua_observe", { action: "getCapabilities" }, context)).content)',
    'const apps = JSON.parse((await service.execute("cua_observe", { action: "listApps" }, context)).content)',
    'const click = await service.execute("cua_click", {}, context)',
    'const shot = await service.execute("cua_observe", { action: "getScreenshot" }, context)',
    'await Promise.all(disposers.map((release) => release()))',
    'await runtime.close()',
    'console.log(JSON.stringify({ constructed, capabilities, apps: apps.map((app) => app.name), click: click.errorCode, shot: shot.errorCode, disposeCalls }))',
  ].join('\n')
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  expect(JSON.parse(output.trim())).toEqual({
    constructed: {
      enabled: true,
      nativeCalls: 0,
      prompts: 0,
      tools: ['cua_observe'],
      actions: [
        'getCapabilities',
        'listApps',
        'findApps',
        'getApp',
        'listWindows',
        'getAccessibilityTree',
        'getScreenshot',
      ],
    },
    capabilities: {
      available: true,
      platform: 'fixture',
      methods: ['listApps'],
      appLevelAccessibility: false,
      systemInput: false,
      keyboard: [],
      browser: false,
      coordinateSpace: 'screenshot-pixels',
      sessionLocked: false,
    },
    apps: ['Fixture'],
    click: 'CUA_UNKNOWN_TOOL',
    shot: 'CUA_SCREENSHOT_PUBLISH_UNAVAILABLE',
    disposeCalls: 1,
  })
})

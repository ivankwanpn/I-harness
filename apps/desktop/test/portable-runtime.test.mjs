import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, writeFile, access, cp, realpath, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire, isBuiltin } from 'node:module'
import { promisify } from 'node:util'
import { buildDesktop } from '../scripts/build.mjs'
import {
  buildPortableWorkers,
  desktopRuntimeSourceFiles,
  includeModuleFile,
  makePortable,
  nodeLicense,
  portableCliEntry,
  portableManifest,
  ptcWorkerWasmAsset,
  stageImageValidation,
  stageWindowsNativeWorker,
  stageNodeModule,
  verifyStagedPtcRuntime,
  verifyStagedImages,
  verifyStagedLock,
  verifyStagedProxy,
  workerExternalModules,
  windowsNativeWorkerSource,
} from '../scripts/portable.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const evidenceRoot = process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()

it('omits local launchers and DPAPI tests from the desktop release while retaining module entries', () => {
  const keep = (name, file) => includeModuleFile(name, path.normalize(file))
  expect(keep('@primno/dpapi', 'test')).toBe(false)
  expect(keep('@primno/dpapi', 'test/dpapi.spec.ts')).toBe(false)
  expect(keep('@primno/dpapi', 'dist/index.js')).toBe(true)
  expect(keep('@primno/dpapi', 'prebuilds/win32-x64/@primno+dpapi.node')).toBe(true)
  expect(keep('node-gyp-build', 'build-test.js')).toBe(true)
  expect(keep('yaml', 'node_modules/.bin/yaml.CMD')).toBe(false)
  expect(keep('typescript', 'node_modules/.bin')).toBe(false)
  expect(keep('typescript', 'node_modules/.bin/tsc.CMD')).toBe(false)
  expect(keep('typescript', 'node_modules/.bin/tsserver.ps1')).toBe(false)
  expect(keep('typescript', 'bin/tsc')).toBe(true)
  expect(keep('typescript', 'lib/typescript.js')).toBe(true)
  expect(keep('typescript', 'lib/lib.d.ts')).toBe(true)
})

it('keeps the Neo worker externals staged and generates a plain CLI launcher without legacy runtime env', async () => {
  expect([...workerExternalModules]).toEqual([
    'node-pty',
    '@primno/dpapi',
    '@ih-neo/typescript-check',
    '@ih-neo/image-validation',
    'yaml',
    'vscode-languageserver-protocol',
    'koffi',
    'undici',
  ])
  expect(portableCliEntry).toBe("await import('./src/cli-engine.mjs')\n")
  expect(portableCliEntry).not.toMatch(/IH_NEO_RUNTIME|gateway|@i-harness\//i)
  const script = await readFile(new URL('../scripts/portable.mjs', import.meta.url), 'utf8')
  expect(script).not.toMatch(/copyRuntime|@i-harness\/|portable-runtime\.mjs/)
  expect(script).not.toMatch(/process\.env\.IH_NEO_RUNTIME|IH_NEO_RUNTIME\s*=/)
  expect(script).not.toContain("new URL('../gateway/'")
  await expect(access(new URL('../scripts/portable-runtime.mjs', import.meta.url))).rejects.toMatchObject({
    code: 'ENOENT',
  })
})

it('stages every local module required by the packaged desktop main and preload', async () => {
  const srcRoot = new URL('../src/', import.meta.url)
  const required = new Set()
  const pending = ['main.cjs', 'preload.cjs']
  while (pending.length) {
    const file = pending.pop()
    const source = await readFile(new URL(file, srcRoot), 'utf8')
    for (const match of source.matchAll(/require\(\s*['"](\.\/[^'"]+)['"]\s*\)/g)) {
      const dependency = path.posix.normalize(match[1].slice(2))
      if (required.has(dependency)) continue
      required.add(dependency)
      if (/\.cjs$/.test(dependency)) pending.push(dependency)
    }
  }
  expect([...required]).toContain('desktop-requests.cjs')
  expect([...required]).toContain('workspace-check-confirm.cjs')
  for (const dependency of required) expect(desktopRuntimeSourceFiles).toContain(dependency)
  for (const file of desktopRuntimeSourceFiles) expect((await readFile(new URL(file, srcRoot))).byteLength).toBeGreaterThan(0)
})

it('stages the Windows native computer-use worker beside every referencing chunk and fails closed without one', async () => {
  const root = await mkdtemp(path.join(evidenceRoot, 'neo-portable-worker-'))
  const emitted = path.join(root, 'emitted')
  await mkdir(path.join(emitted, 'nested'), { recursive: true })
  await writeFile(path.join(emitted, 'worker.mjs'), 'export {}\n')
  await writeFile(
    path.join(emitted, 'shared-FLAT0001.mjs'),
    'export const worker = fileURLToPath(new URL("./worker.ps1", import.meta.url))\n',
  )
  await writeFile(
    path.join(emitted, 'nested', 'shared-NEST0001.mjs'),
    "export const worker = new URL( './worker.ps1' , import.meta.url )\n",
  )
  const staged = await stageWindowsNativeWorker(emitted)
  expect(staged.map((file) => path.relative(emitted, file).split(path.sep).join('/'))).toEqual([
    'nested/worker.ps1',
    'worker.ps1',
  ])
  const canonical = await readFile(path.join(repoRoot, windowsNativeWorkerSource))
  expect(await readFile(path.join(emitted, 'worker.ps1'))).toEqual(canonical)
  expect(await readFile(path.join(emitted, 'nested', 'worker.ps1'))).toEqual(canonical)

  const absent = path.join(root, 'absent')
  await mkdir(absent, { recursive: true })
  await writeFile(path.join(absent, 'worker.mjs'), 'const note = "./worker.ps1"\nexport {}\n')
  await expect(stageWindowsNativeWorker(absent)).rejects.toThrow('did not reference its worker.ps1')
  await expect(access(path.join(absent, 'worker.ps1'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it(
  'bundles production computer-use chunks with worker.ps1 staged and only node builtins or staged externals',
  async () => {
    const root = await mkdtemp(path.join(evidenceRoot, 'neo-portable-cua-bundle-'))
    const src = path.join(root, 'resources', 'app', 'src')
    await mkdir(src, { recursive: true })
    const result = await buildPortableWorkers(src)
    const canonical = await readFile(path.join(repoRoot, windowsNativeWorkerSource))
    expect(result.windowsWorkerAssets).toEqual([path.join(src, 'worker.ps1')])
    expect(await readFile(path.join(src, 'worker.ps1'))).toEqual(canonical)

    const outputs = new Map(
      Object.entries(result.metafile.outputs).map(([name, info]) => [
        path.posix.basename(name.replaceAll('\\', '/')),
        info,
      ]),
    )
    const entryPoints = new Map(
      Object.entries(result.metafile.outputs).map(([name, info]) => [info.entryPoint, path.posix.basename(name.replaceAll('\\', '/'))]),
    )
    expect(entryPoints.get('apps/desktop/src/worker.mjs')).toBe('worker.mjs')
    expect(entryPoints.get('apps/cli/src/cli.mjs')).toBe('cli-engine.mjs')
    const reachable = (start) => {
      const seen = new Set()
      const visit = (name) => {
        if (seen.has(name)) return
        seen.add(name)
        const info = outputs.get(name)
        if (!info) return
        for (const imported of info.imports)
          if (!imported.external) visit(path.posix.basename(imported.path.replaceAll('\\', '/')))
      }
      visit(start)
      return seen
    }
    const emittedText = new Map()
    for (const name of outputs.keys())
      if (name.endsWith('.mjs')) emittedText.set(name, await readFile(path.join(src, name), 'utf8'))
    const referencing = [...emittedText]
      .filter(([, text]) => text.includes('new URL("./worker.ps1", import.meta.url)'))
      .map(([name]) => name)
    expect(referencing.length).toBeGreaterThan(0)
    for (const workerChunk of referencing) {
      expect(workerChunk).toMatch(/^shared-[A-Z0-9]+\.mjs$/)
      expect(emittedText.get(workerChunk)).toContain('fileURLToPath(new URL("./worker.ps1", import.meta.url))')
    }
    const workerReaches = (name) => referencing.some((chunk) => reachable(name).has(chunk))
    expect(workerReaches('worker.mjs')).toBe(true)
    expect(workerReaches('cli-engine.mjs')).toBe(true)
    // The CLI and desktop must resolve the validator as a package. Inlining
    // it would resolve its ./worker.mjs to the desktop host after splitting.
    const imageImports = [...outputs].filter(([, info]) =>
      info.imports.some((entry) => entry.external && entry.path === '@ih-neo/image-validation'),
    )
    for (const entry of ['worker.mjs', 'cli-engine.mjs'])
      expect(imageImports.some(([chunk]) => reachable(entry).has(chunk))).toBe(true)
    expect(Object.keys(result.metafile.inputs).some((file) => file.includes('image-validation/src/'))).toBe(false)

    const proxyImports = [...outputs].filter(([, info]) =>
      info.imports.some((entry) => entry.path === 'undici' && entry.external && entry.kind === 'dynamic-import'),
    )
    for (const entry of ['worker.mjs', 'cli-engine.mjs'])
      expect(proxyImports.some(([chunk]) => reachable(entry).has(chunk))).toBe(true)
    const application = path.dirname(src)
    await stageNodeModule(path.join(repoRoot, 'packages/http-transport'), 'undici', path.join(application, 'node_modules'))
    await expect(verifyStagedProxy(process.execPath, application, result))
      .resolves.toEqual({ dispatcher: 'ProxyAgent', version: '7.30.3' })
    await expect(verifyStagedProxy(process.execPath, application, { metafile: { outputs: {} } }))
      .rejects.toThrow('Node-resolved dynamic import')

    const inputs = new Set(Object.keys(result.metafile.inputs).map((name) => name.replaceAll('\\', '/')))
    for (const input of [
      'packages/computer-use/src/facade.ts',
      'packages/computer-use-host/src/host.ts',
      'packages/computer-use-host/src/input-gate.ts',
      'packages/computer-use-runtime/src/runtime.ts',
      'packages/computer-use-runtime/src/screenshots.ts',
      'packages/computer-use-windows/src/port.ts',
      'packages/computer-use-windows/src/worker-client.ts',
      'apps/desktop/src/computer-use.mjs',
      'apps/cli/src/ask/computer-use.mjs',
    ])
      expect(inputs.has(input), input).toBe(true)

    const worker = emittedText.get('worker.mjs')
    const cli = emittedText.get('cli-engine.mjs')
    const chunks = [...emittedText.values()].join('\n')
    for (const marker of [
      'createControlledComputerUseRuntime',
      'createDesktopControlledComputerUseRuntime',
      'CUA_SCREENSHOT_PUBLISH_UNAVAILABLE',
      'bindImagePublisher',
      'getScreenshot',
      'createWindowsNativeCuaPort',
      'INPUT_RELEASE_FAILED',
      'powershell.exe',
      '-NoLogo',
      'getInputActivity',
      'createControlledComputerUseToolPackage',
      'createComputerUseInputGate',
      'USER_ACTIVE',
      'INPUT_GAP_TIMEOUT',
      'cua_control',
      'cua_observe',
      'computer-use-control',
      'allowSystemInput',
    ])
      expect(chunks, marker).toContain(marker)
    for (const marker of [
      'createDesktopComputerUseControl',
      'computer-use/pending',
      'computer-use/answer',
      'grants-control.json',
      'publishToolImages',
    ])
      expect(worker, marker).toContain(marker)
    for (const marker of [
      '--computer-use',
      'COMPUTER_USE_TTY_REQUIRED',
      'prepareAskComputerUse',
      'formatControlApplicationAccessPrompt',
      'formatSystemInputAccessPrompt',
      'formatToolApprovalPrompt',
    ])
      expect(cli, marker).toContain(marker)

    const allowedExternal = (name) =>
      isBuiltin(name) ||
      workerExternalModules.some((external) => name === external || name.startsWith(external + '/'))
    const unexpected = new Set()
    for (const info of Object.values(result.metafile.outputs))
      for (const imported of info.imports)
        if (imported.external && !allowedExternal(imported.path)) unexpected.add(imported.path)
    expect([...unexpected].sort()).toEqual([])
  },
  120000,
)

it(
  'retains Desktop computer-use consent and controlled tool-approval UI in the built renderer',
  async () => {
    const renderer = await buildDesktop()
    const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    expect(renderer.source.version).toBe(version)
    const rendererText = await readFile(path.join(renderer.out, 'workbench.js'), 'utf8')
    for (const marker of [
      'function ComputerUseConsent',
      'neo-computer-consent-backdrop',
      'computer-use/pending',
      'computer-use/answer',
      'allow-always',
      'deny-always',
      'system-input',
      'onceOnly',
      'truncateControlValue',
      'boundedControlTree',
      'cua_control',
      'neo-computer-use-note',
    ])
      expect(rendererText, marker).toContain(marker)
  },
  120000,
)

it(
  'bundles the PTC QuickJS worker and wasm beside the packaged runtime chunks and runs bounded guest code',
  async () => {
    const root = await mkdtemp(path.join(evidenceRoot, 'neo-portable-ptc-'))
    const src = path.join(root, 'resources', 'app', 'src')
    await mkdir(src, { recursive: true })
    const result = await buildPortableWorkers(src)
    const workerFile = path.join(src, 'worker.js')
    const wasmFile = path.join(src, ptcWorkerWasmAsset)
    expect(result.ptcWorkerAssets).toEqual([workerFile, wasmFile])
    // The desktop entry keeps its worker.mjs name; the PTC worker is worker.js.
    await access(path.join(src, 'worker.mjs'))
    await access(path.join(src, 'worker.ps1'))
    const workerText = await readFile(workerFile, 'utf8')
    expect(workerText).toContain('new URL("emscripten-module.wasm", import.meta.url)')
    expect(workerText).not.toMatch(/from\s+["']quickjs-emscripten|from\s+["']@ih-neo\/ptc-protocol|from\s+["']@jitl\//)
    const bundledInputs = new Set(Object.keys(result.metafile.inputs).map((name) => name.replaceAll('\\', '/')))
    for (const input of [
      'packages/ptc-quickjs/src/worker.ts',
      'packages/ptc-quickjs/src/envelopes.ts',
      'packages/ptc-protocol/src/broker.ts',
    ])
      expect(bundledInputs.has(input), input).toBe(true)
    expect([...bundledInputs].some((input) => input.includes('quickjs-wasmfile-release-sync'))).toBe(true)
    expect(
      Object.values(result.metafile.outputs).some((info) => info.exports?.includes('createQuickJsPtcRuntime')),
    ).toBe(true)

    const info = await verifyStagedPtcRuntime(process.execPath, src, result)
    expect(info).toMatchObject({ ok: true, protocol: 1, value: 42, calls: 1, timeout: 'timeout' })
    expect((await readdir(src)).some((name) => name.startsWith('.ptc-runtime-probe-'))).toBe(false)

    // A missing bundled asset fails closed instead of falling back to packages/dist.
    await rename(workerFile, path.join(root, 'worker.js.removed'))
    await expect(verifyStagedPtcRuntime(process.execPath, src, result)).rejects.toThrow(
      'staged PTC QuickJS asset is missing',
    )
    await rename(path.join(root, 'worker.js.removed'), workerFile)
    await rename(wasmFile, path.join(root, 'wasm.removed'))
    await expect(verifyStagedPtcRuntime(process.execPath, src, result)).rejects.toThrow(ptcWorkerWasmAsset)
    await rename(path.join(root, 'wasm.removed'), wasmFile)
  },
  120000,
)

it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
  'decodes four image formats in an isolated portable and rejects missing decoder assets',
  async () => {
    const root = await mkdtemp(path.join(evidenceRoot, 'neo-portable-images-'))
    const application = path.join(root, 'resources', 'app')
    const src = path.join(application, 'src')
    await mkdir(src, { recursive: true })
    await writeFile(path.join(src, 'worker.mjs'), 'throw Error("desktop worker is not the decoder")')
    await stageImageValidation(application)
    const verify = () => verifyStagedImages(process.execPath, application)
    await expect(verify()).resolves.toEqual(['png', 'jpeg', 'gif', 'webp'])

    // Windows can briefly hold the native DLL after the decoder exits. Retry
    // only the fixture move, never the decoder or the missing-asset assertion.
    async function moveFixture(from, to) {
      const deadline = performance.now() + 2500
      for (;;) {
        try {
          return await rename(from, to)
        } catch (error) {
          if (!['EPERM', 'EBUSY'].includes(error.code) || performance.now() >= deadline) throw error
          await new Promise(resolve => setTimeout(resolve, 50))
        }
      }
    }
    const modules = path.join(application, 'node_modules')
    for (const entry of ['@ih-neo/image-validation/dist/worker.mjs', 'sharp', '@img/sharp-win32-x64']) {
      const file = path.join(modules, entry)
      const removed = path.join(root, 'withheld')
      await moveFixture(file, removed)
      await expect(verify()).rejects.toThrow('Missing portable image decoder component')
      await moveFixture(removed, file)
    }

    // Manifests alone cannot prove that the native decoder can load.
    const lib = path.join(modules, '@img/sharp-win32-x64/lib')
    const binding = (await readdir(lib)).find((name) => name.endsWith('.node'))
    expect(binding).toBeTruthy()
    await moveFixture(path.join(lib, binding), path.join(root, 'withheld.node'))
    await expect(verify()).rejects.toThrow('could not validate the bundled image samples')
  },
  60000,
)

it('records a Neo portable receipt with no runtime entries, dependencies or gateway bytes', () => {
  const files = [
    { path: 'I-Harness.exe', bytes: 120, sha256: 'a'.repeat(64) },
    { path: 'resources/app/cli.mjs', bytes: 44, sha256: 'b'.repeat(64) },
  ]
  const input = {
    version: '0.2.0',
    source: { commit: 'abc', dirty: false, version: '0.2.0' },
    node: { version: '24.22.3', platform: 'win32', arch: 'x64' },
    electron: '44.11.5',
    rendererPackages: 2,
    workerPackages: 3,
    payloadSha256: 'c'.repeat(64),
    files,
  }
  const manifest = portableManifest(input)
  expect(manifest).toEqual({
    format: 1,
    version: '0.2.0',
    source: input.source,
    node: input.node,
    electron: '44.11.5',
    runtimeEntries: [],
    dependencies: [],
    rendererPackages: 2,
    workerPackages: 3,
    payloadSha256: 'c'.repeat(64),
    bytes: 164,
    runtimeBytes: 0,
    files,
  })
  expect(manifest.files.some((file) => file.path.startsWith('resources/gateway/'))).toBe(false)
  expect(manifest.runtimeBytes).toBe(0)
  expect(manifest.dependencies).toEqual([])
})

it('finds Node LICENSE beside node.exe or in the parent of the bundled bin directory', async () => {
  const root = await mkdtemp(path.join(evidenceRoot, 'neo-node-license-'))
  const flat = path.join(root, 'flat')
  await mkdir(flat, { recursive: true })
  await writeFile(path.join(flat, 'node.exe'), '')
  await writeFile(path.join(flat, 'LICENSE'), 'flat license')
  expect(await nodeLicense(path.join(flat, 'node.exe'))).toBe(path.join(flat, 'LICENSE'))

  const bundled = path.join(root, 'node')
  await mkdir(path.join(bundled, 'bin'), { recursive: true })
  await writeFile(path.join(bundled, 'bin', 'node.exe'), '')
  await writeFile(path.join(bundled, 'LICENSE'), 'bundled license')
  expect(await nodeLicense(path.join(bundled, 'bin', 'node.exe'))).toBe(path.join(bundled, 'LICENSE'))

  const missing = path.join(root, 'missing', 'node.exe')
  await mkdir(path.dirname(missing), { recursive: true })
  await writeFile(missing, '')
  await expect(nodeLicense(missing)).rejects.toThrow('needs its LICENSE')
  expect(await readFile(new URL('../scripts/portable.mjs', import.meta.url), 'utf8')).toContain(
    "path.join(repo, 'packages/computer-use/LICENSE-DSH')",
  )
})

it('stages installed optional dependencies beside their parent and skips only missing optional packages', async () => {
  const root = await mkdtemp(path.join(evidenceRoot, 'neo-portable-optional-'))
  const owner = path.join(root, 'owner')
  await mkdir(owner, { recursive: true })
  await writeFile(path.join(owner, 'package.json'), JSON.stringify({ name: 'owner', version: '1.0.0' }))
  const pkg = (name) => path.join(owner, 'node_modules', name)
  await manifest(pkg('parent'), {
    name: 'parent',
    version: '1.0.0',
    dependencies: { required: '1' },
    optionalDependencies: { 'native-opt': '1', 'absent-opt': '1' },
  })
  await manifest(pkg('parent/node_modules/required'), { name: 'required', version: '1.0.0' })
  await manifest(pkg('native-opt'), { name: 'native-opt', version: '1.0.0' })
  const modules = path.join(root, 'staged', 'node_modules')
  await stageNodeModule(owner, 'parent', modules)
  await access(path.join(modules, 'parent', 'package.json'))
  await access(path.join(modules, 'parent', 'node_modules', 'required', 'package.json'))
  await access(path.join(modules, 'native-opt', 'package.json'))
  await expect(access(path.join(modules, 'absent-opt'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(access(path.join(modules, 'parent', 'node_modules', 'native-opt'))).rejects.toMatchObject({
    code: 'ENOENT',
  })

  const blockedModules = path.join(root, 'blocked', 'node_modules')
  await mkdir(path.join(blockedModules, 'native-opt'), { recursive: true })
  await writeFile(path.join(blockedModules, 'native-opt', 'existing'), 'fixture')
  await expect(stageNodeModule(owner, 'parent', blockedModules)).rejects.toThrow()
})

it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
  'stages koffi with its installed native package and acquires Neo fs-lock from staged application/src',
  async () => {
    const root = await mkdtemp(path.join(evidenceRoot, 'neo-portable-fs-lock-'))
    const application = path.join(root, 'resources', 'app')
    const src = path.join(application, 'src')
    const modules = path.join(application, 'node_modules')
    await mkdir(src, { recursive: true })
    await stageNodeModule(path.join(repoRoot, 'packages/fs-lock'), 'koffi', modules)
    await access(path.join(modules, 'koffi', 'package.json'))
    await access(path.join(modules, '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node'))
    expect(await readdir(path.join(modules, '@koromix'))).toEqual(['koffi-win32-x64'])
    await expect(access(path.join(modules, 'koffi', 'node_modules'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(workerExternalModules).toContain('koffi')

    await writeFile(path.join(src, 'worker.mjs'), 'export {}\n')
    const staged = await verifyStagedLock(process.execPath, application)
    expect(staged.version).toBe('3.1.6')
    expect(staged.nativePackage).toContain(path.join('@koromix', 'koffi-win32-x64'))

    await cp(path.join(repoRoot, 'packages/fs-lock/src'), path.join(src, 'neo-fs-lock'), {
      recursive: true,
    })
    const check = path.join(src, 'lock-check.mjs')
    await writeFile(
      check,
      [
        "import { createRequire } from 'node:module'",
        "import { acquireSessionLock, lockPathFor, SessionLockConflictError } from './neo-fs-lock/index.ts'",
        'const require = createRequire(import.meta.url)',
        "const koffi = require('koffi')",
        "if (typeof koffi.load !== 'function') throw new Error('staged koffi unavailable')",
        "const lockPath = lockPathFor(process.cwd(), 'portable-regression')",
        'const owner = await acquireSessionLock({ lockPath })',
        "if (!owner.held) throw new Error('staged lock not held')",
        'const conflict = await acquireSessionLock({ lockPath, deadlineMs: 30, retryMs: 5, retryMaxMs: 10 }).then(() => null, (error) => error)',
        "if (!(conflict instanceof SessionLockConflictError)) throw new Error('staged lock did not conflict')",
        'await owner.release()',
        "if (owner.held) throw new Error('staged lock stayed held')",
        "console.log(JSON.stringify({ ok: true, lockPath, koffi: require.resolve('koffi') }))",
        '',
      ].join('\n'),
    )
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--no-experimental-sqlite', check],
      { cwd: src, windowsHide: true, timeout: 30000 },
    )
    expect(JSON.parse(stdout.trim())).toMatchObject({ ok: true })
  },
  30000,
)

async function manifest(where, data, content = 'export const value=1') {
  await mkdir(where, { recursive: true })
  await writeFile(
    path.join(where, 'package.json'),
    JSON.stringify({ type: 'module', main: 'index.js', ...data }),
  )
  await writeFile(path.join(where, 'index.js'), content)
}

it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
  'preserves an existing destination and refuses output inside the bundled Electron or notices',
  async () => {
    const dir = await mkdtemp(path.join(evidenceRoot, 'neo-existing-portable-'))
    const keep = path.join(dir, 'local.txt')
    await writeFile(keep, 'existing')
    await expect(makePortable({ out: dir })).rejects.toThrow('already exists')
    await expect(
      makePortable({ out: dir, runtime: path.join(dir, 'absent-legacy-gateway') }),
    ).rejects.toThrow('already exists')
    expect(await readFile(keep, 'utf8')).toBe('existing')
    const electron = await realpath(createRequire(import.meta.url)('electron'))
    await expect(
      makePortable({ out: path.join(path.dirname(electron), 'ih-neo-unused-output') }),
    ).rejects.toThrow('outside the input')
    await expect(
      makePortable({
        out: path.join(repoRoot, 'baseline/packages/desktop/licenses/unused-output'),
        node: process.execPath,
      }),
    ).rejects.toThrow('outside the input')
  },
)

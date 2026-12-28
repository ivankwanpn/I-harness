import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { build } from 'esbuild'
import { buildDesktop } from './build.mjs'

// Prefer the SDK's ESM entry when bundling for the Node ESM worker. Keep
// the CLI and worker on the same resolution order, including lazy modules.
export const workerMainFields = ['module', 'main']
export const workerExternalModules = Object.freeze([
  'node-pty',
  '@primno/dpapi',
  '@ih-neo/typescript-check',
  '@ih-neo/image-validation',
  'yaml',
  'vscode-languageserver-protocol',
  'koffi',
  'undici',
])
/** Plain desktop runtime sources copied beside the bundled worker and renderer. */
export const desktopRuntimeSourceFiles = Object.freeze([
  'main.cjs',
  'desktop-background.cjs',
  'preload.cjs',
  'manual-browser.cjs',
  'document-actions.cjs',
  'setup-language.cjs',
  'workspace-router.cjs',
  'access-dialog.cjs',
  'access-consent.cjs',
  'access-preload.cjs',
  'access-dialog.html',
  'desktop-requests.cjs',
  'workspace-check-confirm.cjs',
])
/** Canonical Windows computer-use provider worker copied beside its emitted bundle. */
export const windowsNativeWorkerSource = 'packages/computer-use-windows/src/worker.ps1'
/** Hardened QuickJS PTC worker bundled beside the chunks that resolve `./worker.js`. */
export const ptcWorkerSource = 'packages/ptc-quickjs/src/worker.ts'
// quickjs-emscripten loads this asset relative to the bundled worker entry
// (`new URL("emscripten-module.wasm", import.meta.url)`).
export const ptcWorkerWasmAsset = 'emscripten-module.wasm'
// esbuild preserves new URL('./worker.ps1', import.meta.url) in the emitted ESM
// chunk, so the asset must live next to every emitted chunk that references it.
const windowsNativeWorkerReference =
  /new URL\(\s*(['"])\.\/worker\.ps1\1\s*,\s*import\.meta\.url\s*\)/g
/** The portable CLI starts the bundled Neo CLI engine directly; no legacy gateway env is injected. */
export const portableCliEntry = "await import('./src/cli-engine.mjs')\n"

const exec = promisify(execFile),
  app = fileURLToPath(new URL('../', import.meta.url)),
  repo = path.resolve(app, '../..')
const appRequire = createRequire(path.join(app, 'package.json'))
const hash = (data) => createHash('sha256').update(data).digest('hex')
function inside(root, target) {
  const rel = path.relative(root, target)
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
}
async function exists(file) {
  try {
    await lstat(file)
    return true
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
}
export async function nodeLicense(executable) {
  const folder = path.dirname(executable)
  const beside = path.join(folder, 'LICENSE')
  if (await exists(beside)) return beside
  // The bundled DSH runtime keeps Node's own LICENSE at <runtime>/LICENSE
  // above <runtime>/bin/node.exe, as in the official Windows Node ZIP layout.
  if (path.basename(folder).toLowerCase() === 'bin') {
    const bundled = path.join(path.dirname(folder), 'LICENSE')
    if (await exists(bundled)) return bundled
  }
  throw Error('The selected Node runtime needs its LICENSE beside node.exe.')
}
async function physicalDestination(requested) {
  const absolute = path.resolve(requested),
    rest = [path.basename(absolute)]
  let parent = path.dirname(absolute)
  while (!(await exists(parent))) {
    rest.unshift(path.basename(parent))
    const next = path.dirname(parent)
    if (next === parent) throw Error('Output volume is unavailable.')
    parent = next
  }
  return path.join(await realpath(parent), ...rest)
}
async function fileHash(file) {
  const h = createHash('sha256')
  for await (const part of createReadStream(file)) h.update(part)
  return h.digest('hex')
}
async function inventory(root) {
  const rows = []
  async function visit(dir) {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile())
        rows.push({
          path: path.relative(root, file).split(path.sep).join('/'),
          bytes: (await stat(file)).size,
          sha256: await fileHash(file),
        })
      else throw Error('Unexpected linked entry in the portable: ' + path.relative(root, file))
    }
  }
  await visit(root)
  return rows
}

async function rendererLicenses(inputs, target) {
  await mkdir(target, { recursive: true })
  const folders = new Set(),
    entries = []
  for (const input of inputs) {
    const marker = path.sep + 'node_modules' + path.sep,
      index = input.lastIndexOf(marker)
    if (index < 0) continue
    const prefix = input.slice(0, index + marker.length),
      tail = input.slice(prefix.length).split(path.sep)
    const name = tail[0].startsWith('@') ? tail.slice(0, 2).join(path.sep) : tail[0]
    folders.add(path.join(prefix, name))
  }
  for (const folder of [...folders].sort()) {
    const m = JSON.parse(await readFile(path.join(folder, 'package.json'), 'utf8'))
    const files = (await readdir(folder, { withFileTypes: true })).filter((f) => f.isFile())
    const notices = files.filter((f) => /^(?:licen[sc]e|copying|notice|unlicense)(?:$|[.-])/i.test(f.name))
    if (!notices.length) {
      const readme = files.find((f) => /^readme(?:$|\.)/i.test(f.name))
      if (readme) notices.push(readme)
    }
    const key = m.name + '@' + m.version,
      to = path.join(target, key.replace(/[^\w.-]/g, '_') + '-' + hash(key).slice(0, 8))
    await mkdir(to, { recursive: true })
    for (const f of notices) await copyFile(path.join(folder, f.name), path.join(to, f.name))
    const documents = notices.map((f) => f.name)
    if (m.name === 'pdfjs-dist') {
      for (const part of ['cmaps', 'standard_fonts', 'wasm']) {
        const dir = path.join(folder, part)
        for (const name of (await readdir(dir)).filter(item => item.startsWith('LICENSE')).sort()) {
          const notice = part + '-' + name + '.txt'
          await copyFile(path.join(dir, name), path.join(to, notice))
          documents.push(notice)
        }
      }
    }
    // Some distributions omit their monorepo's license file. Keep both
    // their original notice and the shared package license with the entry.
    let sharedFrom
    if (!notices.some((f) => /^(?:licen[sc]e|copying|unlicense)(?:$|[.-])/i.test(f.name))) {
      const family =
        m.name.startsWith('@aws-sdk/') && m.license === 'Apache-2.0'
          ? path.join(repo, 'packages/local-session/node_modules/@aws-sdk/client-bedrock')
          : m.name.startsWith('@xterm/') && m.license === 'MIT'
            ? path.join(app, 'node_modules/@xterm/xterm')
            : null
      if (family) {
        const source = JSON.parse(await readFile(path.join(family, 'package.json'), 'utf8'))
        if (source.license !== m.license) throw Error('Mismatched shared license ' + key)
        const name = 'LICENSE.' + m.license + '.txt'
        await copyFile(path.join(family, 'LICENSE'), path.join(to, name))
        documents.push(name)
        sharedFrom = source.name + '@' + source.version
      }
    }
    entries.push({
      name: m.name,
      version: m.version,
      license: m.license ?? null,
      documents,
      ...(sharedFrom && { sharedFrom }),
    })
  }
  await writeFile(path.join(target, 'index.json'), JSON.stringify(entries, null, 2) + '\n')
  return entries.length
}

async function verifyBundledNode(node, resources) {
  const source = `console.log(JSON.stringify({version:process.versions.node,platform:process.platform,arch:process.arch}))`
  const { stdout } = await exec(
    node,
    ['--no-experimental-sqlite', '--input-type=module', '-e', source],
    {
      cwd: resources,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: path.dirname(node),
      },
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 256 * 1024,
    },
  )
  return JSON.parse(stdout.trim())
}

/** Build the portable receipt body without legacy runtime entries or copied gateway packages. */
export function portableManifest({
  version,
  source,
  node,
  electron,
  rendererPackages,
  workerPackages,
  payloadSha256,
  files,
}) {
  return {
    format: 1,
    version,
    source,
    node,
    electron,
    runtimeEntries: [],
    dependencies: [],
    rendererPackages,
    workerPackages,
    payloadSha256,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    runtimeBytes: 0,
    files,
  }
}

/** Exercise the lazy proxy import without sending a request or reading a user's proxy settings. */
export async function verifyStagedProxy(node, application, workerBuild) {
  const imports = Object.values(workerBuild.metafile.outputs).flatMap((entry) => entry.imports)
  if (!imports.some((entry) =>
    entry.path === 'undici' && entry.external && entry.kind === 'dynamic-import'
  )) throw Error('The system proxy dependency must remain a Node-resolved dynamic import.')
  const source = `import { fileURLToPath } from 'node:url';
const entry = fileURLToPath(import.meta.resolve('undici'));
const {ProxyAgent} = await import('undici');
const dispatcher = new ProxyAgent({uri:'http://127.0.0.1:9',proxyTunnel:true});
try {
  if (typeof dispatcher.dispatch !== 'function') throw Error('Invalid proxy dispatcher');
} finally { await dispatcher.close() }
console.log(JSON.stringify({entry}));`
  const { stdout } = await exec(node, ['--input-type=module', '-e', source], {
    cwd: path.join(application, 'src'),
    env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(node) },
    windowsHide: true,
    timeout: 30000,
  })
  const { entry } = JSON.parse(stdout.trim())
  const root = path.join(application, 'node_modules', 'undici')
  if (!inside(root, entry)) throw Error('The proxy dispatcher resolved outside the portable application.')
  const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  return { version, dispatcher: 'ProxyAgent' }
}

/** Load the staged koffi native binding from the same application/src context as the bundled workers. */
export async function verifyStagedLock(node, application) {
  const source = `import {createRequire} from 'node:module';import path from 'node:path';
const require = createRequire(path.join(process.cwd(), 'worker.mjs'));
const koffi = require('koffi');
if (typeof koffi?.load !== 'function' || typeof koffi?.alloc !== 'function') throw Error('Staged koffi FFI is unavailable');
const nativePackage = require.resolve('@koromix/koffi-win32-x64');
console.log(JSON.stringify({version:koffi.version ?? null,nativePackage}));`
  const { stdout } = await exec(
    node,
    ['--no-experimental-sqlite', '--input-type=module', '-e', source],
    {
      cwd: path.join(application, 'src'),
      env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(node) },
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 256 * 1024,
    },
  )
  const info = JSON.parse(stdout.trim())
  if (
    typeof info.version !== 'string' ||
    !info.nativePackage ||
    !inside(path.join(application, 'node_modules'), info.nativePackage)
  ) {
    throw Error('The staged koffi native package is missing or outside application/node_modules.')
  }
  return info
}

export function includeModuleFile(name, relative) {
  const parts = relative.split(path.sep)
  // pnpm's local launchers embed absolute paths. The compiler ships its own bin/ and lib/.
  if (name === 'typescript') return !(parts[0] === 'node_modules' && parts[1] === '.bin')
  if (name === '@primno/dpapi' && parts[0] === 'test') return false
  return !parts.includes('node_modules')
}

/** Keep Node's original exports and dependency resolution for CommonJS protocol libraries. */
export async function stageNodeModule(
  fromDirectory,
  name,
  modules,
  ancestry = new Set(),
  optional = false,
) {
  const from = createRequire(path.join(fromDirectory, 'package.json'))
  let source
  for (const parent of from.resolve.paths(name) ?? []) {
    const candidate = path.join(parent, ...name.split('/'))
    if (await exists(path.join(candidate, 'package.json'))) {
      source = await realpath(candidate)
      break
    }
  }
  if (!source) {
    if (optional) return
    throw Error('Cannot resolve required portable module ' + name)
  }
  if (ancestry.has(source)) return
  const dest = path.join(modules, ...name.split('/'))
  await mkdir(path.dirname(dest), { recursive: true })
  await cp(source, dest, {
    recursive: true,
    force: false,
    errorOnExist: true,
    async filter(f) {
      if (!includeModuleFile(name, path.relative(source, f))) return false
      if ((await lstat(f)).isSymbolicLink()) throw Error('Unexpected link within ' + name)
      return true
    },
  })
  const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
  const optionalDependencies = manifest.optionalDependencies ?? {}
  for (const dep of Object.keys(manifest.dependencies ?? {})) {
    if (Object.hasOwn(optionalDependencies, dep)) continue
    await stageNodeModule(source, dep, path.join(dest, 'node_modules'), new Set(ancestry).add(source))
  }
  // Installed platform packages (for example koffi's @koromix binary) live
  // beside the parent in the dependency's resolution layout. Missing optional
  // variants are expected on other platforms; every other failure propagates.
  for (const dep of Object.keys(optionalDependencies))
    await stageNodeModule(source, dep, modules, new Set(ancestry).add(source), true)
}

/**
 * Copy the Windows native computer-use worker next to every emitted ESM chunk
 * that resolves `new URL('./worker.ps1', import.meta.url)`. Fail the portable
 * build when the bundled provider no longer references the worker, so a missing
 * asset cannot silently ship.
 */
export async function stageWindowsNativeWorker(outdir) {
  const targets = new Set()
  async function visit(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile() && /\.(?:mjs|js)$/i.test(entry.name)) {
        const text = await readFile(file, 'utf8')
        for (const _match of text.matchAll(windowsNativeWorkerReference))
          targets.add(path.resolve(path.dirname(file), 'worker.ps1'))
      }
    }
  }
  await visit(outdir)
  if (targets.size === 0)
    throw Error('The bundled computer-use Windows provider did not reference its worker.ps1 asset.')
  const source = path.join(repo, windowsNativeWorkerSource)
  const staged = []
  for (const target of [...targets].sort()) {
    if (!inside(path.resolve(outdir), target))
      throw Error('The bundled computer-use worker target escaped the emitted chunks: ' + target)
    await mkdir(path.dirname(target), { recursive: true })
    await copyFile(source, target, constants.COPYFILE_EXCL)
    staged.push(target)
  }
  return staged
}

/** Bundled worker entry points and options shared by the portable and its release probe. */
export function portableWorkerBuildOptions(outdir) {
  return {
    absWorkingDir: repo,
    entryPoints: {
      worker: 'apps/desktop/src/worker.mjs',
      'cli-engine': 'apps/cli/src/cli.mjs',
      'stdio-writer': 'packages/acp/src/stdio-writer.ts',
      'conversation-search-worker': 'apps/desktop/src/conversation-search-worker.mjs',
      'source-search-worker': 'packages/local-session/src/source-search-worker.mjs',
      'related-worker': 'packages/local-session/src/related-worker.mjs',
    },
    outdir,
    outExtension: { '.js': '.mjs' },
    chunkNames: 'shared-[hash]',
    mainFields: workerMainFields,
    external: [...workerExternalModules],
    format: 'esm',
    platform: 'node',
    target: 'node24',
    bundle: true,
    splitting: true,
    legalComments: 'eof',
    metafile: true,
    logLevel: 'warning',
  }
}

/** Bundle the portable worker/CLI chunks and stage the Windows computer-use worker asset. */
export async function buildPortableWorkers(outdir) {
  const result = await build(portableWorkerBuildOptions(outdir))
  const ptcWorker = await buildPortablePtcWorker(outdir)
  const windowsWorkerAssets = await stageWindowsNativeWorker(outdir)
  return {
    ...result,
    // Worker-package notices are derived from every bundled input, so include
    // the separately emitted QuickJS worker and its wasm variant's packages.
    metafile: {
      inputs: { ...result.metafile.inputs, ...ptcWorker.metafile.inputs },
      outputs: { ...result.metafile.outputs, ...ptcWorker.metafile.outputs },
    },
    windowsWorkerAssets,
    ptcWorkerAssets: ptcWorker.assets,
  }
}

/** Locate the wasm binary used by the release-sync variant in the bundled worker. */
function quickJsWorkerWasmPath() {
  const fromPtcPackage = createRequire(path.join(repo, 'packages/ptc-quickjs/package.json'))
  const quickJsManifest = fromPtcPackage.resolve('quickjs-emscripten/package.json')
  const fromQuickJs = createRequire(quickJsManifest)
  return fromQuickJs.resolve('@jitl/quickjs-wasmfile-release-sync/wasm')
}

/** Bundle the TypeScript QuickJS PTC worker and stage the wasm it loads beside itself. */
export async function buildPortablePtcWorker(outdir) {
  const outfile = path.join(outdir, 'worker.js')
  const result = await build({
    absWorkingDir: repo,
    entryPoints: { worker: ptcWorkerSource },
    outfile,
    mainFields: workerMainFields,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    bundle: true,
    legalComments: 'eof',
    metafile: true,
    logLevel: 'warning',
  })
  const wasm = path.join(outdir, ptcWorkerWasmAsset)
  await copyFile(quickJsWorkerWasmPath(), wasm, constants.COPYFILE_EXCL)
  return { ...result, assets: [outfile, wasm] }
}

/**
 * Exercise the PTC runtime chunk emitted into the staged application dir. The
 * probe imports the actual packaged runtime, which must resolve its sibling
 * `worker.js`; the worker must load its staged wasm, call a host tool through
 * the protocol and enforce its wall deadline. No source/dist fallback exists.
 */
export async function verifyStagedPtcRuntime(node, outdir, workerBuild) {
  const workerFile = path.join(outdir, 'worker.js')
  const wasmFile = path.join(outdir, ptcWorkerWasmAsset)
  for (const file of [workerFile, wasmFile]) {
    if (!(await exists(file))) throw Error('The staged PTC QuickJS asset is missing: ' + file)
  }
  const runtimeChunks = Object.entries(workerBuild.metafile.outputs)
    .filter(([, info]) => info.exports?.includes('createQuickJsPtcRuntime'))
    .map(([name]) => path.resolve(repo, name))
  if (runtimeChunks.length !== 1)
    throw Error(
      'Expected one bundled PTC runtime chunk, found ' + runtimeChunks.length + ': ' + runtimeChunks.join(', '),
    )
  const runtimeChunk = runtimeChunks[0]
  if (!inside(path.resolve(outdir), runtimeChunk))
    throw Error('The bundled PTC runtime chunk escaped the staged worker directory: ' + runtimeChunk)
  const probeSource = [
    `const { createQuickJsPtcRuntime } = await import(${JSON.stringify(pathToFileURL(runtimeChunk).href)})`,
    `if (typeof createQuickJsPtcRuntime !== 'function') throw Error('The packaged PTC runtime export is unavailable.')`,
    'const runtime = createQuickJsPtcRuntime({',
    `  tools: [{ name: 'add', description: 'Add two integers.', effect: 'read', concurrencySafe: true,`,
    `    inputSchema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'] },`,
    `    outputSchema: { type: 'object', properties: { sum: { type: 'integer' } }, required: ['sum'] } }],`,
    `  handlers: { add: async ({ args }) => ({ sum: args.a + args.b }) },`,
    `  authorize: () => 'allow',`,
    `  execution: { timeoutMs: 1500, maxScriptBytes: 4096, memoryLimitBytes: 8 * 1024 * 1024,`,
    `    workerMaxOldGenerationSizeMb: 16, workerMaxYoungGenerationSizeMb: 8, workerStackSizeMb: 1, terminateGraceMs: 500 },`,
    '})',
    'try {',
    `  const result = await runtime.run({ code: 'const first = await tools.add({ a: 19, b: 23 }); return first.sum;' })`,
    `  if (result.status !== 'completed' || result.value !== 42 || result.calls?.length !== 1)`,
    `    throw Error('The packaged PTC worker failed its bounded tool call: ' + JSON.stringify({ status: result.status, value: result.value, calls: result.calls?.length }))`,
    `  const timed = await runtime.run({ code: 'for (;;) {}' })`,
    `  if (timed.status !== 'cancelled' || timed.reason !== 'timeout')`,
    `    throw Error('The packaged PTC worker did not enforce its wall deadline: ' + JSON.stringify({ status: timed.status, reason: timed.reason }))`,
    `  console.log(JSON.stringify({ ok: true, protocol: result.protocol, value: result.value, calls: result.calls.length, timeout: timed.reason }))`,
    '} finally { await runtime.dispose() }',
    '',
  ].join('\n')
  const probeDir = await mkdtemp(path.join(outdir, '.ptc-runtime-probe-'))
  const probeFile = path.join(probeDir, 'probe.mjs')
  try {
    await writeFile(probeFile, probeSource, { flag: 'wx' })
    const { stdout } = await exec(node, [probeFile], {
      cwd: outdir,
      env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(node) },
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 256 * 1024,
    })
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1))
    if (!result.ok || result.value !== 42 || result.calls !== 1 || result.timeout !== 'timeout')
      throw Error('The packaged PTC worker returned an unexpected probe result: ' + stdout.trim())
    return { ...result, runtimeChunk, worker: workerFile, wasm: wasmFile }
  } finally {
    await rm(probeDir, { recursive: true, force: true })
  }
}

// Compile packages that need their own sibling files directly into the clean staging tree.
async function stageCompiledPackage(application, folder) {
  const source = path.join(repo, 'packages', folder)
  const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
  const modules = path.join(application, 'node_modules')
  const target = path.join(modules, manifest.name)
  const compiler = path.dirname(
    createRequire(path.join(source, 'package.json')).resolve('typescript/package.json'),
  )
  await mkdir(target, { recursive: true })
  await exec(
    process.execPath,
    [
      path.join(compiler, 'bin', 'tsc'),
      '-p',
      path.join(source, 'tsconfig.build.json'),
      '--outDir',
      path.join(target, 'dist'),
    ],
    { cwd: repo, windowsHide: true },
  )
  await writeFile(
    path.join(target, 'package.json'),
    JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      type: 'module',
      dependencies: manifest.dependencies,
      ...manifest.publishConfig,
    }),
  )
  return { source, target, modules, compiler }
}

/** Keep the decoder's import.meta.url relative to its own package. In a split
 * application chunk, ./worker.mjs would start the desktop IPC host instead. */
export async function stageImageValidation(application) {
  const { source, target, modules } = await stageCompiledPackage(application, 'image-validation')
  await copyFile(path.join(source, 'src/worker.mjs'), path.join(target, 'dist/worker.mjs'), constants.COPYFILE_EXCL)
  await stageNodeModule(source, 'sharp', modules)
}

/** Decode real attachments in the shipped Node runtime, without a model or user settings. */
export async function verifyStagedImages(node, application) {
  const formats = ['png', 'jpeg', 'gif', 'webp']
  const modules = path.join(application, 'node_modules')
  const decoder = path.join(modules, '@ih-neo/image-validation/dist/worker.mjs')
  const native = path.join(modules, '@img/sharp-win32-x64')
  for (const file of [decoder, path.join(modules, 'sharp/package.json'), path.join(native, 'package.json')])
    if (!(await exists(file))) throw Error('Missing portable image decoder component: ' + file)

  const source = `
import assert from 'node:assert/strict'
import { validateImage } from '@ih-neo/image-validation'
import sharp from 'sharp'
const width = 5, height = 3
for (const format of ${JSON.stringify(formats)}) {
  const bytes = await sharp({ create: { width, height, channels: 3, background: '#4789ac' } })
    .toFormat(format).toBuffer()
  const info = await validateImage({ mediaType: 'image/' + format, dataBase64: bytes.toString('base64') })
  assert.deepEqual(info, { width, height, frames: 1 })
}`
  try {
    await exec(node, ['--input-type=module', '-e', source], {
      cwd: path.join(application, 'src'),
      env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(node), TEMP: process.env.TEMP },
      windowsHide: true,
      timeout: 30000,
    })
  } catch (cause) {
    throw new Error('The portable image decoder could not validate the bundled image samples.', { cause })
  }
  return formats
}

// The compiler worker loads sibling modules and TypeScript's declaration files by relative path.
async function stageTypeChecker(application) {
  const { compiler, modules } = await stageCompiledPackage(application, 'typescript-check')
  await cp(compiler, path.join(modules, 'typescript'), {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: (file) => includeModuleFile('typescript', path.relative(compiler, file)),
  })
}

async function assertPortableStage(stage, parent, ownership) {
  const current = await lstat(stage, { bigint: true })
  if (
    path.dirname(stage) !== parent ||
    !path.basename(stage).startsWith('.ih-neo-portable-') ||
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    current.ino !== ownership.ino ||
    current.dev !== ownership.dev ||
    path.relative(await realpath(stage), stage) !== ''
  )
    throw Error('Cannot establish ownership of the temporary portable directory.')
}

// A handle on a freshly built Windows runtime can briefly prevent a
// directory rename. Retry only this last step, never the build or checks.
export async function publishPortable(stage, target, ownership) {
  const parent = path.dirname(target)
  const deadline = performance.now() + 2500
  let delay = 25
  for (;;) {
    await assertPortableStage(stage, parent, ownership)
    if (await exists(target)) throw Error('Portable destination was created by another process.')
    try {
      await rename(stage, target)
      return
    } catch (error) {
      const remaining = deadline - performance.now()
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error?.code) || remaining <= 0)
        throw error
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, remaining)))
      delay = Math.min(delay * 2, 250)
    }
  }
}

export async function makePortable({ out, node = process.execPath, runtime: _legacyRuntime }) {
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw Error('This portable build targets Windows x64.')
  if (typeof out !== 'string' || !out.trim())
    throw Error('Supply --out with a new directory for the portable.')
  // `runtime` remains accepted for caller compatibility but is ignored: a Neo
  // portable has no gateway directory and never reads IH_NEO_RUNTIME.
  const destination = await physicalDestination(out)
  const executable = await realpath(node)
  const electron = await realpath(appRequire('electron')),
    electronDir = path.dirname(electron)
  const protectedTrees = [
    electronDir,
    path.dirname(executable),
    await realpath(path.join(repo, 'baseline/packages/desktop/licenses')),
  ]
  if (protectedTrees.some((dir) => inside(dir, destination)))
    throw Error('Choose an output outside the input runtimes and notices.')
  if (await exists(destination)) throw Error('Portable destination already exists: ' + destination)
  await mkdir(path.dirname(destination), { recursive: true })
  const parent = await realpath(path.dirname(destination)),
    target = path.join(parent, path.basename(destination))
  if (protectedTrees.some((dir) => inside(dir, target)))
    throw Error('Output resolves into an input runtime or notices.')
  const stage = await mkdtemp(path.join(parent, '.ih-neo-portable-')),
    ownership = await stat(stage, { bigint: true })
  let published = false
  try {
    const renderer = await buildDesktop()
    const { version } = renderer.source
    for (const entry of await readdir(electronDir)) {
      if (entry.toLowerCase() === path.basename(electron).toLowerCase()) continue
      await cp(path.join(electronDir, entry), path.join(stage, entry), {
        recursive: true,
        force: false,
        errorOnExist: true,
      })
    }
    const resources = path.join(stage, 'resources'),
      application = path.join(resources, 'app'),
      src = path.join(application, 'src'),
      ui = path.join(application, 'build'),
      bin = path.join(resources, 'node')
    for (const dir of [src, ui, bin]) await mkdir(dir, { recursive: true })
    for (const file of renderer.assets) await copyFile(path.join(renderer.out, file), path.join(ui, file))
    for (const file of ['fork-client.cjs', 'diagnostics-main.cjs'])
      await copyFile(path.join(renderer.out, file), path.join(ui, file))
    for (const file of desktopRuntimeSourceFiles)
      await copyFile(path.join(app, 'src', file), path.join(src, file))
    // node-pty's ConPTY helper and its worker resolve next to the original JS module.
    const ptyRoot = path.dirname(appRequire.resolve('node-pty/package.json'))
    const ptyDest = path.join(application, 'node_modules', 'node-pty')
    for (const relative of ['lib', 'prebuilds/win32-x64', 'package.json', 'LICENSE', 'deps/winpty/LICENSE']) {
      const dest = path.join(ptyDest, relative)
      await mkdir(path.dirname(dest), { recursive: true })
      await cp(path.join(ptyRoot, relative), dest, {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: (file) => !/(?:\.pdb|\.map|\.test\.js)$/i.test(file),
      })
    }
    await stageTypeChecker(application)
    await stageImageValidation(application)
    // Keep the signed-in user's DPAPI bridge and its native prebuilds next to the worker.
    await stageNodeModule(
      path.join(repo, 'packages/cache-checkpoints'),
      '@primno/dpapi',
      path.join(application, 'node_modules'),
    )
    // YAML ships a conditional Node entry with its own CommonJS loading semantics.
    await stageNodeModule(
      path.join(repo, 'packages/project-skills'),
      'yaml',
      path.join(application, 'node_modules'),
    )
    await stageNodeModule(
      path.join(repo, 'packages/local-session'),
      'vscode-languageserver-protocol',
      path.join(application, 'node_modules'),
    )
    // Preserve undici's CommonJS entry. Inlining it into a split ESM chunk
    // makes the first proxied request fail on its require('node:assert').
    await stageNodeModule(
      path.join(repo, 'packages/http-transport'),
      'undici',
      path.join(application, 'node_modules'),
    )
    // koffi loads its platform native package from beside its own package directory.
    await stageNodeModule(
      path.join(repo, 'packages/fs-lock'),
      'koffi',
      path.join(application, 'node_modules'),
    )
    const workerBuild = await buildPortableWorkers(src)
    for (const file of ['guest.py', 'reporter.mjs', 'vitest-guest.py', 'shell-guest.py'])
      await copyFile(path.join(repo, 'packages/proposal-verifier/src', file), path.join(src, file))
    await writeFile(
      path.join(application, 'cli.mjs'),
      portableCliEntry,
    )
    await writeFile(
      path.join(application, 'package.json'),
      JSON.stringify(
        {
          name: 'ih-neo',
          version,
          productName: 'I-Harness',
          private: true,
          type: 'module',
          main: 'src/main.cjs',
        },
        null,
        2,
      ) + '\n',
    )
    for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES'])
      await copyFile(path.join(repo, name), path.join(application, name))
    const notices = path.join(application, 'licenses')
    await cp(path.join(repo, 'baseline/packages/desktop/licenses'), notices, { recursive: true })
    await copyFile(path.join(repo, 'packages/web-documents/LICENSE-DeepSeek'), path.join(notices, 'DSH-WEB-LICENSE.txt'))
    await copyFile(
      path.join(repo, 'packages/computer-use/LICENSE-DSH'),
      path.join(notices, 'CUA-DSH-LICENSE.txt'),
    )
    await copyFile(
      path.join(repo, 'baseline/THIRD_PARTY_NOTICES'),
      path.join(notices, 'legacy-THIRD_PARTY_NOTICES'),
    )
    for (const name of ['SLASH_SOURCES.md', 'COMPOSER_SOURCES.md'])
      await copyFile(
        path.join(repo, 'baseline/packages/desktop/src/renderer/session', name),
        path.join(notices, 'ui-controls', name),
      )
    await copyFile(
      path.join(repo, 'packages/git-workspace/src/patch/LICENSE'),
      path.join(notices, 'DSH-FS-PATCH-LICENSE.txt'),
    )
    for (const name of ['OpenCode-MIT.txt', 'Inter-OFL.txt'])
      await copyFile(path.join(app, 'assets', 'reference', name), path.join(notices, name))
    const rendererPackages = await rendererLicenses(
      renderer.rendererInputs,
      path.join(notices, 'renderer-packages'),
    )
    const workerPackages = await rendererLicenses(
      [
        ...Object.keys(workerBuild.metafile.inputs).map((entry) => path.resolve(repo, entry)),
        path.join(application, 'node_modules', 'undici', 'package.json'),
      ],
      path.join(notices, 'worker-packages'),
    )
    await copyFile(executable, path.join(bin, 'node.exe'))
    await copyFile(await nodeLicense(executable), path.join(bin, 'LICENSE'))
    if (await exists(path.join(resources, 'gateway')))
      throw Error('A Neo portable must not contain a legacy gateway directory.')
    const nodeInfo = await verifyBundledNode(path.join(bin, 'node.exe'), resources)
    await verifyStagedLock(path.join(bin, 'node.exe'), application)
    const imageFormats = await verifyStagedImages(path.join(bin, 'node.exe'), application)
    const proxyRuntime = await verifyStagedProxy(path.join(bin, 'node.exe'), application, workerBuild)
    const ptcRuntime = await verifyStagedPtcRuntime(path.join(bin, 'node.exe'), src, workerBuild)
    const vaultHelper = path.join(src, 'dpapi-worker.mjs')
    await copyFile(path.join(repo, 'packages/cache-checkpoints/src/dpapi-worker.mjs'), vaultHelper)
    await exec(path.join(bin, 'node.exe'), [vaultHelper, '--self-check'], {
      cwd: src,
      windowsHide: true,
      timeout: 10000,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot },
    })
    const cli = await exec(
      path.join(bin, 'node.exe'),
      ['--no-experimental-sqlite', path.join(application, 'cli.mjs'), 'help'],
      {
        cwd: resources,
        windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, PATH: bin },
      },
    )
    if (!cli.stdout.includes('ih-neo typecheck')) throw Error('The packaged CLI entry did not start.')
    if (nodeInfo.platform !== 'win32' || nodeInfo.arch !== 'x64')
      throw Error('The selected worker is not Windows x64 Node.')
    await copyFile(electron, path.join(stage, 'I-Harness.exe'))
    const files = await inventory(stage),
      payloadSha256 = hash(JSON.stringify(files))
    const manifest = portableManifest({
      version,
      source: renderer.source,
      node: nodeInfo,
      electron: JSON.parse(await readFile(path.join(electronDir, '..', 'package.json'), 'utf8')).version,
      rendererPackages,
      workerPackages,
      payloadSha256,
      files,
    })
    await writeFile(path.join(stage, 'portable-receipt.json'), JSON.stringify(manifest, null, 2) + '\n', {
      flag: 'wx',
    })
    await publishPortable(stage, target, ownership)
    published = true
    return {
      destination: target,
      source: renderer.source,
      files: files.length,
      bytes: manifest.bytes,
      runtimePackages: manifest.dependencies.length,
      runtimeBytes: manifest.runtimeBytes,
      payloadSha256,
      node: nodeInfo.version,
      electron: manifest.electron,
      proxyRuntime,
      imageFormats,
      ptcRuntime: { value: ptcRuntime.value, calls: ptcRuntime.calls, timeout: ptcRuntime.timeout },
    }
  } finally {
    if (!published) {
      await assertPortableStage(stage, parent, ownership)
      await rm(stage, { recursive: true, force: false })
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, node: { type: 'string' } },
  })
  console.log(JSON.stringify(await makePortable(values)))
}

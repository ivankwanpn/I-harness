// Release QA for the bundled computer-use runtime, native worker asset and
// Desktop approval surfaces in a built Windows x64 portable.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import ts from 'typescript'
import { workerExternalModules, windowsNativeWorkerSource } from '../apps/desktop/scripts/portable.mjs'

const run = promisify(execFile)
const repo = fileURLToPath(new URL('../', import.meta.url))
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const usage =
  'Usage: node audit/check-portable-computer-use.mjs <portable> [--allow-dirty] [--worker-handshake]'
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'allow-dirty': { type: 'boolean' },
    'worker-handshake': { type: 'boolean' },
  },
})
assert(positionals.length === 1 && positionals[0], usage)
assert(process.platform === 'win32' && process.arch === 'x64', 'Windows x64 is required')
const base = path.resolve(positionals[0])
const app = path.join(base, 'resources', 'app')
const src = path.join(app, 'src')
const receipt = JSON.parse(await readFile(path.join(base, 'portable-receipt.json'), 'utf8'))
const expectedVersion = JSON.parse(
  await readFile(path.join(repo, 'apps/desktop/package.json'), 'utf8'),
).version
assert.equal(receipt.format, 1)
assert.equal(receipt.version, expectedVersion)
assert.equal(receipt.source.version, expectedVersion)
assert.match(receipt.source.commit, /^[0-9a-f]{40}$/)
if (!values['allow-dirty']) assert.equal(receipt.source.dirty, false, 'Build the portable from committed sources')
assert.equal(receipt.payloadSha256, sha256(JSON.stringify(receipt.files)))
assert.equal(JSON.parse(await readFile(path.join(app, 'package.json'), 'utf8')).version, expectedVersion)
const receiptFiles = new Map(receipt.files.map((file) => [file.path, file]))
assert.equal(receiptFiles.size, receipt.files.length, 'Duplicate receipt path')

async function listFiles(folder) {
  const files = []
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name)
    if (entry.isDirectory()) files.push(...(await listFiles(file)))
    else if (entry.isFile()) files.push(file)
  }
  return files
}

const emitted = new Map()
for (const file of await listFiles(src)) {
  if (!/\.(?:mjs|js)$/i.test(file)) continue
  const relative = path.relative(src, file).split(path.sep).join('/')
  emitted.set(relative, await readFile(file, 'utf8'))
}

// The native provider resolves new URL('./worker.ps1', import.meta.url) from its
// emitted chunk. Require the canonical worker beside every referencing chunk,
// and require each shipped copy in the portable receipt.
const workerReference = /new URL\(\s*["']\.\/worker\.ps1["']\s*,\s*import\.meta\.url\s*\)/
const referencing = [...emitted].filter(([, text]) => workerReference.test(text)).map(([name]) => name)
assert(referencing.length > 0, 'Emitted chunks do not reference the Windows computer-use worker.ps1')
const canonical = await readFile(path.join(repo, windowsNativeWorkerSource))
const workerTargets = new Set()
for (const name of referencing) {
  assert(!name.split('/').includes('..'), 'Unexpected emitted chunk path: ' + name)
  const target = path.resolve(src, path.posix.dirname(name), 'worker.ps1')
  const relative = path.relative(src, target)
  assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Worker target escaped src')
  workerTargets.add(target)
}
assert(
  [...workerTargets].some((target) => path.relative(src, target) === 'worker.ps1'),
  'Expected resources/app/src/worker.ps1 beside the flat bundled chunks',
)
for (const target of workerTargets) {
  const bytes = await readFile(target)
  assert.deepEqual(bytes, canonical, 'Bundled computer-use worker differs from packages/computer-use-windows/src/worker.ps1')
  const relative = 'resources/app/' + path.relative(app, target).split(path.sep).join('/')
  const record = receiptFiles.get(relative)
  assert(record, 'Portable receipt is missing ' + relative)
  assert.equal(record.bytes, bytes.length)
  assert.equal(record.sha256, sha256(bytes))
}

// Retained production computer-use modules and Desktop approvals in emitted code.
const allChunks = [...emitted.values()].join('\n')
for (const marker of [
  'createReadOnlyComputerUseRuntime',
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
  'cua_observe',
  'cua_control',
  'computer-use-control',
  'allowSystemInput',
])
  assert(allChunks.includes(marker), 'Missing bundled computer-use marker: ' + marker)
const workerChunk = emitted.get('worker.mjs')
const cliChunk = emitted.get('cli-engine.mjs')
assert(workerChunk, 'Missing bundled worker.mjs')
assert(cliChunk, 'Missing bundled cli-engine.mjs')
for (const marker of [
  'createDesktopComputerUseControl',
  'computer-use/pending',
  'computer-use/answer',
  'grants-control.json',
  'publishToolImages',
])
  assert(workerChunk.includes(marker), 'Missing Desktop computer-use bridge marker: ' + marker)
for (const marker of [
  '--computer-use',
  'COMPUTER_USE_TTY_REQUIRED',
  'prepareAskComputerUse',
  'formatControlApplicationAccessPrompt',
  'formatSystemInputAccessPrompt',
  'formatToolApprovalPrompt',
])
  assert(cliChunk.includes(marker), 'Missing CLI computer-use marker: ' + marker)
const renderer = await readFile(path.join(app, 'build', 'workbench.js'), 'utf8')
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
  assert(renderer.includes(marker), 'Missing Desktop renderer computer-use marker: ' + marker)

// Every bare import must resolve to a Node builtin or an explicitly staged
// external. Parse the emitted ESM (not raw text) so JSDoc and string literals
// such as "import('@ih-neo/git-workspace')" are not mistaken for imports.
const allowedExternal = (name) =>
  isBuiltin(name) || workerExternalModules.some((external) => name === external || name.startsWith(external + '/'))
function moduleSpecifiers(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const specifiers = []
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    )
      specifiers.push(node.moduleSpecifier.text)
    else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) specifiers.push(node.arguments[0].text)
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require')
        specifiers.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return specifiers
}
const unexpected = new Map()
for (const [file, text] of emitted)
  for (const specifier of moduleSpecifiers(file, text)) {
    if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('file:')) continue
    if (allowedExternal(specifier)) continue
    if (!unexpected.has(specifier)) unexpected.set(specifier, file)
  }
assert.deepEqual([...unexpected], [], 'Unexpected bundled import specifiers: ' + JSON.stringify([...unexpected]))

const summary = { version: receipt.version, sourceCommit: receipt.source.commit, workerTargets: [...workerTargets] }
const temp = await mkdtemp(path.join(os.tmpdir(), 'ih-neo-cua-qa-'))
try {
  const nodeExe = path.join(base, 'resources', 'node', 'node.exe')
  const cli = path.join(app, 'cli.mjs')
  const bin = path.dirname(nodeExe)
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const env = {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    PATH: bin,
    TEMP: temp,
    TMP: temp,
    HOME: temp,
    USERPROFILE: temp,
    IH_NEO_HOME: path.join(temp, 'neo'),
    IH_NEO_DESKTOP_HOME: path.join(temp, 'desktop'),
    IH_CONFIG_DIR: path.join(temp, 'config'),
  }
  const options = { cwd: temp, env, windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }
  const { stdout: help } = await run(nodeExe, ['--no-experimental-sqlite', cli, 'help'], options)
  assert.match(help, /^ih-neo ask\b/m)
  assert.ok(help.includes('--computer-use read|control'), 'Bundled CLI help lacks the computer-use opt-in')
  const { stdout: statusOut } = await run(
    nodeExe,
    ['--no-experimental-sqlite', cli, 'computer-use', 'status', '--json'],
    options,
  )
  const status = JSON.parse(statusOut.trim())
  assert.equal(status.package, '@ih-neo/computer-use')
  assert.equal(typeof status.hostAvailable, 'boolean')
  assert.equal(typeof status.toolsEnabled, 'boolean')
  assert.equal(typeof status.inputGap?.quietForMs, 'number')
  summary.cliStatus = { ok: true, package: status.package }

  // Load the emitted runtime entry from the extracted portable with the bundled
  // Node runtime, and build both opt-in runtimes without touching the OS.
  const exportsPattern = /\bexport\s*\{[^}]*\bcreateControlledComputerUseRuntime\b[^}]*\}/
  const runtimeEntries = [...emitted]
    .filter(([, text]) => exportsPattern.test(text))
    .map(([name]) => name)
  assert(runtimeEntries.length > 0, 'No emitted computer-use runtime entry chunk in the portable')
  const runtimeEntry =
    runtimeEntries.find((name) => /\bexport\s*\{[^}]*\bcreateReadOnlyComputerUseRuntime\b[^}]*\}/.test(emitted.get(name))) ??
    runtimeEntries[0]
  const runtimeUrl = pathToFileURL(path.resolve(src, runtimeEntry)).href
  const apiProbe = [
    `const mod = await import(${JSON.stringify(runtimeUrl)});`,
    "if (typeof mod.createReadOnlyComputerUseRuntime !== 'function') throw new Error('missing read-only runtime');",
    "if (typeof mod.createControlledComputerUseRuntime !== 'function') throw new Error('missing controlled runtime');",
    "const read = mod.createReadOnlyComputerUseRuntime({ presentApplicationAccess: () => false });",
    "const control = mod.createControlledComputerUseRuntime({ presentApplicationAccess: () => false, presentSystemInputAccess: () => 'denied' });",
    "const names = (runtime) => runtime.toolPackage.tools.map((tool) => tool.definition.name);",
    'const result = { readOnlyMode: read.mode, controlMode: control.mode, readOnlyTools: names(read), controlTools: names(control) };',
    'await read.close();',
    'await control.close();',
    'console.log(JSON.stringify(result));',
  ].join('\n')
  const { stdout: apiOut } = await run(
    nodeExe,
    ['--no-experimental-sqlite', '--input-type=module', '-e', apiProbe],
    { ...options, cwd: src },
  )
  const api = JSON.parse(apiOut.trim().split(/\r?\n/).pop())
  assert.deepEqual(api, {
    readOnlyMode: 'read',
    controlMode: 'control',
    readOnlyTools: ['cua_observe'],
    controlTools: ['cua_observe', 'cua_control'],
  })
  summary.bundledRuntime = api

  if (values['worker-handshake']) {
    // Read-only capability handshake only: starts the shipped PowerShell worker
    // at resources/app/src/worker.ps1, compiles its read-only C#, and sends no
    // input or user-window capture. Requires an unlocked interactive desktop.
    const powerShell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')
    const workerEnv = {
      ...env,
      PATH: [bin, powerShell, path.join(systemRoot, 'System32'), systemRoot].join(';'),
      PSModulePath: path.join(powerShell, 'Modules'),
    }
    const handshakeProbe = [
      `const mod = await import(${JSON.stringify(runtimeUrl)});`,
      "const runtime = mod.createReadOnlyComputerUseRuntime({ presentApplicationAccess: () => false });",
      'try {',
      '  const caps = await runtime.getCapabilities();',
      '  console.log(JSON.stringify(caps));',
      '} finally {',
      '  await runtime.close();',
      '}',
    ].join('\n')
    const { stdout: handshakeOut } = await run(
      nodeExe,
      ['--no-experimental-sqlite', '--input-type=module', '-e', handshakeProbe],
      { ...options, env: workerEnv, cwd: src, timeout: 90000 },
    )
    const caps = JSON.parse(handshakeOut.trim().split(/\r?\n/).pop())
    assert.equal(caps.available, true, 'Bundled read-only worker handshake was unavailable')
    assert.equal(caps.platform, 'windows')
    assert.equal(caps.systemInput, false)
    assert.ok(caps.methods.includes('listApps'), 'Read-only worker lacks listApps')
    assert.ok(caps.methods.includes('screenshot'), 'Read-only worker lacks screenshot')
    assert.ok(!caps.methods.includes('click') && !caps.methods.includes('typeText'), 'Read-only worker advertised input')
    summary.workerHandshake = {
      available: caps.available,
      platform: caps.platform,
      sessionLocked: caps.sessionLocked,
      systemInput: caps.systemInput,
      methods: caps.methods,
    }
  }
  console.log(JSON.stringify(summary, null, 2))
} finally {
  await rm(temp, { recursive: true, force: true })
}

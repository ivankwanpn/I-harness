// node audit/check-bedrock-bundle.mjs [UNPACKED_PORTABLE_ROOT]
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { Socket } from 'node:net'
import path from 'node:path'
import { mock } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const source = new URL('../packages/local-session/src/catalog-transport.mjs', import.meta.url)
// Follow the catalog's dynamic import. An unrelated or stale SDK chunk cannot satisfy this check.
const sdkImport = /\bListFoundationModelsCommand\b[^{};]*\}\s*=\s*await import\(["'](\.\/shared-[\w-]+\.mjs)["']\)/

async function memoryChunks() {
  const { workerMainFields } = await import('../apps/desktop/scripts/portable.mjs')
  const { build } = createRequire(new URL('../apps/desktop/package.json', import.meta.url))('esbuild')
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(source)],
    outdir: import.meta.dirname,
    outExtension: { '.js': '.mjs' },
    chunkNames: 'shared-[hash]',
    mainFields: workerMainFields,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    bundle: true,
    splitting: true,
    legalComments: 'eof',
    write: false,
  })
  return new Map(outputFiles.map(file => ['memory:///' + path.basename(file.path), file.text]))
}

async function portableChunks(root) {
  const dir = path.resolve(root, 'resources/app/src')
  const files = new Map()
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^shared-[\w-]+\.mjs$/.test(entry.name)) continue
    const url = pathToFileURL(path.join(dir, entry.name))
    const code = await readFile(url, 'utf8')
    // Leave SDK loading and all its relative imports to Node in the unpacked application.
    if (sdkImport.test(code)) files.set(url.href, code)
  }
  return files
}

async function check(catalog, sdk, label) {
  const { BedrockClient, ListFoundationModelsCommand } = sdk
  const namedExports = ['BedrockClient', 'ListFoundationModelsCommand']
  for (const name of namedExports) assert.equal(typeof sdk[name], 'function', label + ' ' + name)
  const results = { namedExports }
  for (const [scenario, code] of [
    ['success'],
    ['denied', 'CATALOG_UNAVAILABLE'],
    ['cancelled', 'CATALOG_CANCELLED'],
  ]) {
    const context = label + ' ' + scenario
    const controller = new AbortController()
    const client = BedrockClient.prototype
    const destroy = mock.method(client, 'destroy')
    let destroysBeforeResponse, result
    const send = mock.method(client, 'send', async (_, { abortSignal }) => {
      await Promise.resolve()
      destroysBeforeResponse = destroy.mock.callCount()
      if (scenario === 'cancelled') controller.abort()
      abortSignal.throwIfAborted()
      if (scenario === 'denied') throw new Error('synthetic SDK denial')
      return {
        modelSummaries: [
          { modelId: 'fixture.sample:0', modelName: 'Sample', inputModalities: ['TEXT', 'IMAGE'] },
          { id: 'missing-model-id' },
        ],
      }
    })
    try {
      const load = () => assert.fail('Unexpected runtime dependency')
      const pending = catalog(load, { protocol: 'bedrock' }, undefined, controller.signal)
      if (code) {
        await assert.rejects(pending, error => {
          assert.equal(error.code, code)
          assert.doesNotMatch(error.publicMessage, /synthetic SDK denial/)
          result = error.code
          return true
        }, context)
      } else {
        result = await pending
        assert.deepEqual(result, [
          { id: 'fixture.sample:0', name: 'Sample', inputModalities: ['text', 'image'] },
        ])
      }
      // Check outside send: providerCatalog sanitizes exceptions thrown by the SDK.
      assert.equal(send.mock.callCount(), 1, context + ' send')
      assert.equal(destroysBeforeResponse, 0, context + ' premature destroy')
      assert.equal(destroy.mock.callCount(), 1, context + ' destroy')
      const call = send.mock.calls[0]
      assert.ok(call.this === destroy.mock.calls[0].this, context + ' destroyed a different client')
      const [command, { abortSignal }] = call.arguments
      assert.ok(command instanceof ListFoundationModelsCommand, context)
      assert.deepEqual(command.input, { byOutputModality: 'TEXT' })
      assert.ok(abortSignal instanceof AbortSignal, context)
      assert.equal(abortSignal.aborted, scenario === 'cancelled', context)
      assert.equal(abortSignal.reason, controller.signal.reason, context)
      results[scenario] = { result, aborted: abortSignal.aborted, destroy: destroy.mock.callCount() }
    } finally {
      send.mock.restore()
      destroy.mock.restore()
    }
  }
  return results
}

const [root, ...extra] = process.argv.slice(2)
assert.ok(!extra.length && root !== '', 'Usage: node audit/check-bedrock-bundle.mjs [UNPACKED_PORTABLE_ROOT]')
const files = root ? await portableChunks(root) : await memoryChunks()
const callers = [...files].filter(([, code]) => sdkImport.test(code))
assert.equal(callers.length, 1, 'Expected one worker chunk importing ListFoundationModelsCommand for Bedrock discovery')
const [[url, code]] = callers
const sdkUrl = new URL(sdkImport.exec(code)[1], url)
// Expose the worker's private function in memory without starting the desktop host.
files.set(url, code + '\nexport { providerCatalog as auditCatalog }\n')
const hooks = registerHooks({
  load(url, context, next) {
    if (files.has(url)) return { format: 'module', source: files.get(url), shortCircuit: true }
    return next(url, context)
  },
})
const env = process.env
const connect = mock.method(Socket.prototype, 'connect', () => assert.fail('Unexpected network connection'))
try {
  // No inherited profiles, endpoints or credentials. A file cannot contain a .aws directory.
  process.env = {
    HOME: import.meta.filename,
    USERPROFILE: import.meta.filename,
    AWS_REGION: 'us-west-2',
    AWS_EC2_METADATA_DISABLED: 'true',
  }
  const sourceSdk = pathToFileURL(createRequire(source).resolve('@aws-sdk/client-bedrock'))
  const expected = await check((await import(source)).providerCatalog, await import(sourceSdk), 'source')
  const actual = await check((await import(url)).auditCatalog, await import(sdkUrl), 'bundle')
  assert.deepEqual(actual, expected)
  assert.equal(connect.mock.callCount(), 0)
  console.log(JSON.stringify({
    mode: root ? 'portable' : 'memory',
    sdk: path.basename(sdkUrl.pathname),
    ...actual,
    connections: connect.mock.callCount(),
  }))
} finally {
  process.env = env
  connect.mock.restore()
  hooks.deregister()
}

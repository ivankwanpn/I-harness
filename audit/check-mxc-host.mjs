// A local qualification probe, never a production launcher. The only workload
// is the fixed synthetic source below. No repository contents or user command.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { finished } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

async function observe(sdk, request, stop = false) {
  const handle = await sdk.spawn(request)
  try {
    const output = handle.standardOutput
    const errors = handle.standardError
    assert.ok(output && errors)
    const chunks = [],
      diagnostics = []
    let cancelled = false
    output.on('data', (part) => {
      chunks.push(part)
      if (stop && !cancelled && Buffer.concat(chunks).toString().includes('ready')) {
        cancelled = true
        handle.kill()
      }
    })
    errors.on('data', (part) => diagnostics.push(part))
    const [end] = await Promise.all([handle.wait(), finished(output), finished(errors)])
    assert.equal(end.timedOut, false)
    assert.equal(handle.warnings.length, 0)
    return {
      exit: end.exitCode,
      cancelled,
      out: Buffer.concat(chunks).toString(),
      err: Buffer.concat(diagnostics).toString(),
    }
  } finally {
    handle.dispose()
  }
}

async function qualify(sdk, folder, version) {
  const base = await fs.realpath(process.execPath)
  const sys = process.env.SystemRoot
  const src = path.join(folder, 'source')
  const scratch = path.join(folder, 'scratch')
  await Promise.all([fs.mkdir(src), fs.mkdir(scratch)])
  const entry = path.join(src, 'entry.mjs')
  const input = path.join(src, 'input.txt')
  await fs.writeFile(input, 'sample', { flag: 'wx' })
  let accepted = 0
  const listener = net.createServer((connection) => {
    accepted++
    connection.end()
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  try {
    const port = listener.address().port
    // Check that the local synthetic peer can actually receive a connection.
    const control = net.connect(port, '127.0.0.1')
    await once(control, 'close')
    assert.equal(accepted, 1)
    const source = [
      "import fs from 'node:fs'; import net from 'node:net'; import path from 'node:path'",
      "const read = fs.readFileSync('input.txt', 'utf8')",
      "let write; try { fs.writeFileSync('extra.txt', 'sample', {flag:'wx'}) } catch (err) { write = err.code }",
      "const local = path.join(process.env.IH_QA_SCRATCH, 'note.txt')",
      "fs.writeFileSync(local, 'ok', {flag:'wx'})",
      'const socket = net.connect(' + port + ", '127.0.0.1')",
      "const loopback = await new Promise(resolve => { socket.once('connect', () => resolve('connected')); socket.once('error', (err) => resolve(err.code)); socket.setTimeout(3500, () => resolve('timeout')) })",
      'socket.destroy()',
      "console.error('sample-notice'); console.log(JSON.stringify({read, write, loopback, scratch:fs.readFileSync(local, 'utf8'), isolated:!process.env.IH_QA_HOST_MARKER}))",
    ].join('\n')
    await fs.writeFile(entry, source, { flag: 'wx' })
    const request = {
      containment: { type: 'processcontainer' },
      filesystem: {
        readonlyPaths: [src, base, path.join(sys, 'System32'), path.join(sys, 'WinSxS')],
        readwritePaths: [scratch],
      },
      network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
      // Node needs desktop handles while starting. No input or clipboard access.
      ui: { disable: false, clipboard: 'none', allowInputInjection: false },
      workingDirectory: src,
      inheritDefaultEnvironment: false,
      environment: {
        SystemRoot: sys,
        windir: sys,
        LOCALAPPDATA: scratch,
        TEMP: scratch,
        TMP: scratch,
        IH_QA_SCRATCH: scratch,
      },
      timeoutMs: 20000,
      command: '"' + base + '" --no-warnings "' + entry + '"',
    }
    const support = sdk.getPlatformSupport()
    assert.ok(support.availableMethods.includes('processcontainer'))
    const check = sdk.probe(request)
    assert.equal(check.error, undefined)
    assert.equal(check.tier, 'base-container')
    process.env.IH_QA_HOST_MARKER = 'synthetic'
    const action = await observe(sdk, request)
    assert.equal(action.exit, 0)
    assert.ok(action.err.trim() === 'sample-notice')
    const result = JSON.parse(action.out)
    assert.equal(result.read, 'sample')
    assert.ok(['EACCES', 'EPERM'].includes(result.write))
    assert.equal(result.scratch, 'ok')
    assert.equal(result.isolated, true)
    assert.ok(['timeout', 'EACCES', 'EPERM', 'ETIMEDOUT'].includes(result.loopback))
    assert.equal(accepted, 1)
    assert.deepEqual((await fs.readdir(src)).sort(), ['entry.mjs', 'input.txt'])
    assert.equal(await fs.readFile(input, 'utf8'), 'sample')
    assert.equal(await fs.readFile(path.join(scratch, 'note.txt'), 'utf8'), 'ok')
    await fs.writeFile(entry, "console.log('ready');setTimeout(() => console.log('ran late'), 9000)")
    const stop = await observe(sdk, request, true)
    assert.equal(stop.cancelled, true)
    assert.notEqual(stop.exit, 0)
    assert.ok(stop.out.trim() === 'ready')
    return {
      sdk: version,
      node: process.versions.node,
      tier: check.tier,
      sampleRead: true,
      sourceWrite: result.write,
      privateWrite: true,
      environmentMarkerAbsent: true,
      loopback: result.loopback,
      controlConnections: 1,
      sandboxConnections: accepted - 1,
      streamsEnded: true,
      exit: action.exit,
      stopExit: stop.exit,
      workload: 'synthetic-node-only',
      projectExecution: false,
    }
  } finally {
    listener.close()
  }
}

async function main() {
  const root = process.argv[2]
  if (process.platform !== 'win32' || !root || !path.isAbsolute(root))
    throw Error('Specify an absolute test directory containing the approved SDK for Windows.')
  const dir = await fs.realpath(root)
  const resolve = createRequire(path.join(dir, 'index.js'))
  const manifest = resolve('@microsoft/mxc-sdk/package.json')
  assert.equal(manifest.version, '1.2.0')
  const lib = await fs.realpath(resolve.resolve('@microsoft/mxc-sdk/v1'))
  assert.ok(lib.startsWith(dir + path.sep))
  const sdk = await import(pathToFileURL(lib).href)
  const parent = await fs.realpath(os.tmpdir())
  const fixture = await fs.mkdtempDisposable(path.join(parent, 'neo mxc '))
  const identity = await fs.stat(fixture.path, { bigint: true })
  try {
    return await qualify(sdk, fixture.path, manifest.version)
  } finally {
    const current = await fs.lstat(fixture.path, { bigint: true })
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.ino !== identity.ino ||
      current.dev !== identity.dev ||
      path.dirname(await fs.realpath(fixture.path)) !== parent ||
      !path.basename(fixture.path).startsWith('neo mxc ')
    )
      throw Error('Fixture identity changed')
    await fixture.remove()
  }
}
console.log(JSON.stringify(await main()))

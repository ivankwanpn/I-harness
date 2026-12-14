import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startLocalModels } from './local-model-server.mjs'
import { fixture, patch } from './atomic-patch-fixture.mjs'

const exec = promisify(execFile)
const dev = {
  node: process.execPath,
  cli: fileURLToPath(new URL('../apps/cli/src/cli.mjs', import.meta.url)),
  gateway: process.env.IH_AUDIT_GATEWAY,
}
const injection = fileURLToPath(new URL('./cut-patch-publication.cjs', import.meta.url))
async function command(mode, env, repo, session, cmd, args, cut) {
  const argv = [
    '--no-experimental-sqlite',
    ...(cut ? ['--require', injection] : []),
    mode.cli,
    cmd,
    '--workspace',
    repo,
    '--session',
    session,
    ...args,
  ]
  try {
    const { stdout } = await exec(mode.node, argv, {
      windowsHide: true,
      env: { ...env, IH_NEO_PATCH_CUT: cut ?? '', IH_NEO_PATCH_FIXTURE: repo },
      timeout: 50000,
      maxBuffer: 4 * 1024 * 1024,
    })
    return { code: 0, stdout, stderr: '' }
  } catch (e) {
    if (typeof e.code !== 'number' || e.signal) throw e
    return { code: e.code, stdout: e.stdout, stderr: e.stderr }
  }
}
async function sessionFile(home, session) {
  const found = (await readdir(home, { recursive: true })).filter(
    (name) =>
      path.basename(path.dirname(name)) === session && /^session\.v\d+\.jsonl$/.test(path.basename(name)),
  )
  assert.equal(found.length, 1)
  return path.join(home, found[0])
}
async function exercise(mode, f, root, protocol, cut) {
  const local = await f.localState(),
    home = path.join(root, 'state'),
    scratch = path.join(root, 'temp')
  await mkdir(scratch, { recursive: true })
  const before = f.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/ih-neo/operations')
  const input = 'Change the price implementation, its caller and tests together.'
  let price, caller, published, peerError
  const packets = []
  const peer = await startLocalModels({
    onError(e) {
      peerError = e
    },
    handleTool({ result, offered, bytes }) {
      packets.push(bytes)
      if (!result) {
        assert(offered.includes('apply_patch'))
        return { tool: 'read_file', id: 'source', args: { path: 'rate.mjs' } }
      }
      if (result.id === 'source') {
        price = JSON.parse(result.content)
        return { tool: 'read_file', id: 'caller', args: { path: 'caller.mjs', revision: price.revision } }
      }
      if (result.id === 'caller') {
        caller = JSON.parse(result.content)
        return {
          tool: 'apply_patch',
          id: 'batch',
          args: {
            revision: price.revision,
            input: patch,
            versions: { 'rate.mjs': price.version, 'caller.mjs': caller.version },
          },
        }
      }
      if (result.id === 'batch') {
        published = JSON.parse(result.content)
        assert.deepEqual(
          published.changes.map((c) => c.kind),
          ['move', 'edit', 'create', 'delete'],
        )
        return {
          tool: 'read_file',
          id: 'verify',
          args: {
            path: 'price.mjs',
            revision: published.revision,
            version: published.changes[0].after.version,
          },
        }
      }
      assert.equal(result.id, 'verify')
      assert.equal(JSON.parse(result.content).content, 'export const price = 9\n')
      return { text: 'Verified the published price.' }
    },
  })
  const session = 'changes'
  const env = {
    ...process.env,
    IH_NEO_HOME: home,
    IH_NEO_RUNTIME: mode.gateway,
    IH_NEO_BASE_URL: peer.baseUrl,
    IH_NEO_MODEL: 'fixture',
    IH_NEO_PROTOCOL: protocol,
    IH_NEO_API_KEY: 'synthetic',
    NODE_OPTIONS: '',
    TMP: scratch,
    TEMP: scratch,
    TMPDIR: scratch,
  }
  const run = (cmd, args, phase) => command(mode, env, f.repo, session, cmd, args, phase)
  const ask = ['--propose', '--input-id', 'refactor', '--stream-json', input]
  let out
  try {
    out = await run('ask', ask, cut)
  } finally {
    await peer.close()
  }
  if (peerError) throw peerError
  const stopped = cut === 'before' || cut === 'after'
  assert.equal(
    out.code,
    cut === 'before' ? 73 : cut === 'after' ? 74 : 0,
    out.stderr + ' ' + out.stdout.slice(-550),
  )
  assert.equal(packets.length, stopped ? 3 : 5)
  const history = await run('history', ['--events', '--json'])
  assert.equal(history.code, 0, history.stderr)
  const facts = JSON.parse(history.stdout).events
  const request = facts.find(
    (e) => e.fact.type === 'tool/request' && e.fact.calls.some((c) => c.name === 'apply_patch'),
  )
  assert(request)
  const statusArgs = ['--request', String(request.revision), '--call-id', 'batch', '--json']
  const file = await sessionFile(home, session),
    journal = await readFile(file)
  assert.deepEqual(
    (await readdir(scratch)).filter((s) => s.startsWith('ih-neo-proposal-index-')),
    [],
  )
  const status = await run('patch-status', statusArgs)
  assert.equal(status.code, cut === 'before' ? 1 : 0, status.stderr)
  const info = JSON.parse(status.stdout)
  assert.equal(info.publication, cut === 'before' ? 'unconfirmed' : 'confirmed')
  assert.equal(info.resultRecorded, !stopped)
  assert.equal(info.turnStatus, stopped ? 'started' : 'completed')
  assert.equal(info.callId, 'batch')
  assert.equal(info.sessionId, session)
  assert.deepEqual(await run('patch-status', statusArgs), status)
  let tree, changes
  if (cut === 'before') {
    assert.equal(info.code, 'PATCH_PUBLICATION_NOT_CONFIRMED')
    assert.equal(f.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/ih-neo/operations'), before)
  } else {
    const { receipt } = info
    assert.equal(f.git('rev-parse', receipt.revision + '^'), f.head)
    assert.equal(f.git('rev-parse', receipt.ref), receipt.revision)
    assert.equal(f.git('rev-list', '--count', f.head + '..' + receipt.ref), '1')
    tree = f.git('rev-parse', receipt.revision + '^{tree}')
    changes = receipt.changes
    assert.deepEqual(
      changes.map((c) => [c.kind, c.path, c.to]),
      [
        ['move', 'rate.mjs', 'price.mjs'],
        ['edit', 'caller.mjs', undefined],
        ['create', 'test/price.test.mjs', undefined],
        ['delete', 'obsolete.txt', undefined],
      ],
    )
    if (!stopped) {
      assert.deepEqual(receipt, published)
      const completed = out.stdout
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s))
        .at(-1)
      assert.equal(completed.input.answer, 'Verified the published price.')
      const duplicate = await run('ask', ask)
      assert.equal(duplicate.code, 0, duplicate.stderr)
      assert.equal(
        JSON.parse(duplicate.stdout.trim().split('\n').at(-1)).input.answer,
        completed.input.answer,
      )
    }
    if (cut === 'lost-ack') {
      const ref = 'refs/ih-neo/operations/' + receipt.ref.split('/').at(-1) + '/' + receipt.operation
      f.git('update-ref', ref, f.head, receipt.revision)
      try {
        const changed = await run('patch-status', statusArgs)
        assert.equal(changed.code, 1)
        const observed = JSON.parse(changed.stdout)
        assert.equal(observed.publication, 'unconfirmed')
        assert.equal(observed.code, 'PATCH_RECEIPT_UNCONFIRMED')
      } finally {
        f.git('update-ref', ref, receipt.revision, f.head)
      }
    }
  }
  assert.deepEqual(await readFile(file), journal)
  if (stopped) {
    const same = await run('ask', ask)
    assert.notEqual(same.code, 0, 'An unfinished turn requires acknowledgement')
    assert.deepEqual(await readFile(file), journal)
    const ack = await run('acknowledge', ['--input-id', 'refactor', '--start', String(info.start), '--json'])
    assert.equal(ack.code, 0, ack.stderr)
    const observed = JSON.parse((await run('patch-status', statusArgs)).stdout)
    assert.equal(observed.publication, info.publication)
    assert.equal(observed.resultRecorded, false)
    assert.notEqual(observed.turnStatus, 'started')
  }
  assert.deepEqual(await f.localState(), local)
  return {
    protocol,
    cut: cut ?? null,
    tree,
    changes,
    publication: info.publication,
    turnStatus: info.turnStatus,
    resultRecorded: info.resultRecorded,
    packets,
  }
}
export async function probeAtomic(portable, phases = true) {
  const top = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-patch-cli-'))
  const f = await fixture(top)
  const modes = [['dev', dev]]
  if (portable)
    modes.push([
      'portable',
      {
        node: path.join(portable, 'resources/node/node.exe'),
        cli: path.join(portable, 'resources/app/cli.mjs'),
        gateway: path.join(top, 'unavailable ambient gateway'),
      },
    ])
  const results = []
  for (const [name, mode] of modes) {
    for (const protocol of ['chat', 'responses', 'messages']) {
      const run = await exercise(mode, f, path.join(top, name + '-' + protocol), protocol)
      if (results.length) {
        assert.equal(run.tree, results[0].tree)
        assert.deepEqual(run.changes, results[0].changes)
      }
      results.push({ mode: name, ...run })
    }
    if (phases)
      for (const phase of ['before', 'after', 'lost-ack'])
        results.push({
          mode: name,
          ...(await exercise(mode, f, path.join(top, name + '-' + phase), 'chat', phase)),
        })
  }
  return results
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await probeAtomic(process.env.IH_NEO_AUDIT_PORTABLE)))

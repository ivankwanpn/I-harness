import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const file = fileURLToPath(import.meta.url)
const context = {
  operationId: 'birth-observation',
  parentRevision: 7,
  parentDigest: createHash('sha256').update('fixture prefix').digest('hex'),
  child: 'child',
}
const verifier = (secret) =>
  createHmac('sha256', secret).update('neo-birth-observation\0').update(JSON.stringify(context)).digest('hex')

async function child(action, gateway, root) {
  const load = createRequire(path.join(gateway, 'cli', 'package.json'))
  const storage = await import(pathToFileURL(load.resolve('@i-harness/session-commit-log')).href)
  const options = { root, sessionId: context.child, lease: { retryMs: 25, deadlineMs: 4000 } }
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const secret = Buffer.from(Buffer.concat(chunks).toString('utf8'), 'base64')
  if (action === 'read') {
    const reader = await storage.openCommitLog(options, 'read')
    try {
      const header = reader.header()
      return {
        matches: header.verifier === verifier(secret),
        birthRecords: reader.records().length,
        mode: reader.mode,
      }
    } finally {
      await reader.close()
    }
  }
  assert(['birth', 'compete'].includes(action))
  const writer = await storage.createCommitLog(options, {
    header: { kind: 'research/fork-birth', ...context, verifier: verifier(secret) },
  })
  if (action === 'birth') process.exit(77)
  await writer.close()
  return { created: true }
}

/** Check one storage prerequisite for fork. The verifier comparison here is performed by the test reader. */
export async function probeForkBirth(gateway, base) {
  assert(gateway && base, 'Select a Gateway and an isolated test directory.')
  const root = await mkdtemp(path.join(base, 'neo-fork-birth-')),
    owner = randomBytes(32),
    peer = randomBytes(32)
  async function run(action, secret) {
    const job = spawn(process.execPath, [file, '--child', action, gateway, root], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15000,
    })
    let out = '',
      err = ''
    job.stdout.on('data', (b) => (out += b))
    job.stderr.on('data', (b) => (err += b))
    const exit = once(job, 'close')
    job.stdin.end(secret.toString('base64'))
    const [code, signal] = await exit
    assert.equal(signal, null, err)
    assert.equal(err, '')
    return { code, value: out ? JSON.parse(out) : undefined }
  }
  assert.equal((await run('birth', owner)).code, 77)
  const files = (await readdir(root, { recursive: true })).filter((f) =>
    /^session\.v\d+\.jsonl$/.test(path.basename(f)),
  )
  assert.equal(files.length, 1)
  const generation = path.join(root, files[0]),
    before = await readFile(generation)
  assert(!before.includes(owner.toString('base64')) && !before.includes(owner.toString('hex')))
  const right = await run('read', owner),
    wrong = await run('read', peer),
    collision = await run('compete', peer)
  assert.deepEqual(right, { code: 0, value: { matches: true, birthRecords: 1, mode: 'read' } })
  assert.deepEqual(wrong, { code: 0, value: { matches: false, birthRecords: 1, mode: 'read' } })
  assert.equal(collision.code, 1)
  assert.equal(collision.value.code, 'COMMIT_LOG_EXISTS')
  assert.deepEqual(await readFile(generation), before)
  return {
    writerExitBeforeReply: 77,
    firstRecordCount: 1,
    readerMatchedOriginalProof: true,
    readerMatchedOtherProof: false,
    competingBirth: collision.value.code,
    bytesPreserved: true,
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--child') {
    try {
      console.log(JSON.stringify(await child(...process.argv.slice(3))))
    } catch (e) {
      console.log(JSON.stringify({ code: e.code ?? e.name }))
      process.exitCode = 1
    }
  } else {
    console.log(
      JSON.stringify(
        await probeForkBirth(process.env.IH_AUDIT_GATEWAY, process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT),
      ),
    )
  }
}

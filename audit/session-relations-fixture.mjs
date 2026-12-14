import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { watch } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { startLocalModels } from './local-model-server.mjs'

const exec = promisify(execFile)
export const digest = (value) => createHash('sha256').update(value).digest('hex')
export const json = (value) => JSON.stringify(value, null, 2) + '\n'
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(name),
  ),
)
const sourceText = 'export const orchardLedger = "fixture-readonly-relations-8431"\n'
export const rootId = 'orchard-root'
export const ownerId = 'unrelated-writer'
const firstText = 'First completed orchard turn, search sentinel spring-ledger-442.'
const laterText = 'Second completed orchard turn, outside the first cut.'

async function peerFor(dir) {
  const calls = []
  const failures = []
  let request
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 220, completion_tokens: 12, total_tokens: 232 }),
    onError(error) {
      failures.push(error.message)
    },
    async handleTool(wire) {
      assert.equal(wire.protocol, 'chat')
      const call = {
        label: request?.label ?? 'unexpected',
        bytes: wire.bytes,
        sha256: wire.wireSha256,
        offered: wire.offered,
      }
      calls.push(call)
      await fs.writeFile(path.join(dir, `provider-${calls.length}.json`), json(wire.body))
      assert.ok(request?.steps.length, 'unexpected provider request outside fixture preparation')
      const step = request.steps.shift()
      return step(wire)
    },
  })
  assert.equal(new URL(peer.baseUrl).hostname, '127.0.0.1')
  return {
    url: peer.baseUrl,
    calls,
    failures,
    async plan(label, steps, run) {
      assert.equal(request, undefined)
      const previous = calls.length
      request = { label, steps: [...steps] }
      try {
        const result = await run()
        assert.deepEqual(failures, [])
        assert.equal(request.steps.length, 0, `${label} did not reach the expected loopback step`)
        assert.equal(calls.length - previous, steps.length)
        return result
      } finally {
        request = undefined
      }
    },
    async close() {
      await peer.close()
      await fs.writeFile(path.join(dir, 'provider-index.json'), json({ calls, failures }))
    },
  }
}

async function dirTree(root, heldLock) {
  const files = await fs.readdir(root, { recursive: true, withFileTypes: true })
  const entries = await Promise.all(
    files.map(async (entry) => {
      const file = path.join(entry.parentPath, entry.name)
      const key = path.relative(root, file).split(path.sep).join('/')
      if (entry.isDirectory()) return [key + '/', { mtimeMs: (await fs.stat(file)).mtimeMs }]
      assert.ok(entry.isFile(), `unexpected non-file in fixture: ${key}`)
      const info = await fs.stat(file)
      try {
        const bytes = await fs.readFile(file)
        return [key, { bytes: bytes.length, sha256: digest(bytes), mtimeMs: info.mtimeMs }]
      } catch (error) {
        if (error.code !== 'EBUSY' || file !== heldLock) throw error
        return [key, { bytes: info.size, mtimeMs: info.mtimeMs, heldLock: true }]
      }
    }),
  )
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)))
}

export async function observeReads(fixture, label, run, { heldLock } = {}) {
  const { state, tickets, workspace, foreign, config, temp, user, logs } = fixture
  const roots = { state, tickets, workspace, foreign, config, temp, user }
  const snapshot = async () =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(roots).map(async ([key, value]) => [key, await dirTree(value, heldLock)]),
      ),
    )
  const before = await snapshot()
  await fs.writeFile(path.join(logs, `${label}-before.json`), json(before))
  const changes = []
  const observers = Object.entries(roots).map(([key, directory]) => {
    const observer = watch(directory, { recursive: true }, (type, file) => changes.push({ key, type, file }))
    observer.on('error', (error) => changes.push({ key, error: error.message }))
    return observer
  })
  const count = fixture.peer.calls.length
  try {
    let result
    try {
      result = await run()
    } finally {
      await sleep(100)
      for (const observer of observers) observer.close()
      const after = await snapshot()
      // Windows can report change for an existing directory during read-only enumeration.
      // Its mtime and inventory still have to match. Retain all raw events for review.
      const writes = changes.filter(
        ({ key, type, file }) =>
          type !== 'change' ||
          typeof file !== 'string' ||
          !Object.hasOwn(before[key], file.split(path.sep).join('/') + '/'),
      )
      await fs.writeFile(path.join(logs, `${label}-after.json`), json(after))
      await fs.writeFile(path.join(logs, `${label}-writes.json`), json({ changes, writes }))
      assert.deepEqual(after, before, `${label} changed fixture file bytes, mtime or inventory`)
      assert.deepEqual(writes, [], `${label} touched the protected paths during a read`)
      assert.equal(fixture.peer.calls.length, count, `${label} sent a provider request`)
      assert.deepEqual(fixture.peer.failures, [])
    }
    return result
  } finally {
    for (const observer of observers) observer.close()
  }
}

async function readNative(file) {
  const bytes = await fs.readFile(file)
  const rows = bytes.toString('utf8').trimEnd().split('\n').map(JSON.parse)
  assert.ok(rows.every((row, i) => row.seq === i + 1 && (i === 0 || row.prev === rows[i - 1].digest)))
  return {
    file,
    bytes,
    rows,
    birth: rows[0].digest,
    header: rows[0].ops.find((op) => op.kind === 'header').value,
  }
}

export async function makeFixture(dir, program) {
  const dirs = Object.fromEntries(
    ['state', 'tickets', 'workspace', 'foreign', 'config', 'logs', 'temp', 'user'].map((name) => [
      name,
      path.join(dir, name),
    ]),
  )
  await Promise.all(Object.values(dirs).map((name) => fs.mkdir(name)))
  const { state, tickets, workspace, foreign, config, logs, temp, user } = dirs
  for (const work of [workspace, foreign]) await fs.writeFile(path.join(work, 'ledger.mjs'), sourceText)
  const peer = await peerFor(logs)
  const env = {
    ...inherited,
    HOME: user,
    USERPROFILE: user,
    APPDATA: path.join(user, 'roaming'),
    LOCALAPPDATA: path.join(user, 'local'),
    XDG_CONFIG_HOME: path.join(user, 'config'),
    XDG_CACHE_HOME: path.join(user, 'cache'),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    IH_CONFIG_DIR: config,
    IH_NEO_HOME: state,
    IH_NEO_RUNTIME: program.portable ? path.join(dir, 'unavailable-external-gateway') : program.runtime,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'qa-relations',
    IH_NEO_API_KEY: 'loopback-only',
    IH_NEO_BASE_URL: peer.url,
    IH_NEO_PROMPT_CACHE: 'off',
    NO_PROXY: '127.0.0.1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(config, 'absent-git-config'),
    GIT_TERMINAL_PROMPT: '0',
  }
  const secret = new Set()
  async function cli(label, args, { work = workspace, id, allowFailure = false, timeout = 55000 } = {}) {
    const argv = ['--no-experimental-sqlite', program.cli, ...args, ...(id ? ['--session', id] : [])]
    if (id) argv.push('--workspace', work, '--json')
    const running = exec(program.node, argv, {
      cwd: work,
      env,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      timeout,
    })
    let result
    try {
      const { stdout, stderr } = await running
      result = { code: 0, stdout, stderr }
    } catch (error) {
      result = { code: error.code, signal: error.signal, stdout: error.stdout, stderr: error.stderr }
      if (!Number.isInteger(error.code) || error.signal) throw error
    } finally {
      await fs.writeFile(path.join(logs, `${label}.stdout`), result?.stdout ?? '')
      await fs.writeFile(path.join(logs, `${label}.stderr`), result?.stderr ?? '')
      await fs.writeFile(
        path.join(logs, `${label}.command.json`),
        json({ executable: program.node, argv, cwd: work, code: result?.code }),
      )
    }
    if (!allowFailure) assert.equal(result.code, 0, `${label}: ${result.stderr || result.stdout}`)
    return {
      ...result,
      pid: running.child.pid,
      value: id && result.stdout.trim() ? JSON.parse(result.stdout) : undefined,
    }
  }
  async function journal(work, id) {
    const key = process.platform === 'win32' ? work.toLowerCase() : work
    const folder = path.join(state, 'sessions', digest(key), id)
    const names = (await fs.readdir(folder)).filter((name) => /^session\.v\d+\.jsonl$/.test(name))
    assert.equal(names.length, 1)
    return readNative(path.join(folder, names[0]))
  }
  const answer = (label) => ({ text: `Fixture response for ${label}.` })
  async function ask(label, work, id, input, prompt) {
    const out = await peer.plan(
      label,
      [
        ({ body }) => {
          assert.ok(JSON.stringify(body.messages).includes(prompt))
          return answer(label)
        },
      ],
      () => cli(label, ['ask', '--input-id', input, prompt], { work, id }),
    )
    assert.equal(out.value.input.status, 'completed')
    assert.equal(out.value.input.answer, answer(label).text)
    return out.value.input
  }
  async function fork(label, work, parent, boundary, input, source) {
    const ticketPath = path.join(tickets, `${label}.json`)
    const sourceLog = await journal(work, parent)
    const row = sourceLog.rows.find(({ ops }) =>
      ops.some(
        ({ patch }) =>
          patch?.neoTextFact?.inputId === input &&
          patch.neoTextFact.type === (boundary === 'through' ? 'turn/end' : 'input/admitted'),
      ),
    )
    assert.ok(row)
    const cut = `${row.seq - 1}.${row.digest}`
    const out = await cli(
      label,
      [
        'fork',
        '--ticket',
        ticketPath,
        boundary === 'through' ? '--through-input' : '--before-input',
        input,
        ...(source ? ['--source-ticket', source.ticketPath] : []),
      ],
      { work, id: parent },
    )
    const ticket = JSON.parse(await fs.readFile(ticketPath, 'utf8'))
    assert.match(ticket.proof, /^[a-zA-Z0-9_-]{43}$/)
    secret.add(ticket.proof)
    assert.equal(out.stdout.includes(ticket.proof), false)
    const id = out.value.sessionId
    assert.equal(ticket.operation.targetSessionId, id)
    assert.equal(ticket.operation.sourceSessionId, parent)
    assert.equal(ticket.operation.boundary, boundary)
    assert.equal(ticket.operation.sourceInputId, input)
    assert.equal(ticket.operation.sourceAnchor, cut)
    const child = await journal(work, id)
    assert.notEqual(child.birth, sourceLog.birth)
    assert.equal(child.header.fork.sourceBirth, sourceLog.birth)
    assert.deepEqual(child.header.fork.operation, ticket.operation)
    assert.equal(child.bytes.includes(ticket.proof), false)
    assert.deepEqual((await journal(work, parent)).bytes, sourceLog.bytes)
    return {
      id,
      birth: child.birth,
      parent,
      parentBirth: sourceLog.birth,
      cut,
      boundary,
      input,
      ticketPath,
      inheritedTurns: out.value.inheritedTurns,
      draft: out.value.draft?.content,
      file: child.file,
    }
  }
  async function review(label, work, id) {
    const brief = `Fixture ${label}: verify orchard ledger without changing the workspace.`
    const before = await journal(work, id)
    const out = await peer.plan(
      label,
      [
        ({ body, offered }) => {
          assert.deepEqual(offered, [], 'delegated review should offer no tools')
          const input = JSON.parse(body.messages.findLast(({ role }) => role === 'user').content)
          assert.equal(input.brief, brief)
          assert.equal(input.source, 'workspace')
          assert.deepEqual(
            input.files.map(({ path, content }) => ({ path, content })),
            [{ path: 'ledger.mjs', content: sourceText }],
          )
          return answer(label)
        },
      ],
      () =>
        cli(
          label,
          [
            'model-work',
            '--operation-id',
            label,
            '--model',
            env.IH_NEO_MODEL,
            '--review',
            brief,
            '--file',
            'ledger.mjs',
          ],
          { work, id },
        ),
    )
    const job = out.value
    assert.equal(job.kind, 'review')
    assert.equal(job.status, 'completed')
    assert.equal(job.birth, before.birth)
    assert.equal(job.sessionId, id)
    assert.match(job.id, /^[a-f0-9]{64}$/)
    assert.equal(job.result.text, answer(label).text)
    assert.deepEqual(
      (await journal(work, id)).bytes,
      before.bytes,
      'review must not append a conversation turn',
    )
    const paths = (await fs.readdir(state, { recursive: true })).filter(
      (file) =>
        path.basename(path.dirname(file)) === job.id && /^session\.v\d+\.jsonl$/.test(path.basename(file)),
    )
    assert.equal(paths.length, 1, 'review should have its own native job journal')
    const native = await readNative(path.join(state, paths[0]))
    assert.equal(native.header.kind, 'ih-neo/background-job')
    assert.equal(native.header.id, job.id)
    assert.equal(native.header.origin.kind, 'review')
    assert.equal(native.header.origin.sessionId, id)
    assert.equal(native.header.origin.birth, before.birth)
    assert.equal(native.header.origin.parentCall, undefined)
    const events = native.rows.slice(1).flatMap(({ ops }) => ops.map(({ patch }) => patch.neoJob))
    for (const type of ['model-dispatch', 'model-usage', 'settled']) {
      assert.equal(events.filter((event) => event.type === type).length, 1)
    }
    assert.equal(events.at(-1).type, 'settled')
    assert.equal(events.at(-1).status, job.status)
    assert.equal(events.at(-1).result.text, job.result.text)
    return {
      id: job.id,
      sessionId: id,
      birth: job.birth,
      status: job.status,
      source: job.sourceKind,
      trigger: job.trigger,
      text: job.result.text,
      file: native.file,
      sha256: digest(native.bytes),
    }
  }
  async function seed() {
    await ask('root-first', workspace, rootId, 'first', firstText)
    await ask('root-later', workspace, rootId, 'later', laterText)
    const root = await journal(workspace, rootId)
    const child = await fork('child-through', workspace, rootId, 'through', 'first')
    const sibling = await fork('sibling-before', workspace, rootId, 'before', 'later')
    assert.equal(child.inheritedTurns, 1)
    assert.equal(sibling.inheritedTurns, 1)
    assert.equal(sibling.draft, laterText)
    await ask(
      'child-turn',
      workspace,
      child.id,
      'child-turn',
      'A completed turn belonging only to the first child.',
    )
    const grandchild = await fork('grandchild-through', workspace, child.id, 'through', 'child-turn', child)
    assert.equal(grandchild.inheritedTurns, 2)
    await ask('foreign-root', foreign, rootId, 'first', 'Different workspace with the same session ID.')
    const foreignChild = await fork('foreign-child', foreign, rootId, 'through', 'first')
    const rootReviews = [
      await review('root-review-a', workspace, rootId),
      await review('root-review-b', workspace, rootId),
    ]
    const childReview = await review('child-review', workspace, child.id)
    const foreignReview = await review('foreign-review', foreign, rootId)
    const firstEnd =
      root.rows.find(({ ops }) =>
        ops.some(
          ({ patch }) => patch?.neoTextFact?.inputId === 'first' && patch.neoTextFact.type === 'turn/end',
        ),
      ).seq - 1
    const summary = (
      await peer.plan(
        'root-summary',
        [
          ({ body, offered }) => {
            assert.deepEqual(offered, [])
            assert.ok(JSON.stringify(body.messages).includes('spring-ledger-442'))
            return answer('root-summary')
          },
        ],
        () =>
          cli(
            'root-summary',
            [
              'model-work',
              '--operation-id',
              'root-summary',
              '--model',
              env.IH_NEO_MODEL,
              '--summary-input',
              'first',
              '--summary-end',
              String(firstEnd),
              '--summary-bytes',
              '1024',
            ],
            { id: rootId },
          ),
      )
    ).value
    assert.equal(summary.kind, 'summary')
    assert.equal(summary.status, 'completed')
    const related = (
      await cli('root-other-job', ['related', '--operation-id', 'root-related', 'orchardLedger'], {
        id: rootId,
      })
    ).value
    assert.equal(related.status, 'completed')
    const jobs = (await cli('root-jobs', ['jobs'], { id: rootId })).value.jobs
    assert.deepEqual(
      jobs.map(({ id }) => id).sort(),
      [...rootReviews.map(({ id }) => id), summary.id, related.id].sort(),
    )
    assert.equal(jobs.filter(({ kind }) => kind === 'review').length, 2)
    return {
      root: { id: rootId, birth: root.birth, file: root.file },
      child,
      sibling,
      grandchild,
      foreignChild,
      rootReviews,
      childReview,
      foreignReview,
      otherJobs: jobs.filter(({ kind }) => kind !== 'review'),
    }
  }
  async function searchHistory() {
    return peer.plan(
      'shipped-search',
      [
        ({ offered }) => {
          assert.ok(offered.includes('search_history'))
          return {
            tool: 'search_history',
            id: 'qa-search',
            args: { query: 'spring-ledger-442', role: 'user' },
          }
        },
        ({ result }) => {
          assert.equal(result.id, 'qa-search')
          const search = JSON.parse(result.content)
          assert.equal(search.matches.length, 1)
          assert.ok(JSON.stringify(search.matches[0]).includes('spring-ledger-442'))
          return answer('shipped-search')
        },
      ],
      async () => {
        const result = await cli(
          'shipped-search',
          [
            'ask',
            '--input-id',
            'qa-search',
            '--history-bytes',
            '2',
            'Use the supported search history tool.',
          ],
          { id: rootId },
        )
        assert.equal(result.value.input.answer, answer('shipped-search').text)
        return result.value.input.inputId
      },
    )
  }
  async function withHeldWriter(label, id, run) {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const prompt = `Keep the ${label} fixture writer running.`
    let ownerFinished = false
    const owner = peer
      .plan(
        label,
        [
          async ({ body }) => {
            assert.ok(JSON.stringify(body.messages).includes(prompt))
            started.resolve()
            await release.promise
            return answer(label)
          },
        ],
        () => cli(label, ['ask', '--input-id', label, prompt], { id, timeout: 90000 }),
      )
      .finally(() => {
        ownerFinished = true
      })
    try {
      await Promise.race([
        started.promise,
        owner.then(() => assert.fail('owner exited before opening its wire gate')),
      ])
      const open = await journal(workspace, id)
      const last = open.rows.at(-1).ops[0].patch.neoTextFact
      assert.equal(last.type, 'turn/start')
      assert.equal(last.inputId, label)
      const storageRoot = path.dirname(path.dirname(open.file))
      const writerLock = path.join(
        storageRoot,
        '.i-harness-locks',
        digest('commit-log:' + id).slice(0, 24) + '.lock',
      )
      await fs.access(writerLock)
      const lockReadBlocked = process.platform === 'win32'
      if (lockReadBlocked) await assert.rejects(fs.readFile(writerLock), { code: 'EBUSY' })
      const value = await run({
        owner: id,
        ownerBirth: open.birth,
        writerLock,
        lockReadBlocked,
        startedRevision: open.rows.at(-1).seq - 1,
      })
      assert.equal(ownerFinished, false)
      assert.deepEqual((await journal(workspace, id)).bytes, open.bytes)
      return value
    } finally {
      release.resolve()
      const result = await owner
      assert.equal(result.value.input.status, 'completed')
    }
  }
  return { ...dirs, env, peer, cli, journal, review, seed, searchHistory, withHeldWriter, secret }
}

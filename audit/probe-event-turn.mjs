import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openTextSession, replayTextHistory } from '@ih-neo/core'
import {
  assertTextJournalHeader,
  commitLogJournal,
  readTextJournal,
  textJournalHeader,
} from '@ih-neo/commit-log-journal'
import {
  COMMIT_LOG_GENERATION,
  CommitFormatError,
  createCommitLog,
  generationPath,
  openCommitLog,
} from '@ih-neo/session-commit-log'
import { SessionLockConflictError } from '@ih-neo/fs-lock'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { createOpenAICompatibleClient } from '@ih-neo/model-openai-compatible'
import { createAnthropicClient } from '@ih-neo/model-anthropic'
import { closeSystemFetch, systemFetch } from '@ih-neo/http-transport'
import { startLocalModels } from '@ih-neo/test-support'

// Check the parent, cold reader and abruptly exiting writer independently.
const sqliteDisabled = process.execArgv.includes('--no-experimental-sqlite')
assert.ok(sqliteDisabled, 'Run with --no-experimental-sqlite')
assert.throws(() => createRequire(import.meta.url)('node:sqlite'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })

const location = (root, sessionId) => ({
  root,
  sessionId,
  preflightWrite: (view) => assertTextJournalHeader(sessionId, view.header),
})
const create = (store) => createCommitLog(store, { header: textJournalHeader(store.sessionId) })

async function withLog(opening, run) {
  const log = await opening
  try {
    return await run(log)
  } finally {
    await log.close()
  }
}

function replay(store) {
  return withLog(openCommitLog(store, 'read'), (log) => replayTextHistory(readTextJournal(log)))
}

function child(mode, store, status) {
  const args = ['--no-experimental-sqlite', fileURLToPath(import.meta.url), mode, store.sessionId]
  const run = spawnSync(process.execPath, args, {
    cwd: store.root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 25_000,
  })
  assert.ifError(run.error)
  assert.equal(run.status, status, run.stderr)
  return run
}

async function streamTurn(store, log, client, peer, index) {
  const journal = commitLogJournal(log)
  const counts = { reads: 0, appends: 0 }
  const session = await openTextSession({
    ...journal,
    read() {
      counts.reads++
      return journal.read()
    },
    append(after, fact) {
      counts.appends++
      return journal.append(after, fact)
    },
  }, ihTextModel(client))
  const notices = []
  const messagesAtChunk = []
  const gate = peer.holdNextEnd()
  try {
    if (index === 0) {
      await assert.rejects(openTextSession(commitLogJournal(log), ihTextModel(client)), { code: 'OPEN_FAILED' })
      await assert.rejects(
        openCommitLog({ ...store, lease: { deadlineMs: 0 } }, 'write'),
        SessionLockConflictError,
      )
    }
    session.subscribe((event) => {
      if (event.type === 'committed') notices.push(event.record.fact.type)
      else if (event.type === 'model/activity') notices.push('model/' + event.phase)
      else notices.push(event.type)
      if (event.type === 'assistant/chunk') {
        messagesAtChunk.push(session.snapshot().messages.length)
        gate.release()
      }
    })
    const id = `input-${index}`
    const text = `  original ${index}  `
    await Promise.all([session.submit(id, text), session.submit(id, text)])
    const settled = await session.settled(id)
    assert.equal(settled.status, 'completed')
    assert.equal(settled.answer, 'adapter-ok')
    assert.equal(gate.expired(), false)
    assert.deepEqual(messagesAtChunk, [2 * index])
    assert.deepEqual(notices.slice(0, 3), ['input/admitted', 'turn/start', 'model/requesting'])
    assert.deepEqual(notices.filter((n) => !n.startsWith('model/')), [
      'input/admitted', 'turn/start', 'assistant/chunk', 'turn/end',
    ])
    assert.deepEqual(counts, { reads: 1, appends: 3 })
    return { notices, counts }
  } finally {
    gate.release()
    await session.close()
  }
}

async function checkGeneration(store) {
  const cold = child('--read', store, 0)
  const state = JSON.parse(cold.stdout)
  assert.deepEqual(state.inputs.map((input) => input.status), ['completed', 'completed'])
  assert.equal(state.revision, 6)
  assert.deepEqual(state.messages.map((message) => message.content), [
    '  original 0  ', 'adapter-ok', '  original 1  ', 'adapter-ok',
  ])

  // Mutate only the fresh fixture generation, with all previous handles closed.
  const file = generationPath(store.root, store.sessionId, COMMIT_LOG_GENERATION)
  const complete = await readFile(file)
  await appendFile(file, '{"v":')
  const torn = await readFile(file)
  assert.deepEqual(await replay(store), state)
  assert.deepEqual(await readFile(file), torn)
  const repaired = await openCommitLog(store, 'write')
  await repaired.close()
  assert.deepEqual(await readFile(file), complete)

  const lastLine = complete.lastIndexOf(10, complete.length - 2) + 1
  const partialEnd = complete.subarray(0, lastLine + Math.floor((complete.length - lastLine) / 2))
  await writeFile(file, partialEnd)
  const prefix = await replay(store)
  assert.equal(prefix.inputs.at(-1).status, 'started')
  assert.equal(prefix.messages.length, 2)
  assert.deepEqual(await readFile(file), partialEnd)

  const corrupted = Buffer.from(complete)
  const offset = corrupted.indexOf('adapter-ok')
  assert.ok(offset >= 0)
  corrupted[offset] = 'X'.charCodeAt(0)
  await writeFile(file, corrupted)
  await assert.rejects(replay(store), CommitFormatError)
  await assert.rejects(openCommitLog(store, 'write'), CommitFormatError)
  assert.deepEqual(await readFile(file), corrupted)
  await writeFile(file, complete)
  return state.inputs.length
}

async function checkInterruption(store, peer, config) {
  const crash = child('--exit-after-start', store, 23)
  const interrupted = await replay(store)
  assert.equal(interrupted.revision, 2)
  assert.equal(interrupted.inputs[0].status, 'started')
  assert.equal(interrupted.messages.length, 0)
  const before = [...peer.calls]
  await withLog(openCommitLog(store, 'write'), async (log) => {
    const model = ihTextModel(createOpenAICompatibleClient(config))
    const session = await openTextSession(commitLogJournal(log), model)
    try {
      assert.equal(session.unconfirmedTurn, 'interrupted-input')
      await session.acknowledgeInterruption('interrupted-input', 2)
      await session.acknowledgeInterruption('interrupted-input', 2)
      const duplicate = await session.submit('interrupted-input', 'keep the original')
      assert.equal(duplicate.status, 'interrupted')
      assert.deepEqual(peer.calls, before)
      await session.submit('fresh', 'continue under a new input ID')
      assert.equal((await session.settled('fresh')).status, 'completed')
    } finally {
      await session.close()
    }
  })
  const recoveryCalls = peer.calls.slice(before.length)
  assert.deepEqual(recoveryCalls, ['chat'])
  return { recoveryCalls, abruptChildExit: crash.status, interruptedTurn: interrupted.inputs[0].status }
}

async function run() {
  const base = process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT || tmpdir()
  const root = await mkdtemp(resolve(base, 'neo-published-store-'))
  const store = location(root, 'dialogue')
  const peer = await startLocalModels()
  try {
    const config = { apiKey: 'local-fixture', model: 'local', baseUrl: peer.baseUrl, fetch: systemFetch }
    const clients = [createOpenAICompatibleClient(config), createAnthropicClient(config)]
    const turns = []
    for (const [index, client] of clients.entries()) {
      const opening = index === 0 ? create(store) : openCommitLog(store, 'write')
      turns.push(await withLog(opening, (log) => streamTurn(store, log, client, peer, index)))
    }
    const providerCalls = [...peer.calls]
    assert.deepEqual(providerCalls, ['chat', 'messages'])
    const committedTurns = await checkGeneration(store)
    const recovery = await checkInterruption(location(root, 'interrupted'), peer, config)
    return {
      root, sqliteDisabled, providerCalls, committedTurns, ...recovery,
      liveOrder: turns.map((turn) => turn.notices),
      journalCalls: turns.map((turn) => turn.counts),
      coldProcessReplay: true,
      tornTailReadPreserved: true,
      writerRecoveredPrefix: true,
      completeCorruptionRejected: true,
      partialEndWasNotCommitted: true,
      secondWriterRefused: true,
    }
  } finally {
    try {
      await closeSystemFetch()
    } finally {
      await peer.close()
    }
  }
}

const [mode, id] = process.argv.slice(2)
if (mode === '--read') console.log(JSON.stringify(await replay(location(process.cwd(), id))))
else if (mode === '--exit-after-start') {
  // Exit only after the JSONL writer acknowledged turn/start, without a clean close.
  const log = await create(location(process.cwd(), id))
  const session = await openTextSession(commitLogJournal(log), {
    async generate() { process.exit(23) },
  })
  await session.submit('interrupted-input', 'keep the original')
  await session.settled('interrupted-input')
} else if (!mode) console.log(JSON.stringify(await run()))
else throw Error('Unknown probe operation')

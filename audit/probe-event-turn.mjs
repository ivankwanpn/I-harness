import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openTextSession, replayTextHistory } from '@ih-neo/core'
import {
  assertTextJournalHeader,
  commitLogJournal,
  readTextJournal,
  textJournalHeader,
} from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { startLocalModels } from './local-model-server.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY
if (!gateway) throw Error('Set IH_AUDIT_GATEWAY to a shipped IH gateway directory.')
const fromGateway = createRequire(path.join(path.resolve(gateway), 'cli', 'package.json'))
const load = (name) => import(pathToFileURL(fromGateway.resolve(name)).href)
const storage = await load('@i-harness/session-commit-log')
const sqliteDisabled = process.execArgv.includes('--no-experimental-sqlite')
if (sqliteDisabled) assert.throws(() => fromGateway('node:sqlite'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })
const script = fileURLToPath(import.meta.url)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function readOnly(root, id) {
  const log = await storage.openCommitLog({ root, sessionId: id }, 'read')
  try {
    return replayTextHistory(readTextJournal(log))
  } finally {
    await log.close()
  }
}

function child(mode, root, id) {
  return spawnSync(process.execPath, ['--no-experimental-sqlite', script, mode, root, id], {
    encoding: 'utf8',
    cwd: root,
    env: process.env,
    windowsHide: true,
    timeout: 25_000,
  })
}

async function run() {
  const root = await mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT || tmpdir(), 'neo-event-turn-'),
  )
  const sessionId = 'dialogue'
  const options = {
    root,
    sessionId,
    preflightWrite: (view) => assertTextJournalHeader(sessionId, view.header),
  }
  const journalFile = path.join(root, sessionId, 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
  const { createOpenAICompatibleClient } = await load('@i-harness/llm-openai-compatible')
  const { createAnthropicClient } = await load('@i-harness/llm-anthropic')
  const { closeSystemFetch } = await load('@i-harness/http-transport')
  const peer = await startLocalModels()
  const config = { apiKey: 'local-fixture', model: 'local', baseUrl: peer.baseUrl }
  const cuts = [],
    journalCalls = []
  try {
    for (const [i, client] of [
      createOpenAICompatibleClient(config),
      createAnthropicClient(config),
    ].entries()) {
      const log =
        i === 0
          ? await storage.createCommitLog(options, { header: textJournalHeader(sessionId) })
          : await storage.openCommitLog(options, 'write')
      try {
        const journal = commitLogJournal(log),
          counts = { reads: 0, appends: 0 }
        const session = await openTextSession(
          {
            ...journal,
            read() {
              counts.reads++
              return journal.read()
            },
            append(after, fact) {
              counts.appends++
              return journal.append(after, fact)
            },
          },
          ihTextModel(client),
        )
        const gate = peer.holdNextEnd(),
          notices = []
        const inputId = 'input-' + i,
          original = '  original ' + i + '  '
        try {
          if (i === 0) {
            await assert.rejects(openTextSession(commitLogJournal(log), ihTextModel(client)), {
              code: 'OPEN_FAILED',
            })
            await assert.rejects(storage.openCommitLog({ ...options, lease: { deadlineMs: 0 } }, 'write'))
          }
          session.subscribe((e) => {
            notices.push(
              e.type === 'committed'
                ? e.record.fact.type
                : e.type === 'model/activity'
                  ? 'model/' + e.phase
                  : e.type,
            )
            if (e.type === 'assistant/chunk') {
              assert.equal(session.snapshot().messages.length, 2 * i)
              gate.release()
            }
          })
          await Promise.all([session.submit(inputId, original), session.submit(inputId, original)])
          const settled = await session.settled(inputId)
          assert.equal(settled.status, 'completed')
          assert.equal(settled.answer, 'adapter-ok')
          assert.equal(gate.expired(), false)
          assert.deepEqual(notices.slice(0, 3), ['input/admitted', 'turn/start', 'model/requesting'])
          assert.deepEqual(
            notices.filter((n) => !n.startsWith('model/')),
            ['input/admitted', 'turn/start', 'assistant/chunk', 'turn/end'],
          )
          assert.deepEqual(counts, { reads: 1, appends: 3 })
          journalCalls.push(counts)
          cuts.push(notices)
        } finally {
          gate.release()
          await session.close()
        }
      } finally {
        await log.close()
      }
    }
    assert.deepEqual(peer.calls, ['chat', 'messages'])
    const cold = child('--read', root, sessionId)
    assert.equal(cold.status, 0, cold.error?.message || cold.stderr)
    const state = JSON.parse(cold.stdout)
    assert.deepEqual(
      state.inputs.map((i) => i.status),
      ['completed', 'completed'],
    )
    assert.equal(state.revision, 6)
    assert.deepEqual(
      state.messages.map((m) => m.content),
      ['  original 0  ', 'adapter-ok', '  original 1  ', 'adapter-ok'],
    )

    // All failure injection below targets this run's disposable files.
    const complete = await readFile(journalFile)
    await appendFile(journalFile, '{"v":')
    const tornHash = sha(await readFile(journalFile))
    assert.deepEqual(await readOnly(root, sessionId), state)
    assert.equal(sha(await readFile(journalFile)), tornHash)
    const repaired = await storage.openCommitLog(options, 'write')
    await repaired.close()
    assert.equal(sha(await readFile(journalFile)), sha(complete))
    const lastLine = complete.lastIndexOf(10, complete.length - 2) + 1
    const partialEnd = complete.subarray(0, lastLine + Math.floor((complete.length - lastLine) / 2))
    await writeFile(journalFile, partialEnd)
    const cut = await readOnly(root, sessionId)
    assert.equal(cut.inputs.at(-1).status, 'started')
    assert.equal(cut.messages.length, 2)
    assert.equal(sha(await readFile(journalFile)), sha(partialEnd))
    const corrupted = Buffer.from(complete)
    const at = corrupted.indexOf(Buffer.from('adapter-ok'))
    assert(at >= 0)
    corrupted[at] = 'X'.charCodeAt(0)
    await writeFile(journalFile, corrupted)
    await assert.rejects(readOnly(root, sessionId))
    await assert.rejects(storage.openCommitLog(options, 'write'))
    assert.equal(sha(await readFile(journalFile)), sha(corrupted))
    await writeFile(journalFile, complete)

    const crash = child('--exit-after-start', root, 'interrupted')
    assert.equal(crash.status, 23, crash.error?.message || crash.stderr)
    const interrupted = await readOnly(root, 'interrupted')
    assert.equal(interrupted.revision, 2)
    assert.equal(interrupted.inputs[0].status, 'started')
    assert.equal(interrupted.messages.length, 0)
    const beforeRecovery = [...peer.calls]
    const reopened = await storage.openCommitLog(
      {
        root,
        sessionId: 'interrupted',
        preflightWrite: (view) => assertTextJournalHeader('interrupted', view.header),
      },
      'write',
    )
    try {
      const s = await openTextSession(
        commitLogJournal(reopened),
        ihTextModel(createOpenAICompatibleClient(config)),
      )
      try {
        assert.equal(s.unconfirmedTurn, 'interrupted-input')
        await s.acknowledgeInterruption('interrupted-input', 2)
        await s.acknowledgeInterruption('interrupted-input', 2)
        assert.equal((await s.submit('interrupted-input', 'keep the original')).status, 'interrupted')
        assert.deepEqual(peer.calls, beforeRecovery)
        await s.submit('fresh', 'continue under a new input ID')
        assert.equal((await s.settled('fresh')).status, 'completed')
      } finally {
        await s.close()
      }
    } finally {
      await reopened.close()
    }
    const recoveryCalls = peer.calls.slice(beforeRecovery.length)
    assert.deepEqual(recoveryCalls, ['chat'])
    console.log(
      JSON.stringify({
        root,
        sqliteDisabled,
        providerCalls: beforeRecovery,
        recoveryCalls,
        liveOrder: cuts,
        journalCalls,
        committedTurns: 2,
        coldProcessReplay: true,
        tornTailReadPreserved: true,
        writerRecoveredPrefix: true,
        completeCorruptionRejected: true,
        partialEndWasNotCommitted: true,
        secondWriterRefused: true,
        abruptChildExit: crash.status,
        interruptedTurn: interrupted.inputs[0].status,
      }),
    )
  } finally {
    try {
      await closeSystemFetch()
    } finally {
      await peer.close()
    }
  }
}

const [mode, root, id] = process.argv.slice(2)
if (mode === '--read') console.log(JSON.stringify(await readOnly(root, id)))
else if (mode === '--exit-after-start') {
  const log = await storage.createCommitLog({ root, sessionId: id }, { header: textJournalHeader(id) })
  // An actual child exits after the JSONL writer acknowledged the claim and before a provider result.
  const s = await openTextSession(commitLogJournal(log), {
    async generate() {
      process.exit(23)
    },
  })
  await s.submit('interrupted-input', 'keep the original')
  await s.settled('interrupted-input')
} else if (!mode) await run()
else throw Error('Unknown probe operation')

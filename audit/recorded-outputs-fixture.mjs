import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { capturePeer, environment, json, sha } from './active-turn-fixture.mjs'
import { observeReads } from './session-relations-fixture.mjs'

const run = promisify(execFile)
export const rootSession = 'recorded-ledger'
export const marker = 'ARCHIVED-DIAGNOSTIC-3859-BREAKPOINT'
const file = 'ledger.txt'
const duplicateFile = 'duplicates.txt'
const errorPath = 'missing-ledger.txt'
const calls = {
  original: 'read-large-original',
  error: 'read-real-error',
  duplicate: 'read-second-output',
  beforeEdit: 'read-before-edit',
  patch: 'write-proposal',
  child: 'read-child',
  foreign: 'read-unrelated',
}
const syntheticLine = (i) =>
  `${String(i).padStart(3, '0')} route ledger ${sha('a-' + i)} ${sha('b-' + i)} ${i % 19 === 0 ? '香港🚆 ' : ''}`
const originalRows = Array.from({ length: 367 }, (_, i) => syntheticLine(i))
originalRows[268] += ` 🧭 ${marker} primary`
originalRows[322] += ` 🚆 ${marker} repeat`
const changedRows = originalRows.map((line) => line.replace(marker, 'SUPERSEDED-PROPOSAL-TEXT'))
const largeOriginal = originalRows.join('\n') + '\n'
const largeChanged = changedRows.join('\n') + '\n'
const duplicateText = `Independent recorded diagnostic\n${marker}\n`
const patchText = [
  '*** Begin Patch',
  '*** Update File: ' + file,
  '@@',
  '-' + originalRows[268],
  '+' + changedRows[268],
  '@@',
  '-' + originalRows[322],
  '+' + changedRows[322],
  '*** End Patch',
].join('\n')
assert.ok(Buffer.byteLength(largeOriginal) < 64 * 1024 && largeOriginal.indexOf(marker) > 35 * 1024)
const requestTool = (tool, id, args) => ({ tool, id, args })
const final = (text) => ({ text })

async function nativeLog(state, id) {
  const paths = (await fs.readdir(path.join(state, 'sessions'), { recursive: true })).filter(
    (entry) =>
      path.basename(path.dirname(entry)) === id && /^session\.v\d+\.jsonl$/.test(path.basename(entry)),
  )
  assert.equal(paths.length, 1, `expected one native journal for ${id}`)
  const file = path.join(state, 'sessions', paths[0])
  const bytes = await fs.readFile(file)
  const rows = bytes.toString('utf8').trimEnd().split('\n').map(JSON.parse)
  assert.ok(rows.every((row, i) => row.seq === i + 1 && (i === 0 || row.prev === rows[i - 1].digest)))
  const header = rows[0].ops.find(({ kind }) => kind === 'header').value
  const facts = rows.flatMap(({ seq, digest, ops }) =>
    ops.flatMap(({ patch }) =>
      patch?.neoTextFact ? [{ revision: seq - 1, digest, fact: patch.neoTextFact }] : [],
    ),
  )
  return { file, bytes, facts, header, birth: rows[0].digest }
}

export function recorded(log, callId) {
  const results = log.facts.filter(({ fact }) => fact.type === 'tool/result' && fact.callId === callId)
  assert.equal(results.length, 1)
  const found = results[0]
  const origin = log.facts.find(({ revision }) => revision === found.fact.request)
  assert.equal(origin.fact.type, 'tool/request')
  const call = origin.fact.calls.find(({ id }) => id === callId)
  assert.ok(call)
  assert.equal(origin.fact.inputId, found.fact.inputId)
  assert.equal(origin.fact.start, found.fact.start)
  const { content, inputId, errorCode } = found.fact
  return {
    inputId,
    callId,
    tool: call.name,
    content,
    errorCode,
    request: origin.revision,
    revision: found.revision,
    requestAnchor: `${origin.revision}.${origin.digest}`,
    resultAnchor: `${found.revision}.${found.digest}`,
    contentSha256: sha(content),
    contentJsonSha256: sha(JSON.stringify(content)),
    utf16Units: content.length,
  }
}

export async function recordedOutputsFixture(root, program, portable, extraFiles = {}) {
  const workspace = path.join(root, 'work'),
    foreign = path.join(root, 'foreign'),
    tickets = path.join(root, 'tickets')
  const logs = path.join(root, 'cli'),
    raw = path.join(root, 'wire'),
    archive = path.join(root, 'archived-native')
  const env = await environment(
    root,
    'chat',
    portable ? path.join(root, 'absent-external-runtime') : program.runtime,
  )
  const state = env.IH_NEO_HOME
  await Promise.all([workspace, foreign, tickets, logs, raw, archive, state].map((dir) => fs.mkdir(dir)))
  const files = {
    [file]: largeOriginal,
    [duplicateFile]: duplicateText,
    'other.txt': 'Workspace-local, separate original.\n',
    ...extraFiles,
  }
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(workspace, name), text)
  await fs.writeFile(path.join(foreign, 'other.txt'), 'Other physical workspace.\n')
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: workspace,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
    }).trimEnd()
  git('init', '-q', '--initial-branch=output-source')
  git('config', 'core.autocrlf', 'false')
  git('config', 'commit.gpgSign', 'false')
  git('config', 'user.name', 'Neo QA')
  git('config', 'user.email', 'output-fixture@localhost')
  git('add', '.')
  git('commit', '-qm', 'Synthetic recorded output data')
  const gitBefore = {
    head: git('rev-parse', 'HEAD'),
    branch: git('symbolic-ref', 'HEAD'),
    index: sha(await fs.readFile(path.join(workspace, '.git', 'index'))),
  }
  let phase
  const peer = await capturePeer(raw, 'chat', {
    reject(wire) {
      if (phase && phase.rejectAt === phase.index) {
        phase.index++
        return {
          status: 400,
          errorCode: 'invalid_request_error',
          message: 'Synthetic fixture stops after the committed output.',
        }
      }
    },
    handleTool(event) {
      assert.equal(event.protocol, 'chat')
      assert.equal(event.path, '/v1/chat/completions')
      assert.equal(event.wireSha256, peer.captures.at(-1).sha256)
      const scripted = phase?.steps[phase.index++]
      assert.ok(scripted, 'unexpected model dispatch outside the fixture script')
      return scripted(event)
    },
  })
  env.IH_NEO_BASE_URL = peer.url
  assert.equal(new URL(peer.url).hostname, '127.0.0.1')
  const observer = {
    state,
    tickets,
    workspace,
    foreign,
    config: env.IH_CONFIG_DIR,
    temp: env.TEMP,
    user: env.USERPROFILE,
    logs,
    peer: { calls: peer.captures, failures: peer.errors },
  }

  function start(label, args, options = {}) {
    const {
      session = rootSession,
      directory = workspace,
      launcher = program,
      stream = false,
      plain = false,
    } = options
    const cwd = directory
    const argv = [
      '--no-experimental-sqlite',
      launcher.cli,
      ...args,
      '--workspace',
      directory,
      '--session',
      session,
      ...(plain ? [] : [stream ? '--stream-json' : '--json']),
    ]
    const child = run(launcher.node, argv, {
      cwd,
      env,
      timeout: 70000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    })
    const done = (async () => {
      let result
      try {
        result = { ...(await child), code: 0 }
      } catch (error) {
        result = {
          code: error.code,
          signal: error.signal,
          stdout: error.stdout ?? '',
          stderr: error.stderr ?? '',
        }
      }
      await Promise.all([
        fs.writeFile(path.join(logs, label + '.stdout'), result.stdout),
        fs.writeFile(path.join(logs, label + '.stderr'), result.stderr),
        fs.writeFile(
          path.join(logs, label + '.command.json'),
          json({ executable: launcher.node, argv, cwd, code: result.code, signal: result.signal }),
        ),
      ])
      const events = stream ? result.stdout.trim().split('\n').filter(Boolean).map(JSON.parse) : undefined
      return {
        ...result,
        events,
        data: plain ? undefined : stream ? events.at(-1) : result.stdout.trim() && JSON.parse(result.stdout),
      }
    })()
    return { done, child: child.child }
  }

  async function cli(label, args, options) {
    return start(label, args, options).done
  }

  async function ask(label, steps, options = {}) {
    const {
      proposal = true,
      session = rootSession,
      directory = workspace,
      historyBytes,
      failure = false,
      stream = false,
    } = options
    assert.equal(phase, undefined)
    const before = peer.captures.length
    phase = { steps, index: 0, rejectAt: failure ? steps.length : undefined }
    try {
      const result = await cli(
        label,
        [
          'ask',
          '--input-id',
          label,
          ...(proposal ? ['--propose'] : []),
          ...(historyBytes ? ['--history-bytes', String(historyBytes)] : []),
          `Synthetic operator input ${label}.`,
        ],
        { session, directory, stream },
      )
      assert.deepEqual(peer.errors, [], `${label}: ${result.stdout} ${result.stderr}`)
      assert.equal(peer.captures.length - before, steps.length + Number(failure))
      assert.equal(phase.index, steps.length + Number(failure))
      assert.equal(result.code, failure ? 1 : 0, result.stderr || result.stdout)
      assert.equal(result.data.input.status, failure ? 'failed' : 'completed')
      const captures = peer.captures.slice(before)
      const meters = result.events?.filter(
        ({ type, decision }) => type === 'model/size' && decision === 'selected',
      )
      if (stream)
        assert.deepEqual(
          meters.map(({ measurement }) => measurement.bodyBytes),
          captures.map(({ bytes }) => bytes),
        )
      return {
        ...result.data.input,
        firstWire: before + 1,
        lastWire: peer.captures.length,
        ...(stream && {
          windows: result.events.filter(({ type }) => type === 'context/window').map(({ window }) => window),
        }),
      }
    } finally {
      phase = undefined
    }
  }

  async function fork(label, parent, input, sourceTicket, launcher) {
    const ticket = path.join(tickets, label + '.json')
    const result = await cli(
      label,
      [
        'fork',
        '--through-input',
        input,
        '--ticket',
        ticket,
        ...(sourceTicket ? ['--source-ticket', sourceTicket] : []),
      ],
      { session: parent, launcher },
    )
    assert.equal(result.code, 0, result.stderr)
    const ticketBytes = await fs.readFile(ticket)
    const { operation, proof } = JSON.parse(ticketBytes)
    assert.equal(operation.sourceSessionId, parent)
    assert.equal(operation.targetSessionId, result.data.sessionId)
    assert.equal(operation.sourceInputId, input)
    assert.ok(!result.stdout.includes(proof))
    const log = await nativeLog(state, result.data.sessionId)
    assert.deepEqual(log.header.fork.operation, operation)
    return {
      id: result.data.sessionId,
      birth: log.birth,
      ticket,
      ticketSha256: sha(ticketBytes),
      anchor: operation.sourceAnchor,
    }
  }

  async function appendMatchingOutput() {
    const callId = 'append-same-diagnostic'
    await ask('append-after-cursor', [
      () => requestTool('read_file', callId, { path: duplicateFile }),
      ({ result }) => {
        assert.equal(result.id, callId)
        assert.equal(JSON.parse(result.content).content, duplicateText)
        return final('A fresh result matches the same diagnostic query.')
      },
    ])
    return recorded(await nativeLog(state, rootSession), callId)
  }

  async function createUnknown() {
    const session = 'unknown-output-session',
      inputId = 'unknown-before-terminal',
      callId = 'committed-before-owner-exit'
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers()
    const interruptedWire = path.join(root, 'interrupted-wire')
    await fs.mkdir(interruptedWire)
    const interrupted = await capturePeer(interruptedWire, 'chat', {
      async handleTool({ result }) {
        if (interrupted.captures.length === 1) return requestTool('read_file', callId, { path: 'other.txt' })
        assert.equal(interrupted.captures.length, 2)
        assert.equal(result.id, callId)
        arrived.resolve()
        await release.promise
        return final('No terminal receipt should have been written.')
      },
    })
    const endpoint = env.IH_NEO_BASE_URL
    env.IH_NEO_BASE_URL = interrupted.url
    const pending = start(
      'create-unknown-owner',
      ['ask', '--input-id', inputId, 'Interrupt after a real output.'],
      { session },
    )
    let observed
    try {
      await Promise.race([
        arrived.promise,
        pending.done.then(() => assert.fail('owner exited before its output was recorded')),
      ])
      const committed = await nativeLog(state, session)
      assert.equal(recorded(committed, callId).inputId, inputId)
      assert.ok(pending.child.kill())
      const result = await pending.done
      assert.notEqual(result.code, 0)
      const after = await nativeLog(state, session)
      assert.deepEqual(after.bytes, committed.bytes)
      assert.equal(after.facts.at(-1).fact.type, 'tool/result')
      observed = recorded(after, callId)
    } finally {
      release.resolve()
      env.IH_NEO_BASE_URL = endpoint
      await pending.done
      await interrupted.close()
    }
    assert.equal(interrupted.captures.length, 2)
    return {
      session,
      inputId,
      output: observed,
      setupDispatches: interrupted.captures.length,
      wire: interruptedWire,
    }
  }

  async function createCancelled() {
    const sessionId = 'cancelled-output-session',
      inputId = 'operator-cancelled',
      callId = 'committed-before-cancel'
    const { localWorkspace, selectModel, withResource } = await import('@ih-neo/local-session')
    const keys = [
      'IH_CONFIG_DIR',
      'IH_NEO_BASE_URL',
      'IH_NEO_PROTOCOL',
      'IH_NEO_API_KEY',
      'IH_NEO_PROMPT_CACHE',
      'NO_PROXY',
      'TEMP',
      'TMP',
      'TMPDIR',
    ]
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    for (const key of keys) process.env[key] = env[key]
    const reached = Promise.withResolvers(),
      neverApprove = Promise.withResolvers()
    assert.equal(phase, undefined)
    phase = {
      index: 0,
      steps: [
        () => requestTool('read_file', callId, { path: 'other.txt' }),
        ({ result }) => {
          assert.equal(result.id, callId)
          return requestTool('read_file', 'pending-operator-decision', { path: duplicateFile })
        },
      ],
    }
    try {
      await withResource(
        await localWorkspace(workspace, { runtime: program.runtime, home: state }),
        async (ws) => {
          const target = ws.location(sessionId)
          const model = await selectModel(ws.load, { model: env.IH_NEO_MODEL })
          await withResource(await target.writer(false), async (log) => {
            const execution = await target.execute(log, model, {
              async requestApproval(call) {
                if (call.id === callId) return 'allow'
                assert.equal(call.id, 'pending-operator-decision')
                reached.resolve()
                return neverApprove.promise
              },
            })
            await withResource(execution, async ({ session, submit }) => {
              await submit(
                inputId,
                'Cancel the second read before operator approval.',
                model,
                true,
                undefined,
                undefined,
                'ask-all',
              )
              const terminal = session.settled(inputId)
              await Promise.race([
                reached.promise,
                terminal.then((input) => assert.fail(`turn settled before cancellation: ${input.status}`)),
              ])
              await session.cancel(inputId)
              assert.equal((await terminal).status, 'stopped')
            })
          })
        },
      )
      assert.equal(phase.index, 2)
      const log = await nativeLog(state, sessionId)
      assert.equal(log.facts.at(-1).fact.type, 'turn/stopped')
      assert.ok(
        !log.facts.some(
          ({ fact }) =>
            fact.type === 'tool/result' && fact.callId === 'pending-operator-decision' && !fact.errorCode,
        ),
      )
      return {
        session: sessionId,
        inputId,
        output: recorded(log, callId),
        setup: 'public source host with bundled Gateway',
      }
    } finally {
      neverApprove.resolve('deny')
      phase = undefined
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
    }
  }

  async function seed() {
    let head, patch, excerpt
    const original = await ask('initial-originals', [
      ({ offered }) => {
        assert.ok(offered.includes('read_file'))
        return requestTool('read_file', calls.original, { path: file, maxBytes: 65536 })
      },
      ({ result, offered }) => {
        assert.equal(result.id, calls.original)
        assert.ok(!result.content.includes(marker), 'the model projection must omit the middle marker')
        excerpt = JSON.parse(result.content)
        assert.equal(excerpt.excerpt, true)
        assert.ok(offered.includes('read_tool_result'))
        return requestTool('read_file', calls.error, { path: errorPath })
      },
      ({ result }) => {
        assert.equal(result.id, calls.error)
        assert.match(result.content, /FILE_NOT_FOUND/)
        return requestTool('read_file', calls.duplicate, { path: duplicateFile })
      },
      ({ result }) => {
        assert.equal(result.id, calls.duplicate)
        assert.equal(JSON.parse(result.content).content, duplicateText)
        return final('Recorded the large output, error and second diagnostic.')
      },
    ])
    const originals = await nativeLog(state, rootSession)
    const large = recorded(originals, calls.original)
    const error = recorded(originals, calls.error)
    const duplicate = recorded(originals, calls.duplicate)
    assert.equal(JSON.parse(large.content).content, largeOriginal)
    assert.equal(JSON.parse(duplicate.content).content, duplicateText)
    assert.equal(excerpt.contentJsonSha256, large.contentJsonSha256)
    assert.equal(error.errorCode, 'FILE_NOT_FOUND')
    assert.ok(large.content.indexOf(marker) > 35 * 1024)
    assert.equal(large.content.split(marker).length - 1, 2)

    const changed = await ask('apply-synthetic-change', [
      () => requestTool('read_file', calls.beforeEdit, { path: file, maxBytes: 224 }),
      ({ result }) => {
        assert.equal(result.id, calls.beforeEdit)
        head = JSON.parse(result.content)
        assert.equal(head.revision, JSON.parse(large.content).revision)
        return requestTool('apply_patch', calls.patch, {
          revision: head.revision,
          input: patchText,
          versions: { [file]: head.version },
        })
      },
      ({ result }) => {
        assert.equal(result.id, calls.patch)
        patch = JSON.parse(result.content)
        assert.equal(patch.changes.length, 1)
        return final('The proposal now replaces both original diagnostic markers.')
      },
    ])
    assert.notEqual(patch.revision, head.revision)
    assert.equal(git('show', `${patch.revision}:${file}`), largeChanged.trimEnd())
    assert.equal(git('rev-parse', patch.ref), patch.revision)
    assert.equal(git('rev-parse', `${patch.revision}^`), gitBefore.head)
    assert.equal(sha(await fs.readFile(path.join(workspace, '.git', 'index'))), gitBefore.index)
    assert.equal(await fs.readFile(path.join(workspace, file), 'utf8'), largeOriginal)

    const unrelated = 'unrelated-output-session'
    await ask(
      'unrelated-output',
      [
        () => requestTool('read_file', calls.foreign, { path: 'other.txt' }),
        ({ result }) => {
          assert.equal(result.id, calls.foreign)
          return final('An unrelated retained result.')
        },
      ],
      { session: unrelated, proposal: false },
    )
    const failed = await ask(
      'failed-after-output',
      [() => requestTool('read_file', 'committed-before-failure', { path: 'other.txt' })],
      { failure: true },
    )
    assert.equal((await nativeLog(state, rootSession)).facts.at(-1).fact.type, 'turn/failed')
    const child = await fork('first-child', rootSession, changed.inputId)
    await ask(
      'child-only-output',
      [
        () => requestTool('read_file', calls.child, { path: 'other.txt' }),
        ({ result }) => {
          assert.equal(result.id, calls.child)
          return final('The child also has its own distinct output.')
        },
      ],
      { session: child.id, proposal: false },
    )
    const nested = await fork('nested-child', child.id, 'child-only-output', child.ticket)
    const current = await nativeLog(state, rootSession)
    assert.equal(recorded(current, calls.original).resultAnchor, large.resultAnchor)
    assert.equal(recorded(current, calls.original).content, large.content)
    return {
      original,
      changed,
      failed,
      large,
      error,
      duplicate,
      excerpt,
      child,
      nested,
      unrelated,
      patch,
      parentBirth: current.birth,
      gitBefore,
      nativeFile: current.file,
    }
  }

  async function oldRecall(graph, session = rootSession) {
    const id = session === rootSession ? 'legacy-recall' : 'legacy-fork-recall'
    const inherited = session === rootSession ? {} : { source: rootSession }
    const answer = await ask(
      id,
      [
        ({ offered, body }) => {
          assert.ok(offered.includes('search_history') && offered.includes('read_history'))
          assert.ok(!JSON.stringify(body).includes(marker))
          return requestTool('search_history', 'legacy-find', {
            ...inherited,
            query: marker,
            role: 'tool',
            tool: 'read_file',
          })
        },
        ({ result }) => {
          assert.equal(result.id, 'legacy-find')
          const found = JSON.parse(result.content)
          assert.equal(found.matches.length, 2)
          const hit = found.matches.find(({ revision }) => revision === graph.large.revision)
          assert.ok(hit?.snippet.includes(marker))
          if (session !== rootSession) assert.equal(found.source, rootSession)
          return requestTool('read_history', 'legacy-read', {
            ...inherited,
            revision: hit.revision,
            field: 'text',
            offset: graph.large.content.indexOf(marker),
            limit: marker.length + 12,
          })
        },
        ({ result }) => {
          assert.equal(result.id, 'legacy-read')
          const page = JSON.parse(result.content)
          assert.equal(page.text, graph.large.content.slice(page.offset, page.offset + marker.length + 12))
          assert.ok(page.text.startsWith(marker))
          return final(`Recovered ${page.text.slice(0, marker.length)} from the old history reader.`)
        },
      ],
      { session, proposal: session === rootSession, historyBytes: 2 },
    )
    assert.ok(answer.answer.includes(marker))
    return answer
  }

  async function inspect(label, operation, options) {
    return observeReads(observer, label, operation, options)
  }

  async function initializeReadLeases(ids) {
    const count = peer.captures.length
    const evidence = []
    for (const [i, id] of ids.entries()) {
      const before = await nativeLog(state, id)
      const locks = path.join(path.dirname(path.dirname(before.file)), '.i-harness-locks')
      const snapshotLock = sha('commit-log-snapshots:' + id).slice(0, 24) + '.lock'
      const existing = (await fs.readdir(locks)).sort()
      // The shipped Gateway's first verified native read initializes a shared snapshot lease.
      // Do it through the existing readonly operator command and account for that sidecar explicitly.
      const opened = await cli('initialize-snapshot-lease-' + i, ['history', '--events', '--limit', '1'], {
        session: id,
      })
      assert.equal(opened.code, 0, opened.stderr)
      assert.deepEqual((await nativeLog(state, id)).bytes, before.bytes)
      const after = (await fs.readdir(locks)).sort()
      const expected = [...new Set([...existing, snapshotLock])].sort()
      assert.deepEqual(
        after,
        expected,
        'passive snapshot initialization changed a writer lock or unrelated path',
      )
      const shared = await fs.readFile(path.join(locks, snapshotLock))
      assert.equal(shared.length, 0)
      evidence.push({ session: id, snapshotLock, created: !existing.includes(snapshotLock) })
    }
    assert.equal(peer.captures.length, count)
    return evidence
  }

  async function withHeldWriter(id, operation) {
    assert.equal(phase, undefined)
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers()
    phase = {
      index: 0,
      steps: [
        async () => {
          arrived.resolve()
          await release.promise
          return final('Released the real writer after observation.')
        },
      ],
    }
    const pending = start(
      'held-writer',
      ['ask', '--input-id', 'held-writer', '--propose', 'Hold this real session writer.'],
      { session: id },
    )
    try {
      await Promise.race([
        arrived.promise,
        pending.done.then(() => assert.fail('writer exited before loopback gate')),
      ])
      const log = await nativeLog(state, id)
      assert.equal(log.facts.at(-1).fact.type, 'turn/start')
      assert.equal(log.facts.at(-1).fact.inputId, 'held-writer')
      const lock = path.join(
        path.dirname(path.dirname(log.file)),
        '.i-harness-locks',
        sha('commit-log:' + id).slice(0, 24) + '.lock',
      )
      if (process.platform === 'win32') await assert.rejects(fs.readFile(lock), { code: 'EBUSY' })
      const value = await inspect('active-writer-inspection', operation, { heldLock: lock })
      if (process.platform === 'win32') await assert.rejects(fs.readFile(lock), { code: 'EBUSY' })
      assert.deepEqual((await nativeLog(state, id)).bytes, log.bytes)
      return {
        ...value,
        writer: {
          sessionId: id,
          startedRevision: log.facts.at(-1).revision,
          lockReadBlocked: process.platform === 'win32',
        },
      }
    } finally {
      release.resolve()
      const result = await pending.done
      phase = undefined
      assert.equal(result.code, 0, result.stderr || result.stdout)
      assert.equal(result.data.input.status, 'completed')
    }
  }

  async function archiveSession(id, label) {
    const log = await nativeLog(state, id)
    const from = path.dirname(log.file)
    const to = path.join(archive, label)
    for (const item of [from, to]) {
      const rel = path.relative(root, item)
      assert.ok(rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
    }
    await fs.rename(from, to)
    const file = path.join(to, path.basename(log.file))
    assert.deepEqual(await fs.readFile(file), log.bytes)
    return { file, birth: log.birth, sha256: sha(log.bytes) }
  }

  return {
    ask,
    cli,
    seed,
    fork,
    oldRecall,
    inspect,
    initializeReadLeases,
    withHeldWriter,
    archiveSession,
    appendMatchingOutput,
    createUnknown,
    createCancelled,
    peer,
    marker,
    raw,
    readNative: (id) => nativeLog(state, id),
    state,
    workspace,
    foreign,
    env,
  }
}

const completedCases = [
  { kib: 4, lines: 12, width: 165, wide: 0, markerLine: 6 },
  { kib: 40, lines: 100, width: 235, wide: 0, markerLine: 90 },
  { kib: 64, lines: 100, width: 256, wide: 114, markerLine: 63 },
  { kib: 80, lines: 100, width: 256, wide: 198, markerLine: 50 },
]
const historyLimit = 96 * 1024
const lookupTools = ['read_saved_output', 'search_history', 'read_history', 'read_tool_result']
const searchNeedle = 'QA_LEDGER_MATCH'

function syntheticSearchFiles() {
  return Object.fromEntries(
    completedCases.map(({ kib, lines, width, wide, markerLine }) => [
      `build-${kib}.txt`,
      Array.from({ length: lines }, (_, row) => {
        const number = `${String(row).padStart(3, '0')} `
        const center = searchNeedle + (row === markerLine ? ` ${marker} ` : ' ')
        const leftWide = Math.min(wide, 80 - number.length)
        const left = number + '港'.repeat(leftWide) + 'l'.repeat(80 - number.length - leftWide)
        const right = '灣'.repeat(wide - leftWide)
        return (left + center + right).padEnd(width, 'z').slice(0, width)
      }).join('\n') + '\n',
    ]),
  )
}

const splits = (text, at) =>
  at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at])

/** Each root starts with one genuine tool result that fits the ordinary history budget. */
export async function completedWireWitness(root, program, portable, candidate) {
  const files = syntheticSearchFiles()
  const fixture = await recordedOutputsFixture(root, program, portable, files)
  const rows = []
  const tool = 'search_text'
  const originalCall = 'one-native-build-output'
  async function captured(turn, index = 0) {
    const meta = fixture.peer.captures[turn.firstWire + index - 1]
    const file = path.join(fixture.raw, meta.file)
    const bytes = await fs.readFile(file)
    assert.equal(bytes.length, meta.bytes)
    assert.equal(sha(bytes), meta.sha256)
    const body = JSON.parse(bytes)
    return {
      bytes: bytes.length,
      sha256: meta.sha256,
      file,
      toolsSha256: sha(JSON.stringify(body.tools)),
      systemSha256: sha(
        JSON.stringify(body.messages.filter(({ role }) => role === 'system' || role === 'developer')),
      ),
    }
  }
  try {
    for (const { kib, lines } of completedCases) {
      const session = `completed-wire-${kib}`
      let originalWire, resultRef
      const seed = await fixture.ask(
        `wire-seed-${kib}`,
        [
          ({ offered }) => {
            assert.ok(offered.includes(tool))
            return requestTool(tool, originalCall, {
              pattern: searchNeedle,
              glob: `build-${kib}.txt`,
              limit: lines,
            })
          },
          ({ result }) => {
            assert.equal(result.id, originalCall)
            originalWire = result.content
            return final('The original synthetic build result is committed.')
          },
        ],
        { session, stream: true },
      )
      const prior = await fixture.readNative(session)
      const origin = recorded(prior, originalCall)
      const parsed = JSON.parse(origin.content)
      assert.equal(parsed.matches.length, lines)
      assert.equal(parsed.nextCursor, null)
      const count = Buffer.byteLength(origin.content)
      const originalHistoryBytes = Buffer.byteLength(
        JSON.stringify([
          { role: 'user', content: seed.text },
          {
            role: 'assistant',
            content: '',
            toolCalls: prior.facts.find(({ revision }) => revision === origin.request).fact.calls,
          },
          { role: 'tool', callId: originalCall, content: origin.content },
          { role: 'assistant', content: seed.answer },
        ]),
      )
      assert.ok(Math.abs(count / 1024 - kib) < 4, `fixture size is ${count} for ${kib} KiB`)
      assert.ok(originalHistoryBytes < historyLimit, `the original ${kib} KiB history alone must fit 96 KiB`)
      const middle = origin.content.indexOf(marker)
      assert.ok(middle >= 0)
      const markerByteOffset = Buffer.byteLength(origin.content.slice(0, middle))
      if (kib > 4) {
        assert.ok(markerByteOffset > 35 * 1024)
        assert.ok(middle > 512 && middle + marker.length < origin.content.length - 512)
        const liveExcerpt = JSON.parse(originalWire)
        assert.equal(liveExcerpt.reader, 'read_tool_result')
        assert.ok(!originalWire.includes(marker))
        if (candidate) resultRef = liveExcerpt.outputRef
      } else assert.equal(originalWire, origin.content)

      const fork = await fixture.fork(`wire-child-${kib}`, session, seed.inputId)
      const ample = await fixture.fork(`wire-ample-child-${kib}`, session, seed.inputId)
      const useExcerpt = candidate && kib > 4
      if (useExcerpt) assert.match(resultRef, /^ro1\.[0-9a-f]{64}$/)

      async function follow(label, id, { explicit = false, proposal = false } = {}) {
        let projection, hit, initialTools
        const step = ({ body, offered }) => {
          initialTools = offered
          assert.ok(
            lookupTools.every((toolName) => !offered.includes(toolName)),
            'fitting history must not add unasked recall schemas',
          )
          const replay = body.messages.filter(
            ({ role, tool_call_id }) => role === 'tool' && tool_call_id === originalCall,
          )
          assert.equal(replay.length, 1)
          if (!useExcerpt || explicit) {
            assert.equal(replay[0].content, origin.content)
            return final(
              `Retained full original marker ${replay[0].content.slice(middle, middle + marker.length)}.`,
            )
          }
          assert.ok(
            !JSON.stringify(body).includes(marker),
            'the first new turn exposed the displaced middle marker',
          )
          assert.ok(
            !JSON.stringify(body).includes(JSON.stringify(origin.content).slice(1, -1)),
            'the first new turn exposed the full original',
          )
          projection = JSON.parse(replay[0].content)
          const headEnd = splits(origin.content, 512) ? 511 : 512
          let tailOffset = origin.content.length - 512
          if (splits(origin.content, tailOffset)) tailOffset++
          assert.deepEqual(projection, {
            projection: 'completed-tool-output',
            reader: 'read_saved_output',
            outputRef: resultRef,
            provenance: 'recorded-original',
            sourceSessionId: session,
            sourceBirth: prior.birth,
            requestAnchor: origin.requestAnchor,
            resultAnchor: origin.resultAnchor,
            request: origin.request,
            resultRevision: origin.revision,
            callId: originalCall,
            tool,
            totalUnits: origin.content.length,
            offsetUnit: 'utf16',
            contentJsonSha256: origin.contentJsonSha256,
            head: origin.content.slice(0, headEnd),
            tailOffset,
            tail: origin.content.slice(tailOffset),
          })
          assert.ok(offered.includes('tool_search'))
          return requestTool('tool_search', 'discover-output', { names: ['read_saved_output'] })
        }
        const steps = [step]
        if (useExcerpt && !explicit)
          steps.push(
            ({ offered, result }) => {
              assert.equal(result.id, 'discover-output')
              assert.ok(JSON.parse(result.content).items.some(({ name }) => name === 'read_saved_output'))
              assert.ok(offered.includes('read_saved_output'))
              return requestTool('read_saved_output', 'find-original', {
                kind: 'find',
                ref: resultRef,
                query: marker,
                limit: 2,
              })
            },
            ({ result }) => {
              assert.equal(result.id, 'find-original')
              const found = JSON.parse(result.content)
              assert.equal(found.kind, 'find')
              assert.equal(found.rows.length, 1)
              hit = found.rows[0]
              assert.equal(hit.ref, resultRef)
              assert.equal(hit.offset, middle)
              assert.equal(hit.resultAnchor, origin.resultAnchor)
              assert.ok(hit.snippet.includes(marker))
              return requestTool('read_saved_output', 'read-original', {
                kind: 'read',
                ref: hit.ref,
                offset: hit.offset,
                limit: marker.length + 12,
              })
            },
            ({ result }) => {
              assert.equal(result.id, 'read-original')
              const read = JSON.parse(result.content)
              assert.equal(read.kind, 'read')
              assert.equal(read.record.ref, resultRef)
              assert.equal(read.record.resultAnchor, origin.resultAnchor)
              assert.equal(read.fieldSha256, origin.contentSha256)
              assert.equal(read.fieldBytes, count)
              assert.equal(read.offset, middle)
              assert.equal(read.text, origin.content.slice(middle, middle + marker.length + 12))
              return final(`Retained full original marker ${read.text.slice(0, marker.length)}.`)
            },
          )
        const after = await fixture.ask(label, steps, {
          session: id,
          proposal,
          ...(explicit && { historyBytes: 256 * 1024 }),
          stream: true,
        })
        assert.equal(after.answer, `Retained full original marker ${marker}.`)
        if (useExcerpt && !explicit) {
          assert.equal(after.windows.length, 1)
          const window = after.windows[0]
          assert.equal(window.completedTurns, 1)
          assert.equal(window.includedTurns, 1)
          assert.ok(window.fullBytes < historyLimit)
          assert.equal(window.configuredBytes, historyLimit)
          assert.equal(window.outputReferencesOnly, true)
          assert.equal(window.outputExcerpts.count, 1)
          assert.equal(window.summary, undefined)
        } else
          assert.deepEqual(
            after.windows,
            [],
            `${label} introduced a history window despite full replay fitting`,
          )
        const captures = await Promise.all(steps.map((_, i) => captured(after, i)))
        return {
          first: captures[0],
          total: captures.reduce((sum, { bytes }) => sum + bytes, 0),
          requests: captures,
          initialTools,
          projection: projection && {
            ref: projection.outputRef,
            headUnits: projection.head.length,
            tailUnits: projection.tail.length,
            tailOffset: projection.tailOffset,
            contentJsonSha256: projection.contentJsonSha256,
          },
          windows: after.windows,
        }
      }

      const rootReplay = await follow(`wire-root-${kib}`, session, { proposal: true })
      const forkReplay = await follow(`wire-fork-${kib}`, fork.id)
      const fullControl = await follow(`wire-explicit-full-${kib}`, ample.id, { explicit: true })
      const afterRoot = await fixture.readNative(session)
      assert.deepEqual(afterRoot.bytes.subarray(0, prior.bytes.length), prior.bytes)
      assert.deepEqual(recorded(afterRoot, originalCall), origin)
      const logs = await Promise.all([session, fork.id, ample.id].map((id) => fixture.readNative(id)))
      const originals = logs.flatMap(({ facts }) =>
        facts.flatMap(({ fact }) =>
          fact.type === 'tool/request' ? fact.calls.filter(({ name }) => name === tool) : [],
        ),
      )
      assert.deepEqual(
        originals.map(({ id }) => id),
        [originalCall],
        'the original search was executed again',
      )
      if (useExcerpt) assert.equal(rootReplay.projection.ref, forkReplay.projection.ref)
      rows.push({
        targetKiB: kib,
        originalBytes: count,
        originalHistoryBytes,
        marker,
        markerBytes: Buffer.byteLength(marker),
        markerUtf16Offset: middle,
        markerByteOffset,
        originalSha256: origin.contentSha256,
        originalResultAnchor: origin.resultAnchor,
        seed: await captured(seed),
        root: rootReplay,
        fork: forkReplay,
        explicit: fullControl,
        originalExecutions: 1,
      })
    }
    return rows
  } finally {
    await fixture.peer.close()
    await fs.writeFile(path.join(root, 'wire-cases-completed.json'), json(rows))
  }
}

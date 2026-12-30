// node --no-experimental-sqlite audit/check-agent-efficiency.mjs
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamBoardService, createTeammatesService, localWorkspace, withResource } from '@ih-neo/local-session'

const role = 'test_engineer', roundCount = 8, bytesPerFile = 1024
const fixture = (letters, size) => letters.map(letter => [letter + '.txt', letter.repeat(size)])
const files = fixture(['a', 'b', 'c'], bytesPerFile)
const paths = files.map(([path]) => path)
const answer = 'Review finished.'
const root = { sessionId: 'teammates-local-session', birth: 'b'.repeat(64) }
const config = {
  teamId: 'team-local-1', rootId: root.sessionId, rootSessionId: root.sessionId,
  rootAuthorizedCapabilities: ['read', 'search'], availableCapabilities: ['read', 'search'],
  limits: {
    maxMembers: roundCount, maxNameChars: 24, maxDescriptionChars: 160,
    maxBriefChars: 400, maxMessageChars: 2048, maxSummaryChars: 2048,
  },
}

function script(mode, round, paths) {
  if (mode === 'batch') return [[{ id: `read-${round}-0`, name: 'read_files', argumentsJson: JSON.stringify({ paths }) }]]
  const reads = paths.map((path, i) => ({
    id: `read-${round}-${i}`, name: 'read_file', argumentsJson: JSON.stringify({ path }),
  }))
  return mode === 'grouped' ? [reads] : reads.map(call => [call])
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))
const counters = () => ({ generateCalls: 0, toolsBytes: 0, instructionsBytes: 0, messagesBytes: 0, historyBytes: 0, inputBytes: 0 })

function checkRound(frames, plan, receipt, prompt, expected) {
  assert.equal(receipt?.status, 'completed', receipt?.summary)
  assert.equal(JSON.parse(receipt.summary).answer, answer)
  assert.equal(frames.length, plan.length + 1)
  const row = counters(), received = []
  for (const [step, request] of frames.entries()) {
    const { messages, historyMessageOffset: start = 0, historyMessageCount: end } = request
    assert.equal(request.inputId, receipt.turnId)
    assert.equal(request.sessionId, frames[0].sessionId)
    assert(start <= end && end < messages.length)
    assert.equal(messages[end].content, prompt)
    const bytes = jsonBytes(messages)
    row.generateCalls++
    row.toolsBytes += request.tools ? jsonBytes(request.tools) : 0
    row.instructionsBytes += Buffer.byteLength(request.instructions ?? '')
    row.messagesBytes += bytes
    // Count exactly the bytes removed with completed turns, excluding any workspace prefix.
    row.historyBytes += bytes - jsonBytes(messages.toSpliced(start, end - start))

    // Only accept a reply to the preceding step in this turn, never a matching historical read.
    for (const call of plan[step - 1] ?? []) {
      assert(frames[step - 1].tools.some(tool => tool.name === call.name))
      const reply = messages.slice(end).find(m => m.role === 'tool' && m.callId === call.id)
      assert(reply && !reply.isError, `${call.id}: ${reply?.errorCode ?? 'missing result'}`)
      const body = JSON.parse(reply.content)
      for (const file of call.name === 'read_files' ? body.files : [body]) {
        assert(!file.errorCode && file.nextOffset == null, `Incomplete read: ${file.path}`)
        received.push([file.path, file.content])
      }
    }
  }
  assert.deepEqual(received, expected)
  row.inputBytes = row.toolsBytes + row.instructionsBytes + row.messagesBytes
  return row
}

async function measure(workspace, directory, { mode = 'serial', fresh = false, board = false, alternatingFiles }) {
  const taskBoard = board ? createTeamBoardService(workspace.storage, join(directory, 'board'), {
    ...root, config: { rootId: root.sessionId, rootName: 'lead', maxTasks: 2 }, authorize: workspace.assertWorkspace,
  }) : undefined
  // One active assignment at a time. Capture the child model's real requests before any provider adapter.
  let frames, plan
  const service = await createTeammatesService({
    workspace, root, config, taskBoard, ledgerRoot: join(directory, 'ledger'),
    rootSink: {
      async deliverMessage(effect) { return { inputId: effect.messageId, reportOnly: true } },
      async startTurn() { throw Error('Unexpected root turn') },
    },
    modelFactory: () => ({
      binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'a'.repeat(64) },
      async generate(request, emit) {
        const calls = plan[frames.length]
        frames.push(request)
        if (calls) return { type: 'tools', calls }
        emit(answer)
        return { type: 'end' }
      },
    }),
  })
  return withResource(service, async team => {
    const rounds = [], totals = counters(), sessions = new Set(), turns = new Set()
    let toolNames
    for (let round = 1; round <= roundCount; round++) {
      const expected = alternatingFiles ? [alternatingFiles[(round - 1) % alternatingFiles.length]] : files
      const roundPaths = expected.map(([path]) => path)
      const prompt = `Read ${roundPaths.join(', ')} in full.`
      frames = []
      plan = script(mode, round, roundPaths)
      const name = `tester-${fresh ? round : 1}`
      if (fresh || round === 1)
        await team.spawn({ role, name, description: 'Review files', prompt, operationId: `spawn-${round}` })
      else await team.send({ target: name, message: prompt, messageId: `followup-${round}` })
      const reply = await team.waitAgent({ targets: [name], timeoutMs: 12000 })
      assert.equal(reply.timedOut, false)
      assert.equal(reply.agents[0].name, name)
      assert.equal(reply.agents[0].role, role)
      const receipt = reply.agents[0].lastReceipt
      const row = checkRound(frames, plan, receipt, prompt, expected)
      turns.add(receipt.turnId)
      assert.equal(turns.size, round)
      sessions.add(frames[0].sessionId)
      assert.equal(sessions.size, fresh ? round : 1)
      assert.equal(frames[0].tools.some(tool => tool.name === 'team_task_get'), board)
      toolNames ??= frames[0].tools.map(tool => tool.name)
      for (const key of Object.keys(totals)) totals[key] += row[key]
      rounds.push({ round, ...row, cumulativeInputBytes: totals.inputBytes })
    }
    return { toolNames, totals, rounds }
  })
}

async function run(options) {
  const directory = await mkdtemp(join(tmpdir(), 'neo-agent-efficiency-'))
  try {
    const work = join(directory, 'workspace')
    await mkdir(work)
    for (const [path, content] of options.alternatingFiles ?? files) await writeFile(join(work, path), content)
    const workspace = await localWorkspace(work, { home: join(directory, 'home') })
    return await withResource(workspace, ws => measure(ws, directory, options))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const reuseSerial = await run({})
const cases = {
  reuseSerial,
  freshSerial: await run({ fresh: true }),
  reuseThreeCalls: await run({ mode: 'grouped' }),
  reuseBatch: reuseSerial.toolNames.includes('read_files') ? await run({ mode: 'batch' }) : { status: 'unavailable' },
  reuseThreeCallsWithBoard: await run({ mode: 'grouped', board: true }),
  // A/B/A/B puts the last identical read two turns back. Measure history without assuming it shrinks.
  reuseAlternatingLarge: await run({ alternatingFiles: fixture(['a', 'b'], 4096) }),
}
console.log(JSON.stringify({
  role, roundCount, paths, bytesPerFile,
  measurement: 'UTF-8 at model.generate: tools JSON + raw instructions + messages JSON. historyBytes is included in messagesBytes.',
  totalGenerateCalls: Object.values(cases).reduce((n, c) => n + (c.totals?.generateCalls ?? 0), 0),
  cases,
}, null, 2))

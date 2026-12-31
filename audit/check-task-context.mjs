// node --no-experimental-sqlite audit/check-task-context.mjs
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeammatesService, localWorkspace, withResource } from '@ih-neo/local-session'

const role = 'test_engineer', roundCount = 8, inputCeilingTokens = 872000
const root = { sessionId: 'teammates-local-session', birth: 'b'.repeat(64) }
const config = {
  teamId: 'team-local-1', rootId: root.sessionId, rootSessionId: root.sessionId,
  rootAuthorizedCapabilities: ['read', 'search'], availableCapabilities: ['read', 'search'],
}

// Each distinct log fits one read_file page. Together they exceed the default 96 KiB history.
const tasks = Array.from({ length: roundCount }, (_, i) => {
  const round = i + 1, tag = `audit-batch-${round}`
  const files = ['parser', 'writer'].map(part => {
    const path = `${tag}-${part}.txt`
    const content = Array.from({ length: 256 }, (_, n) =>
      `${path} case=${n} expected=${n} actual=${n}\n`).join('')
    return { path, content }
  })
  const calls = files.map(({ path }, j) => ({
    id: `${tag}-read-${j}`, name: 'read_file', argumentsJson: JSON.stringify({ path }),
  }))
  const message = `Handoff: ${i} batches checked, no open issues. Read ${files.map(f => f.path).join(', ')} in full.`
  return { round, tag, files, calls, message, answer: `${tag}: no mismatches.` }
})

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))
const inputBytes = ({ tools, instructions, messages }) =>
  (tools ? jsonBytes(tools) : 0) + Buffer.byteLength(instructions ?? '') + jsonBytes(messages)

function checkRound(mode, task, frames, receipt, totals) {
  assert.equal(receipt?.status, 'completed', receipt?.summary)
  assert.equal(JSON.parse(receipt.summary).answer, task.answer)
  assert.equal(frames.length, 2)
  assert(frames[0].tools.some(tool => tool.name === 'read_file'))
  const previous = tasks.slice(0, task.round - 1)
  for (const [step, request] of frames.entries()) {
    const { messages, historyMessageOffset: start = 0, historyMessageCount: end } = request
    assert.equal(request.inputId, receipt.turnId)
    assert.equal(request.sessionId, frames[0].sessionId)
    assert(0 <= start && start <= end && end < messages.length)
    assert.equal(messages[end].role, 'user')
    assert.equal(messages[end].content, task.message)
    if (mode === 'reuse' && previous.length) {
      assert(messages.slice(start, end).some(m => m.role === 'assistant' && m.content === previous.at(-1).answer))
    } else {
      assert.equal(end, start, `${mode} inherited history in ${task.tag}`)
      const input = JSON.stringify([request.instructions, request.tools, messages])
      for (const { tag } of previous) assert(!input.includes(tag), `${mode} leaked ${tag} into ${task.tag}`)
    }
    totals.generateCalls++
    totals.inputBytes += inputBytes(request)
    // Remove just completed turns, not the workspace prefix or this turn's tool results.
    totals.historyBytes += jsonBytes(messages) - jsonBytes(messages.toSpliced(start, end - start))

    const replies = messages.slice(end).filter(m => m.role === 'tool')
    assert.equal(replies.length, step ? task.calls.length : 0)
    if (!step) continue
    for (const [i, call] of task.calls.entries()) {
      const reply = replies.find(m => m.callId === call.id)
      assert(reply && !reply.isError, `${call.id}: ${reply?.errorCode ?? 'missing result'}`)
      const file = JSON.parse(reply.content)
      assert(!file.errorCode && file.nextOffset == null, `Incomplete read: ${call.id}`)
      assert.equal(file.path, task.files[i].path)
      assert.equal(file.offset, 0)
      assert.equal(file.totalBytes, Buffer.byteLength(task.files[i].content))
      assert.equal(file.content, task.files[i].content)
    }
  }
  const window = frames[0].historyWindow
  if (window && window.selectedBytes > window.configuredBytes) totals.expandedRounds.push(task.round)
}

async function measure(workspace, directory, mode, measured) {
  const totals = { prepareCalls: 0, generateCalls: 0, inputBytes: 0, historyBytes: 0, expandedRounds: [] }
  // One active assignment. Speculative prepares neither advance the script nor count as requests.
  let active
  async function generate(request, emit) {
    active.frames.push(request)
    if (active.frames.length === 1) return { type: 'tools', calls: active.calls }
    emit(active.answer)
    return { type: 'end' }
  }
  async function prepare(request) {
    totals.prepareCalls++
    const bodyBytes = inputBytes(request)
    return {
      measurement: {
        coverage: 'complete', bodyBytes, estimatedInputTokens: Math.ceil(bodyBytes / 4), inputCeilingTokens,
      },
      generate: emit => generate(request, emit),
    }
  }
  const service = await createTeammatesService({
    workspace, root, config, ledgerRoot: join(directory, 'ledger'),
    rootSink: {
      async deliverMessage(effect) { return { inputId: effect.messageId, reportOnly: true } },
      async startTurn() { throw Error('Unexpected root turn') },
    },
    modelFactory: () => ({
      binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'a'.repeat(64) },
      generate, ...(measured && { prepare }),
    }),
  })
  return withResource(service, async team => {
    const members = new Set(), sessions = new Set(), turns = new Set()
    for (const task of tasks) {
      const { round, message } = task
      active = { ...task, frames: [] }
      const count = mode === 'fresh' ? round : 1
      const target = `tester-${count}`, messageId = `followup-${round}`
      const spawn = mode === 'fresh' || round === 1
      const accepted = spawn
        ? await team.spawn({
            role, name: target, description: 'Review files', prompt: message, operationId: `spawn-${round}`,
          })
        : await team.send({ target, message, messageId, ...(mode === 'newTask' && { newTask: true }) })
      assert.equal(accepted.status, 'applied')
      const reply = await team.waitAgent({ targets: [target], timeoutMs: 12000 })
      assert.equal(reply.timedOut, false)
      const [agent] = reply.agents
      assert.equal(agent.name, target)
      assert.equal(agent.role, role)
      assert.equal(agent.id, (spawn ? accepted.member : accepted.targetMember).id)
      checkRound(mode, task, active.frames, agent.lastReceipt, totals)
      assert(agent.id && agent.lastReceipt.turnId && active.frames[0].sessionId)
      if (!spawn) assert.equal(agent.lastReceipt.turnId, messageId)
      assert.equal(turns.add(agent.lastReceipt.turnId).size, round)
      assert.equal(members.add(agent.id).size, count)
      assert.equal(sessions.add(active.frames[0].sessionId).size, count)
    }
    assert(measured ? totals.prepareCalls >= totals.generateCalls : totals.prepareCalls === 0)
    return { members: members.size, sessions: sessions.size, ...totals }
  })
}

async function run(mode, measured) {
  const directory = await mkdtemp(join(tmpdir(), 'neo-task-context-'))
  try {
    const work = join(directory, 'workspace')
    await mkdir(work)
    for (const { files } of tasks) {
      for (const { path, content } of files) await writeFile(join(work, path), content)
    }
    const workspace = await localWorkspace(work, { home: join(directory, 'home') })
    return await withResource(workspace, ws => measure(ws, directory, mode, measured))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const noPrepare = {}, prepared = {}
let totalGenerateCalls = 0
for (const mode of ['reuse', 'fresh', 'newTask']) {
  noPrepare[mode] = await run(mode, false)
  prepared[mode] = await run(mode, true)
  totalGenerateCalls += noPrepare[mode].generateCalls + prepared[mode].generateCalls
}
assert.equal(noPrepare.reuse.expandedRounds.length, 0)
assert(prepared.reuse.expandedRounds.length > 0, 'Workload did not exercise history expansion')
assert(prepared.reuse.historyBytes > noPrepare.reuse.historyBytes)
console.log(JSON.stringify({
  role, roundCount, filesPerRound: tasks[0].files.length, bytesPerFile: Buffer.byteLength(tasks[0].files[0].content),
  inputCeilingTokens, totalGenerateCalls,
  measurement: 'Cumulative UTF-8 at generate: tools JSON + raw instructions + messages JSON (including historyBytes).',
  noPrepare, prepared,
}, null, 2))

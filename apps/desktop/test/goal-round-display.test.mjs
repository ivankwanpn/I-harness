import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal, openTextEventHistory } from '@ih-neo/commit-log-journal'
import { goalV3RoundPrompt, localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { desktopForkClient } from '../src/fork-client.mjs'
import { conversationPage } from '../src/conversation-reference.mjs'
import { displayRecord } from '../src/records.mjs'
import { applyNotice, earlierPage, initialView, timelineRows } from '../src/view.mjs'
import { reasoningRows } from '../src/ModelPresentation.jsx'
import { workStages } from '../../../baseline/packages/desktop/src/renderer/session/work-stages.ts'

const sessionId = 'goal-chat'
const inputId = 'goal-v3-round:' + 'a'.repeat(64)
const origin = { kind: 'goal', goalId: 'goal', revision: 2, round: 1 }
const text = goalV3RoundPrompt({ objective: 'Verify both files', round: 1, maxGoalRounds: 2 })
const admission = { type: 'input/admitted', inputId, origin, text }
const title = '繼續執行目標'
const entries = [
  admission,
  { type: 'turn/start', inputId },
  { type: 'tool/request', inputId, start: 2, text: '', calls: [{ name: 'read_file', id: 'a', argumentsJson: '{}' }] },
  { type: 'tool/result', inputId, start: 2, request: 3, callId: 'a', content: 'file contents' },
  { type: 'turn/end', inputId, start: 2, answer: 'First file checked.' },
].map((fact, i) => ({ revision: i + 1, fact }))

it('presents live automatic continuations as a single compact notice outside the folded work stage', () => {
  let view = initialView({ sessionId, sequence: 0, headRevision: 0, events: [], pending: [] })
  for (const item of entries) {
    const record = displayRecord(item)
    view = applyNotice(view, { type: 'committed', record, sessionId, sequence: item.revision })
    expect(JSON.stringify(view)).not.toContain('automatic continuation round')
    const rows = timelineRows(view.records)
    expect(rows[0]).toMatchObject({ id: 'goal-input:1', kind: 'other', label: 'goal', title, seqs: [1] })
    expect(rows[0].detail).toBeUndefined()
    expect(rows.some(row => row.role === 'user')).toBe(false)
  }
  const rows = reasoningRows(timelineRows(view.records), new Map())
  expect(rows[1]).toMatchObject({ kind: 'tool', name: 'read_file', output: 'file contents' })
  expect(workStages(rows, new Map())).toMatchObject([
    { label: 'goal', title }, { kind: 'work-stage', count: 1 },
    { kind: 'message', role: 'assistant', text: 'First file checked.' },
  ])
  expect(admission.text).toBe(text)
})

it('keeps the same notice after paging and omits the prompt from an interrupted turn’s input label', () => {
  const previous = earlierPage(initialView({ events: entries.slice(1) }), { events: entries.slice(0, 1) })
  expect(timelineRows(previous.records, [], true)[0]).toMatchObject({ label: 'goal', title, seqs: [1] })
  const failure = { revision: 3, fact: { type: 'turn/failed', inputId, start: 2, code: 'MODEL_FAILED' } }
  const rows = timelineRows([...entries.slice(0, 2), failure])
  expect(JSON.stringify(rows)).not.toContain('Goal round')
  expect(rows.at(-1)).toMatchObject({ label: 'turn/failed', inputRevision: 1 })
})

it('uses durable origin rather than text or reserved-looking IDs and keeps legacy verified goal details', () => {
  for (const source of [undefined, { kind: 'human' }]) {
    const record = displayRecord({ revision: 1, fact: { ...admission, origin: source } })
    expect(timelineRows([record])).toMatchObject([{ role: 'user', text }])
  }
  const legacy = { kind: 'goal', round: 3, description: 'Check the remaining file' }
  const row = { revision: 1, fact: { type: 'input/admitted', inputId: 'older', text }, origin: legacy }
  expect(timelineRows([row])).toMatchObject([{ label: 'goal', detail: legacy.description }])
})

it('keeps the original model input and reply anchor across a cold open, earlier pages, search and references', async () => {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'neo-goal-round-display-'))
  onTestFinished(() => scratch.remove())
  const config = {
    workspace: join(scratch.path, 'workspace'),
    home: join(scratch.path, 'state'),
    desktopHome: join(scratch.path, 'desktop'),
  }
  await mkdir(config.workspace)
  const answer = 'Confirmed the opening file.'
  const observed = []
  const history = await withResource(await localWorkspace(config.workspace, config), async ws =>
    withResource(await ws.location(sessionId).writer(false), async log => {
      const model = {
        async generate(request, emit) {
          if (request.inputId === inputId) observed.push(request.messages.at(-1).content)
          emit(request.inputId === inputId ? answer : 'Done')
          return { type: 'end' }
        },
      }
      await withResource(await openTextSession(commitLogJournal(log), model), async session => {
        for (let i = 0; i < 23; i++) {
          const id = i === 1 ? inputId : 'user-' + i
          await session.submit(id, i === 1 ? text : 'Request ' + i, { origin: i === 1 ? origin : { kind: 'human' } })
          expect((await session.settled(id)).status).toBe('completed')
        }
      })
      return openTextEventHistory(log)
    }))
  expect(observed).toEqual([text])
  expect(history.entryAt(4).record.fact.text).toBe(text)
  const references = conversationPage(history, { limit: 64 })
  expect(references.messages.some(m => m.text === text)).toBe(false)
  expect(references.messages).toContainEqual({ role: 'assistant', text: answer, revision: 6 })

  const host = await createDesktopHost(config, () => {})
  const request = (kind, params) => host.request(kind, { sessionId, ...params })
  try {
    const opened = initialView(await request('open'))
    expect(opened.nextBefore).toBeTruthy()
    const paged = earlierPage(opened, await request('older', { before: opened.nextBefore }))
    expect(timelineRows(paged.records).filter(r => r.label === 'goal')).toMatchObject([{ title, seqs: [4] }])
    expect(JSON.stringify(paged.records)).not.toContain('automatic continuation round')
    const search = query => request('search/start', { dialog: 'goal', id: crypto.randomUUID(), scope: 'workspace', query })
    expect((await search('automatic continuation round')).hits).toEqual([])
    const { hits } = await search(answer)
    expect(hits).toMatchObject([{ role: 'assistant', revision: 6, anchor: history.entryAt(6).anchor }])
    const passage = await request('history/window', { anchor: hits[0].anchor, direction: 'around' })
    expect(timelineRows(passage.events, [], true).filter(r => r.label === 'goal')).toMatchObject([{ title, seqs: [4] }])
    expect(JSON.stringify(passage.events)).not.toContain('automatic continuation round')
    const choices = await request('fork/choices')
    expect(choices.rows.find(row => row.inputId === inputId)).toMatchObject({automaticGoal:true,text:''})
    expect(JSON.stringify(choices)).not.toContain('automatic continuation round')
    const { sessionScope } = await host.request('bootstrap')
    const fork = desktopForkClient({
      home:config.desktopHome, scope:sessionScope,
      codec:{encode:s => Buffer.from(s), decode:bytes => bytes.toString('utf8')},
      rpc:(kind, params) => host.request(kind, params),
    })
    for (const boundary of ['before','through']) {
      await request('open')
      const branch = await fork({sessionId,intentId:crypto.randomUUID(),[boundary]:inputId})
      expect(branch.draft).toBeUndefined()
      expect(branch.title).not.toContain('Goal round')
      await request('open',{sessionId:branch.sessionId})
      const inherited = await request('fork/history',{sessionId:branch.sessionId})
      expect(JSON.stringify(inherited)).not.toContain('automatic continuation round')
      if (boundary === 'through') expect(inherited.rows.at(-1).messages).toEqual([
        {role:'goal',content:''},{role:'assistant',content:answer},
      ])
    }
  } finally {
    await host.close()
  }
}, 30000)

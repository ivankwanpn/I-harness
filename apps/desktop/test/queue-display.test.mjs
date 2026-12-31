import { expect, it, vi } from 'vitest'
import { locale, setLanguage } from '../src/ui-language.mjs'
import { applyNotice, composerPending, earlierPage, initialView, timelineRows } from '../src/view.mjs'
import { reasoningRows } from '../src/ModelPresentation.jsx'
import { workStages } from '../../../baseline/packages/desktop/src/renderer/session/work-stages.ts'
import { promptRecordAt } from '../src/prompt-admission.mjs'

const admit = (inputId, text, fields = {}) => ({ type: 'input/admitted', inputId, text, origin: { kind: 'human' }, ...fields })
const start = inputId => ({ type: 'turn/start', inputId })
const end = (inputId, start, answer) => ({ type: 'turn/end', inputId, start, answer })
const cancel = inputId => ({ type: 'input/cancelled', inputId })
const events = (...facts) => facts.map((fact, i) => ({ revision: i + 1, fact }))
const project = (records, pending = [], historical = false) =>
  timelineRows(records, [], historical, undefined, undefined, [], undefined, pending)

it('keeps queued prompts in the dock until start and collapses a withdrawal once without losing its text', () => {
  const records = events(
    admit('A', 'Check the invoice'), start('A'), admit('B', 'Second question'), cancel('B'),
    admit('C', 'Corrected question'), end('A', 2, 'Invoice checked'), start('C'), end('C', 7, 'Second reply'),
  )
  let view = initialView({ sessionId: 's', events: [], headRevision: 0, sequence: 0, pending: [] })
  for (const record of records) {
    view = applyNotice(view, { sessionId: 's', sequence: record.revision, type: 'committed', record })
    const rows = project(view.records, view.pending)
    const visible = rows.filter(row => row.role === 'user').map(row => row.text)
    if (record.revision === 3 || record.revision === 5) {
      expect(visible).toEqual(['Check the invoice'])
      expect(composerPending(view).queued.map(i => i.text)).toEqual([record.fact.text])
      const reopened = initialView(structuredClone({ events: view.records, pending: view.pending }))
      expect(project(reopened.records, reopened.pending)).toEqual(rows)
    }
    if (record.revision === 6) {
      expect(rows).toMatchObject([
        { id: 'message:1', text: 'Check the invoice' },
        { id: 'outcome:4', kind: 'other', label: 'input/cancelled', detail: 'Second question', seqs: [4, 3] },
        { id: 'message:6', role: 'assistant', text: 'Invoice checked' },
      ])
      expect(rows[1].turn).toBeUndefined()
    }
    if (record.revision >= 7) {
      expect(composerPending(view).queued).toEqual([])
      expect(rows[3]).toMatchObject({ id: 'message:5', role: 'user', text: 'Corrected question',
        seqs: [5], turn: { id: 'C', complete: record.revision === 8 } })
    }
  }
  expect(view.records).toEqual(records)
  expect(project(records).map(r => r.id)).toEqual(['message:1', 'outcome:4', 'message:6', 'message:5', 'message:8'])
  expect(project(records, [], true).map(r => r.id)).toEqual([
    'message:1', 'message:3', 'outcome:4', 'message:5', 'message:6', 'message:8',
  ])
})

it('orders identical prompts by actual starts after paging and retains the admission anchor and image identity', () => {
  const images = [{ name: 'balance.png' }]
  const records = events(
    admit('A', 'First'), start('A'), admit('B', 'Same', { images, references: [{ name: 'notes' }] }),
    admit('C', 'Same'), end('A', 2, 'A reply'), { ...start('C'), beforeQueued: 3 },
    end('C', 6, 'C reply'), start('B'), end('B', 8, 'B reply'),
  )
  const pending = [{ status: 'queued', inputId: 'B', admitted: 3, text: 'Same', images, referenceNames: ['notes'] }]
  expect(project(records.slice(0, 7), pending).map(r => r.id)).toEqual(['message:1', 'message:5', 'message:4', 'message:7'])
  expect(composerPending({ pending }).queued[0]).toMatchObject({ images, referenceNames: ['notes'] })
  const page = earlierPage(initialView({ events: records.slice(4) }), { events: records.slice(0, 4) })
  const rows = project(page.records)
  expect(rows.map(row => row.id)).toEqual(['message:1', 'message:5', 'message:4', 'message:7', 'message:3', 'message:9'])
  expect(rows[4]).toMatchObject({ imageInputId: 'B', imageRefs: images, text: '引用「notes」\nSame', seqs: [3] })
  expect(rows[5].stepStartSeq).toBe(8)
  expect(project(records, pending)).toEqual(rows)
  expect(project(records, pending, true).map(row => row.id)).toEqual([
    'message:1', 'message:3', 'message:4', 'message:5', 'message:7', 'message:9',
  ])
})

it('keeps unproven, stale and partial page inputs visible, and preserves withdrawn attachment names', () => {
  const prompt = admit('q', 'Original', { images: [{ name: 'scan.png' }], references: [{ name: 'receipt' }] })
  for (const pending of [[], [{ status: 'started', inputId: 'q', admitted: 1 }],
    [{ status: 'queued', inputId: 'q', admitted: 9 }], [{ status: 'queued', inputId: 'other', admitted: 1 }]]) {
    expect(project(events(prompt), pending)).toMatchObject([{ role: 'user', text: '引用「receipt」\nOriginal' }])
  }
  const pending = [{ status: 'queued', inputId: 'q', admitted: 1 }]
  expect(project(events(prompt, end('q', 2, 'Reply')), pending)[0]).toMatchObject({ role: 'user', id: 'message:1' })
  expect(project(events({ ...prompt, origin: undefined }), pending)[0]).toMatchObject({ role: 'user' })
  const withdrawn = project(events(prompt, cancel('q')))
  expect(withdrawn).toHaveLength(1)
  expect(withdrawn[0].detail).toContain('Original')
  expect(withdrawn[0].detail).toContain('scan.png')
  expect(withdrawn[0].detail).toContain('receipt')
  expect(project(events(cancel('q')))).toMatchObject([{ label: 'input/cancelled' }])
})

it('only borrows an earlier human admission for its own matching event, never for historical pages', () => {
  const promptAdmission = { revision: 3, historyAnchor: '3.anchor', fact: admit('B', 'Same') }
  const started = { revision: 8, fact: start('B'), promptAdmission }
  expect(project([started])).toMatchObject([{ id: 'message:3', text: 'Same' }])
  expect(project([started], [], true)).toEqual([])
  for (const invalid of [
    { ...started, fact: start('other') },
    { ...started, promptAdmission: { ...promptAdmission, fact: admit('B', 'Same', { origin: { kind: 'host' } }) } },
    { ...started, promptAdmission: { ...promptAdmission, revision: 9 } },
  ]) {
    expect(promptRecordAt([invalid], invalid.promptAdmission.revision)).toBeUndefined()
    expect(project([invalid])).toEqual([])
  }
  const answer = { revision: 9, fact: end('B', 8, 'Reply') }
  expect(promptRecordAt([started, answer], 9)).toBe(answer)
})

it('keeps cancelled text as data in every locale and retains both original events in a search passage', () => {
  const records = events(admit('q', 'raw 文字', { images: [{ name: 'scan.png' }] }), cancel('q'))
  const initial = locale()
  vi.stubGlobal('localStorage', { setItem() {} })
  try {
    for (const [language, title, image] of [
      ['zh-Hant', '已取消排隊，未送至模型', '圖片「scan.png」'],
      ['zh-Hans', '已取消排队，未发送给模型', '图片“scan.png”'],
      ['en', 'Removed from queue. Not sent to the model.', 'Image “scan.png”'],
    ]) {
      setLanguage(language)
      expect(project(records)).toMatchObject([{ title, detail: 'raw 文字\n' + image }])
      expect(project(records, [], true)).toMatchObject([
        { role: 'user', text: 'raw 文字', seqs: [1], imageInputId: 'q' },
        { id: 'outcome:2', label: 'input/cancelled' },
      ])
    }
  } finally {
    setLanguage(initial)
    vi.unstubAllGlobals()
  }
})

it('keeps an adjacent opening, progress, human steering and goal trigger in their own turn', () => {
  const records = events(admit('A', 'First'), start('A'),
    { type: 'tool/request', inputId: 'A', start: 2, text: 'Checking', calls: [{ id: 'r', name: 'read_file' }] },
    { type: 'tool/result', inputId: 'A', start: 2, request: 3, callId: 'r', outputPreview: 'Done' },
    { type: 'steer/admitted', inputId: 'A', start: 2, origin: { kind: 'human' }, steerId: 's', text: 'Correction' },
    { type: 'steer/applied', inputId: 'A', start: 2, steerIds: ['s'] }, end('A', 2, 'Finished'),
    admit('goal', 'Internal prompt', { origin: { kind: 'goal' } }),
  )
  const rows = project(records, [{ inputId: 'goal', admitted: 8, status: 'queued' }])
  expect(rows.map(r => r.id)).toEqual([
    'message:1', 'message:3', 'tool:3:r', 'steer:5', 'message:5', 'message:7', 'goal-input:8',
  ])
  expect(workStages(reasoningRows(rows, new Map()), new Map()).map(r => r.id))
    .toEqual(['message:1', 'work:A', 'steer:5', 'message:5', 'message:7', 'goal-input:8'])
})

it('keeps image-only steering separate from the original input in the pending dock and timeline', () => {
  const images = [{ name: 'screen.png', sha256: 'a'.repeat(64), mediaType: 'image/png', width: 1, height: 2, bytes: 16 }]
  const records = events(admit('A', 'First'), start('A'),
    { type: 'steer/admitted', inputId: 'A', start: 2, origin: { kind: 'human' }, steerId: 's', text: '', images })
  let view = initialView({ sessionId: 's', events: [], headRevision: 0, sequence: 0, pending: [] })
  for (const record of records) view = applyNotice(view, { sessionId: 's', sequence: record.revision, type: 'committed', record })
  expect(composerPending(view).steering[0]).toMatchObject({ images, steerId: 's', status: 'pending' })
  const row = project(records).find(r => r.imageSteerId === 's')
  expect(row).toMatchObject({ imageRefs: images, kind: 'message' })
  expect(row).not.toHaveProperty('imageInputId')
})

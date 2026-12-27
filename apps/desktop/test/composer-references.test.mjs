import { expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { referenceLimits } from '@ih-neo/core'
import { conversationDrafts, storedAttempt } from '../src/composer-recovery.mjs'
import { editDraft, resolveDelivery, admissionMatches } from '../src/composer-delivery.mjs'
import {
  mergeReferences,
  conversationTarget,
  droppedFiles,
  externalDrag,
  externalFile,
  externalFolder,
  workspaceReference,
  pickedReference,
} from '../src/composer-references.mjs'
import { referenceTools } from '../src/reference-tools.mjs'
import { beginReferenceGesture } from '../src/reference-gesture.mjs'

const source = {
  folder: { id: 'foreign', name: '設計系統' },
  s: { id: 'main', birth: 'c'.repeat(64) },
  name: '同名對話',
}
const chat = conversationTarget(source)
const file = { kind: 'file', name: 'src/a.ts' }
const attached = { kind: 'file', name: 'notes.md', id: 'att1', content: '🧪 abc' }

it('coalesces only the same source and retains references through editing and queueing', () => {
  const refs = mergeReferences(
    [chat, file, attached],
    [
      conversationTarget(source),
      conversationTarget({ ...source, folder: { id: 'b', name: '另一個專案' } }),
      { ...file },
      { ...attached, id: 'att2' },
    ],
  )
  expect(refs).toHaveLength(4)
  expect(refs.at(-1).target.folderId).toBe('b')
  const draft = editDraft({ text: '', references: refs }, 'draft')
  expect(draft.references).toBe(refs)
  expect(resolveDelivery(draft, true, 'steer')).toMatchObject({ kind: 'queue', control: false })
  const payload = {
    text: 'draft',
    inputId: 'next',
    mode: 'workspace',
    approval: 'ask-changes',
    references: refs,
  }
  const attempt = { kind: 'submit', id: 'next', payload }
  expect(admissionMatches(attempt, { ...payload })).toBe(true)
  expect(admissionMatches(attempt, { ...payload, references: [chat] })).toBe(false)
  expect(storedAttempt(attempt)).toBeNull()
  expect(() =>
    mergeReferences(
      [],
      Array.from({ length: 9 }, (_, i) => ({ ...file, name: i + '.ts' })),
    ),
  ).toThrow()
})

it('keeps drafts isolated by window, workspace, session and exact log generation', () => {
  const store = conversationDrafts()
  const state = { draft: { text: 'hello', references: [attached] }, attachments: [{ id: 'image' }] }
  store.put('a', 'main', 'first', state)
  expect(store.get('a', 'main', 'first')).toBe(state)
  expect(store.get('b', 'main', 'first')).toBeUndefined()
  expect(store.get('a', 'other', 'first')).toBeUndefined()
  expect(store.get('a', 'main', 'replacement')).toBeUndefined()
  expect(conversationDrafts().get('a', 'main', 'first')).toBeUndefined()
  store.put('a', 'main', 'first', { draft: { text: '' }, attachments: [] })
  expect(store.get('a', 'main', 'first')).toBeUndefined()
  store.put('a', 'main', null, state)
  expect(store.get('a', 'main', null)).toBeUndefined()
})

it('keeps launch drafts only while both opens refer to the same workspace and uncreated session', () => {
  const drafts = conversationDrafts()
  const draft = { draft: { text: 'launch', references: [attached] }, attachments: [{ id: 'image' }] }
  expect(drafts.get('a', 'main', undefined)).toBeUndefined()
  drafts.put('a', 'main', undefined, draft)
  drafts.put('a', 'other', 'existing', { draft: { text: 'elsewhere' } })
  expect(drafts.get('a', 'main', undefined)).toBe(draft)
  expect(drafts.get('b', 'main', undefined)).toBeUndefined()
  expect(drafts.get('a', 'main', 'another-writer')).toBeUndefined()
  expect(drafts.get('a', 'main', null)).toBeUndefined()
  drafts.put('a', 'main', 'another-writer', { draft: { text: '' } })
  expect(drafts.get('a', 'main', undefined)).toBeUndefined()
})

it('reads only selected external text, bounds multibyte excerpts and takes immediate names from folders', async () => {
  const big = new File(['a' + '粵'.repeat(referenceLimits.bytes)], 'large.ts')
  const ref = await externalFile(big)
  expect(ref.truncated).toBe(true)
  expect(ref.content).not.toContain('�')
  expect(Buffer.byteLength(ref.content)).toBeLessThanOrEqual(referenceLimits.bytes)
  await expect(externalFile(new File([new Uint8Array([0, 3, 9])], 'binary'))).rejects.toThrow()
  await expect(externalFile(new File([new Uint8Array([255, 254, 255])], 'bad.txt'))).rejects.toThrow()
  const descend = vi.fn()
  const children = Array.from({ length: 180 }, (_, i) => ({
    name: 'dir-' + i,
    isDirectory: true,
    createReader: descend,
  }))
  const readEntries = vi.fn((consume) => consume(children.splice(0, 45)))
  const dir = { isDirectory: true, name: 'src', createReader: () => ({ readEntries }) }
  const transfer = {
    types: ['Files'],
    items: [
      { kind: 'file', webkitGetAsEntry: () => dir },
      { kind: 'file', getAsFile: () => big },
    ],
  }
  expect(externalDrag(transfer)).toBe(true)
  expect(externalDrag({ types: ['text/plain'] })).toBe(false)
  expect(droppedFiles(transfer)).toEqual({ files: [big], entries: [{ entry: dir }] })
  const project = { request: async () => 'src/large.ts' }
  await expect(pickedReference(project, big)).resolves.toEqual({ kind: 'file', name: 'src/large.ts' })
  const unknown = { request: async () => null }
  await expect(pickedReference(unknown, big)).resolves.toMatchObject({
    kind: 'file',
    name: 'large.ts',
    truncated: true,
  })
  const folder = await externalFolder(dir)
  expect(folder.truncated).toBe(true)
  expect(folder.content.split('\n')).toHaveLength(128)
  expect(descend).not.toHaveBeenCalled()
})

it('never splices a changed workspace file into the preview', async () => {
  const rows = [
    { path: 'src/a.ts', source: 'workspace', version: 1, content: 'one', nextOffset: 3 },
    { path: 'src/a.ts', source: 'workspace', version: 2, content: 'two', offset: 3 },
  ]
  const request = vi.fn(async () => rows.shift())
  await expect(workspaceReference({ request }, 'main', { kind: 'file', path: 'src/a.ts' })).rejects.toThrow()
  expect(request.mock.calls[1][1]).toMatchObject({ offset: 3, version: 1 })
})

it('never resolves a path or a different input from model-supplied arguments', async () => {
  const load = vi.fn(async () => ({ messages: [] }))
  const ctx = { inputId: 'one', signal: new AbortController().signal }
  const [read, attachment] = referenceTools([chat, attached, file], 'one', load)
  expect(referenceTools([file], 'other', load)).toHaveLength(0)
  for (const args of [
    { sessionId: 'main' },
    { sessionId: chat.id, folderId: 'new' },
    { sessionId: chat.id, path: '../' },
    { sessionId: chat.id, cursor: '-1' },
  ]) {
    expect((await read.execute(args, ctx)).errorCode).toBeDefined()
  }
  expect(
    (await read.execute({ sessionId: chat.id }, { ...ctx, inputId: 'unrelated' })).errorCode,
  ).toBeDefined()
  expect(load).not.toHaveBeenCalled()
  await read.execute({ sessionId: chat.id }, ctx)
  expect(load.mock.calls[0][0]).toEqual(chat.target)
  expect(
    JSON.parse((await attachment.execute({ attachmentId: 'att1', limit: 2 }, ctx)).content),
  ).toMatchObject({ text: '🧪', nextOffset: 2 })
  expect((await attachment.execute({ attachmentId: 'att1', offset: 1 }, ctx)).errorCode).toBeDefined()
  expect((await attachment.execute({ attachmentId: 'att1', path: '../' }, ctx)).errorCode).toBeDefined()
})

it('handles a fast release through a narrow drawer, and rejects a cancelled gesture or a modal overlap', () => {
  const { window: w } = new JSDOM('<button>source</button><section></section><div></div>')
  const doc = w.document,
    button = doc.querySelector('button'),
    zone = doc.querySelector('section'),
    front = doc.querySelector('div')
  zone.getBoundingClientRect = () => ({ top: 80, bottom: 140, left: 20, right: 500 })
  doc.elementFromPoint = () => front
  const down = { currentTarget: button, button: 0, pointerId: 2, clientX: 10, clientY: 20 }
  const up = () =>
    w.dispatchEvent(
      Object.assign(new w.MouseEvent('pointerup', { clientX: 70, clientY: 100 }), { pointerId: 2 }),
    )
  const drop = vi.fn()
  const arm = () => beginReferenceGesture(down, zone, 'Chat', vi.fn(), drop)
  try {
    arm()
    up()
    expect(drop).not.toHaveBeenCalled()
    front.className = 'neo-nav-backdrop'
    arm()
    w.dispatchEvent(new w.Event('pointercancel'))
    up()
    expect(drop).not.toHaveBeenCalled()
    arm()
    up()
    expect(drop).toHaveBeenCalledOnce()
  } finally {
    w.close()
  }
})

import { expect, it } from 'vitest'
import { conversationDrafts } from '../src/composer-recovery.mjs'
import { sidebarKey, sidebarTabs } from '../src/sidebar-tabs.mjs'
import { sideTab } from '../src/side-chat.mjs'
import { sideSessionId } from '../src/side-session.mjs'

const birth = 'a'.repeat(64)
const child = sideSessionId(birth, '2ce6f466-21f7-4d6e-9982-71f53bd4c107')
const key = sideTab(birth, child)
const info = { workspace: '/repo', directoryId: 'physical-one', sessionScope: 'scope-a' }
const draft = { text: 'unsent thought', references: [{ kind: 'file', name: 'private-name', content: 'private contents' }] }
const attachments = [{ file: { bytes: 'private-image' } }]

function windowState() {
  const saved = new Map()
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) }
  const drafts = conversationDrafts()
  const open = (id, workspace = info, source = drafts) =>
    sidebarTabs(storage, sidebarKey(workspace, id), source, workspace.sessionScope)
  return { saved, storage, drafts, open }
}

it('keeps an unsent side chat and the original main draft in the window across A → B → A', () => {
  const { drafts, open, saved } = windowState()
  const main = { draft: { text: 'main draft' }, attachments: [], attempt: null }
  drafts.put(info.sessionScope, 'a', birth, main)
  const a = open('a')
  a.show(key)
  const state = { draft, attachments, attempt: null }
  a.saveSideDraft(key, state)
  a.saveSideChoice(key, { model: 'private-model' })
  expect(open('b').sideDraft(key)).toBeUndefined()
  expect(open('a', { ...info, directoryId: 'other' }).sideDraft(key)).toBeUndefined()
  expect(open('a', { ...info, sessionScope: 'different-state' }).sideDraft(key)).toBeUndefined()
  expect(open('a', info, conversationDrafts()).sideDraft(key)).toBeUndefined()
  const returned = open('a')
  expect(returned.snapshot().current).toBe(key)
  expect(returned.sideDraft(key)).toBe(state)
  expect(returned.sideChoice(key)).toEqual({ model: 'private-model' })
  expect(returned.sideDraft(sideTab('b'.repeat(64), 'other'))).toBeUndefined()
  expect(sideTab('b'.repeat(64), child)).toBeUndefined()
  expect(drafts.get(info.sessionScope, 'a', birth)).toBe(main)
  expect(JSON.stringify([...saved])).not.toMatch(/unsent thought|main draft|private-/)
})

it('keeps an accepted-but-unconfirmed attempt with its ID and drops it on an explicit clear', () => {
  const { open, saved } = windowState()
  const a = open('a')
  a.show(key)
  const attempt = { kind: 'submit', id: 'pending-secret', payload: { inputId: 'pending-secret', text: draft.text } }
  a.saveSideDraft(key, { draft, attachments, attempt })
  const returned = open('a')
  expect(returned.sideDraft(key).attempt).toBe(attempt)
  returned.saveSideDraft(key, null)
  expect(open('a').sideDraft(key)).toBeUndefined()
  expect(JSON.stringify([...saved])).not.toContain('pending-secret')
})

it.each(['switch', 'hide', 'tab', 'close', 'failed open'])('never replays an unconsumed /btw delivery after %s', action => {
  const { open, saved } = windowState()
  let a = open('a')
  a.show(key, { draft, attachments, attempt: null, deliver: true })
  const first = a.sideDraft(key)
  expect(first.deliver).toBe(true)
  if (action === 'switch') {
    open('b')
    a = open('a')
  } else if (action === 'hide') {
    a.hide()
    a.reveal()
  } else if (action === 'tab') {
    a.show('files')
    a.show(key)
  } else if (action === 'close') {
    a.close(key)
    a.reopen(key)
  } else first.deliver = false
  expect(a.sideDraft(key).draft).toBe(draft)
  expect(a.sideDraft(key).attachments).toBe(attachments)
  expect(a.sideDraft(key).deliver).not.toBe(true)
  expect(JSON.stringify([...saved])).not.toMatch(/deliver|unsent thought|private-/)
})

it('allows one explicit /btw send on first mount and keeps ordinary prefills manual', () => {
  const { open } = windowState()
  const a = open('a')
  const published = []
  a.subscribe(() => published.push(a.sideDraft(a.snapshot().current)))
  a.show(key, { draft, attachments, attempt: null, deliver: true })
  const initial = a.sideDraft(key)
  expect(published).toEqual([initial])
  a.saveSideDraft(key, { draft, attachments, attempt: null })
  expect(initial.draft).toBe(a.sideDraft(key).draft)
  expect(initial.deliver).toBe(true)
  initial.deliver = false
  expect(a.sideDraft(key).deliver).not.toBe(true)
  expect(open('a').sideDraft(key).deliver).not.toBe(true)
  a.saveSideDraft(key, { draft, attachments, attempt: null, deliver: true })
  expect(a.sideDraft(key).deliver).not.toBe(true)
  const other = sideTab(birth, sideSessionId(birth, '8896900e-2163-49bc-bfaa-ba4fa9cad065'))
  a.show(other, { draft, attachments, attempt: null })
  expect(a.sideDraft(other).draft).toBe(draft)
  expect(a.sideDraft(other).deliver).toBeUndefined()
  a.close(key)
  a.show(key, { draft: { text: 'unexpected replacement' }, deliver: true })
  expect(a.sideDraft(key).draft).toBe(draft)
  expect(a.sideDraft(key).deliver).toBeUndefined()
})

it('retains recently closed side drafts only while they can still be reopened', () => {
  const { open } = windowState()
  const a = open('a')
  a.show(key)
  a.saveSideDraft(key, { draft, attachments, attempt: null })
  a.close(key)
  const returned = open('a')
  returned.reopen(key)
  expect(returned.sideDraft(key).draft).toBe(draft)
  returned.close(key)
  for (let i = 0; i < 30; i++) {
    returned.show('file:item-' + i)
    returned.close('file:item-' + i)
  }
  expect(open('a').sideDraft(key)).toBeUndefined()
})

it('preserves an unsent tab even when navigation storage fails and clears delivery if the draft changes', () => {
  const { open, storage } = windowState()
  storage.getItem = storage.setItem = () => { throw new Error('storage unavailable') }
  const a = open('a')
  a.show(key, { draft, attachments, attempt: null, deliver: true })
  const first = a.sideDraft(key)
  const updated = { draft: { text: 'edited' }, attachments, attempt: null }
  a.saveSideDraft(key, updated)
  expect(first.deliver).toBe(false)
  const back = open('a')
  expect(back.snapshot()).toMatchObject({ current: key, visible: true })
  expect(back.sideDraft(key)).toBe(updated)
  expect(back.sideDraft(key).deliver).toBeUndefined()
})

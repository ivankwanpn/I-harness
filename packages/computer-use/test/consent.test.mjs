import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ConsentStore, createConsentPort } from '../src/index.ts'

const notepad = { id: 'app-notepad', name: 'Notepad', attributes: { aumid: ['NOTEPAD'] } }
const scope = { conversationId: 'c1' }

test('asks when no decision exists and returns saved decisions with their source', () => {
  const store = new ConsentStore()
  assert.deepEqual(store.authorize(notepad, scope), { decision: 'ask' })
  store.decide(notepad, scope, 'allow', true)
  assert.deepEqual(store.authorize(notepad, scope), { decision: 'allow', source: 'saved' })
  assert.deepEqual(store.authorize({ id: 'other', name: 'Other' }, { conversationId: 'c2' }), { decision: 'ask' })
})

test('a saved denial wins when saved allow and deny both match, and deny is remembered', () => {
  const store = new ConsentStore({
    saved: [
      { id: 'one', name: 'One', decision: 'allow', attributes: { aumid: ['SHARED'] } },
      { id: 'two', name: 'Two', decision: 'deny', attributes: { aumid: ['SHARED'] } },
    ],
  })
  assert.deepEqual(
    store.authorize({ id: 'three', name: 'Three', attributes: { aumid: ['SHARED'] } }, scope),
    { decision: 'deny', source: 'saved' },
  )
})

test('allow without remember lasts for that conversation and is shared with its delegated subagents', () => {
  const store = new ConsentStore()
  store.decide(notepad, scope, 'allow', false)
  assert.deepEqual(store.authorize(notepad, scope), { decision: 'allow', source: 'session' })
  assert.deepEqual(store.authorize(notepad, { conversationId: 'other' }), { decision: 'ask' })
  assert.deepEqual(
    store.authorize(notepad, { conversationId: 'child', rootConversationId: 'c1', delegated: true }),
    { decision: 'allow', source: 'session' },
  )
  assert.equal(store.saved().length, 0)
})

test('deny without remember refuses only that request and stores nothing', () => {
  const store = new ConsentStore()
  store.decide(notepad, scope, 'deny', false)
  assert.deepEqual(store.authorize(notepad, scope), { decision: 'ask' })
  assert.equal(store.saved().length, 0)
  assert.deepEqual(store.snapshot().sessions, [])
})

test('a delegated subagent without consent is unavailable and saved denials still apply', () => {
  const empty = new ConsentStore()
  const child = { conversationId: 'child', rootConversationId: 'root', delegated: true }
  assert.deepEqual(empty.authorize(notepad, child), { decision: 'unavailable' })
  const denied = new ConsentStore({
    saved: [{ id: 'app-notepad', name: 'Notepad', decision: 'deny' }],
  })
  assert.deepEqual(denied.authorize(notepad, child), { decision: 'deny', source: 'saved' })
  const granted = new ConsentStore({
    saved: [{ id: 'app-notepad', name: 'Notepad', decision: 'allow' }],
  })
  assert.deepEqual(granted.authorize(notepad, child), { decision: 'allow', source: 'saved' })
})

test('attribute matching is case-sensitive for AUMIDs and case-insensitive for executable paths', () => {
  const store = new ConsentStore()
  store.decide(
    { id: 'app-a', name: 'Editor', attributes: { aumid: ['Editor-1'], executable: ['C:\\Apps\\Editor.exe'] } },
    scope,
    'allow',
    true,
  )
  assert.deepEqual(
    store.authorize({ id: 'copy', name: 'Editor', attributes: { aumid: ['editor-1'] } }, scope),
    { decision: 'ask' },
    'AUMIDs compare case-sensitively',
  )
  assert.deepEqual(
    store.authorize({ id: 'copy', name: 'Editor', attributes: { executable: ['c:\\apps\\EDITOR.exe'] } }, scope),
    { decision: 'allow', source: 'saved' },
    'executable paths compare case-insensitively',
  )
  assert.deepEqual(
    store.authorize({ id: 'copy2', name: 'Editor', attributes: { aumid: ['Editor-1'] } }, scope),
    { decision: 'allow', source: 'saved' },
  )
})

test('empty attribute values never match and are not stored', () => {
  const store = new ConsentStore()
  store.decide(
    { id: 'app-a', name: 'Editor', attributes: { aumid: ['', ''], executable: [] } },
    scope,
    'allow',
    true,
  )
  assert.deepEqual(store.saved()[0].attributes, {})
  assert.deepEqual(
    store.authorize({ id: 'app-b', name: 'Editor', attributes: { aumid: [''], executable: [''] } }, scope),
    { decision: 'ask' },
  )
})

test('matching learns the selection attributes so later copies match through them', () => {
  let changes = 0
  const store = new ConsentStore({
    saved: [{ id: 'app-a', name: 'Editor', decision: 'allow', attributes: { aumid: ['AUMID-1'] } }],
    onChange: () => {
      changes += 1
    },
  })
  assert.deepEqual(
    store.authorize({ id: 'app-b', name: 'Editor', attributes: { aumid: ['AUMID-1'], executable: ['C:\\Apps\\Editor.exe'] } }, scope),
    { decision: 'allow', source: 'saved' },
  )
  assert.deepEqual(store.saved()[0].attributes, {
    aumid: ['AUMID-1'],
    executable: ['C:\\Apps\\Editor.exe'],
  })
  assert.equal(changes, 1)
  assert.deepEqual(
    store.authorize({ id: 'app-c', name: 'Editor copy', attributes: { executable: ['c:\\apps\\EDITOR.exe'] } }, scope),
    { decision: 'allow', source: 'saved' },
  )
})

test('askAgain removes the connected group and leaves session grants untouched', () => {
  const store = new ConsentStore({
    saved: [
      { id: 'one', name: 'One', decision: 'allow', attributes: { executable: ['C:\\One.exe'] } },
      { id: 'two', name: 'Two', decision: 'allow', attributes: { executable: ['c:\\one.exe'] } },
      { id: 'three', name: 'Three', decision: 'deny' },
    ],
  })
  store.decide({ id: 'one', name: 'One', attributes: { executable: ['C:\\One.exe'] } }, scope, 'allow', false)
  assert.equal(store.askAgain('one'), true)
  assert.deepEqual(store.saved().map((record) => record.id), ['three'])
  assert.equal(store.askAgain('unknown'), false)
  assert.deepEqual(
    store.authorize({ id: 'one', name: 'One', attributes: { executable: ['C:\\One.exe'] } }, { conversationId: 'c2' }),
    { decision: 'ask' },
    'saved grant is gone for another conversation',
  )
  assert.deepEqual(
    store.authorize({ id: 'one', name: 'One', attributes: { executable: ['C:\\One.exe'] } }, scope),
    { decision: 'allow', source: 'session' },
    'session grant survives askAgain',
  )
})

test('forgetting a conversation drops its session decisions', () => {
  const store = new ConsentStore()
  store.decide(notepad, scope, 'allow', false)
  assert.equal(store.closeConversation('c1'), true)
  assert.deepEqual(store.authorize(notepad, scope), { decision: 'ask' })
  assert.equal(store.closeConversation('c1'), false)
})

test('a session grant matches another selection with a shared attribute', () => {
  const store = new ConsentStore()
  store.decide(
    { id: 'app-a', name: 'Editor', attributes: { aumid: ['Editor-1'] } },
    scope,
    'allow',
    false,
  )
  assert.deepEqual(
    store.authorize({ id: 'app-a-copy', name: 'Editor', attributes: { aumid: ['Editor-1'] } }, scope),
    { decision: 'allow', source: 'session' },
  )
})

test('createConsentPort routes the answer to the store and ignores dismissals', async () => {
  const store = new ConsentStore()
  const answers = [{ decision: 'dismissed' }, { decision: 'allow', remember: false }, { decision: 'deny', remember: true }]
  const prompts = []
  const port = createConsentPort(store, async (selector, asking) => {
    prompts.push([selector.id, asking.conversationId])
    return answers.shift()
  })
  assert.deepEqual(port.authorize(notepad, scope), { decision: 'ask' })
  const dismissed = await port.ask(notepad, scope)
  port.record(notepad, scope, dismissed)
  assert.equal(store.saved().length, 0)
  assert.equal(store.snapshot().sessions.length, 0)
  const allowed = await port.ask(notepad, scope)
  port.record(notepad, scope, allowed)
  assert.deepEqual(port.authorize(notepad, scope), { decision: 'allow', source: 'session' })
  assert.deepEqual(store.saved().length, 0)
  const denied = await port.ask({ id: 'other', name: 'Other' }, scope)
  port.record({ id: 'other', name: 'Other' }, scope, denied)
  assert.deepEqual(port.authorize({ id: 'other', name: 'Other' }, scope), { decision: 'deny', source: 'saved' })
  assert.deepEqual(prompts, [
    ['app-notepad', 'c1'],
    ['app-notepad', 'c1'],
    ['other', 'c1'],
  ])
})

test('rejects malformed selectors, scopes and decisions', () => {
  const store = new ConsentStore()
  assert.throws(() => store.authorize({}, scope), TypeError)
  assert.throws(() => store.authorize(notepad, {}), TypeError)
  assert.throws(() => store.authorize(notepad, { conversationId: 'c', rootConversationId: '' }), TypeError)
  assert.throws(() => store.decide(notepad, scope, 'maybe', true), TypeError)
  assert.throws(() => store.decide(notepad, scope, 'allow', 'yes'), TypeError)
  assert.throws(() => new ConsentStore({ saved: [{ id: '', name: 'x', decision: 'allow' }] }), TypeError)
})

test('saved and snapshot views are defensive copies of stored decisions and attributes', () => {
  const store = new ConsentStore()
  store.decide(
    { id: 'app-a', name: 'Editor', attributes: { aumid: ['Editor-1'], executable: ['C:\\Apps\\Editor.exe'] } },
    scope,
    'allow',
    true,
  )
  store.decide(
    { id: 'app-a', name: 'Editor', attributes: { aumid: ['Editor-1'], executable: ['C:\\Apps\\Editor.exe'] } },
    scope,
    'allow',
    false,
  )
  const saved = store.saved()
  saved[0].attributes.aumid.push('TAMPERED')
  saved[0].attributes.executable[0] = 'C:\\Evil.exe'
  saved[0].decision = 'deny'
  saved.length = 0
  const snapshot = store.snapshot()
  snapshot.saved[0].attributes.aumid.push('TAMPERED')
  snapshot.saved[0].decision = 'deny'
  snapshot.sessions[0].attributes.aumid.push('TAMPERED')
  snapshot.sessions[0].decision = 'deny'
  snapshot.sessions.length = 0
  const current = store.snapshot()
  assert.deepEqual(current.saved, [
    {
      id: 'app-a',
      name: 'Editor',
      decision: 'allow',
      attributes: { aumid: ['Editor-1'], executable: ['C:\\Apps\\Editor.exe'] },
    },
  ])
  assert.deepEqual(current.sessions, [
    {
      conversationId: 'c1',
      id: 'app-a',
      name: 'Editor',
      decision: 'allow',
      attributes: { aumid: ['Editor-1'], executable: ['C:\\Apps\\Editor.exe'] },
    },
  ])
  assert.deepEqual(store.authorize(notepad, scope), { decision: 'ask' })
  assert.deepEqual(
    store.authorize({ id: 'app-b', name: 'Editor', attributes: { aumid: ['Editor-1'] } }, scope),
    { decision: 'allow', source: 'saved' },
  )
  assert.deepEqual(
    store.authorize(
      { id: 'app-a', name: 'Editor', attributes: { aumid: ['Editor-1'], executable: ['C:\\Apps\\Editor.exe'] } },
      scope,
    ),
    { decision: 'allow', source: 'saved' },
  )
})

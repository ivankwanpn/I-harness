import { expect, it, vi } from 'vitest'
import {
  composerRecoveryKey,
  conversationDrafts,
  takeComposerRecovery,
  writeComposerRecovery,
  clearComposerRecovery,
  clearComposerRecoveries,
} from '../src/composer-recovery.mjs'
import { preferenceKey } from '../src/workspace-preferences.mjs'

function memoryStorage(initial = []) {
  const rows = new Map(initial)
  return {
    get length() {
      return rows.size
    },
    key: (i) => [...rows.keys()][i] ?? null,
    getItem: vi.fn((key) => (rows.has(key) ? rows.get(key) : null)),
    setItem: vi.fn((key, value) => {
      rows.set(key, String(value))
    }),
    removeItem: vi.fn((key) => {
      rows.delete(key)
    }),
    dump: () => Object.fromEntries(rows),
  }
}

const scope = 'workspace-scope-a'
const session = 'session-a'
const otherScope = 'workspace-scope-b'
const key = composerRecoveryKey(scope, session)
const selection = { profile: 'north', model: 'cedar', reasoningEffort: 'high' }

function submitAttempt(extra = {}) {
  return {
    kind: 'submit',
    id: 'input-1',
    payload: {
      text: 'original message',
      inputId: 'input-1',
      selection,
      mode: 'workspace',
      approval: 'ask-changes',
      attemptBirth: 'a'.repeat(64),
      ...extra,
    },
  }
}

it('restores a plain text draft and explicit delivery choice only for its own owner', () => {
  const storage = memoryStorage()
  expect(writeComposerRecovery(storage, scope, session, { draft: { text: '  two\nlines  ', delivery: 'steer' } })).toBe(true)
  const saved = JSON.parse(storage.getItem(key))
  expect(saved).toEqual({
    version: 1,
    owner: { scope, sessionId: session },
    draft: { text: '  two\nlines  ', delivery: 'steer' },
  })
  expect(takeComposerRecovery(storage, scope, session)).toEqual({
    draft: { text: '  two\nlines  ', delivery: 'steer' },
    attempt: null,
  })
  // Same session name under another workspace and another session never see it.
  expect(takeComposerRecovery(storage, otherScope, session)).toEqual({ draft: { text: '' }, attempt: null })
  writeComposerRecovery(storage, scope, session, { draft: { text: 'keep' } })
  expect(takeComposerRecovery(storage, scope, 'session-b')).toEqual({ draft: { text: '' }, attempt: null })
})

it.each([
  ['steer', { steerId: 'steer-1', ifStartedAt: 4 }],
  ['aside', { asideId: 'aside-1', ifStartedAt: 4 }],
])('round-trips a %s pending attempt with its original identity and start', (kind, identity) => {
  const storage = memoryStorage()
  const id = Object.values(identity).find((value) => typeof value === 'string')
  const attempt = {
    kind,
    id,
    payload: { text: '  follow up  ', ...identity, attemptBirth: 'b'.repeat(64) },
  }
  writeComposerRecovery(storage, scope, session, { draft: { text: attempt.payload.text, delivery: kind }, attempt })
  expect(takeComposerRecovery(storage, scope, session)).toEqual({
    draft: { text: '  follow up  ', delivery: kind },
    attempt,
  })
})

it('round-trips a text submit attempt so retry keeps its idempotency fields', () => {
  const storage = memoryStorage()
  const attempt = submitAttempt({ ifStartedAt: undefined, extra: 'ignored' })
  delete attempt.payload.ifStartedAt
  writeComposerRecovery(storage, scope, session, { draft: { text: 'draft changed later' }, attempt })
  expect(takeComposerRecovery(storage, scope, session)).toEqual({
    draft: { text: 'original message' },
    attempt: {
      kind: 'submit',
      id: 'input-1',
      payload: {
        text: 'original message',
        inputId: 'input-1',
        selection,
        mode: 'workspace',
        approval: 'ask-changes',
        attemptBirth: 'a'.repeat(64),
      },
    },
  })
})

it('keeps just an omission bit for local-only attachments, including an otherwise empty draft', () => {
  const storage = memoryStorage()
  for (const text of ['', 'check the source']) {
    const draft = { text, references: [{ name: 'private.txt', content: 'sensitive' }] }
    expect(writeComposerRecovery(storage, scope, session, { draft, omitted: true })).toBe(true)
    expect(storage.getItem(key)).not.toMatch(/private|sensitive|references|content/)
    expect(takeComposerRecovery(storage, scope, session)).toEqual({ draft: { text }, attempt: null, omitted: true })
    writeComposerRecovery(storage, scope, session, { draft: { text } })
    expect(takeComposerRecovery(storage, scope, session).omitted).toBeUndefined()
  }
})

it.each(['', 'a draft'])('keeps an omission until dismissal across reloads and a switch for %j', text => {
  const storage = memoryStorage()
  const drafts = conversationDrafts()
  const first = { draft: { text }, attempt: null, omitted: true }
  const birth = 'a'.repeat(64)
  writeComposerRecovery(storage, scope, session, first)
  const loaded = takeComposerRecovery(storage, scope, session)
  drafts.put(scope, session, birth, loaded)
  clearComposerRecoveries(storage)
  expect(drafts.get(otherScope, session, birth)).toBeUndefined()
  expect(drafts.get(scope, session, 'b'.repeat(64))).toBeUndefined()
  const restored = drafts.get(scope, session, birth)
  expect(restored).toEqual(first)
  writeComposerRecovery(storage, scope, session, restored)
  expect(takeComposerRecovery(storage, scope, session)).toEqual(first)
  const dismissed = { draft: restored.draft, attempt: null }
  drafts.put(scope, session, birth, dismissed)
  writeComposerRecovery(storage, scope, session, dismissed)
  expect(takeComposerRecovery(storage, scope, session)).toEqual(dismissed)
  expect(drafts.get(scope, session, birth)).toEqual(text ? dismissed : undefined)
})

it('never writes attachments, file bytes or unrelated payload fields', () => {
  const storage = memoryStorage()
  const secret = 'sk-not-a-real-provider-key-12345678'
  const imageAttempt = submitAttempt({
    images: [{ name: 'private.png', sha256: 'c'.repeat(64), mediaType: 'image/png', bytes: 9 }],
    imageData: [{ data: 'base64-image-bytes', name: 'private.png' }],
  })
  expect(writeComposerRecovery(storage, scope, session, { draft: { text: 'image note' }, attempt: imageAttempt })).toBe(true)
  expect(storage.getItem(key)).not.toMatch(/private\.png|image\/png|base64-image|cccccccc|"images"|imageData/)
  expect(takeComposerRecovery(storage, scope, session)).toEqual({
    draft: { text: 'image note' },
    attempt: null,
  })

  const videoAttempt = submitAttempt({ videoId: 'video-1', videoFile: '/private/clip.webm' })
  writeComposerRecovery(storage, scope, session, { draft: { text: 'video note' }, attempt: videoAttempt })
  expect(storage.getItem(key)).not.toMatch(/video-1|clip\.webm|videoFile/)
  expect(takeComposerRecovery(storage, scope, session).attempt).toBeNull()

  const cleanAttempt = submitAttempt({ apiKey: secret, headers: { Authorization: 'Bearer ' + secret }, file: '/tmp/a' })
  writeComposerRecovery(storage, scope, session, {
    draft: { text: 'clean', selection: { profile: 'leak' }, attachments: [{ blob: secret }], apiKey: secret },
    attempt: cleanAttempt,
  })
  const raw = storage.getItem(key)
  expect(raw).not.toContain(secret)
  expect(raw).not.toMatch(/apiKey|headers|Authorization|attachments|"file"|"blob"/)
  expect(takeComposerRecovery(storage, scope, session)).toEqual({
    // The pending attempt's original text is what the restored composer shows.
    draft: { text: 'original message' },
    attempt: {
      kind: 'submit',
      id: 'input-1',
      payload: {
        text: 'original message',
        inputId: 'input-1',
        selection,
        mode: 'workspace',
        approval: 'ask-changes',
        attemptBirth: 'a'.repeat(64),
      },
    },
  })
})

it('prunes other scopes and rejects records whose embedded owner does not match', () => {
  const otherKey = composerRecoveryKey(otherScope, session)
  const siblingKey = composerRecoveryKey(scope, 'session-b')
  const unrelated = 'neo-session-order'
  const storage = memoryStorage([
    [otherKey, JSON.stringify({ version: 1, owner: { scope: otherScope, sessionId: session }, draft: { text: 'wrong workspace' } })],
    [siblingKey, JSON.stringify({ version: 1, owner: { scope, sessionId: 'session-b' }, draft: { text: 'wrong session' } })],
    [unrelated, JSON.stringify('recent')],
  ])
  expect(takeComposerRecovery(storage, scope, session)).toEqual({ draft: { text: '' }, attempt: null })
  expect(storage.getItem(otherKey)).toBeNull()
  expect(storage.getItem(siblingKey)).toBeNull()
  expect(storage.getItem(unrelated)).toBe(JSON.stringify('recent'))

  // A copied/moved row in the right key still has to match its workspace and session.
  storage.setItem(
    key,
    JSON.stringify({ version: 1, owner: { scope: otherScope, sessionId: session }, draft: { text: 'leaked' } }),
  )
  expect(takeComposerRecovery(storage, scope, session)).toEqual({ draft: { text: '' }, attempt: null })
  expect(storage.getItem(key)).toBeNull()
  storage.setItem(
    key,
    JSON.stringify({ version: 1, owner: { scope, sessionId: 'session-b' }, draft: { text: 'leaked' } }),
  )
  expect(takeComposerRecovery(storage, scope, session)).toEqual({ draft: { text: '' }, attempt: null })
})

it('clears on empty state, explicit release, scope switch and malformed storage', () => {
  const storage = memoryStorage()
  writeComposerRecovery(storage, scope, session, { draft: { text: 'keep' } })
  writeComposerRecovery(storage, scope, session, { draft: { text: '' } })
  expect(storage.getItem(key)).toBeNull()
  writeComposerRecovery(storage, scope, session, { draft: { text: '' }, attempt: submitAttempt() })
  expect(storage.getItem(key)).not.toBeNull()
  clearComposerRecovery(storage, scope, session)
  expect(storage.getItem(key)).toBeNull()

  writeComposerRecovery(storage, scope, session, { draft: { text: 'one' } })
  writeComposerRecovery(storage, otherScope, 'other', { draft: { text: 'two' } })
  storage.setItem('unrelated', 'keep')
  clearComposerRecoveries(storage)
  expect(storage.getItem(key)).toBeNull()
  expect(storage.getItem(composerRecoveryKey(otherScope, 'other'))).toBeNull()
  expect(storage.getItem('unrelated')).toBe('keep')

  for (const bad of ['{broken', 'null', JSON.stringify({ version: 2, draft: { text: 'old' } })]) {
    storage.setItem(key, bad)
    expect(takeComposerRecovery(storage, scope, session)).toEqual({ draft: { text: '' }, attempt: null })
    expect(storage.getItem(key)).toBeNull()
  }
  // A malformed attempt never discards a valid plain-text draft.
  storage.setItem(
    key,
    JSON.stringify({
      version: 1,
      owner: { scope, sessionId: session },
      draft: { text: 'still here' },
      attempt: { kind: 'submit', id: 'input-1', payload: { text: 'still here', inputId: 'other' } },
    }),
  )
  expect(takeComposerRecovery(storage, scope, session)).toEqual({ draft: { text: 'still here' }, attempt: null })
})

it('keeps working in memory when local storage throws or is missing', () => {
  const failure = Error('storage disabled')
  const broken = {
    getItem: vi.fn(() => { throw failure }),
    setItem: vi.fn(() => { throw failure }),
    removeItem: vi.fn(() => { throw failure }),
    get length() { throw failure },
    key: vi.fn(() => { throw failure }),
  }
  expect(() => writeComposerRecovery(broken, scope, session, { draft: { text: 'hello' }, attempt: submitAttempt() })).not.toThrow()
  expect(writeComposerRecovery(broken, scope, session, { draft: { text: 'hello' } })).toBe(false)
  expect(takeComposerRecovery(broken, scope, session)).toEqual({ draft: { text: '' }, attempt: null })
  expect(() => clearComposerRecovery(broken, scope, session)).not.toThrow()
  expect(() => clearComposerRecoveries(broken)).not.toThrow()
  expect(writeComposerRecovery(null, scope, session, { draft: { text: 'hello' } })).toBe(false)
  expect(takeComposerRecovery(null, scope, session)).toEqual({ draft: { text: '' }, attempt: null })
})

it('uses the existing workspace preference namespace for the scoped key', () => {
  expect(key).toBe(preferenceKey(scope, 'composer-recovery', session))
  expect(key).not.toBe(preferenceKey(scope, 'draft', session))
  expect(composerRecoveryKey('', session)).toBeNull()
  expect(composerRecoveryKey(scope, '')).toBeNull()
})

it('never persists the image-bearing steering payload, even if a receipt is still pending', () => {
  const storage = memoryStorage()
  const draft = { text: 'review', delivery: 'steer' }
  const attempt = { kind: 'steer', id: 'private-id', payload: {
    steerId: 'private-id', text: draft.text, images: [{ name: 'private.png' }], imageData: ['private pixels'],
  } }
  writeComposerRecovery(storage, scope, session, { draft, attempt, omitted: true })
  expect(storage.getItem(key)).not.toContain('private')
  expect(takeComposerRecovery(storage, scope, session)).toMatchObject({ draft, attempt: null, omitted: true })
})

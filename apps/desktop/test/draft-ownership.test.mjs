import { expect, it, vi } from 'vitest'
import { composerDrafts } from '../src/composer-drafts.mjs'

const key = 'draft:workspace:conversation'
const draft = { text: '  line one\nline two  ' }
const attempt = { ...draft, inputId: 'send-a', attemptBirth: 'session-a', imageIds: ['image-a'] }
const current = () => true

function windows(initial) {
  const rows = new Map([[key, JSON.stringify(initial)]])
  const storage = {
    getItem: (name) => rows.get(name) ?? null,
    setItem: vi.fn((name, value) => {
      rows.set(name, value)
    }),
  }
  // Grant each request on a later turn and keep the lock until its action settles.
  const tails = new Map()
  const locks = {
    request(name, action) {
      const result = (tails.get(name) ?? Promise.resolve()).then(() => action())
      tails.set(
        name,
        result.catch(() => {}),
      )
      return result
    },
  }
  return {
    first: composerDrafts(storage, locks),
    second: composerDrafts(storage, locks),
    saved: () => JSON.parse(storage.getItem(key)),
    storage,
  }
}

function quotaExceeded() {
  throw Error('quota exceeded')
}

it.each(['inputId', 'steerId', 'asideId'])(
  'persists one %s until a matching receipt arrives',
  async (field) => {
    const { first, second, saved } = windows(draft)
    const pending = { ...draft, [field]: 'send-a', attemptBirth: 'session-a' }
    await expect(first.begin(key, first.read(key), pending, current)).resolves.toBe(true)
    expect(saved()).toEqual(pending)
    expect(first.isUnsaved(key)).toBe(false)
    const retry = { ...pending, [field]: 'send-b' }
    await expect(second.begin(key, second.read(key), retry, current)).resolves.toBe(false)
    expect(saved()).toEqual(pending)
    await expect(second.settle(key, { ...pending })).resolves.toBe(true)
    expect(saved()).toEqual({ text: '' })
  },
)

it('does not treat plain text as a submission or its receipt', async () => {
  const { first, saved } = windows(draft)
  const cleanup = vi.fn()
  await expect(first.begin(key, draft, { ...draft }, current)).resolves.toBe(false)
  await expect(first.settle(key, draft, undefined, cleanup)).resolves.toBe(false)
  expect(cleanup).not.toHaveBeenCalled()
  expect(saved()).toEqual(draft)
})

it('checks the active view when the lock is granted', async () => {
  const { first, saved } = windows(draft)
  let active = true
  const sending = first.begin(key, first.read(key), attempt, () => active)
  active = false
  await expect(sending).resolves.toBe(false)
  expect(saved()).toEqual(draft)
})

it('rejects a queued send when another window changes only the delivery', async () => {
  const { first, second, saved } = windows(draft)
  const sending = first.begin(key, first.read(key), attempt, current)
  const changed = { ...draft, delivery: 'aside' }
  expect(second.write(key, changed)).toBe(true)
  await expect(sending).resolves.toBe(false)
  expect(saved()).toEqual(changed)
})

it('grants only one of two simultaneous sends of the same draft', async () => {
  const { first, second, saved } = windows(draft)
  const contenders = [attempt, { ...attempt, inputId: 'send-b' }]
  const originals = [first.read(key), second.read(key)]
  const results = await Promise.all([
    first.begin(key, originals[0], contenders[0], current),
    second.begin(key, originals[1], contenders[1], current),
  ])
  expect(results).toEqual(expect.arrayContaining([true, false]))
  expect(saved()).toEqual(contenders[results.indexOf(true)])
})

it.each([
  ['rejects', quotaExceeded],
  ['silently drops', () => {}],
])('keeps the editable original when storage %s the pending identity', async (_, fail) => {
  const original = { text: '/queue   message  ' }
  const pending = { text: 'message  ', inputId: 'send-a' }
  const { first, saved, storage } = windows(original)
  storage.setItem.mockImplementationOnce(fail)
  await expect(first.begin(key, first.read(key), pending, current)).resolves.toBe(false)
  expect(first.read(key)).toEqual(original)
  expect(saved()).toEqual(original)
  await expect(first.begin(key, original, pending, current)).resolves.toBe(true)
  expect(saved()).toEqual(pending)
  expect(first.isUnsaved(key)).toBe(false)
})

it('preserves a newer unsaved edit made while a send waits for the lock', async () => {
  const { first, saved, storage } = windows(draft)
  const sending = first.begin(key, first.read(key), attempt, current)
  const edit = { text: 'still editing' }
  storage.setItem.mockImplementationOnce(quotaExceeded)
  expect(first.write(key, edit)).toBe(false)
  expect(first.read(key)).toEqual(edit)
  const accepted = await sending
  expect({ accepted, local: first.read(key), unsaved: first.isUnsaved(key), persisted: saved() }).toEqual({
    accepted: false,
    local: edit,
    unsaved: true,
    persisted: draft,
  })
})

it('can send the unsaved edit once storage recovers if the persisted draft is unchanged', async () => {
  const { first, saved, storage } = windows(draft)
  const edit = { text: 'local edit' }
  const pending = { ...edit, inputId: 'local' }
  storage.setItem.mockImplementationOnce(quotaExceeded)
  expect(first.write(key, edit)).toBe(false)
  expect(first.isUnsaved(key)).toBe(true)
  await expect(first.begin(key, first.read(key), pending, current)).resolves.toBe(true)
  expect(saved()).toEqual(pending)
  expect(first.isUnsaved(key)).toBe(false)
})

it('does not retry an unsaved edit over a change from another window', async () => {
  const { first, second, saved, storage } = windows(draft)
  const edit = { text: 'local edit' }
  const other = { text: 'remote edit' }
  storage.setItem.mockImplementationOnce(quotaExceeded)
  expect(first.write(key, edit)).toBe(false)
  expect(second.write(key, other)).toBe(true)
  await expect(first.begin(key, edit, { ...edit, inputId: 'local' }, current)).resolves.toBe(false)
  expect(first.read(key)).toEqual(edit)
  expect(first.isUnsaved(key)).toBe(true)
  expect(saved()).toEqual(other)
})

it.each([
  ['an edit', draft],
  ['another send', { ...attempt, inputId: 'send-b' }],
  ['a new session generation', { ...attempt, attemptBirth: 'session-b' }],
  ['different attachments', { ...attempt, imageIds: ['image-b'] }],
])('ignores a late receipt after another window saves %s', async (_, replacement) => {
  const { first, second, saved } = windows(attempt)
  const receipt = first.read(key)
  const cleanup = vi.fn()
  expect(second.write(key, replacement)).toBe(true)
  await expect(first.settle(key, receipt, undefined, cleanup)).resolves.toBe(false)
  expect(cleanup).not.toHaveBeenCalled()
  expect(saved()).toEqual(replacement)
})

it('keeps unsaved edits through both synchronous and asynchronous confirmation', async () => {
  const { first, saved, storage } = windows(attempt)
  const edit = { text: 'newer text' }
  const cleanup = vi.fn()
  storage.setItem.mockImplementationOnce(quotaExceeded)
  expect(first.write(key, edit)).toBe(false)
  first.acknowledge(key, attempt)
  await expect(first.settle(key, attempt, undefined, cleanup)).resolves.toBe(false)
  expect(cleanup).not.toHaveBeenCalled()
  expect(first.isUnsaved(key)).toBe(true)
  expect(first.read(key)).toEqual(edit)
  expect(saved()).toEqual(attempt)
})

it('does not clean up an identity that only exists in the local unsaved draft', async () => {
  const { first, saved, storage } = windows(draft)
  const cleanup = vi.fn()
  storage.setItem.mockImplementationOnce(quotaExceeded)
  expect(first.write(key, attempt)).toBe(false)
  expect(first.read(key)).toEqual(attempt)
  await expect(first.settle(key, attempt, undefined, cleanup)).resolves.toBe(false)
  expect(cleanup).not.toHaveBeenCalled()
  expect(saved()).toEqual(draft)
})

it('runs cleanup once for overlapping confirmations and saves the requested next draft afterward', async () => {
  const { first, second, saved } = windows(attempt)
  const next = { text: 'next message', delivery: 'queue' }
  const duringCleanup = []
  const cleanup = async () => {
    await Promise.resolve()
    duringCleanup.push(saved())
  }
  const results = await Promise.all([
    first.settle(key, first.read(key), next, cleanup),
    second.settle(key, second.read(key), next, cleanup),
  ])
  expect(results).toEqual(expect.arrayContaining([true, false]))
  expect(duringCleanup).toEqual([attempt])
  expect(saved()).toEqual(next)
})

it('rechecks ownership after cleanup before replacing the draft', async () => {
  const { first, second, saved } = windows(attempt)
  const newer = { text: 'typed during cleanup' }
  const cleanup = vi.fn(async () => {
    await Promise.resolve()
    expect(second.write(key, newer)).toBe(true)
  })
  await expect(first.settle(key, attempt, undefined, cleanup)).resolves.toBe(false)
  expect(cleanup).toHaveBeenCalledTimes(1)
  expect(saved()).toEqual(newer)
})

it('retains the attempt and releases the lock when cleanup fails', async () => {
  const { first, second, saved } = windows(attempt)
  const failure = Error('cannot remove image')
  const cleanup = vi.fn().mockRejectedValueOnce(failure)
  await expect(first.settle(key, attempt, undefined, cleanup)).rejects.toBe(failure)
  expect(saved()).toEqual(attempt)
  expect(first.read(key)).toEqual(attempt)
  await expect(second.settle(key, attempt, undefined, cleanup)).resolves.toBe(true)
  expect(saved()).toEqual({ text: '' })
})

it('does not report success or hide the attempt if saving after cleanup fails', async () => {
  const { first, saved, storage } = windows(attempt)
  const cleanup = vi.fn()
  storage.setItem.mockImplementationOnce(quotaExceeded)
  await expect(first.settle(key, attempt, undefined, cleanup)).resolves.toBe(false)
  expect(cleanup).toHaveBeenCalledTimes(1)
  expect(saved()).toEqual(attempt)
  expect(first.read(key)).toEqual(attempt)
  first.acknowledge(key, { ...attempt })
  expect(saved()).toEqual({ text: '' })
})

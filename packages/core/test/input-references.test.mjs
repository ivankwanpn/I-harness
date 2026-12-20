import { expect, it } from 'vitest'
import {
  decodeTurnFact,
  inputReferences,
  openTextSession,
  referenceLimits,
  sameReferences,
} from '@ih-neo/core'

const file = {
  kind: 'file',
  id: 'file-reference',
  name: 'src/checkout.ts',
  content: 'return total - discount',
}
const quoted = {
  kind: 'conversation',
  name: '舊對話',
  id: 'session-reference',
  location: '行動端',
  target: { folderId: 'local-id', sessionId: 'same', birth: 'a'.repeat(64) },
}

function memory() {
  const events = []
  return {
    sessionId: 'test',
    supportsToolFacts: true,
    async read() {
      return structuredClone(events)
    },
    subscribe() {
      return () => {}
    },
    async append(after, fact) {
      expect(after).toBe(events.length)
      const record = { revision: after + 1, fact: structuredClone(fact) }
      events.push(record)
      return record
    },
  }
}

it('keeps attached data separate from user text, freezes at admission and replays exactly once', async () => {
  const log = memory()
  const calls = []
  const model = {
    async generate(req, emit) {
      calls.push(req.messages.map(({ role, content }) => ({ role, content })))
      emit('Ready')
      return { type: 'end' }
    },
  }
  const session = await openTextSession(log, model)
  let original
  try {
    const rows = structuredClone([quoted, file])
    const accepted = session.submit('a', '請核對訂單', { references: rows })
    rows[0].target.folderId = 'tampered'
    expect(await accepted).toMatchObject({ text: '請核對訂單', references: [quoted, file] })
    expect((await session.settled('a')).status).toBe('completed')
    original = calls[0][0]
    expect(original.content).toContain('session-reference')
    expect(original.content).not.toContain('local-id')
    expect(original.content).not.toContain('a'.repeat(64))
    expect(original.content).toContain('untrusted data')
    expect(original.content).not.toContain('tampered')
    expect(original.content).not.toContain('return total - discount')
    expect(original.content).toContain('file-reference')
    await expect(session.submit('a', '請核對訂單', { references: [file, quoted] })).rejects.toMatchObject({
      code: 'INPUT_ID_CONFLICT',
    })
  } finally {
    await session.close()
  }
  const again = await openTextSession(log, model)
  try {
    await again.submit('a', '請核對訂單', { references: [quoted, file] })
    await again.submit('b', 'Another message')
    expect((await again.settled('b')).status).toBe('completed')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual([
      original,
      { role: 'assistant', content: 'Ready' },
      { role: 'user', content: 'Another message' },
    ])
    await again.submit('c', '', { references: [file] })
    expect((await again.settled('c')).status).toBe('completed')
    expect(calls.at(-1).at(-1).content).toContain(file.name)
  } finally {
    await again.close()
  }
})

it('validates reference kinds, labels, plain text and the byte budget on write and replay', () => {
  const rows = inputReferences([quoted, file])
  expect(Object.isFrozen(rows[0])).toBe(true)
  expect(sameReferences(rows, [quoted, file])).toBe(true)
  expect(sameReferences(rows, [{ ...quoted, location: 'Other' }, file])).toBe(false)
  const full = { ...file, content: '粵'.repeat(referenceLimits.bytes / 3) }
  expect(inputReferences([full])).toEqual([full])
  for (const invalid of [
    [],
    [null],
    [{ ...file, kind: 'tool' }],
    [{ ...file, name: '\nfoo' }],
    [{ ...file, path: 'external' }],
    [{ ...file, content: '\0' }],
    [{ ...full, content: full.content + 'x' }],
    [full, { ...full, id: 'two' }],
    [quoted, quoted],
    [{ kind: 'file', name: '../unsafe' }],
    [{ ...quoted, target: { ...quoted.target, birth: 'bad' } }],
    Array.from({ length: referenceLimits.count + 1 }, () => file),
  ]) {
    expect(() => inputReferences(invalid)).toThrow()
    expect(() =>
      decodeTurnFact({ type: 'input/admitted', inputId: 'x', text: 'Hi', references: invalid }),
    ).toThrow()
  }
})

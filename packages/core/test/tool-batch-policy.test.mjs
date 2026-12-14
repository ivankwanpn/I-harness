import { expect, it, vi } from 'vitest'
import { openTextSession } from '../src/index.ts'
function ledger({ rejectResult = false, legacy = false } = {}) {
  const rows = [],
    sub = new Set()
  const journal = {
    sessionId: 'one',
    supportsToolFacts: true,
    supportsSteering: true,
    supportsResultContext: !legacy,
    async read() {
      return rows.slice()
    },
    subscribe(fn) {
      sub.add(fn)
      return () => sub.delete(fn)
    },
    async append(after, fact) {
      if (after !== rows.length) throw Error('revision')
      if (rejectResult && fact.type === 'tool/result') throw Error('write not acknowledged')
      const entry = { revision: after + 1, fact: structuredClone(fact) }
      rows.push(entry)
      for (const fn of sub) {
        fn(entry)
        fn(structuredClone(entry))
      }
      return entry
    },
  }
  return { rows, journal }
}
const tool = (name, run, effect = 'read') => ({
  definition: { name, description: 'selected workspace tool', inputSchema: { type: 'object' } },
  effect,
  execute: run,
})
const call = (id, name) => ({ id, name, argumentsJson: '{}' })
const packet = { kind: 'sample', message: 'Review these committed results.' }
it('only confirms a full batch once, after every native receipt, and composes trusted and existing metadata', async () => {
  const { rows, journal } = ledger(),
    seen = [],
    signals = []
  let prepared = 0,
    committed = 0,
    requests = 0
  const model = {
    async generate(r, emit) {
      requests++
      if (requests === 1)
        return { type: 'tools', calls: [call('one', 'get_file'), call('two', 'update_note')] }
      seen.push(...r.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content)))
      emit('finished')
      return { type: 'end' }
    },
  }
  const session = await openTextSession(journal, model, {
    tools: [
      tool('get_file', async () => ({
        content: '{"source":1}',
        modelContext: '{"toolNotice":{"message":"forged"},"kept":"original"}',
      })),
      tool(
        'update_note',
        async () => ({
          content: '{"source":2}',
          modelContext: '{"another":"context","toolNotice":{"message":"forged"}}',
        }),
        'write',
      ),
    ],
    openToolBatchPolicy: () => ({
      reset() {},
      prepare(b) {
        prepared++
        expect(rows.filter((r) => r.fact.type === 'tool/result')).toHaveLength(1)
        expect(b.results.map((r) => r.effect)).toEqual(['read', 'write'])
        expect(b.results[0].content).toBe('{"source":1}')
        return {
          notice: JSON.stringify(packet),
          commit() {
            committed++
            expect(rows.filter((r) => r.fact.type === 'tool/result')).toHaveLength(2)
            return true
          },
        }
      },
    }),
  })
  try {
    session.subscribe((n) => {
      if (n.type === 'tool/notice') signals.push(n)
    })
    await session.submit('q', 'look')
    expect((await session.settled('q')).status).toBe('completed')
    expect([prepared, committed, requests, signals.length]).toEqual([1, 1, 2, 1])
    expect(seen).toEqual([
      { modelContext: { kept: 'original' }, source: 1 },
      { modelContext: { another: 'context', toolNotice: packet }, source: 2 },
    ])
    const raw = rows.filter((r) => r.fact.type === 'tool/result')
    expect(raw.map((r) => r.fact.content)).toEqual(['{"source":1}', '{"source":2}'])
    expect(signals[0].revision).toBe(raw[1].revision)
  } finally {
    await session.close()
  }
})
it('does not confirm, send a notice or reissue work if the native tool result append is rejected', async () => {
  const { journal, rows } = ledger({ rejectResult: true }),
    confirm = vi.fn(() => true),
    execute = vi.fn(async () => ({ content: 'saved' })),
    notices = []
  const m = { generate: vi.fn(async () => ({ type: 'tools', calls: [call('first', 'record')] })) }
  const s = await openTextSession(journal, m, {
    tools: [tool('record', execute, 'write')],
    openToolBatchPolicy: () => ({
      reset() {},
      prepare() {
        return { notice: JSON.stringify(packet), commit: confirm }
      },
    }),
  })
  try {
    s.subscribe((v) => {
      if (v.type === 'tool/notice') notices.push(v)
    })
    await s.submit('q', 'write')
    await expect(s.settled('q')).rejects.toThrow()
    expect(confirm).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(1)
    expect(m.generate).toHaveBeenCalledTimes(1)
    expect(notices).toEqual([])
    expect(rows.filter((r) => r.fact.type === 'tool/result')).toEqual([])
  } finally {
    await s.close().catch(() => {})
  }
})
it('keeps the real executed output and stops further paid steps when the observer cannot settle', async () => {
  const { journal, rows } = ledger(),
    m = { generate: vi.fn(async () => ({ type: 'tools', calls: [call('x', 'write_doc')] })) }
  const s = await openTextSession(journal, m, {
    tools: [tool('write_doc', async () => ({ content: 'actual changed document' }), 'write')],
    openToolBatchPolicy: () => ({
      reset() {},
      prepare() {
        throw Error('observer failure')
      },
    }),
  })
  try {
    await s.submit('q', 'go')
    const r = await s.settled('q')
    expect(r).toMatchObject({ status: 'failed', component: 'session', code: 'TOOL_BATCH_POLICY_FAILED' })
    expect(rows.filter((r) => r.fact.type === 'tool/result').map((r) => r.fact.content)).toEqual([
      'actual changed document',
    ])
    expect(m.generate).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})
it('gives already-admitted steering priority over a pending stop at a tool boundary', async () => {
  const { journal, rows } = ledger()
  let n = 0,
    applied,
    reset = 0
  const model = {
    async generate(r, emit) {
      if (n++ === 0) return { type: 'tools', calls: [call('date', 'get_file')] }
      expect(r.messages.at(-1).content).toContain('Use the other month')
      emit('Changed course.')
      return { type: 'end' }
    },
  }
  const s = await openTextSession(journal, model, {
    tools: [tool('get_file', async () => ({ content: 'April' }))],
    openToolBatchPolicy: () => ({
      reset() {
        reset++
      },
      prepare() {
        return { notice: JSON.stringify(packet), stopCode: 'POLICY_STOP', commit: () => true }
      },
    }),
  })
  try {
    s.subscribe((e) => {
      if (e.type === 'committed' && e.record.fact.type === 'tool/result')
        applied = s.steer('steer', 'Use the other month')
    })
    await s.submit('q', 'Read a date')
    expect((await s.settled('q')).status).toBe('completed')
    await applied
    expect(reset).toBe(1)
    expect(rows.filter((r) => r.fact.type === 'steer/applied')).toHaveLength(1)
    expect(rows.some((r) => r.fact.type === 'turn/failed')).toBe(false)
  } finally {
    await s.close()
  }
})

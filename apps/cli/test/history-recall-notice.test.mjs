import { expect, it, vi } from 'vitest'
import { turnOutput } from '../src/turn-output.mjs'

it.each([
  [{ fullyRetained: true }, false],
  [{ outputReferencesOnly: true }, false],
  [{ displaced: { inputId: 'x', sourceSessionId: 's', end: 2 } }, true],
  [{ summary: { turns: 3 } }, true],
])('offers recall help only for a view containing recall tools %j', (shape, show) => {
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const output = turnOutput({ mode: 'terminal', sessionId: 's', inputId: 'a' })
    output.notice({
      type: 'context/window',
      inputId: 'a',
      window: { completedTurns: 5, includedTurns: 5, selectedBytes: 103445, ...shape },
    })
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0][0]).toContain('103445 bytes')
    expect(write.mock.calls[0][0].includes('search_history')).toBe(show)
  } finally {
    write.mockRestore()
  }
})

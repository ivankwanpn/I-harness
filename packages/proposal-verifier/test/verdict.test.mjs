import { expect, it } from 'vitest'
import { judgeRun } from '@ih-neo/proposal-verifier'
const stream = { eof: true, bytes: 32, sha256: 'f'.repeat(64) }
const done = {
  reason: 'natural-exit',
  treeDrained: true,
  exitCode: 0,
  streams: { stdout: stream, stderr: stream },
  summary: {
    version: 'v24.22.3',
    success: true,
    counts: { tests: 8, passed: 8, failed: 0, cancelled: 0, todo: 0, skipped: 0 },
    registered: { files: 1, tests: 8, passed: 8 },
  },
}
it('cites only the originally selected, fully drained, uninterrupted run with real passing tests', () => {
  expect(judgeRun(done, false)).toBe('passed')
  expect(judgeRun(done, true)).toBe('stopped')
  for (const disputed of [
    { treeDrained: false },
    { summary: null },
    { streams: { stdout: stream, stderr: { ...stream, eof: false } } },
    { reason: 'unconfirmed' },
    { summary: { ...done.summary, counts: { ...done.summary.counts, tests: 9 } } },
  ])
    expect(judgeRun({ ...done, ...disputed }, false)).toBe('unconfirmed')
  expect(judgeRun({ ...done, reason: 'output-limit' }, false)).toBe('incomplete')
  expect(judgeRun({ ...done, exitCode: 1 }, false)).toBe('failed')
  expect(
    judgeRun(
      {
        ...done,
        summary: {
          ...done.summary,
          counts: { ...done.summary.counts, tests: 0, passed: 0 },
          registered: { files: 0, tests: 0, passed: 0 },
        },
      },
      false,
    ),
  ).toBe('no-tests')
})

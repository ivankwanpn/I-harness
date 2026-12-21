import { expect } from 'vitest'

export const checkUsage = { prompt_tokens: 24, completion_tokens: 6 }

// Inspect the same targeted wait result the lead model actually received.
// The pending mailbox can already be empty when the host has recorded delivery.
export function waitedReport(result) {
  const wait = JSON.parse(result.content)
  if (wait.timedOut || wait.agents?.length !== 1) return
  const [{ name, lastReceipt }] = wait.agents
  if (lastReceipt?.status !== 'completed') return
  const { answer, usage, verification } = JSON.parse(lastReceipt.summary)
  return { name, turnId: lastReceipt.turnId, answer, usage, verification }
}

export function expectCheckerReport(packets, answer, steps, checks = []) {
  const knownInputTokens = checkUsage.prompt_tokens * steps
  const outputTokens = checkUsage.completion_tokens * steps
  const roots = packets.filter((p) => p.offered.includes('subagent'))
  expect(roots.map((p) => p.result?.id)).toEqual([undefined, 'root-spawn', 'root-wait'])
  expect(waitedReport(roots[2].result)).toEqual({
    name: 'checker',
    turnId: expect.any(String),
    answer,
    verification: { scope: 'turn', checks, omitted: 0 },
    usage: {
      scope: 'turn',
      knownInputTokens, outputTokens, totalTokens: knownInputTokens + outputTokens,
      attempts: steps, totalReports: steps,
      // The loopback peer reports token totals but supplies no cache metrics.
      cacheReadTokens: null, cacheMissTokens: null, cacheReadReports: 0,
    },
  })
}

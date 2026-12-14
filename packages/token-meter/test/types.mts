import {
  compareEstimate,
  projectNextInput,
  sanitizeInputBreakdown,
  type InputAnchor,
  type InputContinuity,
  type InputSnapshot,
} from '@ih-neo/token-meter'

const breakdown = sanitizeInputBreakdown({
  coverage: 'complete',
  components: { visibleText: { heuristicTokens: 0 } },
})
const snapshot: InputSnapshot = {
  routeKey: 'route',
  sessionBirth: 'birth',
  estimatorVersion: 'native-v1',
  sequence: 0,
  attemptId: 'a',
  breakdown,
  hasImages: false,
  hasOpaqueContinuation: false,
}
const anchor: InputAnchor = { request: snapshot, report: { outcome: 'end', attemptId: 'a', inputTokens: 0 } }
const continuity: InputContinuity = { prefix: 'identical', anchorAttemptId: 'a', currentAttemptId: 'b' }
const comparison = compareEstimate(breakdown.total, anchor.report.inputTokens)
const error: number | undefined = comparison.errorTokens
const projection = projectNextInput({ ...snapshot, sequence: 1, attemptId: 'b' }, anchor, continuity)
if (projection.kind === 'estimate') {
  const estimated: number = projection.estimatedInputTokens
  // @ts-expect-error A projection has no provider-reported usage field.
  projection.reportedInputTokens
} else {
  const reason: string = projection.reason
  // @ts-expect-error A rejected projection has no estimate.
  projection.estimatedInputTokens
}
// @ts-expect-error Only known native component names are exposed.
breakdown.components.providerPayload

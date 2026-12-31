import { readToolContext, type ToolCall, type ToolEffect, type ToolOutput } from '@ih-neo/contracts'
export interface ToolPolicyOwner {
  readonly sessionId: string
  readonly inputId: string
  readonly start: number
  readonly signal: AbortSignal
}
export interface ToolBatchSample {
  readonly name: string
  readonly argumentsJson: string
  readonly effect: ToolEffect
  readonly content: string
  readonly errorCode?: string
  readonly outcomeUnknown?: true
}
export interface ToolBatchAssessment {
  /** A small host-produced JSON object. Original tool content and prior supplements stay distinct. */
  readonly notice?: string
  readonly stopCode?: string
  commit(): boolean
}
export interface ToolBatchPolicy {
  prepare(batch: { request: number; results: readonly ToolBatchSample[] }): ToolBatchAssessment
  reset(): void
}
export interface StagedPolicy {
  notice?: string
  stopCode?: string
  confirm(): boolean
}
export function composeResultContext(base: string | undefined, notice?: string): string | undefined {
  const original = readToolContext(base)
  if (!notice && (!original || !Object.hasOwn(original, 'toolNotice'))) return base
  const { toolNotice: _discard, ...rest } = original ?? {},
    fields: Record<string, unknown> = { ...rest }
  if (notice) {
    const addition = readToolContext(notice)
    if (addition) fields.toolNotice = addition
  }
  return Object.keys(fields).length ? JSON.stringify(fields) : undefined
}
/** Only the final result of the original native batch can publish a policy decision. */
export class BatchObserver {
  private batch?: { request: number; calls: readonly ToolCall[]; observed: ToolBatchSample[] }
  private readonly policy: ToolBatchPolicy
  constructor(policy: ToolBatchPolicy) {
    this.policy = policy
  }
  begin(request: number, calls: readonly ToolCall[]) {
    this.batch = { request, calls, observed: [] }
  }
  reset() {
    this.batch = undefined
    this.policy.reset()
  }
  stage(request: number, call: ToolCall, effect: ToolEffect, result: ToolOutput): StagedPolicy {
    const batch = this.batch,
      at = batch?.observed.length ?? 0
    if (
      !batch ||
      batch.request !== request ||
      batch.calls[at]?.id !== call.id ||
      batch.calls[at]?.name !== call.name ||
      batch.calls[at]?.argumentsJson !== call.argumentsJson
    )
      throw Error('Unmatched native tool batch')
    const item = {
      name: call.name,
      argumentsJson: call.argumentsJson,
      effect,
      content: result.content,
      ...(result.outcomeUnknown && { outcomeUnknown: true as const }),
      ...(result.errorCode && { errorCode: result.errorCode }),
    }
    const last = at + 1 === batch.calls.length,
      assessment = last ? this.policy.prepare({ request, results: [...batch.observed, item] }) : undefined
    if (
      last &&
      (!assessment ||
        typeof assessment.commit !== 'function' ||
        (assessment.stopCode !== undefined &&
          (typeof assessment.stopCode !== 'string' ||
            !/^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(assessment.stopCode))) ||
        (assessment.notice !== undefined &&
          (typeof assessment.notice !== 'string' ||
            assessment.notice.length > 8192 ||
            !readToolContext(assessment.notice))))
    )
      throw Error('Invalid batch policy decision')
    return {
      notice: assessment?.notice,
      stopCode: assessment?.stopCode,
      confirm: () => {
        if (this.batch !== batch || batch.observed.length !== at) return false
        if (last) {
          this.batch = undefined
          return assessment!.commit()
        }
        batch.observed.push(item)
        return true
      },
    }
  }
}

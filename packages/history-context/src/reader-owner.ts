import type { ToolContext } from '@ih-neo/contracts'

type Owner = Pick<ToolContext, 'sessionId' | 'inputId' | 'start' | 'signal'>

// Only core can supply nestedCall/turnSignal. The composed operation signal
// still carries cancellation (including revoked approval), not ownership.
export function ownsReader(ctx: ToolContext, owner: Owner) {
  const lifetime = ctx.nestedCall && ctx.turnSignal ? ctx.turnSignal : ctx.signal
  return ctx.sessionId === owner.sessionId && ctx.inputId === owner.inputId &&
    ctx.start === owner.start && lifetime === owner.signal && !owner.signal.aborted
}

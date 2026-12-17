import type { LLMRequest, StreamActivity } from "./types.ts"

/** Adapters report only payload-free milestones. Host observers cannot break parsing. */
export function reportStreamActivity(
  request: Pick<LLMRequest, "onStreamActivity">,
  kind: StreamActivity,
): void {
  try {
    request.onStreamActivity?.(kind)
  } catch {
    /* diagnostic observer */
  }
}

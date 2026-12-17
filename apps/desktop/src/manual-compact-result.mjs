import { uiText } from './ui-language.mjs'

/**
 * Map a manual `model-work/compact` result to the neutral status line or the
 * issue message shown by the conversation view.
 *
 * `nothing` carries a reason: `already-compacted` means there is no older
 * history left to summarize, while `too-small` means no worthwhile, balanced
 * summary range could be selected (for example the older turns are too short
 * or cannot be cut between matching tool requests and results).
 */
export function manualCompactOutcome(result) {
  if (result?.status === 'completed') {
    return result.applied
      ? { done: uiText('已壓縮較舊的上下文。') }
      : { issue: uiText('摘要已完成，但歷史已變更，未自動套用。') }
  }
  if (result?.status === 'nothing') {
    return {
      done:
        result.reason === 'too-small'
          ? uiText('較舊內容太少或無法切成可摘要的範圍，未產生摘要；已保留完整歷史。')
          : uiText('沒有可壓縮的較舊內容。'),
    }
  }
  if (result?.status === 'busy') return { issue: uiText('已有摘要工作正在進行。') }
  if (result?.status === 'stopped') return { issue: uiText('壓縮已停止。') }
  return { issue: uiText('壓縮未完成。') }
}

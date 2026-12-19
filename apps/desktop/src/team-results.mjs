import { uiText } from './ui-language.mjs'

export const isTeammateNotice = (input) =>
  input?.origin?.kind === 'host' && input.origin.purpose === 'teammate'

// Only project trusted host deliveries. Do not sniff ordinary user messages
// for JSON or mutate the durable report used to resume the conversation.
export function teammateReport(text) {
  if (typeof text !== 'string') return ''
  try {
    const report = JSON.parse(text)
    if (['completed', 'failed', 'stopped', 'interrupted'].includes(report?.status)) {
      if (typeof report.answer === 'string' && report.answer) return report.answer
      if (typeof report.code === 'string') return report.code
      return uiText('隊友未提供文字結果。')
    }
  } catch {}
  return text
}

const revision = (v) => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)
export function adoptionText(preview) {
  if (!preview || !revision(preview.parentRevision) || !revision(preview.revision)) return '版本待確認'
  const parent = preview.parentRevision.slice(0, 10)
  if (preview.applied) {
    if (!revision(preview.applied)) return '版本待確認'
    if (preview.applied === preview.parentRevision) return uiText('已採納至 {revision}', { revision: parent })
    return uiText('採納收據 {applied} · 目前版本 {parent}', { applied: preview.applied.slice(0, 10), parent })
  }
  if (preview.parentRevision !== preview.revision)
    return uiText('父提案已變更 · 原版本 {base} · 目前 {parent}', {
      base: preview.revision.slice(0, 10),
      parent,
    })
  if (preview.stale) return '版本待確認'
  return preview.teamReviewRequired
    ? '尚未通過複核'
    : uiText('待你採納 · 父提案 {revision}', { revision: parent })
}

export function completionText(team) {
  if (team.phase !== 'completed') return
  if (!team.tasks.some((t) => t.permission === 'propose')) return '唯讀分析完成'
  return team.tasks.some((t) => t.receipt?.approved) ? '複核通過' : '已產生編輯建議'
}

import { uiText } from './ui-language.mjs'

export const isTeammateNotice = (input) =>
  input?.origin?.kind === 'host' && input.origin.purpose === 'teammate'

const turnLabels = new Map([
  ['completed', '已完成'], ['failed', '失敗'], ['stopped', '已停止'], ['interrupted', '已中斷'],
])
const checkLabels = new Map([
  ['run_workspace_check', '工作區檢查'],
  ['run_confined_snapshot_check', '隔離快照檢查'],
  ['run_confined_snapshot_command', '隔離快照指令'],
])

const reasonLabels = new Map([
  ['approval-denied', '未獲核准'], ['approval-timeout', '核准等待逾時'], ['approval-busy', '核准介面忙碌'],
  ['approval-stale', '核准請求失效'], ['approval-error', '核准服務錯誤'], ['approval-unavailable', '核准服務不可用'],
  ['approval-cancelled', '核准已取消'], ['aborted-before-approval', '核准已取消'], ['aborted-during-approval', '核准已取消'],
  ['workspace-changed', '檢查工作區已變更'], ['unknown-check', '找不到指定檢查'], ['spawn-error', '檢查程序啟動失敗'],
])

const v1Keys = ['tool', 'id', 'status', 'exitCode']
const v2Keys = [...v1Keys, 'schemaVersion', 'approvalSource', 'durationMs']
export function validCheckPass(check) {
  const v2 = check.schemaVersion === 2 && check.tool === 'run_workspace_check'
  return typeof check.id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(check.id) && check.exitCode === 0 &&
    Object.keys(check).every(key => (v2 ? v2Keys : v1Keys).includes(key)) &&
    (!v2 || (['lead', 'human'].includes(check.approvalSource) &&
      Number.isSafeInteger(check.durationMs) && check.durationMs >= 0))
}

export function checkDetails(check) {
  if (check?.schemaVersion !== 2 || check.tool !== 'run_workspace_check') return []
  if (check.status === 'unrun') return reasonLabels.has(check.reason) ? [uiText(reasonLabels.get(check.reason))] : []
  if (!['passed', 'failed'].includes(check.status) || (check.status === 'passed' && !validCheckPass(check))) return []
  const details = []
  if (check.approvalSource === 'lead') details.push(uiText('主代理核准'))
  if (check.approvalSource === 'human') details.push(uiText('人工核准'))
  if (Number.isSafeInteger(check.durationMs) && check.durationMs >= 0)
    details.push(uiText('執行 {ms} 毫秒', { ms: check.durationMs }))
  return details
}

function turnChecks(verification) {
  const { scope, checks, omitted } = verification ?? {}
  if (scope !== 'turn' || !Array.isArray(checks) || checks.length > 8 ||
      !Number.isSafeInteger(omitted) || omitted < 0) return
  const lines = []
  for (const check of checks) {
    const tool = checkLabels.get(check?.tool)
    if (!tool) continue
    const id = typeof check.id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(check.id) ? check.id : null
    const code = check.exitCode
    let label = '未知'
    if (check.status === 'failed') label = '失敗'
    else if (check.status === 'unrun' && code === null) label = '未執行'
    // Unknown flags, versions or truncation cannot establish a pass.
    else if (check.status === 'passed' && validCheckPass(check)) label = '通過'
    const parts = [id ? '`' + id + '`' : uiText(tool), uiText(label)]
    if (Number.isSafeInteger(code)) parts.push(uiText('退出碼 {code}', { code }))
    parts.push(...checkDetails(check))
    if (check.outputTruncated === true) parts.push(uiText('記錄的輸出已截斷'))
    lines.push('- ' + parts.join(' · '))
  }
  if (omitted) lines.push(uiText('另有 {count} 項檢查未顯示', { count: omitted }))
  if (!checks.length && !omitted) return uiText('本回合未執行檢查。')
  return lines.join('\n')
}

// Only project trusted host deliveries. Do not sniff ordinary user messages
// for JSON or mutate the durable report used to resume the conversation.
export function teammateReport(text) {
  if (typeof text !== 'string') return ''
  try {
    const report = JSON.parse(text)
    if (report?.kind === 'progress' && typeof report.message === 'string' && typeof report.name === 'string')
      return report.name + ' · ' + report.message
    const status = turnLabels.get(report?.status)
    if (status) {
      const answer = (typeof report.answer === 'string' && report.answer) ||
        (typeof report.code === 'string' && report.code)
      const checks = turnChecks(report.verification)
      if (checks) return [uiText(status), checks, answer].filter(Boolean).join('\n\n')
      return answer || uiText(report.status === 'completed' ? '隊友未提供文字結果。' : status)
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

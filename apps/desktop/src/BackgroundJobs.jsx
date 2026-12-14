import React from 'react'

const labels = {
  accepted: '已受理',
  preparing: '準備執行環境',
  running: '執行中',
  output: '已收到輸出',
  draining: '正在收尾',
  passed: '通過',
  completed: '已完成',
  failed: '失敗',
  stopped: '已停止',
  incomplete: '未完整',
  unconfirmed: '結果待確認',
}
const isFinished = (job) =>
  ['passed', 'completed', 'failed', 'stopped', 'incomplete', 'unconfirmed'].includes(job.status)
export const jobName = (job) =>
  job.purpose === 'coding'
    ? '子工作編輯建議'
    : job.trigger === 'automatic-summary'
      ? '背景自動摘要'
      : job.trigger === 'goal-review'
        ? '目標核對'
        : job.trigger === 'approval-review'
          ? '工具代審'
          : ({
              verify_types: 'TypeScript 型別檢查',
              find_related_code: '相關程式碼',
              find_references: '符號引用',
              preview_symbol_rename: '符號重新命名',
              verify_tests: '隔離測試',
              verify_project_tests: 'Vitest 專案測試',
              node_script: '專案指令',
              project_shell: '隔離 Shell',
              prepare_test_dependencies: '準備測試依賴',
              mcp_call: 'MCP 工具',
              review: '唯讀子會話',
              summary: '歷史摘要',
            }[job.kind] ?? '背景工作')
export const jobStatus = (job) =>
  job.stopRequested && !isFinished(job)
    ? '已要求停止'
    : !job.owned && !isFinished(job)
      ? '上次狀態待確認'
      : labels[job.status]
export function jobSummary(jobs) {
  const active = jobs.filter((job) => !isFinished(job)).length
  return active ? active + ' 項待結算' : jobs.length === 1 ? labels[jobs[0].status] : jobs.length + ' 項工作'
}
export function BackgroundJobs({ jobs, cancel, inspect }) {
  if (!jobs.length) return <p>這個對話尚未啟動背景工作。</p>
  return (
    <div className="neo-job-list" aria-label="背景工作清單">
      {jobs.map((job) => (
        <div key={job.id} className="neo-job">
          <span>
            {jobName(job)} · {jobStatus(job)}
            {' · '}
            {job.revision?.slice(0, 10) ?? '工作區'}
            {job.referenceCount != null && ' · ' + job.referenceCount + ' 筆引用'}
            {job.counts && ' · ' + job.counts.passed + '/' + job.counts.tests + ' 通過'}
            {job.checkedFiles != null && ' · ' + job.checkedFiles + ' 個檔案'}
          </span>
          <button type="button" onClick={() => inspect(job.id)}>
            工作收據
          </button>
          {job.owned && !isFinished(job) && (
            <button type="button" disabled={job.stopRequested} onClick={() => cancel(job.id)}>
              停止工作
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

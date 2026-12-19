import React from 'react'
import { GitStatus } from './GitStatus.jsx'

const gitViews = { status: 'Git 狀態', unstaged: '未暫存變更', staged: '已暫存變更' }
const taskStates = { pending: '待開始', in_progress: '執行中', completed: '已完成', deleted: '已刪除' }

// Parse only whole responses with a known shape. For errors, excerpts and
// unknown versions the caller keeps the original text and location intact.
export function resultPreview(name, output) {
  let value = output
  if (typeof output === 'string') {
    if (!output.startsWith('{') || output.length > 128 * 1024) return null
    try {
      value = JSON.parse(output)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (
    name === 'read_git_changes' &&
    typeof value.text === 'string' &&
    typeof value.view === 'string' &&
    Object.hasOwn(gitViews, value.view)
  ) {
    return { title: gitViews[value.view], text: value.text, diff: value.view !== 'status', gitStatus: value.view === 'status' }
  }
  if (name === 'read_file' && typeof value.path === 'string' && typeof value.content === 'string') {
    return {
      title: value.path,
      text: value.content,
      excerpt: value.offset > 0 || value.nextOffset != null || value.truncated === true,
    }
  }
  if (
    name === 'run_code' &&
    value.type === 'ptc/run' &&
    value.version === 1 &&
    value.status === 'completed' &&
    !value.partial &&
    Array.isArray(value.calls) &&
    value.calls.every((c) => typeof c?.tool === 'string') &&
    Object.hasOwn(value, 'value')
  ) {
    return {
      title: ['PTC', ...value.calls.map((c) => c.tool)].join(' · '),
      text: typeof value.value === 'string' ? value.value : JSON.stringify(value.value, null, 2),
    }
  }
  if (['team_task_create', 'team_task_update', 'team_task_get', 'team_task_list'].includes(name)) {
    const tasks = name === 'team_task_list' ? value.tasks : [value.task]
    if (
      !Array.isArray(tasks) ||
      !tasks.length ||
      !tasks.every(
        (task) =>
          typeof task?.title === 'string' &&
          typeof task.status === 'string' &&
          Object.hasOwn(taskStates, task.status),
      )
    )
      return null
    return {
      title: '共享任務板',
      text: tasks
        .map(
          (task) =>
            taskStates[task.status] +
            ' · ' +
            task.title +
            (typeof task.ownerName === 'string' ? ' · ' + task.ownerName : ''),
        )
        .join('\n'),
    }
  }
  return null
}

export function ToolResultContent({ preview }) {
  const { title, text, diff, excerpt } = preview
  if (preview.gitStatus && !excerpt) return (
    <section className="neo-tool-preview">
      <header>{title}</header>
      <GitStatus text={text} />
    </section>
  )
  const lines = diff ? text.split('\n') : []
  return (
    <section className="neo-tool-preview">
      <header>
        {title}
        {excerpt && <small> · 節錄</small>}
      </header>
      <pre tabIndex={0} dir="ltr">
        {!text
          ? diff
            ? '沒有變更'
            : '無文字輸出'
          : diff && lines.length <= 1200
            ? lines.map((line, i) => {
                const kind =
                  line.startsWith('+++ ') || line.startsWith('--- ')
                    ? 'file'
                    : line.startsWith('+')
                      ? 'added'
                      : line.startsWith('-')
                        ? 'removed'
                        : line.startsWith('@@')
                          ? 'hunk'
                          : undefined
                return (
                  <span data-diff-line={kind} key={i}>
                    {line}
                    {i < lines.length - 1 ? '\n' : ''}
                  </span>
                )
              })
            : text}
      </pre>
    </section>
  )
}

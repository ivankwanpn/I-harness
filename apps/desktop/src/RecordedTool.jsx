import React, { useId } from 'react'
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Clock3,
  CodeXml,
  FileText,
  Film,
  Globe,
  Files,
  FolderSearch,
  ListChecks,
  PencilLine,
  Plug,
  Search,
  Shield,
  Terminal,
  Users,
  Wrench,
} from 'lucide-react'

// This component receives only captured projections. It has no tool or model
// service. The parent virtual list retains expanded state across unmounts.
const names = new Map([
  ['video_read', ['讀取影片', Film]],
  ['code_mode', ['批次讀取檔案', Files]],
  ['decide_role_model', ['評估角色換模', Users]],
  ['start_team', ['啟動唯讀分工', Users]],
  ['video_metadata', ['查看影片資訊', Film]],
  ['read_official_docs', ['查閱官方文件', FileText]],
  ['read_saved_output', ['讀取先前輸出', FileText]],
  ['read_todos', ['查看待辦', ListChecks]],
  ['read_session_goal', ['讀取會話目標', ListChecks]],
  ['read_project_notes', ['讀取專案筆記', FileText]],
  ['list_mcp_resources', ['列出 MCP 資源', Plug]],
  ['write_project_input', ['傳送程序輸入', Terminal]],
  ['find_files', ['尋找檔案', FolderSearch, 'query']],
  ['project_skills', ['查看專案技能', Files]],
  ['read_symbol_rename', ['查看重新命名預覽', FileText]],
  ['check_symbol_rename', ['核對重新命名結果', Check]],
  ['ask_user_questions', ['詢問使用者', Users]],
  ['web_search', ['搜尋網頁', Globe, 'query']],
  ['web_fetch', ['讀取網頁', Globe, 'url']],
  ['read_file', ['讀取檔案', FileText, 'path']],
  ['list_project_sources', ['列出專案來源', Files]],
  ['read_source_file', ['讀取來源檔案', FileText, 'path']],
  ['find_source_files', ['尋找來源檔案', FolderSearch, 'query']],
  ['search_source_text', ['搜尋來源文字', Search, 'pattern']],
  ['list_source_directory', ['列出來源目錄', Files, 'path']],
  ['create_source_file', ['新增來源檔案', PencilLine, 'path']],
  ['edit_source_file', ['編輯來源檔案', PencilLine, 'path']],
  ['apply_source_patch', ['套用來源變更', PencilLine]],
  ['read', ['讀取檔案', FileText, 'path']],
  ['list_dir', ['列出目錄', Files, 'path']],
  ['search_text', ['搜尋文字', Search, 'pattern']],
  ['find_tools', ['尋找工具', Wrench]],
  ['search_history', ['搜尋歷史', Search]],
  ['read_history', ['讀取歷史', FileText]],
  ['start_readonly_review', ['委派唯讀審閱', Users]],
  ['start_history_summary', ['整理歷史摘要', ListChecks]],
  ['apply_patch', ['套用變更', PencilLine]],
  ['edit_file', ['編輯檔案', PencilLine, 'path']],
  ['write_file', ['寫入檔案', PencilLine, 'path']],
  ['create_file', ['新增檔案', PencilLine, 'path']],
  ['list_directory', ['列出目錄', Files, 'path']],
  ['apply_symbol_rename', ['重新命名符號', PencilLine]],
  ['preview_symbol_rename', ['預覽符號改名', PencilLine, 'path']],
  ['read_job', ['查閱工作收據', ListChecks]],
  ['read_command_output', ['讀取指令輸出', Terminal]],
  ['start_project_command', ['執行專案指令', Terminal, 'entry']],
  ['start_project_shell', ['執行隔離指令', Terminal, 'command']],
  ['run_local_command', ['執行本機指令', Terminal, 'command']],
  ['start_tests', ['啟動測試', ListChecks]],
  ['start_project_tests', ['執行專案測試', ListChecks]],
  ['start_typecheck', ['檢查型別', CodeXml]],
  ['find_references', ['尋找引用', FolderSearch]],
  ['read_references', ['讀取引用', FolderSearch]],
  ['start_mcp_call', ['呼叫 MCP 工具', Plug, 'tool']],
  ['read_mcp_resource', ['讀取 MCP 資源', Plug]],
  ['update_todos', ['更新待辦', ListChecks]],
])
export const toolLabel = (name) => names.get(name)?.[0] ?? name
const commandLimit = 160
// Command rows show what ran: the first line, whitespace collapsed, bounded.
function commandLine(value, limit = commandLimit) {
  const line = value
    .split(/\r?\n/)
    .map((row) => row.replace(/\s+/g, ' ').trim())
    .find(Boolean) ?? ''
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line
}
const states = {
  success: ['已完成', Check],
  failed: ['執行失敗', CircleAlert],
  unknown: ['結果未知', CircleHelp],
  'timed-out': ['等待逾時', Clock3],
  waiting: ['等待結果', Clock3],
  disabled: ['未派送', Clock3],
  pending: ['等待核准', Shield],
  interrupted: ['未取得結果', CircleAlert],
}
function display(value) {
  if (value === undefined) return '無資料'
  if (typeof value !== 'string') return JSON.stringify(value, null, 2)
  if (!value) return '無文字輸出'
  if (value[0] === '{' || value[0] === '[') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2)
    } catch {}
  }
  return value
}
export function ToolActivity({
  name,
  args,
  summary: recordedSummary,
  output,
  envelope: meta = {},
  resultReceived,
  isError,
  waitState,
  expanded,
  onToggle,
}) {
  const id = useId()
  const state = meta.notDispatched
    ? 'disabled'
    : (waitState ??
      meta.waitState ??
      (isError
        ? 'failed'
        : resultReceived
          ? 'success'
          : meta.closed
            ? 'interrupted'
            : meta.awaiting
              ? 'pending'
              : 'waiting'))
  const [status, Mark] = states[state] ?? states.waiting
  const [label, Icon, field] = names.get(name) ?? [name, Wrench]
  const fieldValue = field && typeof args?.[field] === 'string' ? args[field] : null
  const raw = typeof recordedSummary === 'string' && recordedSummary ? recordedSummary : fieldValue
  const arg = field === 'command' && raw !== null ? commandLine(raw) : raw
  const expectUnknown = state === 'unknown'
  return (
    <div className="tool-activity neo-recorded-tool" data-tool-state={state}>
      <button
        type="button"
        aria-label={'工具詳情 ' + name}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={onToggle}
        className="neo-recorded-summary"
      >
        <Icon size={15} aria-hidden="true" />
        <span className="neo-recorded-name">
          {label}
          {arg && <strong title={arg}>{arg}</strong>}
        </span>
        <span className="neo-recorded-status">
          <Mark size={13} aria-hidden="true" />
          {status}
        </span>
        <ChevronRight size={14} className="neo-recorded-arrow" aria-hidden="true" />
      </button>
      {expanded && (
        <div id={id} className="neo-recorded-details">
          <div>
            <small>工具參數</small>
            <code>{name}</code>
          </div>
          <pre>{display(args)}</pre>
          {resultReceived && (
            <>
              <div>
                <small>
                  {isError || waitState || meta.waitState ? '錯誤詳情' : '結果'}
                  {meta.truncated ? ' · 節錄' : ''}
                </small>
              </div>
              <pre>{display(output)}</pre>
            </>
          )}
          {expectUnknown && <p>工具可能已生效。請核對結果，再決定後續操作。</p>}
          {meta.notDispatched && <p>前一項操作沒有可確認的結果，此呼叫未派送。</p>}
        </div>
      )}
    </div>
  )
}

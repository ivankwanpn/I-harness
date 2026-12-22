import React, { useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDownToLine,
  ArrowUpRight,
  BookOpenCheck,
  ChartNoAxesColumn,
  CircleDashed,
  CornerDownLeft,
  MessagesSquare,
  Goal,
  Layers,
  ListChecks,
  MessageCircleQuestion,
  Route,
  Settings,
  SlidersHorizontal,
  Users,
} from 'lucide-react'
const symbols = {
  btw: MessageCircleQuestion,
  steer: Route,
  queue: ArrowDownToLine,
  context: CircleDashed,
  model: SlidersHorizontal,
  fork: MessagesSquare,
  todo: ListChecks,
  goal: Goal,
  compact: Layers,
  review: Users,
  skills: BookOpenCheck,
  usage: ChartNoAxesColumn,
  settings: Settings,
}
function CommandIcon({ name }) {
  const Icon = symbols[name] ?? ArrowUpRight
  return <Icon aria-hidden="true" size={16} />
}
export const slashCommands = [
  ['btw', '旁問', '在右側另開對話，讓主回合繼續'],
  ['steer', '引導', '只把這筆訊息帶入目前回合'],
  ['queue', '排隊', '只把這筆訊息排入下一回合'],
  ['context', '上下文', '查看這個會話的上下文用量'],
  ['model', '模型', '選擇本次對話使用的模型'],
  ['fork', '分支', '從這段對話建立分支'],
  ['todo', '待辦', '查看這個會話的進度'],
  ['goal', '目標', '查看或編輯會話目標'],
  ['compact', '壓縮', '摘要較舊的上下文並保留近期對話'],
  ['review', '委派審閱', '選取檔案交給唯讀子會話'],
  ['skills', '技能', '查看這個工作區的專案技能'],
  ['usage', '用量統計', '開啟設定中的用量統計'],
  ['settings', '設定', '開啟工作台設定'],
]
// A bare command opens the current goal. Only whitespace can introduce an
// objective, so paths and messages mentioning /goal stay ordinary text.
export function goalCommand(text) {
  const match = /^\/(?:goal|目標|目标)(?:\s+([\s\S]*))?$/iu.exec(text.trim())
  return match ? match[1] ?? '' : null
}

export function matchingSlash(text, from, to) {
  if (from !== to || from !== text.length || !/^\/[\p{L}\p{N}_-]*$/u.test(text)) return null
  const q = text.slice(1).normalize('NFKC').toLowerCase()
  // A translated label such as "Side question" must never shadow /que.
  const ids = slashCommands.filter(([id]) => id.startsWith(q))
  if (ids.length) return ids.sort(([a], [b]) => Number(b === q) - Number(a === q))
  return slashCommands.filter(([, label]) => label.normalize('NFKC').toLowerCase().includes(q))
}
export function SlashMenu({ editor, listId, rows, index, choose, highlight }) {
  const menu = useRef(null)
  useLayoutEffect(() => {
    const a = editor.current,
      p = menu.current
    if (!a || !p) return
    const size = () => {
      const r = a.getBoundingClientRect(),
        width = Math.min(410, innerWidth - 16, Math.max(300, r.width)),
        up = r.top > 160 || r.top > innerHeight - r.bottom
      p.style.width = width + 'px'
      p.style.left = Math.max(8, Math.min(r.left, innerWidth - width - 8)) + 'px'
      p.style.top = up ? 'auto' : r.bottom + 6 + 'px'
      p.style.bottom = up ? innerHeight - r.top + 6 + 'px' : 'auto'
      p.style.maxHeight = Math.max(0, Math.min(385, up ? r.top - 13 : innerHeight - r.bottom - 13)) + 'px'
    }
    size()
    const watch = new ResizeObserver(size)
    watch.observe(a)
    window.addEventListener('resize', size)
    document.addEventListener('scroll', size, true)
    return () => {
      watch.disconnect()
      window.removeEventListener('resize', size)
      document.removeEventListener('scroll', size, true)
    }
  }, [editor])
  useEffect(() => {
    menu.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [index, rows.length])
  return createPortal(
    <div
      ref={menu}
      className="neo-file-menu ih-menu-surface neo-slash-menu"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="neo-command-head">
        <span>命令</span>
        <span aria-hidden="true">↑ ↓ 選擇　↵ 套用</span>
      </div>
      <div id={listId} role="listbox" aria-label="斜線命令">
        {rows.map(([key, label, detail], i) => (
          <button
            type="button"
            key={key}
            tabIndex={-1}
            role="option"
            id={listId + '-' + i}
            aria-selected={index === i}
            className="ih-menu-item"
            aria-description={detail}
            onPointerMove={(e) => {
              if (e.pointerType === 'mouse' && (e.movementX || e.movementY) && i !== index) highlight?.(i)
            }}
            onClick={() => choose(key)}
          >
            <CommandIcon name={key} />
            <span className="neo-command-copy">
              <strong>{label}</strong>
              <code>/{key}</code>
            </span>
            {index === i && <CornerDownLeft size={14} aria-hidden="true" />}
          </button>
        ))}
      </div>
      <div className="neo-command-note">{rows[index]?.[2]}</div>
    </div>,
    document.body,
  )
}

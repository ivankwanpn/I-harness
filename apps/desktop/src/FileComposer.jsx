import React, {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { File, Folder } from 'lucide-react'
import { fileMention, insertFileMention } from './file-mention.mjs'
import { usePromptHistory } from './composer-history.mjs'
import { goalCommand, matchingSlash, SlashMenu } from './SlashMenu.jsx'
import { uiText } from './ui-language.mjs'

export const WorkspaceFileSuggestions = forwardRef(function Suggestions(
  { bridge, sessionId, query, editor, listId, pick, dismiss, highlight, surface = 'composer' },
  ref,
) {
  const [pickerId] = useState(() => crypto.randomUUID())
  const [pages, setPages] = useState({ query, back: [], cursor: undefined })
  const [response, setResponse] = useState(null),
    [index, setIndex] = useState(0)
  const menu = useRef(null)
  const page = pages.query === query ? pages : { query, back: [], cursor: undefined }
  const data = response?.query === query && response.cursor === page.cursor ? response : null
  const rows = data?.value?.items ?? []
  useEffect(
    () => () => {
      void bridge.request('closeFilePicker', { sessionId, pickerId, surface }).catch(() => {})
    },
    [bridge, sessionId, pickerId, surface],
  )
  useEffect(() => {
    let current = true
    setIndex(0)
    const timer = setTimeout(() => {
      void bridge
        .request('suggestFiles', { sessionId, pickerId, query, cursor: page.cursor, surface })
        .then((value) => {
          if (current) setResponse({ query, cursor: page.cursor, value })
        })
        .catch((error) => {
          if (current) setResponse({ query, cursor: page.cursor, error: error.message })
        })
    }, 65)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [bridge, sessionId, pickerId, query, page.cursor, surface])
  useLayoutEffect(() => {
    const anchor = editor.current,
      panel = menu.current
    if (!anchor || !panel) return
    const position = () => {
      const rect = anchor.getBoundingClientRect()
      const width = Math.min(390, rect.width, window.innerWidth - 16)
      panel.style.width = width + 'px'
      panel.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + 'px'
      const above = rect.top >= 180 || rect.top >= window.innerHeight - rect.bottom
      panel.style.bottom = above ? window.innerHeight - rect.top + 6 + 'px' : 'auto'
      panel.style.top = above ? 'auto' : rect.bottom + 6 + 'px'
      panel.style.maxHeight =
        Math.max(0, Math.min(250, (above ? rect.top : window.innerHeight - rect.bottom) - 14)) + 'px'
    }
    position()
    const resize = new ResizeObserver(position)
    resize.observe(anchor)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      resize.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [editor])
  useLayoutEffect(() => {
    const id = rows[index] ? listId + '-' + index : undefined
    highlight(id)
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' })
    return () => highlight(undefined)
  }, [listId, index, data, highlight])
  const next = () => {
    if (data?.value?.nextCursor)
      setPages({ query, back: [...page.back, page.cursor], cursor: data.value.nextCursor })
  }
  const previous = () => {
    if (page.back.length) setPages({ query, back: page.back.slice(0, -1), cursor: page.back.at(-1) })
  }
  useImperativeHandle(ref, () => ({
    key(key) {
      if (key === 'Escape') {
        dismiss()
        return true
      }
      if (key === 'PageDown' && data?.value?.nextCursor) {
        next()
        return true
      }
      if (key === 'PageUp' && page.back.length) {
        previous()
        return true
      }
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        if (rows.length) setIndex((index + (key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
        return true
      }
      if (key === 'Enter' || key === 'Tab') {
        if (rows[index]) pick(rows[index], data?.value?.revision)
        return key === 'Enter' || Boolean(rows[index])
      }
      return false
    },
  }))
  return createPortal(
    <div ref={menu} className="neo-file-menu ih-menu-surface" onMouseDown={(e) => e.preventDefault()}>
      <div className="model-picker-group-title">
        {data?.value?.source === 'proposal'
          ? 'Git 提案檔案 · ' + data.value.revision.slice(0, 8)
          : data?.value
            ? '工作區檔案'
            : '檔案'}
      </div>
      <div id={listId} role="listbox" aria-label="檔案引用">
        {rows.map((item, i) => (
          <button
            type="button"
            tabIndex={-1}
            key={item.path}
            id={listId + '-' + i}
            role="option"
            aria-selected={i === index}
            className="ih-menu-item"
            title={item.path}
            onClick={() => pick(item, data?.value?.revision)}
          >
            {item.kind === 'directory' ? <Folder size={14} /> : <File size={14} />}
            <span>{item.path}</span>
          </button>
        ))}
      </div>
      {!rows.length && (
        <p role={data?.error ? 'alert' : 'status'}>
          {data?.error ?? (data ? '沒有符合的檔案。' : '正在搜尋…')}
        </p>
      )}
      {data?.value?.unreadableDirectories || data?.value?.skippedNames ? <p>部分路徑無法列出。</p> : null}
      {(page.back.length > 0 || data?.value?.nextCursor) && (
        <footer>
          <button type="button" tabIndex={-1} disabled={!page.back.length} onClick={previous}>
            上一頁
          </button>
          <button type="button" tabIndex={-1} disabled={!data?.value?.nextCursor} onClick={next}>
            下一頁
          </button>
        </footer>
      )}
    </div>,
    document.body,
  )
})

export function FileComposer({
  editor,
  bridge,
  sessionId,
  text,
  placeholder,
  goalPrompt = false,
  disabled,
  onChange,
  onPaste,
  send,
  alternateSend,
  history,
  command,
}) {
  const [selection, setSelection] = useState([0, 0]),
    [focused, setFocused] = useState(false)
  const [composing, setComposing] = useState(false),
    [dismissed, setDismissed] = useState(null)
  const [activeId, highlight] = useState()
  const listId = useId(),
    controller = useRef(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const recall = usePromptHistory({
    history, editor, sessionId, text, disabled,
    replace(next) {
      const caret = [next.length, next.length]
      setSelection(caret)
      // Recalling a prompt ending in @path is not a new file search.
      setDismissed(JSON.stringify([next, caret]))
      onChange(next)
    },
  })
  const slash =
    command && focused && !disabled && !composing && dismissed !== text
      ? matchingSlash(text, ...selection)
      : null
  const idx = slash?.length ? Math.min(slashIndex, slash.length - 1) : 0
  const hint = goalPrompt && !composing && /^\/(?:goal|目標|目标) $/iu.test(text)
    ? uiText('輸入目標，代理會持續執行') : ''
  const historyHint = focused && !composing && recall.browsing
    ? uiText('僅取回文字 · ↑ ↓ 瀏覽 · Esc 返回草稿') : ''
  const choose = (key) => {
    if (editor.current?.value !== text) return
    setDismissed(text)
    command(key)
  }
  const range = fileMention(text, ...selection)
  const signature = range && JSON.stringify([text, selection])
  const visible = focused && !disabled && !composing && range && signature !== dismissed
  function locate(el) {
    setSelection([el.selectionStart, el.selectionEnd])
  }
  function pick(item) {
    const el = editor.current
    if (!el || el.value !== text) return
    const current = fileMention(text, el.selectionStart, el.selectionEnd)
    if (!current || current.from !== range.from || current.to !== range.to || current.query !== range.query)
      return
    const inserted = insertFileMention(text, current, item)
    onChange(inserted.text)
    setSelection([inserted.caret, inserted.caret])
    requestAnimationFrame(() => {
      if (editor.current === el && el.value === inserted.text) {
        el.focus()
        el.setSelectionRange(inserted.caret, inserted.caret)
      }
    })
  }
  return (
    <>
      <div className="neo-prompt-field" data-goal-hint={hint ? '' : undefined}>
        <textarea
          ref={editor}
          className="composer-input"
          aria-label="訊息"
          aria-description={hint || historyHint || undefined}
          placeholder={placeholder ?? (focused && recall.available && !composing
            ? uiText('輸入提示… / 命令，@ 檔案，↑ 歷史') : '輸入提示…  / 命令，@ 檔案')}
          value={text}
          disabled={disabled}
          aria-autocomplete="list"
          onPaste={onPaste}
          aria-controls={visible || slash?.length ? listId : undefined}
          aria-activedescendant={visible ? activeId : slash?.length ? listId + '-' + idx : undefined}
          onFocus={(e) => {
            setFocused(true)
            locate(e.currentTarget)
          }}
          onBlur={() => setFocused(false)}
          onSelect={(e) => locate(e.currentTarget)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(e) => {
            setComposing(false)
            locate(e.currentTarget)
          }}
          onChange={(e) => {
            recall.reset()
            setDismissed(null)
            setSlashIndex(0)
            locate(e.currentTarget)
            onChange(e.target.value)
          }}
          onKeyDown={(e) => {
            if (composing || e.nativeEvent.isComposing || e.keyCode === 229) return
            if (slash?.length && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setDismissed(text)
                return
              }
              if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
                e.preventDefault()
                setSlashIndex((idx + (e.key === 'ArrowDown' ? 1 : -1) + slash.length) % slash.length)
                return
              }
              if (['Enter', 'Tab'].includes(e.key)) {
                e.preventDefault()
                if (e.key === 'Enter' && slash[idx][0] === 'goal' && goalCommand(text) === '') {
                  setDismissed(text)
                  void send()
                  return
                }
                choose(slash[idx][0])
                return
              }
            }
            if (
              visible &&
              !e.shiftKey &&
              !e.ctrlKey &&
              !e.altKey &&
              !e.metaKey &&
              controller.current?.key(e.key)
            ) {
              e.preventDefault()
              return
            }
            if (!visible && !slash?.length && recall.key(e)) {
              e.preventDefault()
              e.stopPropagation()
              return
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              if (e.ctrlKey || e.metaKey) {
                if (e.repeat || e.altKey || (e.ctrlKey && e.metaKey) || visible || slash?.length) return
                if (alternateSend) {
                  e.stopPropagation()
                  void alternateSend()
                  return
                }
              }
              void send()
            }
          }}
        />
        {hint && <span className="neo-goal-hint" aria-hidden="true"><span>{text}</span>{hint}</span>}
        {historyHint && <small aria-hidden="true" className="muted">{historyHint}</small>}
      </div>
      {!!slash?.length && (
        <SlashMenu
          editor={editor}
          listId={listId}
          rows={slash}
          index={idx}
          choose={choose}
          highlight={setSlashIndex}
        />
      )}
      {visible && (
        <WorkspaceFileSuggestions
          ref={controller}
          bridge={bridge}
          sessionId={sessionId}
          query={range.query}
          editor={editor}
          listId={listId}
          pick={pick}
          dismiss={() => setDismissed(signature)}
          highlight={highlight}
        />
      )}
    </>
  )
}

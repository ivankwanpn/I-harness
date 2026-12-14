import React, { useEffect, useRef, useState } from 'react'
import { ChevronDown, Sparkles } from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'

export function SessionTitle({ bridge, sessionId, birth, selection, onSaved, close }) {
  const [state, load] = useState(null),
    [text, edit] = useState(''),
    [error, issue] = useState(''),
    [pending, wait] = useState('')
  const [excerpt, pick] = useState('')
  const live = useRef(false),
    operation = useRef(crypto.randomUUID()),
    lock = useRef(false)
  useEffect(() => {
    live.current = true
    let current = true
    void bridge.request('title/read', { sessionId, birth }).then(
      (value) => {
        if (!current) return
        load(value.current)
        edit(value.current.title ?? '')
        pick(value.excerpt)
      },
      (err) => {
        if (current) issue(err.message)
      },
    )
    return () => {
      current = false
      live.current = false
    }
  }, [bridge, sessionId, birth])
  async function request(kind) {
    if (!state || lock.current) return
    lock.current = true
    wait(kind)
    issue('')
    try {
      if (kind === 'suggest') {
        const data = await bridge.request('title/suggest', {
          sessionId,
          birth,
          expected: state,
          selection,
          operationId: operation.current,
          excerpt,
        })
        if (live.current) edit(data.title)
      } else {
        const saved = await bridge.request('title/save', { sessionId, birth, expected: state, title: text })
        if (live.current) {
          onSaved(saved.title)
          close()
        }
      }
    } catch (err) {
      if (live.current) issue(err.message)
    } finally {
      lock.current = false
      if (live.current) wait('')
    }
  }
  return (
    <SettingsDialog
      title="重新命名會話"
      closeLabel="關閉標題編輯"
      busy={pending === 'save'}
      onClose={close}
      className="neo-title-edit"
      initialFocusSelector=".neo-title-name"
    >
      <label>
        會話標題
        <input
          className="neo-title-name"
          value={text}
          disabled={!state || !!pending}
          placeholder="輸入一行簡短標題"
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && text.trim())
              void request('save')
          }}
        />
      </label>
      {excerpt && selection && (
        <details>
          <summary>
            <ChevronDown size={14} />
            請模型建議標題
          </summary>
          <p>
            只將下方這段使用者訊息交給 {selection.profile ? selection.profile + ' / ' : ''}
            {selection.model}。會產生模型用量。取得建議後仍可編輯。
          </p>
          <blockquote>{excerpt}</blockquote>
          <button
            type="button"
            className="neo-action"
            disabled={!!pending}
            onClick={() => request('suggest')}
          >
            <Sparkles size={14} />
            {pending === 'suggest' ? '正在取得建議…' : '使用這段文字建議標題'}
          </button>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="neo-price-actions">
        <button type="button" className="neo-action" disabled={pending === 'save'} onClick={close}>
          {pending === 'suggest' ? '關閉並在背景繼續' : '取消'}
        </button>
        <button
          type="button"
          className="neo-action"
          disabled={!!pending || !state || !text.trim() || text === state.title}
          onClick={() => request('save')}
        >
          儲存標題
        </button>
      </div>
    </SettingsDialog>
  )
}

import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, CornerUpLeft, SquarePen, X } from 'lucide-react'
import { isTeammateNotice } from './team-results.mjs'
import { ui, uiText } from './ui-language.mjs'
import './queued-messages.css'

// Only hold text when the user has switched chats or started typing while a
// withdrawal was being confirmed. No new history or attachment store on disk.
export function returnedMessages() {
  const rows = new Map(), listeners = new Set()
  return {
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    read: (owner) => rows.get(owner),
    change(owner, id, text) {
      const next = new Map(rows.get(owner))
      if (text === undefined) next.delete(id)
      else next.set(id, text)
      if (next.size) rows.set(owner, next)
      else rows.delete(owner)
      for (const fn of listeners) fn()
    },
  }
}

function canWithdraw(item) {
  return item.canRecoverText !== false && (!item.origin || item.origin.kind === 'human') &&
    !item.inputId.startsWith('video:') && item.text?.trim() && !item.images?.length &&
    !item.referenceNames?.length && !item.references?.length
}

export function QueuedMessages({ bridge, owner, sessionId, birth, queued, modelText, held, disabled,
  take, report, refresh }) {
  const pending = useRef(new Set())
  const [busy, setBusy] = useState(null)
  const [expanded, setExpanded] = useState(false)
  const current = useRef(null)
  const drafts = useSyncExternalStore(held.subscribe, () => held.read(owner))
  useLayoutEffect(() => {
    current.current = { take, report, refresh }
    return () => { current.current = null }
  })
  if (!queued.length && !drafts) return null

  async function withdraw(item, edit) {
    if (disabled || !birth || pending.current.has(item.inputId)) return
    const { inputId, admitted } = item
    pending.current.add(inputId)
    setBusy(new Set(pending.current))
    try {
      const receipt = await bridge.request('cancelQueued', {
        sessionId, birth, inputId, admitted, ...(edit && { textOnly: true }),
      })
      if (receipt?.inputId !== inputId || receipt.admitted !== admitted ||
          receipt.status !== 'cancelled' || (edit && typeof receipt.text !== 'string')) {
        throw Error(ui('排隊訊息已變更，請查看最新狀態。'))
      }
      if (edit && !current.current?.take?.(receipt.text)) held.change(owner, inputId, receipt.text)
    } catch (error) {
      current.current?.report(error.message)
      if (error.code === 'QUEUE_CHANGED' || error.code === 'VIEW_REPLACED') current.current?.refresh()
    } finally {
      pending.current.delete(inputId)
      if (current.current) setBusy(new Set(pending.current))
    }
  }

  const hidden = queued.length > 2 && !expanded
  return (
    <section className="neo-queue" aria-label="排隊訊息">
      {drafts && [...drafts].map(([id, text]) => (
        <div className="neo-queued" key={id}>
          <span title={text}>已取回 · {text}</span>
          <button type="button" className="neo-action" disabled={!take}
            title={take ? '放入輸入框' : '先送出或清空目前的草稿'}
            onClick={() => { if (take?.(text)) held.change(owner, id) }}>
            <CornerUpLeft size={13} />放入輸入框
          </button>
          <button type="button" className="neo-icon" title="捨棄已取回的訊息" aria-label="捨棄已取回的訊息"
            onClick={() => held.change(owner, id)}><X size={14} /></button>
        </div>
      ))}
      {queued.length > 2 && (
        <button type="button" className="neo-queue-fold" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          <ChevronDown size={14} />
          {uiText('排隊訊息 · {count}', { count: queued.length })}
        </button>
      )}
      {(hidden ? queued.slice(0, 1) : queued).map((item) => {
        const teammate = isTeammateNotice(item)
        const cancel = teammate ? '取消等待整理' : '取消排隊'
        const names = item.referenceNames ?? item.references?.map((ref) => ref.name)
        const locked = disabled || !birth || busy?.has(item.inputId)
        return (
          <div className="neo-queued" key={item.inputId}>
            <span title={teammate ? undefined : item.text}>
              {teammate ? '隊友已回報，等待主代理整理。' : item.origin?.kind === 'goal' ? '繼續執行目標' : (
                <>
                  排隊中{item.selection ? ' · ' + modelText(item.selection) : ''}
                  {item.images?.length ? ' · ' + item.images.length + ' 張圖片' : ''} · {item.text}
                  {names?.length ? ' · ' + names.join('、') : ''}
                </>
              )}
            </span>
            {canWithdraw(item) && (
              <button type="button" className="neo-icon" disabled={locked || !take}
                title={take ? '取回編輯' : '先送出或清空目前的草稿'} aria-label="取回編輯"
                onClick={() => void withdraw(item, true)}><SquarePen size={14} /></button>
            )}
            <button type="button" className="neo-icon" title={cancel} aria-label={cancel}
              disabled={locked} onClick={() => void withdraw(item, false)}><X size={14} /></button>
          </div>
        )
      })}
    </section>
  )
}

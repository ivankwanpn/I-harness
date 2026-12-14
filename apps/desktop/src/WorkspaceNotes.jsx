import React, { useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'

export function WorkspaceNotes({ bridge, sessionId }) {
  const [notes, setNotes] = useState([]),
    [query, setQuery] = useState(''),
    [filter, search] = useState('')
  const [draft, edit] = useState(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const [revision, refresh] = useState(0),
    [removing, confirmRemove] = useState(false)
  const life = useRef(0)
  useEffect(
    () => () => {
      life.current++
    },
    [],
  )
  useEffect(() => {
    let active = true
    const stop = bridge.onEvent((n) => {
      if (n.type === 'notes/changed') refresh((i) => i + 1)
    })
    void bridge.request('notes/list', { sessionId, query: filter }).then(
      (rows) => {
        if (active) setNotes(rows)
      },
      (e) => {
        if (active) setError(e.message)
      },
    )
    return () => {
      active = false
      stop()
    }
  }, [bridge, sessionId, filter, revision])
  async function action(kind, params, accept) {
    if (busy) return
    const ticket = life.current
    setBusy(true)
    setError('')
    try {
      const v = await bridge.request(kind, { sessionId, ...params })
      if (life.current === ticket) accept(v)
    } catch (e) {
      if (life.current === ticket) setError(e.message)
    } finally {
      if (life.current === ticket) setBusy(false)
    }
  }
  const back = () => {
    edit(null)
    confirmRemove(false)
  }
  return (
    <div className="neo-side-content neo-feature-form">
      {draft ? (
        <>
          <label>
            標題
            <input value={draft.title} onChange={(e) => edit({ ...draft, title: e.target.value })} />
          </label>
          <label>
            筆記內容
            <textarea
              rows={7}
              value={draft.body}
              onChange={(e) => edit({ ...draft, body: e.target.value })}
            />
          </label>
          <div className="neo-price-actions">
            <button
              type="button"
              disabled={busy || !draft.body.trim() || !draft.title.trim()}
              onClick={() =>
                action(
                  'notes/save',
                  { id: draft.id, expectedRevision: draft.revision, title: draft.title, body: draft.body },
                  back,
                )
              }
            >
              儲存
            </button>
            <button type="button" disabled={busy} onClick={back}>
              取消
            </button>
            {draft.revision && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  removing
                    ? action('notes/remove', { id: draft.id, expectedRevision: draft.revision }, back)
                    : confirmRemove(true)
                }
              >
                {removing ? '確認刪除筆記' : '刪除'}
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              search(query.trim())
            }}
          >
            <label>
              搜尋工作區筆記
              <input value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            <button type="submit">搜尋</button>
          </form>
          <button
            type="button"
            onClick={() => {
              setError('')
              edit({ id: crypto.randomUUID(), revision: null, title: '', body: '' })
            }}
          >
            <Plus size={15} />
            新增筆記
          </button>
          {notes.length === 0 ? (
            <p>{filter ? '沒有相符筆記。' : '此工作區目前沒有筆記。'}</p>
          ) : (
            <ul>
              {notes.map((n) => (
                <li key={n.id}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      action('notes/read', { id: n.id }, (v) => {
                        if (v) edit(v)
                        else setError('筆記已移除。')
                      })
                    }
                  >
                    {n.title}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}

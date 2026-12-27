import React, { useEffect, useRef, useState } from 'react'
import { Plus, CalendarClock, Bell, Clock3 } from 'lucide-react'
import { WorkModelControl } from './WorkControls.jsx'
import { useSettingsChanges } from './SettingsLeave.jsx'
const statuses = { active: '啟用中', paused: '已暫停', finished: '已完成', deleted: '已刪除' }
const delivery = {
  planned: '已排定',
  claimed: '受理中',
  acknowledged: '已交付',
  uncertain: '交付待核對',
  abandoned: '已放棄',
  'retry-authorized': '等候重試',
  cancelled: '已取消',
}
function localTime(at) {
  return new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
export function AutomationSettings({ bridge, view, choice }) {
  const [list, setList] = useState({ rows: null, error: '', loading: true }),
    [modelError, reportModelError] = useState(''),
    [editing, edit] = useState(false),
    [text, write] = useState(''),
    [kind, type] = useState('reminder'),
    [interval, repeat] = useState(''),
    [at, date] = useState(''),
    [selected, model] = useState(choice ?? null),
    [routes, setRoutes] = useState([]),
    [busy, work] = useState(false),
    [error, issue] = useState(''),
    [v, refresh] = useState(0),
    [deleting, confirm] = useState(null),
    [modelsVersion, refreshModels] = useState(0)
  const { rows, error: listError, loading } = list
  const unavailable = busy || loading || Boolean(listError)
  const intent = useRef(null)
  const initialTime = useRef('')
  useSettingsChanges(editing && Boolean(text.trim() || interval || at !== initialTime.current || kind !== 'reminder'), editing && busy)
  useEffect(() => {
    let live = true
    const off = bridge.onEvent((e) => {
      if (e.type === 'automations/changed') refresh((n) => n + 1)
    })
    setList((prev) => ({ ...prev, loading: true }))
    bridge.request('automations/list').then(
      (r) => {
        if (live)
          setList({ rows: r.filter((row) => row.state.status !== 'deleted'), error: '', loading: false })
      },
      (e) => {
        if (!live) return
        confirm(null)
        setList((prev) => ({ ...prev, error: e.message || '無法讀取排程。', loading: false }))
      },
    )
    return () => {
      live = false
      off()
    }
  }, [bridge, v])
  useEffect(() => {
    if (!editing || kind !== 'coding-request') return
    let live = true
    const off = bridge.onEvent((e) => {
      if (e.type === 'models/changed') {
        setRoutes([])
        refreshModels((i) => i + 1)
      }
    })
    setRoutes([])
    reportModelError('')
    bridge.request('models', { refresh: modelsVersion > 0 }).then(
      (r) => {
        if (live) {
          setRoutes(r.choices)
          model((m) => m ?? r.preferred)
        }
      },
      (e) => {
        if (live) reportModelError(e.message || '無法取得工作模型。')
      },
    )
    return () => {
      live = false
      off()
    }
  }, [bridge, editing, kind, modelsVersion])
  async function run(f) {
    if (busy) return
    work(true)
    issue('')
    try {
      await f()
      refresh((n) => n + 1)
      confirm(null)
    } catch (e) {
      issue(e.message)
    } finally {
      work(false)
    }
  }
  function create() {
    if (!view || !text.trim() || (kind === 'coding-request' && !available)) return
    return run(async () => {
      const instant = new Date(at)
      if (!at || !Number.isFinite(+instant) || localTime(+instant) !== at)
        throw Error('請選擇有效的本機日期和時間。')
      const due = instant.toISOString(),
        minutes = Number(interval),
        timing = interval
          ? { kind: 'interval', firstDueAt: due, intervalMs: minutes * 60000 }
          : { kind: 'once', dueAt: due }
      if (
        interval &&
        (!Number.isSafeInteger(minutes * 60000) || !Number.isSafeInteger(minutes) || minutes < 1)
      )
        throw Error('請選擇有效的分鐘間隔。')
      const data = {
          sessionId: view.sessionId,
          input: { kind, text },
          timing,
          ...(kind === 'coding-request' && {
            selection: {
              profile: selected.profile ?? null,
              model: selected.model,
              ...(selected.reasoningEffort && { reasoningEffort: selected.reasoningEffort }),
            },
          }),
        },
        signature = JSON.stringify(data)
      if (intent.current?.signature !== signature) intent.current = { id: crypto.randomUUID(), signature }
      await bridge.request('automations/create', { ...data, id: intent.current.id })
      edit(false)
    })
  }
  const change = (row, action) =>
    run(() => bridge.request('automations/change', { id: row.state.id, version: row.state.version, action }))
  const available =
    selected && routes.some((r) => r.profile === selected.profile && r.model === selected.model)
  function start() {
    intent.current = null
    confirm(null)
    write('')
    repeat('')
    initialTime.current = localTime(Date.now() + 10 * 60000)
    date(initialTime.current)
    type('reminder')
    setRoutes([])
    reportModelError('')
    model(choice ?? null)
    edit(true)
    issue('')
  }
  return (
    <div className="neo-feature-form neo-automations">
      <div className="neo-pref-toolbar">
        <p>在指定會話接收提醒，或安排模型執行唯讀任務。</p>
        {!editing && (
          <button type="button" className="neo-pref-primary" disabled={!view || busy} onClick={start}>
            <Plus size={15} />
            新增排程
          </button>
        )}
      </div>
      {!view && <small>請先開啟要接收提醒或任務的會話。</small>}
      {error && <p role="alert">{error}</p>}
      {editing && (
        <form
          className="neo-pref-card neo-pref-form"
          aria-busy={busy}
          inert={busy || undefined}
          onSubmit={(e) => {
            e.preventDefault()
            create()
          }}
        >
          <div className="neo-pref-subhead">
            <h4>新增排程</h4>
            <span className="neo-pref-tag">會話 · {view?.title || view?.sessionId}</span>
          </div>
          <label>
            排程類型
            <select disabled={busy} value={kind} onChange={(e) => type(e.target.value)}>
              <option value="reminder">提醒（不使用模型）</option>
              <option value="coding-request">唯讀模型任務</option>
            </select>
          </label>
          <label>
            {kind === 'reminder' ? '提醒內容' : '任務說明'}
            <textarea
              disabled={busy}
              required
              rows={3}
              value={text}
              onChange={(e) => write(e.target.value)}
            />
          </label>
          <label>
            本機時間
            <input
              type="datetime-local"
              disabled={busy}
              required
              value={at}
              onChange={(e) => date(e.target.value)}
            />
          </label>
          <label>
            重複間隔（分鐘）
            <input
              type="number"
              disabled={busy}
              min="1"
              step="1"
              value={interval}
              placeholder="留空只執行一次"
              onChange={(e) => repeat(e.target.value)}
            />
          </label>
          {kind === 'coding-request' && (
            <>
              <WorkModelControl
                routes={routes}
                current={selected}
                select={model}
                refresh={() => refreshModels((i) => i + 1)}
              />
              {modelError ? (
                <div className="neo-price-actions">
                  <small role="alert">{modelError}</small>
                  <button type="button" onClick={() => refreshModels((i) => i + 1)}>
                    重新讀取模型
                  </button>
                </div>
              ) : selected && !available ? (
                <small role="status">請選擇目前可用的模型。</small>
              ) : null}
              <small>
                {available && (selected.profile ?? '直接連線') + ' · '}
                每次到期都可能使用上列模型的額度。提醒不會發送模型請求。
              </small>
            </>
          )}
          <div className="neo-price-actions">
            <button
              className="neo-pref-primary"
              type="submit"
              disabled={busy || !view || !text.trim() || (kind === 'coding-request' && !available)}
            >
              建立排程
            </button>
            <button type="button" disabled={busy} onClick={() => edit(false)}>
              取消
            </button>
          </div>
        </form>
      )}
      <div className="neo-pref-subhead">
        <h4>工作區排程</h4>
        <small>依本機時間顯示</small>
      </div>
      {listError && (
        <div className="neo-pref-toolbar">
          <p role="alert">
            {listError} {rows?.length ? '下方是上次讀取的結果。' : ''}
          </p>
          <button type="button" disabled={loading} onClick={() => refresh((n) => n + 1)}>
            {loading ? '重新讀取中…' : '重新讀取排程'}
          </button>
        </div>
      )}
      {rows === null ? (
        !listError && <p role="status">正在讀取排程…</p>
      ) : !rows.length ? (
        !listError && (
          <div className="neo-pref-empty neo-pref-card">
            <CalendarClock size={21} />
            <strong>這個工作區還沒有排程</strong>
            <span>你可以先建立一則不使用模型的提醒。</span>
          </div>
        )
      ) : (
        <ul className="neo-schedule-list">
          {rows.map((r) => {
            const s = r.state,
              d = s.delivery,
              selectedForDeletion = deleting?.id === s.id && deleting.version === s.version
            return (
              <li key={s.id} className="neo-pref-card">
                <div className="neo-schedule-item">
                  <span className="neo-pref-symbol">
                    {s.input.kind === 'reminder' ? <Bell size={17} /> : <CalendarClock size={17} />}
                  </span>
                  <div>
                    <strong>{s.input.text}</strong>
                    <p>
                      {s.input.kind === 'reminder'
                        ? '提醒'
                        : [r.anchor?.selection?.profile ?? '直接連線', r.anchor?.selection?.model]
                            .filter(Boolean)
                            .join(' · ')}{' '}
                      · {s.timing.kind === 'once' ? '單次' : '每 ' + s.timing.intervalMs / 60000 + ' 分鐘'}
                    </p>
                    {s.nextSlot && (
                      <small>
                        <Clock3 size={13} /> 下次執行　{new Date(s.nextSlot).toLocaleString()}
                      </small>
                    )}
                  </div>
                  <span className="neo-pref-status" data-active={s.status === 'active'}>
                    {statuses[s.status]}
                  </span>
                </div>
                <footer>
                  {d && (
                    <small>
                      {delivery[d.status]} · {new Date(d.slot).toLocaleString()} {d.reason ?? ''}
                    </small>
                  )}
                  <div className="neo-price-actions">
                    {s.status === 'active' && (
                      <button type="button" disabled={unavailable} onClick={() => change(r, 'pause')}>
                        暫停
                      </button>
                    )}
                    {s.status === 'paused' && (
                      <button disabled={unavailable} onClick={() => change(r, 'resume')}>
                        恢復
                      </button>
                    )}
                    {d?.status === 'uncertain' && (
                      <>
                        <button disabled={unavailable} onClick={() => change(r, 'authorize-retry')}>
                          以原身分重試
                        </button>
                        <button disabled={unavailable} onClick={() => change(r, 'abandon')}>
                          略過這次
                        </button>
                      </>
                    )}
                    <button
                      className={selectedForDeletion ? 'neo-pref-danger' : ''}
                      disabled={unavailable}
                      onClick={() =>
                        selectedForDeletion ? change(r, 'delete') : confirm({ id: s.id, version: s.version })
                      }
                    >
                      {selectedForDeletion ? '確認刪除' : '刪除'}
                    </button>
                    {selectedForDeletion && <button onClick={() => confirm(null)}>保留</button>}
                  </div>
                </footer>
              </li>
            )
          })}
        </ul>
      )}
      <p className="neo-pref-note">
        工作台開啟期間才會派送排程。重新啟動時，循環工作只補最近一次到期的項目。
      </p>
    </div>
  )
}

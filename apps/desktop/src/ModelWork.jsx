import React, { useEffect, useRef, useState } from 'react'
import { jobName, jobStatus } from './BackgroundJobs.jsx'
import { preferredWorkModel, ReviewFiles, WorkModelControl } from './WorkControls.jsx'
import { TeamPanel } from './TeamPanel.jsx'

const routeKey = (m) => JSON.stringify([m.profile ?? null, m.model])
const cutKey = (c) => JSON.stringify([c.sourceSessionId, c.inputId, c.end, c.messageIndex ?? null])
const boundary = (c) => ({
  sourceSessionId: c.sourceSessionId,
  inputId: c.inputId,
  end: c.end,
  ...(Number.isSafeInteger(c.messageIndex) && c.messageIndex >= 0 && { messageIndex: c.messageIndex }),
})
function readIntent(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key)),
      r = v?.request
    if (
      typeof v?.signature !== 'string' ||
      typeof r?.operationId !== 'string' ||
      !['review', 'summary'].includes(r.kind) ||
      typeof r.selection?.model !== 'string' ||
      !(r.selection.profile === null || typeof r.selection.profile === 'string')
    )
      return null
    if (
      r.kind === 'review' &&
      (typeof r.brief !== 'string' || !Array.isArray(r.files) || r.files.some((f) => typeof f !== 'string'))
    )
      return null
    if (
      r.kind === 'summary' &&
      (!r.through ||
        typeof r.through.sourceSessionId !== 'string' ||
        typeof r.through.inputId !== 'string' ||
        !Number.isSafeInteger(r.through.end) ||
        (r.through.messageIndex !== undefined &&
          (!Number.isSafeInteger(r.through.messageIndex) || r.through.messageIndex < 0)))
    )
      return null
    return v
  } catch {
    return null
  }
}

export function ModelWork({
  bridge,
  view,
  scope,
  choice,
  showReceipt,
  stop,
  workShortcut,
  showRelations,
  approval,
}) {
  const id = view.sessionId,
    storageKey = JSON.stringify(['neo-model-work', scope, id])
  const [previous, remember] = useState(() => readIntent(storageKey))
  const saved = previous?.request
  const [preferred] = useState(() => preferredWorkModel(scope))
  const initialChoice = saved?.selection ?? preferred ?? choice
  const [mode, setMode] = useState(saved?.purpose === 'coding' ? 'coding' : (saved?.kind ?? 'review')),
    [brief, describe] = useState(saved?.brief ?? ''),
    [paths, setPaths] = useState(saved?.files ?? [])
  const [explore, setExplore] = useState(
    () => Number.isSafeInteger(saved?.maxModelAttempts) && saved.maxModelAttempts >= 2,
  )
  const [attempts, setAttempts] = useState(() => saved?.maxModelAttempts?.toString() ?? '3')
  const multi = mode === 'review' && explore
  const limitValid = /^\d+$/.test(attempts) && Number.isSafeInteger(Number(attempts)) && Number(attempts) >= 2
  const [picked, selectModel] = useState(initialChoice ? routeKey(initialChoice) : '')
  const [effort, setEffort] = useState(initialChoice?.reasoningEffort ?? '')
  const [cut, chooseCut] = useState(saved?.through ? cutKey(saved.through) : ''),
    [limit, setLimit] = useState(saved?.maxSummaryBytes?.toString() ?? '')
  const [ctx, setContext] = useState(null),
    [routes, setRoutes] = useState([]),
    [error, issue] = useState(''),
    [busy, setBusy] = useState(false)
  const [retryOf, setRetry] = useState(saved?.retryOf ?? ''),
    [refresh, update] = useState(0)
  const [restoredCut, restoreCut] = useState(saved?.through),
    [modelError, setModelError] = useState('')
  const [reviewRevision, selectRevision] = useState(saved?.revision ?? null)
  useEffect(() => {
    if (workShortcut) {
      setMode(workShortcut.mode)
      setRetry('')
    }
  }, [workShortcut])
  const lock = useRef(false),
    epoch = useRef(0)
  useEffect(
    () => () => {
      epoch.current++
    },
    [],
  )
  useEffect(() => {
    let active = true
    bridge
      .request('model-work/context', { sessionId: id })
      .then((context) => {
        if (!active) return
        setContext(context)
        chooseCut((current) => current || (context.cuts[0] ? cutKey(context.cuts[0]) : ''))
        selectRevision((current) => current ?? context.revision ?? null)
      })
      .catch((e) => {
        if (active) issue(e.message)
      })
    bridge
      .request('models')
      .then((models) => {
        if (!active) return
        setRoutes(models.choices)
        setModelError('')
        const preferred = choice ?? models.preferred
        if (preferred) selectModel((current) => current || routeKey(preferred))
      })
      .catch(() => {
        if (active) {
          setRoutes([])
          setModelError('目前無法載入模型清單。仍可查閱工作收據與已完成的摘要。')
        }
      })
    return () => {
      active = false
    }
  }, [bridge, id, refresh])
  const route = routes.find((r) => routeKey(r) === picked)
  const items = (view.jobs ?? []).filter((j) => ['review', 'summary'].includes(j.kind))
  const requested = restoredCut
  const cuts = ctx?.cuts ?? []
  const currentCut =
    cuts.find((c) => cutKey(c) === cut) ?? (requested && cutKey(requested) === cut ? requested : null)
  async function act(fn) {
    if (lock.current) return
    const seq = epoch.current
    lock.current = true
    setBusy(true)
    issue('')
    try {
      await fn(() => epoch.current === seq)
    } catch (e) {
      if (epoch.current === seq) issue(e.message)
    } finally {
      if (epoch.current === seq) setBusy(false)
      lock.current = false
    }
  }
  async function start(e) {
    e.preventDefault()
    await act(async (live) => {
      if (!route) throw Error('請明確選擇本次模型。')
      if (multi && (!paths.length || !limitValid)) throw Error('請選擇檔案，並將請求次數設為至少 2 次。')
      const selection = {
        profile: route.profile ?? null,
        model: route.model,
        ...(effort && { reasoningEffort: effort }),
      }
      const payload =
        mode !== 'summary'
          ? {
              kind: 'review',
              ...(mode === 'coding' && { purpose: 'coding' }),
              ...(multi && { maxModelAttempts: Number(attempts) }),
              selection,
              brief,
              files: paths,
              ...(ctx?.revision && { revision: reviewRevision }),
            }
          : {
              kind: mode,
              selection,
              through: boundary(currentCut),
              ...(limit && { maxSummaryBytes: Number(limit) }),
              ...(retryOf && { retryOf }),
            }
      const signature = JSON.stringify(payload),
        intent = {
          signature,
          request: {
            ...payload,
            operationId:
              previous?.signature === signature ? previous.request.operationId : crypto.randomUUID(),
          },
        }
      // A lost window reply must still leave the original request available for recovery.
      localStorage.setItem(storageKey, JSON.stringify(intent))
      remember(intent)
      const job = await bridge.request('model-work/start', { sessionId: id, request: intent.request })
      if (live()) {
        const received = { ...intent, jobId: job.id }
        localStorage.setItem(storageKey, JSON.stringify(received))
        remember(received)
        update((n) => n + 1)
      }
    })
  }
  const apply = (key) =>
    act(async (live) => {
      const selected = await bridge.request('model-work/select', {
        sessionId: id,
        key,
        version: ctx.selected.version,
      })
      if (live()) setContext((s) => ({ ...s, selected }))
    })
  const more = () =>
    act(async (live) => {
      const next = await bridge.request('model-work/context', { sessionId: id, before: ctx.nextBefore })
      if (live()) setContext((s) => ({ ...s, cuts: [...s.cuts, ...next.cuts], nextBefore: next.nextBefore }))
    })
  return (
    <div className="neo-side-content neo-feature-form neo-model-work">
      <button type="button" className="neo-action" onClick={showRelations}>
        查看相關會話
      </button>
      <div className="neo-work-kinds" role="group" aria-label="工作類型">
        {[
          ['review', '唯讀審閱'],
          ...(ctx?.revision && view.writable ? [['coding', '編輯建議']] : []),
          ['summary', '歷史摘要'],
          ['team', '團隊協作'],
        ].map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={mode === key}
            onClick={() => {
              setMode(key)
              setRetry('')
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {modelError && <small role="status">{modelError}</small>}
      {mode === 'team' ? (
        <TeamPanel
          key={id}
          bridge={bridge}
          view={view}
          ctx={ctx}
          routes={routes}
          choice={choice ?? route}
          approval={approval}
          focusJob={workShortcut?.job}
          showReceipt={showReceipt}
          refresh={() => update((n) => n + 1)}
        />
      ) : (
        <form onSubmit={start}>
          {!modelError && routes.length > 0 && picked && !route && (
            <small role="status">先前選擇的工作模型目前不在清單內。請重新選擇模型。</small>
          )}
          {mode !== 'summary' ? (
            <>
              <label>
                {mode === 'coding' ? '希望如何修改' : '審閱說明'}
                <textarea required value={brief} rows={3} onChange={(e) => describe(e.target.value)} />
              </label>
              <ReviewFiles
                bridge={bridge}
                id={id}
                paths={paths}
                change={setPaths}
                revision={reviewRevision}
                sourceChanged={() => {
                  issue('檔案清單已更新。請先確認目前的提案版本，再選取檔案。')
                  update((n) => n + 1)
                }}
              />
              {mode === 'coding' ? (
                <small>所選模型會收到說明和所選檔案全文。建議先寫入獨立提案，檢閱後才能採納。</small>
              ) : (
                <div className="neo-review-mode">
                  <label className="neo-review-choice">
                    <input type="checkbox" checked={explore} onChange={(e) => setExplore(e.target.checked)} />
                    多步審閱
                  </label>
                  {multi && (
                    <label className="neo-review-requests">
                      最多請求
                      <input
                        aria-label="最多模型請求次數"
                        type="number"
                        required
                        min="2"
                        step="1"
                        value={attempts}
                        onChange={(e) => setAttempts(e.target.value)}
                      />
                      次
                    </label>
                  )}
                  <small>
                    {multi
                      ? !paths.length
                        ? '請先選檔案，讓模型在本次快照內搜尋及讀取。'
                        : '只傳檔案清單與說明，模型再按需讀取所選內容。重試也計入次數，每次請求可能收費。'
                      : '一次送出說明和所選檔案的完整內容。'}
                  </small>
                </div>
              )}
              {ctx?.revision && reviewRevision !== ctx.revision && (
                <button type="button" onClick={() => selectRevision(ctx.revision)}>
                  使用目前提案版本
                </button>
              )}
            </>
          ) : (
            <>
              <label>
                摘要包含到哪一輪
                <select
                  required
                  value={cut}
                  onChange={(e) => {
                    chooseCut(e.target.value)
                    setRetry('')
                  }}
                >
                  <option value="">選擇已完成的回合</option>
                  {requested && cutKey(requested) === cut && !cuts.some((c) => cutKey(c) === cut) && (
                    <option value={cut}>原切點 · {requested.inputId}</option>
                  )}
                  {cuts.map((c) => (
                    <option key={cutKey(c)} value={cutKey(c)}>
                      {c.label || c.inputId} · {c.end}
                    </option>
                  ))}
                </select>
              </label>
              {ctx?.nextBefore != null && (
                <button type="button" disabled={busy} onClick={more}>
                  載入更早的回合
                </button>
              )}
              <small>從會話開頭到所選回答的原文及工具紀錄將送給所選模型。</small>
              <details className="neo-work-advanced">
                <summary>進階選項</summary>
                <label>
                  摘要位元組預算（選填）
                  <input
                    type="number"
                    min="1"
                    value={limit}
                    onChange={(e) => {
                      setLimit(e.target.value)
                      setRetry('')
                    }}
                  />
                </label>
              </details>
              {retryOf && (
                <small>
                  重試原工作 {retryOf.slice(0, 10)}{' '}
                  <button type="button" onClick={() => setRetry('')}>
                    取消重試
                  </button>
                </small>
              )}
            </>
          )}
          <div className="neo-work-submit">
            <WorkModelControl
              routes={routes}
              current={
                route
                  ? { ...route, reasoningEffort: effort || undefined }
                  : initialChoice && routeKey(initialChoice) === picked
                    ? initialChoice
                    : null
              }
              error={modelError}
              refresh={() => update((n) => n + 1)}
              select={(m) => {
                selectModel(routeKey(m))
                setEffort(m.reasoningEffort ?? '')
                setRetry('')
              }}
            />
            <div className="neo-price-actions">
              <button
                type="submit"
                disabled={
                  busy ||
                  !ctx ||
                  !route ||
                  (mode !== 'summary' ? !brief.trim() : !currentCut) ||
                  (multi && (!paths.length || !limitValid)) ||
                  (mode === 'coding' &&
                    (!view.writable || !paths.length || !ctx?.revision || reviewRevision !== ctx.revision))
                }
              >
                {busy
                  ? '處理中…'
                  : mode === 'review'
                    ? multi
                      ? '啟動多步審閱'
                      : '啟動唯讀審閱'
                    : mode === 'coding'
                      ? '建立編輯建議'
                      : '建立歷史摘要'}
              </button>
            </div>
          </div>
          {previous && (
            <details className="neo-work-advanced">
              <summary>上次操作</summary>
              <div className="neo-price-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    act(async (live) => {
                      const found = await bridge.request('model-work/lookup', {
                        sessionId: id,
                        operationId: previous.request.operationId,
                      })
                      if (live()) {
                        if (found) showReceipt(found.id)
                        else issue('尚未找到原操作的受理紀錄。')
                      }
                    })
                  }
                >
                  查回原收據
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    localStorage.removeItem(storageKey)
                    remember(null)
                    setRetry('')
                  }}
                >
                  另起一次工作
                </button>
              </div>
            </details>
          )}
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {mode !== 'team' && (ctx?.selected.summary || ctx?.selected.issue) && (
        <div className="neo-active-summary">
          <small>
            {ctx.selected.summary
              ? '已選作後續回合的摘要 · ' + ctx.selected.summary.source.turnCount + ' 個回合'
              : '摘要來源已變更，使用原歷史選取。'}
          </small>
          <button type="button" disabled={busy} onClick={() => apply(null)}>
            恢復原歷史選取
          </button>
        </div>
      )}
      {mode !== 'team' && items.length > 0 && (
        <section className="neo-work-recent">
          <h3>近期工作</h3>
          <ul className="neo-model-jobs">
            {items.map((job) => (
              <li key={job.id}>
                <button type="button" onClick={() => showReceipt(job.id)}>
                  {jobName(job)} ·{' '}
                  {job.kind === 'summary' &&
                  job.status === 'completed' &&
                  job.originalJob &&
                  !job.usageRecorded
                    ? '重用既有摘要'
                    : jobStatus(job)}{' '}
                  · {job.binding.model}
                  {job.maxModelAttempts && (
                    <span>
                      {' '}
                      · 已記錄 {job.modelAttempts ?? 0} / {job.maxModelAttempts} 次
                    </span>
                  )}
                </button>
                <small>
                  {job.title ||
                    (job.createdAt
                      ? new Date(job.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                      : '')}
                </small>
                {job.kind === 'summary' &&
                  job.status === 'completed' &&
                  ctx &&
                  ctx.selected.summary?.key !== job.summaryKey && (
                    <button disabled={busy} type="button" onClick={() => apply(job.summaryKey)}>
                      套用於後續回合
                    </button>
                  )}
                {job.kind === 'summary' &&
                  job.status !== 'completed' &&
                  ['failed', 'unconfirmed', 'incomplete', 'stopped'].includes(job.status) && (
                    <button
                      type="button"
                      onClick={() => {
                        setMode('summary')
                        restoreCut(job.through)
                        chooseCut(cutKey(job.through))
                        selectModel(routeKey(job.binding))
                        setEffort(job.binding.reasoningEffort ?? '')
                        setLimit(job.maxSummaryBytes?.toString() ?? '')
                        setRetry(job.originalJob ?? job.id)
                      }}
                    >
                      選取重試來源
                    </button>
                  )}
                {job.owned &&
                  !['completed', 'stopped', 'failed', 'unconfirmed', 'incomplete'].includes(job.status) && (
                    <button type="button" onClick={() => stop(job.id)}>
                      停止工作
                    </button>
                  )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

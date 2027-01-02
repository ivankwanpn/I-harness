import { uiText } from './ui-language.mjs'
import React, { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, FileDiff, Undo2, RefreshCw } from 'lucide-react'
import { ReviewDiff } from './ReviewDiff.jsx'
import { ProposalDecision } from './ProposalDecision.jsx'
import { WorkspaceRestore } from './WorkspaceRestore.jsx'
import { conversationFiles } from './conversation-files.mjs'
import { lastDirectoryEdit, turnAnchor, turnTab } from './turn-locator.mjs'

const Reviews = createContext(null)
const noRefresh = { epoch: 0, refresh() {} }
export function useReviewRefresh() {
  return useContext(Reviews)?.reviewRefresh ?? noRefresh
}
const format = (n) => n.toLocaleString()
// Workspace turns keep their step-by-step edit receipts; proposal turns diff
// the first parent against the last revision. Label the two truthfully.
const isRecordedEdits = (data) => data?.source === 'workspace'
const recordedEditsHint = () => uiText('依每次已記錄的編輯加總，非檔案最終淨變更')
const readError = (error) => error?.message || error?.code || uiText('無法讀取')

// The chip, a mounted historical row and its open sidebar share one in-flight proof.
// Drop obsolete work when a long virtual list is scrolled or a new write arrives.
function reviewReads(bridge, sessionId) {
  const pending = new Map()
  let active = 0
  function run() {
    for (const [key, item] of pending) {
      if (active >= 2) break
      if (item.running) continue
      if (!item.listeners.size) {
        pending.delete(key)
        continue
      }
      active++
      item.running = true
      void bridge
        .request(item.method, { sessionId, ...item.anchor })
        .then(
          (data) => {
            for (const notify of item.listeners) notify({ data, key })
          },
          (error) => {
            for (const notify of item.listeners) notify({ error: readError(error), key })
          },
        )
        .finally(() => {
          active--
          pending.delete(key)
          run()
        })
    }
  }
  return (key, method, anchor, notify) => {
    if (!pending.has(key)) pending.set(key, { method, anchor, listeners: new Set() })
    const item = pending.get(key)
    item.listeners.add(notify)
    run()
    return () => item.listeners.delete(notify)
  }
}

export function TurnReviews({ bridge, view, tabs, children }) {
  const [epoch, changeEpoch] = useState(0)
  const [target, setTarget] = useState(null)
  const reviewRefresh = useMemo(
    () => ({
      epoch,
      refresh: () => changeEpoch((n) => n + 1),
      target: target?.birth === view?.birth ? target : null,
      openRoot: (sourceId) => setTarget({ birth: view?.birth, sourceId }),
    }),
    [epoch, target, view?.birth],
  )
  useEffect(() => {
    if (!view?.hasProjectSources) return
    return bridge.onEvent((event) => {
      if (event.type === 'navigation/changed') changeEpoch((n) => n + 1)
    })
  }, [bridge, view?.hasProjectSources])
  const [focus, setFocus] = useState(null)
  const [undo, setUndo] = useState(null)
  const [restore, setRestore] = useState(null)
  const sessionId = view?.sessionId,
    birth = view?.birth
  const reads = useMemo(
    () => reviewReads(bridge, sessionId),
    [bridge, sessionId, birth, view?.selectionVersion],
  )
  const expanded = useMemo(() => new Set(), [sessionId, birth])
  const toolEdits = useMemo(() => {
    const edits = new Map(), latest = new Map()
    for (const row of view?.records ?? []) {
      const f = row.fact
      if (row.changeRevision) latest.set(f.start, row.changeRevision)
      if (f.type === 'tool/result' && row.changeRevision === row.revision && row.editTargets?.length)
        edits.set(row.revision, row)
    }
    return { edits, latest }
  }, [view?.records])
  const busy = Boolean(view?.live || view?.unconfirmed || view?.pending?.length)
  const lastChange =
    view?.live?.changeRevision ?? view?.records?.findLast((r) => r.changeRevision)?.changeRevision
  const tip = view?.lastProposalRevision ?? view?.lastRenameRevision
  const current =
    undo?.birth === birth && undo?.sessionId === sessionId && undo?.reads === reads ? undo : null
  const access = conversationFiles(view)
  const writable = access.editSnapshot && !busy
  const canRestore = access.editDirectory && !busy
  const value = useMemo(
    () => ({
      bridge,
      sessionId,
      birth,
      reads,
      toolEdits,
      focus,
      liveStart: view?.live?.start,
      lastChange,
      writable,
      canRestore,
      restoreFile: (request) => setRestore({ reads, request }),
      expanded,
      reviewRefresh,
      allChanges: () => tabs.show('changes'),
      remembered: (tab) => tabs.turnPath?.(tab),
      remember: (tab, path) => tabs.rememberTurn?.(tab, path),
      proposalVersion: JSON.stringify([
        view?.lastProposalRevision,
        view?.lastRenameRevision,
        epoch,
      ]),
      open(anchor, path, version) {
        const tab = turnTab(anchor)
        setFocus({ tab, path, version })
        tabs.show(tab)
        if (path) tabs.rememberTurn?.(tab, path)
      },
      rewind(data) {
        setUndo({ sessionId, birth, reads, revision: data.revision, target: data.parent, tip, lastChange })
      },
    }),
    [
      bridge,
      sessionId,
      birth,
      reads,
      toolEdits,
      focus,
      view?.live?.start,
      lastChange,
      writable,
      canRestore,
      view?.lastProposalRevision,
      view?.lastRenameRevision,
      view?.hasProjectSources,
      epoch,
      tabs,
      tip,
      expanded,
      reviewRefresh,
    ],
  )
  return (
    <Reviews.Provider value={value}>
      {children}
      {restore?.reads === reads && (
        <WorkspaceRestore
          bridge={bridge}
          request={restore.request}
          enabled={canRestore}
          close={() => setRestore(null)}
          onRestored={reviewRefresh.refresh}
        />
      )}
      {current && (
        <ProposalDecision
          bridge={bridge}
          sessionId={sessionId}
          revision={current.revision}
          target={current.target}
          writable={writable && current.tip === tip && current.lastChange === lastChange}
          close={() => setUndo(null)}
        />
      )}
    </Reviews.Provider>
  )
}

function useSummary(turn) {
  const ctx = useContext(Reviews)
  const { birth, reads, lastChange, proposalVersion } = ctx
  const { start, inputId } = turn
  const live = ctx.liveStart === start
  const anchor = useMemo(() => ({ birth, start, inputId }), [birth, start, inputId])
  const method = live ? 'turn/changes-live' : 'turn/changes'
  const [revision, reload] = useState(0)
  const retry = () => reload((n) => n + 1)
  const [result, set] = useState()
  const write = live ? lastChange : turn.changeRevision
  const key = JSON.stringify([anchor, method, write, proposalVersion, revision])
  const checkUndo =
    !live && turn.changeRevision != null && ctx.writable && (!lastChange || lastChange === write)
  useEffect(
    () => reads(key, method, anchor, (value) => set({ ...value, reads })),
    [reads, key, method, anchor, checkUndo],
  )
  const current = result?.key === key && result.reads === reads ? result : undefined
  const data = current?.data
  const retrying = !current && revision > 0 && result?.reads === reads && Boolean(result.error)
  const canRewind = Boolean(data?.canRewind && !data.partial && checkUndo)
  return { ctx, anchor, live, method, data, error: current?.error, retry, retrying, canRewind }
}

// The same call ID and path can occur in multiple turns. Match the exact
// result first, then verify its files against the host's turn summary.
export function ToolReviewTargets({ context, children }) {
  const ctx = useContext(Reviews)
  const row = ctx?.toolEdits.edits.get(context.revision)
  const f = row?.fact
  if (!row || context.sessionId !== ctx.sessionId || context.ref !== row.outputRef ||
      context.inputId !== f.inputId || context.name !== row.toolName ||
      context.rowId !== 'tool:' + f.request + ':' + f.callId) return children()
  const turn = { start: f.start, inputId: f.inputId, changeRevision: ctx.toolEdits.latest.get(f.start) }
  const workspace = row.toolName === 'run_code' || row.toolName.endsWith('_workspace_file')
  return <VerifiedTargets turn={turn} workspace={workspace} targets={row.editTargets}>{children}</VerifiedTargets>
}

function VerifiedTargets({ turn, workspace, targets, children }) {
  const { ctx, anchor, data } = useSummary(turn)
  // A combined project review has host-prefixed paths. A relative tool
  // argument alone cannot identify its root, even when the suffix matches.
  if (!data?.version || data.partial || data.unavailableSources !== undefined ||
      workspace !== isRecordedEdits(data) || !data.files?.length) return children()
  const paths = new Set(data.files.filter(file => !file.unconfirmedWrite).map(file => file.path))
  const verified = targets.filter(t => paths.has(t.path))
  if (!verified.length) return children()
  return children(verified.map(target => ({
    ...target,
    link: (
      <button type="button" className="neo-tool-review-link" dir="ltr" key={target.path} title={target.path}
        aria-label={uiText('檢閱本回合的 {path}', { path: target.path })}
        onClick={() => ctx.open(anchor, target.path, data.version)}>
        {target.path}
      </button>
    ),
  })))
}

function ReviewRetry({ live, error, retry }) {
  const description = useId()
  return (
    <div className="neo-turn-issue">
      <span id={description} role={error ? 'alert' : 'status'}>
        {error ?? uiText('載入中…')}
      </span>
      <button
        type="button"
        className={live ? 'neo-live-changes' : 'neo-timeline-source'}
        title={error}
        aria-describedby={description}
        aria-disabled={!error}
        onClick={error ? retry : undefined}
      >
        <RefreshCw size={live ? 13 : 14} />
        {live ? uiText('重新核對本回合變更') : uiText('無法核對回合變更，重試')}
      </button>
    </div>
  )
}

function reviewNotice(data) {
  if (data.unavailableSources) return '部分來源已無法核對，僅顯示可檢閱的變更'
  if (data.partial) return '舊改名紀錄無法確認所屬回合，檢閱完整提案'
  if (data.currentRevision) return uiText('歷史差異。查看目前版本 {revision}', { revision: data.currentRevision.slice(0, 8) })
}

function reviewStatus(data) {
  if (data === undefined) return uiText('載入中…')
  if (data?.unavailableSources) return '此回合的變更來源已無法存取。'
  if (data?.partial) return '舊改名紀錄無法確認所屬回合，請從「檢閱」查看完整提案。'
  return '這個回合沒有檔案差異。'
}

function Counts({ value, hint }) {
  const { insertions, deletions, binary } = value
  if (insertions === null || deletions === null) return <small>二進位</small>
  return (
    <span
      className="neo-diff-stat"
      title={
        binary
          ? '另含 ' + format(binary) + ' 個二進位檔案' + (hint ? ' · ' + hint : '')
          : hint
      }
    >
      <b>+{format(insertions)}</b> <em>−{format(deletions)}</em>
      {binary > 0 && <small>　{format(binary)} 個二進位檔</small>}
    </span>
  )
}
function ChangeFile({ file, choose, selected, hint }) {
  const split = file.path.lastIndexOf('/') + 1
  const label = { A: '新增', D: '刪除', M: '修改', T: '類型變更' }[file.status]
  return (
    <button
      type="button"
      className="neo-change-file"
      title={label + ' · ' + file.path}
      aria-pressed={selected}
      onClick={() => choose(file.path)}
    >
      <span>
        <bdi>{file.path.slice(0, split)}</bdi>
        <bdi>{file.path.slice(split)}</bdi>
      </span>
      {file.restore === 'restored' && <small className="neo-restored">已復原</small>}
      <Counts value={file} hint={hint} />
    </button>
  )
}

export function RecentDirectoryEdits({ view, inline = false }) {
  const ctx = useContext(Reviews)
  const turn = lastDirectoryEdit(view)
  if (!ctx || !turn) return null
  if (inline) return <TurnReview key={turn.start} turn={{ ...turn, birth: ctx.birth }} />
  return <DirectoryEditSummary turn={turn} />
}

// The workspace alone verifies the deduplicated total. Neither the assignment
// hint nor the number of reviewable rows can establish teammate activity.
function teamCounts(data) {
  if (!isRecordedEdits(data) || !data.teamEdits || data.hasUnconfirmedWrites || data.partial) return
  const { total, direct, additional } = data.teamEdits
  const rows = data.statistics?.files
  if (![total, direct, additional, rows].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !total || total !== direct + additional || direct > rows || (!direct && rows)) return
  return data.teamEdits
}

function TeamEditSummary({ team }) {
  return (
    <div className="neo-team-edit-summary">
      <strong>{uiText('本回合共編輯 {total} 個檔案', { total: format(team.total) })}</strong>
      <span>{uiText('主代理 {direct} 個 · 隊友另編輯 {additional} 個', {
        direct: format(team.direct), additional: format(team.additional),
      })}</span>
    </div>
  )
}

function DirectoryEditSummary({ turn }) {
  const { ctx, anchor, data, live } = useSummary(turn)
  if (!isRecordedEdits(data) || !data.statistics?.files) return null
  const restored = data.files.filter((f) => f.restore === 'restored').length
  const status = live ? uiText('本回合編輯') : restored === data.files.length && !data.hasUnconfirmedWrites
    ? uiText('已復原 · 歷史差異')
    : restored ? uiText('最近編輯 · 部分已復原') : uiText('最近編輯')
  const label = teamCounts(data) ? uiText('主代理') + ' · ' + status : status
  return (
    <section className="neo-recent-edits" aria-label={label}>
      <button type="button" onClick={() => ctx.open(anchor)} title={recordedEditsHint()}>
        <FileDiff size={14} aria-hidden="true" />
        <span>{label} · {uiText('{count} 個檔案', { count: format(data.statistics.files) })}</span>
        {!restored && <Counts value={data.statistics} hint={recordedEditsHint()} />}
      </button>
    </section>
  )
}

export function LiveChanges({ turn }) {
  const { ctx, live, data, anchor, error, retry, retrying } = useSummary(turn)
  if (error || retrying) return <ReviewRetry live error={error} retry={retry} />
  if (!live || !data?.statistics?.files) return null
  const recorded = isRecordedEdits(data)
  const hint = recorded ? recordedEditsHint() : undefined
  return (
    <button type="button" className="neo-live-changes" onClick={() => ctx.open(anchor)} title={hint}>
      <span>
        {recorded
          ? uiText('本回合記錄了 {count} 個檔案的編輯操作', {
              count: format(data.statistics.files),
            })
          : uiText('已變更 {count} 個檔案', { count: format(data.statistics.files) })}
      </span>
      <Counts value={data.statistics} hint={hint} />
    </button>
  )
}

export function TurnChangeCard({ turn }) {
  const { ctx, anchor, data, canRewind, error, retry, retrying } = useSummary(turn)
  const [expanded, expand] = useState(() => ctx.expanded.has(turn.start))
  const toggle = () => {
    if (expanded) ctx.expanded.delete(turn.start)
    else ctx.expanded.add(turn.start)
    expand(!expanded)
  }
  if (error || retrying) return <ReviewRetry error={error} retry={retry} />
  if (!data) return null
  const notice = reviewNotice(data)
  const note = notice && (
    <button type="button" className="neo-timeline-source" onClick={ctx.allChanges}>
      {notice}
    </button>
  )
  const team = teamCounts(data)
  if (!data.statistics?.files) return team ? (
    <section className="neo-turn-changes" aria-label={uiText('本回合記錄的編輯')}>
      <TeamEditSummary team={team} />
    </section>
  ) : note
  const files = data.files
  const recorded = isRecordedEdits(data)
  const hint = recorded ? recordedEditsHint() : undefined
  const title = team ? uiText('主代理的檔案與增刪行數') : recorded
    ? uiText('本回合記錄了 {count} 個檔案的編輯操作', { count: format(data.statistics.files) })
    : uiText('已編輯 {count} 個檔案', { count: format(data.statistics.files) })
  return (
    <section
      className="neo-turn-changes"
      aria-label={recorded ? uiText('本回合記錄的編輯') : uiText('本回合編輯')}
    >
      {team && <TeamEditSummary team={team} />}
      <header>
        <span className="neo-turn-file-icon">
          <FileDiff size={20} />
        </span>
        <div>
          <strong>{title}</strong>
          <Counts value={data.statistics} hint={hint} />
          {recorded && <small className="neo-turn-stat-note" title={hint}>{uiText('累計編輯行數')}</small>}
        </div>
        {canRewind && !team && (
          <button type="button" title="預覽復原本回合編輯" onClick={() => ctx.rewind(data)}>
            復原 <Undo2 size={14} />
          </button>
        )}
        <button type="button" className="neo-change-detail" onClick={() => ctx.open(anchor)}>
          {team ? uiText('查看主代理編輯紀錄') : recorded ? uiText('查看編輯紀錄') : uiText('查看變更')}
        </button>
      </header>
      <div className="neo-turn-files">
        {files.slice(0, expanded ? undefined : 3).map((file) => (
          <ChangeFile
            file={file}
            key={file.path}
            hint={hint}
            choose={(path) => ctx.open(anchor, path)}
          />
        ))}
      </div>
      {files.length > 3 && (
        <button type="button" aria-expanded={expanded} className="neo-change-more" onClick={toggle}>
          {expanded
            ? team ? uiText('收合主代理檔案清單') : uiText('收合清單')
            : team ? uiText('顯示主代理另外 {count} 個檔案', { count: format(files.length - 3) })
              : uiText('顯示另外 {count} 個檔案', { count: format(files.length - 3) })}
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      )}
      {note}
    </section>
  )
}

export function TurnReviewPanel({ tab }) {
  const ctx = useContext(Reviews),
    turn = turnAnchor(tab)
  if (!turn || turn.birth !== ctx.birth) return <p role="status">原回合不屬於目前會話。</p>
  return <TurnReview key={tab} turn={turn} focus={ctx.focus?.tab === tab ? ctx.focus : undefined} />
}
function TurnReview({ turn, focus }) {
  const { ctx, anchor, method, live, data, error, retry } = useSummary(turn)
  const tab = turnTab(turn)
  const [selected, choose] = useState(() => ctx.remembered(tab) ?? focus?.path)
  const [manual, setManual] = useState(null)
  const previousFocus = useRef(focus)
  const [detail, read] = useState()
  const tree = useRef()
  const { bridge, sessionId } = ctx
  // A tool link is an exact target. If another live edit won the race,
  // show the updated list without silently displaying a different file.
  const target = focus?.version && manual !== focus
  const stale = target && data && (focus.version !== data.version || data.partial ||
    !data.files?.some(file => file.path === focus.path && !file.unconfirmedWrite))
  const path = target ? (stale ? undefined : focus.path) :
    data?.files?.find((file) => file.path === selected)?.path ?? data?.files?.[0]?.path
  const entry = data?.files?.find((file) => file.path === path)
  const parent = entry?.parent ?? data?.parent
  const revision = entry?.revision ?? data?.revision
  // Live and completed workspace reads can have identical versions. A detail
  // (including a refusal) belongs only to this read of this summary and path.
  const request = useMemo(
    () => (path && data?.version ? { sessionId, ...anchor, version: data.version, path } : null),
    [sessionId, anchor, data, path],
  )
  useEffect(() => {
    if (focus?.path && previousFocus.current !== focus) choose(focus.path)
    previousFocus.current = focus
  }, [focus])
  useEffect(() => {
    if (!request) return
    let current = true
    tree.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
    void bridge.request(method, request).then(
      (r) => {
        if (!current) return
        if (r?.version !== request.version || r.path !== request.path || typeof r.diff !== 'string') {
          read({ request, error: uiText('請重新整理此回合的檢閱清單。') })
          return
        }
        read({ request, diff: r.diff, truncated: r.truncated === true })
      },
      (e) => {
        if (current) read({ request, error: readError(e) })
      },
    )
    return () => {
      current = false
    }
  }, [bridge, method, request])
  const file = detail?.request === request ? detail : null
  const team = teamCounts(data)
  if (team?.direct === 0) return <TeamEditSummary team={team} />
  const recorded = isRecordedEdits(data)
  const hint = recorded ? recordedEditsHint() : undefined
  const hasFiles = data?.statistics?.files > 0
  const notice = hasFiles && reviewNotice(data)
  const title = team ? uiText('主代理的檔案與增刪行數') : uiText('本回合記錄的編輯')
  const refresh = team ? uiText('重新整理主代理編輯紀錄')
    : recorded ? uiText('重新整理本回合記錄的編輯') : uiText('重新整理本回合變更')
  return (
    <section
      className="neo-reviewed-file neo-turn-review"
      aria-label={recorded ? title : uiText('本回合變更')}
    >
      <header>
        <span>
          {live ? '進行中' : recorded ? title : '本回合'}
          {hasFiles && ' · ' + uiText('{count} 個檔案', { count: format(data.statistics.files) })}
        </span>
        {hasFiles && <Counts value={data.statistics} hint={hint} />}
        <button type="button" className="neo-icon" aria-label={refresh} title={refresh} onClick={retry}>
          <RefreshCw size={14} />
        </button>
      </header>
      {(hint || notice) && (
        <p className="neo-turn-stat-note" role="note">
          {data.currentRevision
            ? <button type="button" className="neo-timeline-source" onClick={ctx.allChanges}>{notice}</button>
            : <small>{hint || notice}</small>}
        </p>
      )}
      {error ? (
        <p role="alert">{error}</p>
      ) : !hasFiles ? (
        <p role="status">{reviewStatus(data)}</p>
      ) : (
        <>
          <div ref={tree} className="neo-turn-files">
            {data.files.map((f) => (
              <ChangeFile
                key={f.path}
                file={f}
                hint={hint}
                selected={path === f.path}
                choose={(path) => {
                  setManual(focus)
                  choose(path)
                  ctx.remember(tab, path)
                }}
              />
            ))}
          </div>
          {stale ? (
            <p role="status">{uiText('檢閱版本已變更，請重新選取檔案。')}</p>
          ) : (
            <>
              <header>
                <span className="neo-turn-path" dir="ltr" title={path} tabIndex={0} key={path}>
                  {path}
                </span>
                {parent && revision && (
                  <code title={parent + ' → ' + revision}>
                    {parent.slice(0, 7)} → {revision.slice(0, 7)}
                  </code>
                )}
                {recorded && !live && entry?.restore === 'preview' && ctx.canRestore && (
                  <button className="neo-restore-file" type="button" onClick={() => ctx.restoreFile(request)}>
                    <Undo2 size={13} /> {team ? uiText('預覽復原主代理的編輯') : '預覽復原'}
                  </button>
                )}
                {recorded && entry?.restore === 'restored' && <small className="neo-restored">已復原 · 歷史差異</small>}
              </header>
              <div
                className="neo-reviewed-diff"
                key={data.version + path}
                role="region"
                aria-label={uiText('檔案差異') + ' · ' + path}
                tabIndex={0}
              >
                {file?.error ? (
                  <p role="alert">{file.error}</p>
                ) : file ? (
                  <>
                    {recorded && entry?.unconfirmedWrite && (
                      <p className="neo-turn-stat-note" role="note">這個檔案有未確認的寫入。請核對目前內容，暫不提供復原。</p>
                    )}
                    {file.truncated && <p className="neo-turn-stat-note">只顯示部分內容，請先核對完整檔案。</p>}
                    <ReviewDiff text={file.diff} source={{ sessionId, path, version: data.version, revision }} />
                  </>
                ) : (
                  <p role="status">讀取差異中…</p>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  )
}

import React, { useEffect, useMemo, useState } from 'react'
import { useProjectSources } from './useProjectSources.jsx'
import {
  ArrowDownToLine,
  ChevronDown,
  FileDiff,
  FolderOpen,
  ListTree,
  RefreshCw,
  Search,
  Terminal,
  Undo2,
} from 'lucide-react'
import { ProposalDelivery } from './ProposalDelivery.jsx'
import { ProposalDecision } from './ProposalDecision.jsx'
import { RecentDirectoryEdits, useReviewRefresh } from './TurnChanges.jsx'
import { lastDirectoryEdit } from './turn-locator.mjs'
import { GitStatus } from './GitStatus.jsx'
import { jobName, jobStatus } from './BackgroundJobs.jsx'
import { ReviewDiff } from './ReviewDiff.jsx'

function WorkspaceFolder({ bridge }) {
  const [open, setOpen] = useState(false),
    [error, setError] = useState('')
  const perform = async (action) => {
    setOpen(false)
    setError('')
    try {
      await bridge.request('workspace/' + action)
    } catch (e) {
      setError(e.message)
    }
  }
  return (
    <div
      className="neo-folder-actions"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setOpen(false)
      }}
    >
      <button
        type="button"
        className="neo-icon"
        title="在檔案總管中開啟工作區"
        aria-label="在檔案總管中開啟工作區"
        onClick={() => perform('reveal')}
      >
        <FolderOpen size={14} />
      </button>
      <button
        type="button"
        className="neo-icon"
        aria-label="開啟選項"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ChevronDown size={12} />
      </button>
      {open && (
        <div role="menu" className="neo-folder-menu ih-menu-surface">
          <button className="ih-menu-item" type="button" role="menuitem" onClick={() => perform('reveal')}>
            檔案總管
          </button>
          <button className="ih-menu-item" type="button" role="menuitem" onClick={() => perform('copy')}>
            複製工作區路徑
          </button>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  )
}
const statusNames = { A: '新增', D: '刪除', M: '修改', T: '類型變更', U: '未合併' }
export function ReviewPanel(props) {
  if (props.view.workspaceEdits && !props.view.proposal)
    return <WorkspaceReview key={props.view.sessionId} {...props} />
  if (!props.view.hasProjectSources || !props.view.proposal) return <SourceReview {...props} />
  return <ProjectReview key={JSON.stringify([props.view.sessionId, props.view.birth])} {...props} />
}

function WorkspaceReview(props) {
  const [tab, select] = useState('status')
  const [noGit, plain] = useState(null)
  const [path, pick] = useState(null)
  function open(which, file) {
    pick(file ?? null)
    select(which)
  }
  return (
    <div className="neo-project-review">
      {noGit === false && <RecentDirectoryEdits view={props.view} />}
      {noGit === false && <div className="neo-git-views" role="group" aria-label="Git 檢閱">
        <button type="button" aria-pressed={tab === 'status'} onClick={() => open('status')}>
          狀態
        </button>
        <button type="button" aria-pressed={tab === 'unstaged'} onClick={() => open('unstaged')}>
          未暫存
        </button>
        <button type="button" aria-pressed={tab === 'staged'} onClick={() => open('staged')}>
          已暫存
        </button>
      </div>}
      {tab === 'staged' ? <SourceReview {...props} initialPath={path} /> : (
        <WorkingChanges key={JSON.stringify([tab, path])} {...props} tab={tab} path={path} onView={open} plain={plain} />
      )}
    </div>
  )
}

function WorkingChanges({ bridge, view, tab, openTerminal, onView, plain, path, openFile }) {
  const [data, setData] = useState(null)
  const [refresh, reload] = useState(0)
  const { epoch } = useReviewRefresh()
  useEffect(() => {
    let active = true
    setData(null)
    void bridge.request('review', { sessionId: view.sessionId, gitView: tab, ...(path && { path }) }).then(
      (reply) => {
        if (active) {
          plain(Boolean(reply.noRepository))
          setData(reply)
        }
      },
      (error) => {
        if (active) {
          plain(false)
          setData({
            error: error.code === 'GIT_OUTPUT_TOO_LARGE' ? '差異過大，請在終端機中檢閱。' : error.message,
          })
        }
      },
    )
    return () => {
      active = false
    }
  }, [bridge, view.sessionId, view.completedCount, view.live?.changeRevision, epoch, tab, path, refresh, plain])
  return (
    <section className="neo-reviewed-file neo-review">
      <header>
        <span>{data?.noRepository ? '工作目錄' : tab === 'status' ? 'Git 狀態' : '未暫存變更'}</span>
        <WorkspaceFolder bridge={bridge} />
        {openTerminal && !data?.noRepository && (
          <button
            type="button"
            className="neo-icon"
            onClick={openTerminal}
            aria-label="開啟 Git 終端機"
            title="開啟 Git 終端機"
          >
            <Terminal size={14} />
          </button>
        )}
        <button
          type="button"
          className="neo-icon"
          aria-label="重新整理檢閱"
          onClick={() => reload((n) => n + 1)}
        >
          <RefreshCw size={14} />
        </button>
      </header>
      {path && (
        <div className="neo-unstaged-target">
          <bdi dir="ltr" title={path}>{path}</bdi>
          <button type="button" className="neo-timeline-source" onClick={() => onView('unstaged')}>
            全部未暫存變更
          </button>
        </div>
      )}
      {!data ? (
        <p role="status">正在讀取變更…</p>
      ) : data.error ? (
        <p role="alert">{data.error}</p>
      ) : data.noRepository && lastDirectoryEdit(view) ? (
        <RecentDirectoryEdits view={view} inline />
      ) : data.noRepository ? (
        <p className="neo-directory-note" role="status">
          這段對話還沒有檔案編輯紀錄。
          {data.reason === 'GIT_ROOT_REQUIRED'
            ? ' 開啟儲存庫根目錄即可查看 Git 狀態。'
            : data.reason === 'GIT_UNAVAILABLE'
              ? ' 找不到 Git，仍可直接編輯檔案。'
              : ' 這個資料夾可以直接編輯，不需要初始化 Git。'}
        </p>
      ) : !data.text ? (
        <p>目前沒有未暫存的變更。</p>
      ) : tab === 'status' ? (
        <GitStatus text={data.text} entries={data.entries} onView={onView} openFile={openFile} />
      ) : (
        <div className="neo-reviewed-diff">
          <ReviewDiff text={data.text}
            source={path && { sessionId: view.sessionId, path, version: data.version }} />
        </div>
      )}
    </section>
  )
}

// Windows roots often share a long parent path. Keep the distinguishing name
// visible in a narrow review tab, and retain the full path for inspection.
function folderTitle(folder) {
  const name = folder?.split(/[\\/]/).filter(Boolean).at(-1)
  return name && folder.length > 32 ? name + ' · ' + folder : folder
}

function ProjectReview({ bridge, view, workspace, ...props }) {
  const { sources, issue, retry, loading } = useProjectSources(bridge, view)
  const { target } = useReviewRefresh()
  const [sourceId, select] = useState(target?.sourceId ?? '')
  useEffect(() => {
    if (target) select(target.sourceId)
  }, [target])
  // Keep the root on all requests, including preview cleanup and receipt export.
  const scoped = useMemo(
    () =>
      sourceId
        ? {
            request: (kind, params) => bridge.request(kind, { ...params, sourceId }),
          }
        : bridge,
    [bridge, sourceId],
  )
  const selected = sources.find((r) => r.id === sourceId)
  return (
    <div className="neo-project-review">
      <label>
        <span>來源資料夾</span>
        <select
          aria-label="檢閱來源資料夾"
          title={sourceId ? selected?.workspace : workspace}
          value={sourceId}
          onChange={(event) => select(event.target.value)}
        >
          <option value="">{folderTitle(workspace) || '對話起始資料夾'}</option>
          {sourceId && !selected && (
            <option disabled value={sourceId}>
              無法存取
            </option>
          )}
          {sources.map((root) => (
            <option key={root.id} value={root.id} disabled={!root.writable}>
              {folderTitle(root.workspace) || root.name}
              {!root.available ? ' · 無法存取' : !root.writable ? ' · 唯讀' : ''}
            </option>
          ))}
        </select>
      </label>
      {issue && (
        <p role="alert">
          {issue} <button onClick={retry}>重新讀取</button>
        </p>
      )}
      {sourceId && !selected && loading ? (
        <p role="status">正在核對來源…</p>
      ) : sourceId && !selected?.writable ? (
        <p role="alert">此來源無法使用，請選擇其他資料夾。</p>
      ) : (
        <SourceReview key={sourceId} {...props} view={view} secondary={!!sourceId}
          folder={selected?.name} bridge={scoped} />
      )}
    </div>
  )
}

function SourceReview({ bridge, view, setMode, modeBusy, inspectJob, secondary, openTerminal, initialPath, folder }) {
  const { epoch, refresh: refreshOverview } = useReviewRefresh()
  const [rewind, setRewind] = useState(null)
  useEffect(() => {
    setRewind(null)
  }, [view.sessionId, view.proposal])
  const [delivery, setDelivery] = useState(null),
    [lastReceipt, setLastReceipt] = useState(null)
  const [refresh, setRefresh] = useState(0),
    [receiptIssue, setReceiptIssue] = useState('')
  useEffect(() => {
    let active = true
    setDelivery(null)
    setLastReceipt(null)
    setReceiptIssue('')
    if (view.proposal)
      void bridge.request('delivery/receipt', { sessionId: view.sessionId }).then(
        (r) => {
          if (active) setLastReceipt(r)
        },
        (e) => {
          if (active) setReceiptIssue(e.message)
        },
      )
    return () => {
      active = false
    }
  }, [bridge, view.sessionId, view.proposal, view.lastRenameRevision, view.lastProposalRevision, refresh])
  const [reply, setReply] = useState(null),
    [picked, choose] = useState(initialPath ?? null)
  const [query, filter] = useState(''),
    [tree, showTree] = useState(true),
    [file, setFile] = useState(null)
  const end = view.records.findLast((r) =>
    ['turn/end', 'turn/failed', 'turn/stopped'].includes(r.fact.type),
  )?.revision
  useEffect(() => {
    let current = true
    setReply(null)
    void bridge
      .request('review', { sessionId: view.sessionId })
      .then((value) => {
        if (current) setReply(value)
      })
      .catch((e) => {
        if (current) setReply({ error: e.message })
      })
    return () => {
      current = false
    }
  }, [
    bridge,
    view.sessionId,
    view.proposal,
    view.lastRenameRevision,
    view.lastProposalRevision,
    view.live?.changeRevision,
    epoch,
    end,
    refresh,
  ])
  const rows = (reply?.files ?? []).filter((row) =>
    row.path.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  )
  const selected = rows.find((row) => row.path === picked)?.path ?? rows[0]?.path
  const version = reply?.version
  const checks = (view.jobs ?? []).filter(
    (job) =>
      ['verify_types', 'verify_tests', 'verify_project_tests'].includes(job.kind) &&
      job.revision === reply?.revision,
  )
  useEffect(() => {
    let active = true
    setFile(null)
    if (selected && version)
      void bridge
        .request('review', { sessionId: view.sessionId, path: selected, version })
        .then((data) => {
          if (active) setFile(data)
        })
        .catch((e) => {
          if (active) setFile({ path: selected, version, error: e.message })
        })
    return () => {
      active = false
    }
  }, [bridge, view.sessionId, selected, version])
  const page = file?.path === selected && file?.version === version ? file : null
  const isProposal = view.fileSourceKind === 'proposal'
  const source = isProposal ? 'Git 提案變更' : '已暫存變更'
  const toggle = (
    <button
      className="neo-icon"
      aria-label="切換檢閱檔案樹"
      title="切換檔案樹"
      aria-pressed={tree}
      onClick={() => showTree(!tree)}
    >
      <ListTree size={15} />
    </button>
  )
  return (
    <div className="neo-review neo-file-workbench">
      {tree && (
        <section className="neo-file-navigator" aria-label="變更檔案">
          <header>
            {toggle}
            <strong>{source}</strong>
            {!secondary && <WorkspaceFolder bridge={bridge} />}
          </header>
          {(isProposal || query || rows.length > 6) && <label className="neo-tree-search">
            <Search size={14} />
            <input
              type="search"
              aria-label="篩選變更檔案"
              placeholder="篩選檔案"
              value={query}
              onChange={(e) => filter(e.target.value)}
            />
          </label>}
          <div className="neo-file-tree">
            {rows.map((row) => (
              <button
                type="button"
                key={row.path}
                className="neo-file-row"
                aria-pressed={selected === row.path}
                title={row.path}
                onClick={() => choose(row.path)}
              >
                <span>{row.path}</span>
                <small title={statusNames[row.status] ?? row.status}>{row.status}</small>
              </button>
            ))}
            {reply && !reply.error && !rows.length && (
              <p>
                {reply.noRepository
                  ? '工作區沒有 Git 儲存庫。'
                  : query
                    ? '沒有符合的檔案。'
                    : !isProposal
                      ? '目前沒有已暫存的檔案。'
                      : '提案尚無變更。'}
              </p>
            )}
            {Boolean(reply?.skippedNames) && <p>部分 Git 檔名無法顯示。</p>}
          </div>
        </section>
      )}
      <section className="neo-reviewed-file">
        <header>
          {!tree && toggle}
          <span title={selected ?? source}>{selected ?? source}</span>
          {!isProposal && openTerminal && (
            <button
              type="button"
              className="neo-icon"
              onClick={openTerminal}
              aria-label="開啟 Git 終端機"
              title="開啟 Git 終端機"
            >
              <Terminal size={14} />
            </button>
          )}
          {view.priorReadOnly && <small>這段舊會話保持唯讀。需要修改時，可明確啟用提案編輯。</small>}
          {view.proposal && (
            <button
              className="neo-action"
              disabled={modeBusy}
              aria-pressed={view.writable}
              onClick={() => setMode(view.writable ? 'read' : 'proposal')}
            >
              {view.writable ? '停止編輯提案' : '啟用提案編輯'}
            </button>
          )}
          <button
            className="neo-icon"
            aria-label="重新整理檢閱"
            title="重新整理檢閱"
            onClick={() => {
              setRefresh((n) => n + 1)
              refreshOverview()
            }}
          >
            <RefreshCw size={14} />
          </button>
        </header>
        {!secondary && reply?.source === 'proposal' && (
          <div className="neo-proposal-checks" aria-label="檢閱版本的背景驗證">
            <code title={reply.revision}>{reply.revision.slice(0, 10)}</code>
            {checks.length ? (
              checks.map((job) => (
                <button
                  className="neo-action"
                  type="button"
                  key={job.id}
                  title={job.project ?? job.revision}
                  onClick={() => inspectJob(job.id)}
                >
                  {jobName(job)} · {jobStatus(job)}
                </button>
              ))
            ) : (
              <span>此版本尚無背景驗證收據</span>
            )}
          </div>
        )}
        {reply?.error || page?.error ? (
          <p role="alert">{reply?.error || page.error}</p>
        ) : !reply || (selected && !page) ? (
          <p role="status">正在讀取變更…</p>
        ) : page ? (
          <div className="neo-reviewed-diff">
            <small title={page.revision}>
              {source}
              {page.revision ? ' · ' + page.revision.slice(0, 12) : ''}
            </small>
            <ReviewDiff text={page.diff}
              source={{ sessionId: view.sessionId, path: selected, version, revision: page.revision, folder }} />
          </div>
        ) : (
          <div className="neo-file-empty">
            <FileDiff size={20} />
            <strong>尚無檔案變更</strong>
            <span>{isProposal ? '提案變更會顯示在這裡' : '已暫存的變更會顯示在這裡'}</span>
          </div>
        )}
        {view.proposal && (
          <footer className="neo-delivery-actions">
            {receiptIssue && <span role="alert">無法讀取套用收據 · {receiptIssue}</span>}
            {view.writable && !secondary && (
              <button
                type="button"
                className="neo-action"
                disabled={!reply?.revision || modeBusy || !!view.pending?.length}
                onClick={() => setRewind({ revision: reply.revision, sessionId: view.sessionId })}
              >
                <Undo2 size={14} />
                復原上次編輯…
              </button>
            )}
            {lastReceipt && (
              <button className="neo-action" onClick={() => setDelivery({ receipt: lastReceipt })}>
                套用收據
              </button>
            )}
            <button
              className="neo-action"
              disabled={!reply?.files?.length || !page || Boolean(page.error)}
              onClick={() => setDelivery({ review: reply, first: selected })}
            >
              <ArrowDownToLine size={14} />
              套用到工作區…
            </button>
          </footer>
        )}
      </section>
      {rewind?.sessionId === view.sessionId && rewind && (
        <ProposalDecision
          bridge={bridge}
          sessionId={rewind.sessionId}
          revision={rewind.revision}
          writable={view.writable}
          close={() => setRewind(null)}
          refresh={() => setRefresh((n) => n + 1)}
        />
      )}
      {delivery && (
        <ProposalDelivery
          bridge={bridge}
          sessionId={view.sessionId}
          review={delivery.review}
          first={delivery.first}
          initialReceipt={delivery.receipt}
          close={() => setDelivery(null)}
          onSettled={setLastReceipt}
          refreshSource={() => {
            setDelivery(null)
            setRefresh((n) => n + 1)
          }}
        />
      )}
    </div>
  )
}

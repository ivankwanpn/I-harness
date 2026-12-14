import React, { useRef, useState } from 'react'
import { Play, Square, ChevronRight } from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { bridgeErrorCode } from './bridge-errors.mjs'
import { ProcessInput } from './IsolatedShell.jsx'

export function ProjectCommand({ sessionId, bridge, file, showJob }) {
  const [open, toggle] = useState(false),
    [plan, select] = useState(null)
  const [error, issue] = useState(''),
    [busy, working] = useState(false)
  const [pick, offer] = useState(null)
  const operation = useRef(null)
  const query = { revision: file.revision, entry: file.path }
  const request = (k, p) => bridge.request(k, { sessionId, ...p })
  async function prepare(change = false) {
    if (busy) return
    toggle(true)
    working(true)
    issue('')
    select(null)
    try {
      const runtime = await request('tests/runtime')
      offer(runtime.source === 'launch' ? null : runtime.revision)
      if (change) {
        const result = await request('tests/pick-runtime', { revision: runtime.revision })
        if (!result) return
      }
      const preview = await request('commands/preview', { query })
      if (preview.blob !== file.version) throw Error('檔案版本已變更，請重新整理。')
      select(preview)
      if (operation.current?.digest !== preview.digest)
        operation.current = { digest: preview.digest, operationId: crypto.randomUUID() }
    } catch (e) {
      issue(e.message)
    } finally {
      working(false)
    }
  }
  const needsGrant = plan?.plugin && plan.plugin.status !== 'approved'
  async function approve() {
    if (!needsGrant || busy) return
    working(true)
    issue('')
    try {
      const confirmed = await request('commands/approve-plugin', { query, digest: plan.digest })
      if (
        confirmed.blob !== file.version ||
        confirmed.plugin?.status !== 'approved' ||
        confirmed.plugin.release.contentSha256 !== plan.plugin.release.contentSha256
      )
        throw Error('腳本或核准範圍已變更，請重新預覽。')
      operation.current = { digest: confirmed.digest, operationId: crypto.randomUUID() }
      select(confirmed)
    } catch (e) {
      operation.current = null
      select(null)
      issue(e.message)
    } finally {
      working(false)
    }
  }
  async function start() {
    if (!plan || needsGrant || busy) return
    working(true)
    issue('')
    try {
      const job = await request('commands/start', { intent: { ...query, ...operation.current } })
      operation.current = null
      toggle(false)
      showJob(job.id)
    } catch (e) {
      issue(e.message)
      if (
        [
          'COMMAND_PREVIEW_CHANGED',
          'VERIFY_RUNTIME_CHANGED',
          'VERIFY_RUNTIME_REQUIRED',
          'VERIFY_RUNTIME_UNAVAILABLE',
          'COMMAND_SOURCE_INVALID',
          'PLUGIN_APPROVAL_REQUIRED',
          'PLUGIN_SELECTION_CHANGED',
        ].includes(bridgeErrorCode(e))
      ) {
        operation.current = null
        select(null)
      }
    } finally {
      working(false)
    }
  }
  return (
    <>
      <button
        className="neo-icon"
        title="在隔離環境執行 Node 指令"
        aria-label="在隔離環境執行 Node 指令"
        onClick={() => void prepare()}
      >
        <Play size={15} />
      </button>
      {open && (
        <SettingsDialog
          title={plan?.plugin ? '外掛腳本' : '執行提案指令'}
          closeLabel="關閉指令預覽"
          className="neo-command-dialog"
          onClose={() => toggle(false)}
          busy={busy}
          initialFocusSelector=".settings-dialog-close"
        >
          {plan?.plugin && (
            <section className="neo-plugin-pin">
              <header>
                <strong>{plan.plugin.release.pluginId}</strong> <span>{plan.plugin.release.version}</span>
                <small>
                  {
                    {
                      changed: '版本已變更',
                      unapproved: '尚未核准',
                      disabled: '已停用',
                      approved: '此版本已核准',
                    }[plan.plugin.status]
                  }
                </small>
              </header>
              <p>只授權你手動執行下方腳本。腳本可讀取這份提交的全部檔案。每次執行仍需確認。</p>
              <details>
                <summary>檢視核准範圍 · {plan.plugin.fileCount} 個外掛檔案</summary>
                <code>{plan.plugin.manifestPath}</code>
                <code>Git {plan.revision}</code>
                <code>SHA-256 {plan.plugin.release.contentSha256}</code>
                {plan.plugin.previous && (
                  <code>
                    先前版本 {plan.plugin.previous.version} · {plan.plugin.previous.contentSha256}
                  </code>
                )}
              </details>
            </section>
          )}
          <code>node {file.path}</code>
          <p>在離線的 Linux 副本執行這一份提交。原始檔案唯讀，不載入本機依賴、環境變數或終端輸入。</p>
          {plan && (
            <p>
              Git {plan.revision.slice(0, 10)} · Node {plan.runtimeSha256.slice(0, 10)} ·{' '}
              {plan.arch || 'Linux'} · 記憶體 {plan.limits.memoryBytes / 1048576} MiB
            </p>
          )}
          {plan && (
            <p>
              指令會在背景執行，沒有時間限制，可隨時從背景工作停止。每條輸出最多保存{' '}
              {plan.limits.streamBytes / 1048576} MiB。
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="neo-price-actions">
            {error && !plan && (
              <button className="neo-action" disabled={busy} onClick={() => void prepare()}>
                重新預覽
              </button>
            )}
            {pick !== null && !plan && (
              <button className="neo-action" disabled={busy} onClick={() => void prepare(true)}>
                選擇 Linux Node
              </button>
            )}
            <button className="neo-action" disabled={busy} onClick={() => toggle(false)}>
              取消
            </button>
            {needsGrant ? (
              <button className="neo-action" disabled={busy} onClick={approve}>
                核准此版本
              </button>
            ) : (
              <button className="neo-action" disabled={busy || !plan} onClick={start}>
                <Play size={14} />
                確認執行
              </button>
            )}
          </div>
        </SettingsDialog>
      )}
    </>
  )
}
function StreamOutput({ request, id, stream, tail, stored, receipt }) {
  const [page, select] = useState(null),
    [busy, work] = useState(false),
    [error, issue] = useState('')
  if (!tail?.bytes) return null
  async function show(offset) {
    work(true)
    issue('')
    try {
      select(await request('commands/output', { query: { id, stream, offset } }))
    } catch (e) {
      issue(e.message)
    } finally {
      work(false)
    }
  }
  return (
    <section>
      <h4>
        {stream === 'stdout' ? '標準輸出' : '標準錯誤'}{' '}
        <small>{(receipt?.bytes ?? tail.bytes).toLocaleString()} bytes</small>
      </h4>
      {receipt?.truncated && (
        <p role="status">只保留前 {receipt.retainedBytes.toLocaleString()} bytes，完整串流已計算 SHA-256。</p>
      )}
      <pre>{page?.text ?? tail.text}</pre>
      {stored && (
        <div className="neo-price-actions">
          {(!page || page.offset !== 0) && (
            <button className="neo-action" disabled={busy} onClick={() => void show(0)}>
              從頭讀取
            </button>
          )}
          {page && (
            <small>
              {page.offset}–{page.offset + page.bytes} / {page.totalBytes}
            </small>
          )}
          {page?.nextOffset !== undefined && (
            <button className="neo-action" disabled={busy} onClick={() => void show(page.nextOffset)}>
              下一頁
              <ChevronRight size={14} />
            </button>
          )}
          {page && (
            <button className="neo-action" disabled={busy} onClick={() => select(null)}>
              回到預覽
            </button>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
export function CommandReceipt({ bridge, sessionId, job, live }) {
  const [error, issue] = useState(''),
    r = job.result
  const request = (k, p) => bridge.request(k, { sessionId, ...p })
  const preview = r?.preview ?? live?.liveOutput ?? job.liveOutput
  return (
    <section className="neo-project-test-receipt" aria-label="專案指令收據">
      <h3>{job.entry ?? '隔離指令 · ' + job.commandSha256?.slice(0, 10)}</h3>
      <small>
        Git {job.revision.slice(0, 10)} · Node {job.runtimeSha256.slice(0, 10)}
      </small>
      {r?.limits && (
        <p>
          {(job.kind === 'project_shell' ? r.verified : r.launched && r.runtimeProfile)
            ? '本次執行'
            : '預定限制'}{' '}
          · 檔案唯讀 · 網路隔離 · {job.interactive ? '可接收輸入' : '輸入關閉'}
          {r.treeDrained ? ' · 程序已清理' : ''}
        </p>
      )}
      {job.kind === 'project_shell' && r?.verified && (
        <small>
          已核對 {job.target?.distribution ?? 'Linux'} · {r.interpreter.path} · 工作目錄 {r.launcher.cwd}
        </small>
      )}
      {job.lastInput && (
        <p>
          最近輸入 · {job.lastInput.bytes} bytes ·{' '}
          {job.lastInput.confirmed
            ? job.lastInput.eof
              ? '已送達並關閉'
              : '已送達'
            : '送達狀態未確認，請勿重送'}
        </p>
      )}
      {job.interactive &&
        live?.owned &&
        live.runId &&
        !live.inputClosed &&
        ['running', 'output'].includes(live.status) && (
          <ProcessInput key={live.runId} job={live} request={request} />
        )}
      {job.status === 'unconfirmed' && (
        <p role="status">未取得完整執行收據。已收到的輸出只能說明進度，無法確認結果。</p>
      )}
      {r?.streams && (
        <small>
          標準輸出 {r.streams.stdout.eof ? '已收齊' : '尚未收齊'} · 標準錯誤{' '}
          {r.streams.stderr.eof ? '已收齊' : '尚未收齊'}
        </small>
      )}
      {(job.code || r?.outputIssue) && (
        <p role="status">
          {r?.message ?? r?.diagnostic ?? job.code} {r?.outputIssue}
        </p>
      )}
      {live?.owned &&
        !r &&
        !['stopped', 'unconfirmed', 'incomplete', 'failed', 'completed'].includes(live.status) && (
          <button
            className="neo-action"
            disabled={live.stopRequested}
            onClick={() => request('cancelJob', { id: job.id }).catch((e) => issue(e.message))}
          >
            <Square size={13} />
            停止此工作
          </button>
        )}
      {error && <p role="alert">{error}</p>}
      {['stdout', 'stderr'].map((stream) => (
        <StreamOutput
          key={stream}
          request={request}
          id={job.id}
          stream={stream}
          tail={preview?.[stream]}
          receipt={r?.streams?.[stream]}
          stored={!!r && !r.outputIssue}
        />
      ))}
    </section>
  )
}

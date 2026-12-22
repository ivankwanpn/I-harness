import React, { useLayoutEffect, useRef, useState } from 'react'
import { Copy, Download, RefreshCw, X } from 'lucide-react'
import {
  projectSessionDiagnostics,
  serializeSessionDiagnostics,
  SESSION_DIAGNOSTICS_QUEUE_CAP,
} from '@ih-neo/session-diagnostics'
import { imageLimits } from '@ih-neo/core'

const sources = {
  live: '目前視窗與會話紀錄',
  'journal-only': '已提交的會話紀錄，無即時主機觀測',
  unavailable: '這次未取得會話紀錄',
}
const active = {
  idle: '未觀測到進行中的前景回合',
  started: '已記錄回合開始',
  'tool-result-pending': '已記錄工具請求，仍缺結果',
  'outcome-unconfirmed': '回合已中斷',
  unknown: '未能確認',
}
const hold = {
  held: '回合已中斷',
  approval: '等候核准工具操作',
  question: '等候回答問題',
  none: '此視窗未觀測到等候核准或回答',
  unknown: '未能確認',
}
const composer = {
  empty: '沒有未送出的輸入',
  editing: '有尚未送出的輸入',
  attempted: '本機有一筆送出嘗試',
  unknown: '未檢查輸入框',
}
const receipt = {
  matched: '找到與送出相符的收據',
  mismatch: '同一筆身分的收據與送出內容不符',
  'no-admission-observed': '此會話的已提交紀錄中未找到這筆嘗試',
  unknown: '未能核對送出收據',
}
const stages = {
  requesting: '正在請求模型',
  receiving: '收到模型回應',
  reasoning: '收到推理階段事件',
  'tool-arguments': '收到工具參數',
  quiet: '本機觀測到串流暫無新事件',
  'retry-wait': '等候模型服務重試',
  retrying: '正在重試模型服務',
  answering: '收到回答文字',
  unknown: '沒有本回合的即時階段證據',
}
const faults = {
  admission: '訊息入列',
  session: '會話處理',
  journal: '紀錄讀取或核對',
  observer: '本次觀察未能完成',
  host: '主機未就緒或無法連接',
  model: '模型呼叫',
  tool: '工具呼叫',
  'tool-timeout': '工具等候逾時',
  'tool-outcome-unconfirmed': '工具操作結果尚未確定',
  unclassified: '未分類故障',
  unknown: '未觀測到可核對的故障類別',
}

const diagnosticImages = (images) =>
  Array.isArray(images)
    ? images.slice(0, imageLimits.count).flatMap((image) => {
        if (!image || typeof image !== 'object') return []
        return [
          {
            ...(typeof image.sha256 === 'string' && { sha256: image.sha256 }),
            ...(typeof image.mediaType === 'string' && { mediaType: image.mediaType }),
            ...(Number.isFinite(image.bytes) && { bytes: image.bytes }),
            ...(Number.isFinite(image.width) && { width: image.width }),
            ...(Number.isFinite(image.height) && { height: image.height }),
            ...(typeof image.name === 'string' && { name: image.name }),
          },
        ]
      })
    : undefined

const diagnosticSelection = (selection) => {
  if (!selection || typeof selection !== 'object') return undefined
  const copy = {}
  for (const key of ['profile', 'model', 'reasoningEffort'])
    if (selection[key] !== undefined) copy[key] = selection[key]
  return Object.keys(copy).length ? copy : undefined
}

// The pending attempt stays in renderer memory. Only the metadata needed by the
// selected local host to compare a receipt is copied here; image bytes never are.
export function rendererDiagnosticInput({ text = '', attachmentCount = 0, attempt, birth } = {}) {
  if (!attempt) return { composer: text?.length || attachmentCount ? 'editing' : 'empty' }
  const kind = attempt.kind
  const field =
    kind === 'submit' ? 'inputId' : kind === 'steer' ? 'steerId' : kind === 'aside' ? 'asideId' : undefined
  const payload = attempt.payload
  if (
    !field ||
    typeof attempt.id !== 'string' ||
    !attempt.id ||
    !payload ||
    typeof payload !== 'object' ||
    payload[field] !== attempt.id ||
    typeof payload.text !== 'string'
  )
    return { composer: 'attempted' }
  // The receipt can only be compared in the generation the host is showing.
  if (payload.attemptBirth !== undefined && payload.attemptBirth !== birth)
    return { composer: 'attempted' }
  if (typeof birth !== 'string' || !birth) return { composer: 'attempted' }
  const draft = { [field]: attempt.id, text: payload.text, attemptBirth: birth }
  if (kind === 'submit') {
    const images = diagnosticImages(payload.images)
    if (images) draft.images = images
    const selection = diagnosticSelection(payload.selection)
    if (selection) draft.selection = selection
    if (payload.approval !== undefined) draft.approval = payload.approval
  } else if (payload.ifStartedAt !== undefined) draft.ifStartedAt = payload.ifStartedAt
  return { composer: 'attempted', draft }
}

export function SessionDiagnostics({ bridge, capture, close }) {
  const dialog = useRef(null),
    get = useRef(capture),
    generation = useRef(0)
  get.current = capture
  const [report, show] = useState(null),
    [busy, work] = useState(false),
    [exporting, send] = useState(false),
    [note, tell] = useState('')
  async function refresh() {
    const turn = ++generation.current,
      selected = get.current()
    work(true)
    tell('')
    show(null)
    let value
    try {
      value = selected.sessionId
        ? await bridge.request('diagnostics/read', selected)
        : projectSessionDiagnostics({ observer: 'unavailable', fault: 'host', composer: selected.composer })
    } catch {
      value = { observer: 'unavailable', fault: 'host', composer: selected.composer }
    }
    if (turn !== generation.current) return
    show(projectSessionDiagnostics(value))
    work(false)
  }
  // Close while still connected so the browser can restore focus to the opener.
  useLayoutEffect(() => {
    const el = dialog.current
    el.showModal()
    void refresh()
    return () => {
      generation.current++
      if (el.open) el.close()
    }
  }, [])
  async function exportReport(kind) {
    if (!report || exporting) return
    const turn = generation.current
    send(true)
    tell('')
    try {
      const ack = await bridge.request('diagnostics/' + kind, { report })
      if (turn === generation.current)
        tell(
          kind === 'copy' && ack?.copied
            ? '已複製這份報告。'
            : ack?.saved
              ? '已將這份報告儲存至本機。'
              : '未儲存報告。',
        )
    } catch {
      if (turn === generation.current)
        tell(
          kind === 'copy' ? '未能複製，可展開 JSON 選取文字。' : '未能儲存，請選擇可寫入的位置與新的檔名。',
        )
    } finally {
      if (turn === generation.current) send(false)
    }
  }
  const count = report?.queuedCount
  const passiveOutcome = report?.observer === 'journal-only' && report.active === 'outcome-unconfirmed'
  const liveModel = report?.observer === 'live' && report.active === 'started' && report.modelStage !== 'unknown'
  return (
    <dialog
      ref={dialog}
      className="neo-session-diagnostics"
      aria-label="會話診斷"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
    >
      <header>
        <h2>會話診斷</h2>
        <button className="neo-icon" type="button" aria-label="關閉會話診斷" onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="neo-diagnostics-body">
        <p>只在本機核對目前會話。可分享的報告省略對話正文、檔案路徑、工具參數和帳戶資料。</p>
        {busy && <p role="status">正在核對可用紀錄…</p>}
        {report && (
          <>
            <p className="neo-diagnostics-source">觀察來源 · {sources[report.observer]}</p>
            <dl>
              <dt>輸入框</dt>
              <dd>{composer[report.composer]}</dd>
              <dt>送出收據</dt>
              <dd>
                {report.draftReceipt === 'unknown' && report.composer === 'empty'
                  ? '目前沒有待核對的送出嘗試'
                  : report.draftReceipt === 'unknown' && report.composer === 'editing'
                    ? '尚無可比對的送出嘗試'
                    : receipt[report.draftReceipt]}
              </dd>
              <dt>已入列、尚未開始</dt>
              <dd>
                {count === null
                  ? '未能確認'
                  : count >= SESSION_DIAGNOSTICS_QUEUE_CAP
                    ? count + ' 筆或以上'
                    : count + ' 筆'}
                {report.queueDormant === true ? ' · 此視窗可手動繼續處理' : ''}
              </dd>
              <dt>前景回合</dt>
              <dd>{liveModel ? '回合進行中' : passiveOutcome ? '未能確認' : active[report.active]}</dd>
              <dt>需要介入</dt>
              <dd>{passiveOutcome ? '未能確認' : hold[report.hold]}</dd>
              <dt>最後觀測的模型階段</dt>
              <dd>{stages[report.modelStage]}</dd>
              <dt>本回合或最近回合的故障</dt>
              <dd>{faults[report.fault]}</dd>
            </dl>
            {report.active === 'tool-result-pending' && <p>僅從請求紀錄，無法得知工具是否仍在執行。</p>}
            {report.observer === 'unavailable' && (
              <p>無法判定訊息是否已送達。重新核對不會重送訊息或啟動佇列。</p>
            )}
            <p>
              {report.active === 'idle' && count === 0 ? '目前沒有排隊或執行中的前景回合。' : ''}
              已完成工作的結果不在本報告核對範圍。
            </p>
            <details>
              <summary>可分享的 JSON 內容</summary>
              <pre aria-label="可分享的診斷 JSON">{serializeSessionDiagnostics(report)}</pre>
            </details>
          </>
        )}
      </div>
      <footer>
        <button className="neo-action" type="button" disabled={busy || exporting} onClick={refresh}>
          <RefreshCw size={14} />
          重新核對
        </button>
        <button
          className="neo-action"
          type="button"
          disabled={!report || busy || exporting}
          onClick={() => exportReport('copy')}
        >
          <Copy size={14} />
          複製報告
        </button>
        <button
          className="neo-action"
          type="button"
          disabled={!report || busy || exporting}
          onClick={() => exportReport('save')}
        >
          <Download size={14} />
          儲存 JSON
        </button>
      </footer>
      {note && <p role="status">{note}</p>}
    </dialog>
  )
}

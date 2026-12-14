import React, { useRef, useState } from 'react'
import { Play, Terminal, Send, CornerDownLeft } from 'lucide-react'
import { bridgeErrorCode } from './bridge-errors.mjs'

/** The operator chooses the exact command. ManualTerminal and its PTY are never shared. */
export function IsolatedShell({ bridge, sessionId, showJob }) {
  const [command, change] = useState(''),
    [interactive, enable] = useState(false)
  const [preview, review] = useState(null),
    [error, issue] = useState(''),
    [busy, work] = useState(false)
  const call = (method, params) => bridge.request(method, { ...params, sessionId })
  const locked = useRef(false)
  async function submit(e) {
    e.preventDefault()
    if (locked.current || !command.trim()) return
    locked.current = true
    work(true)
    issue('')
    try {
      if (!preview) {
        const { revision } = await call('review', {})
        const request = { revision, command, interactive }
        const plan = await call('commands/preview', { query: request })
        if (plan.command !== command || plan.revision !== revision || plan.interactive !== interactive)
          throw Error('指令預覽已變更。')
        review({ request, plan, operationId: crypto.randomUUID() })
      } else {
        const { request, plan, operationId } = preview
        const job = await call('commands/start', { intent: { ...request, digest: plan.digest, operationId } })
        review(null)
        change('')
        showJob(job.id)
      }
    } catch (e) {
      const code = bridgeErrorCode(e)
      if (
        [
          'COMMAND_PREVIEW_CHANGED',
          'COMMAND_SOURCE_INVALID',
          'STALE_PROPOSAL',
          'VERIFY_RUNTIME_CHANGED',
        ].includes(code)
      )
        review(null)
      issue(code === 'VERIFY_RUNTIME_REQUIRED' ? '請先在「專案測試」選擇可信的 Linux Node。' : e.message)
    } finally {
      locked.current = false
      work(false)
    }
  }
  return (
    <details className="neo-command-launcher">
      <summary>
        <Terminal size={15} />
        隔離指令
      </summary>
      <form onSubmit={submit}>
        <label>
          Linux sh 指令
          <textarea
            rows={3}
            value={command}
            disabled={busy}
            readOnly={!!preview}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder="例如 wc -l src/index.ts"
            onChange={(e) => {
              change(e.target.value)
              issue('')
            }}
          />
        </label>
        <label className="neo-command-check">
          <input
            type="checkbox"
            checked={interactive}
            disabled={busy || !!preview}
            onChange={(e) => enable(e.target.checked)}
          />
          允許這項工作接收文字輸入
        </label>
        {preview ? (
          <div className="neo-command-plan">
            <strong>確認執行範圍</strong>
            <small>
              Git {preview.plan.revision.slice(0, 10)} ·{' '}
              {preview.plan.target.distribution ? 'WSL2 · ' + preview.plan.target.distribution : 'Linux'} ·
              Node {preview.plan.runtimeSha256.slice(0, 10)}
            </small>
            <span>提案唯讀 · 網路隔離 · {interactive ? '可送入文字' : '輸入關閉'} · 無執行期限</span>
            <small>在 /workspace 中執行。可使用 /tmp 暫存資料，結束即清除。每條輸出保留前 1 MiB。</small>
          </div>
        ) : (
          <small>
            僅使用目前 Git 提案、Node 及指定的 Linux 工具，不會讀取你開啟的終端。請勿輸入密碼或金鑰。
          </small>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="neo-price-actions">
          {preview && (
            <button
              className="neo-action"
              type="button"
              disabled={busy}
              onClick={() => {
                review(null)
                issue('')
              }}
            >
              修改指令
            </button>
          )}
          <button className="neo-action" disabled={busy || !command.trim()} type="submit">
            <Play size={14} />
            {preview ? '確認在背景執行' : '預覽指令'}
          </button>
        </div>
      </form>
    </details>
  )
}

export function ProcessInput({ request, job }) {
  const [text, setText] = useState(''),
    [pending, send] = useState(false)
  const [status, display] = useState(''),
    [blocked, block] = useState(false)
  const lock = useRef(false)
  const bytes = new TextEncoder().encode(text).byteLength
  const disabled = blocked || job.stopRequested || job.inputClosed || pending
  async function write(eof) {
    if (lock.current || disabled) return
    const value = eof ? '' : text + '\n'
    if (!eof && bytes > 4095) return
    lock.current = true
    send(true)
    display('')
    try {
      const ack = await request('commands/input', {
        request: { jobId: job.id, runId: job.runId, requestId: crypto.randomUUID(), text: value, eof },
      })
      if (ack.confirmed) {
        if (!eof) setText('')
        display(eof ? '已關閉輸入。' : '已送達 ' + ack.bytes + ' bytes。')
      } else display('未收到輸入確認，請查閱工作紀錄，勿重複送出。')
      if (!ack.confirmed || eof) block(true)
    } catch (e) {
      if (!['PROCESS_INPUT_INVALID', 'PROCESS_INPUT_BUSY'].includes(bridgeErrorCode(e))) block(true)
      display(e.message)
    } finally {
      lock.current = false
      send(false)
    }
  }
  return (
    <form
      className="neo-stdin"
      onSubmit={(e) => {
        e.preventDefault()
        void write(false)
      }}
    >
      <label>
        傳送一行到原程序
        <input
          aria-label="程序文字輸入"
          disabled={disabled}
          value={text}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <small>只供這個背景工作使用，請勿輸入密碼。每行含換行最多 4096 bytes。</small>
      <div className="neo-price-actions">
        <button type="submit" className="neo-action" disabled={disabled || bytes > 4095}>
          <Send size={14} />
          送出一行
        </button>
        <button
          type="button"
          className="neo-action"
          disabled={disabled || !!text}
          onClick={() => void write(true)}
        >
          <CornerDownLeft size={14} />
          結束輸入
        </button>
      </div>
      {status && <p role="status">{status}</p>}
    </form>
  )
}

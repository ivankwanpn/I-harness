import { conflictLabel } from './auto-summary-label.mjs'
import React, { useEffect, useRef, useState } from 'react'

const statuses = {
  applied: '已套用',
  failed: '生成失敗，保留原歷史',
  unconfirmed: '原工作結果待核對',
  skipped: '未派送',
  disabled: '已停用',
  superseded: '原條件已變更，保留目前設定',
}
const reasons = {
  'current-budget': '原先保留的完整摘要請求超過目前可核對的額度，沒有送出。',
  'summary-will-not-fit': '這次的歷史預算連摘要與近期問答都放不下。',
  'summary-size-unavailable': '無法核對這條路由的請求大小，沒有派送。',
  'no-pressure-evidence': '最近一次沒有足夠的容量壓力。',
  'awaiting-original-job': '原工作尚未結束或由另一個視窗持有。',
  'dispatch-unconfirmed': '已領取派工資格。未確認是否已發送，不會自動重送。',
  'awaiting-handoff': '先前的交接尚未完成。',
  'foreground-route-changed': '目前回合的模型與已授權路由不同。',
  'route-unavailable': '已授權的模型路由無法核對。',
  'selection-changed': '你已選擇其他歷史，原選擇受到保留。',
  'no-eligible-prefix': '最新完整問答仍在保留範圍內。',
  'exchange-exceeds-summary-input': '下一個完整回合無法放入摘要請求，已保留原文。',
  'insufficient-history-savings': '可涵蓋的舊回合太短，暫無需額外摘要。',
  'invalid-compaction-policy': '壓縮政策或模型容量設定無效，未啟動摘要。',
}
export function AutomaticSummary({ bridge, sessionId, current, showJob }) {
  const [status, setStatus] = useState(null),
    [error, issue] = useState(''),
    [busy, pending] = useState(false)
  const generation = useRef(0)
  useEffect(() => {
    const scope = ++generation.current
    let sequence = 0
    setStatus(null)
    issue('')
    const refresh = () => {
      const stamp = ++sequence
      bridge.request('context/automatic', { sessionId }).then(
        (s) => {
          if (scope === generation.current && stamp === sequence) setStatus(s)
        },
        (e) => {
          if (scope === generation.current && stamp === sequence) issue(e.message)
        },
      )
    }
    const off = bridge.onEvent((e) => {
      if (
        e.sessionId === sessionId &&
        (e.type === 'context/automatic-changed' ||
          (e.type === 'committed' && e.record?.fact?.type === 'turn/end'))
      )
        refresh()
    })
    refresh()
    return () => {
      generation.current++
      off()
    }
  }, [bridge, sessionId])
  async function act(kind, args) {
    const g = generation.current
    if (busy) return
    pending(true)
    issue('')
    try {
      const next = await bridge.request(kind, { sessionId, ...args })
      if (g === generation.current) setStatus(next)
    } catch (e) {
      if (g === generation.current) {
        issue(e.message)
        try {
          const fresh = await bridge.request('context/automatic', { sessionId })
          if (g === generation.current) setStatus(fresh)
        } catch {}
      }
    } finally {
      if (g === generation.current) pending(false)
    }
  }
  const conflict = conflictLabel(status)
  const last = status?.lastSettled,
    job = status?.pending?.jobId ?? last?.intent?.jobId
  return (
    <section className="neo-context-auto" aria-label="背景自動摘要">
      <h3>背景自動摘要</h3>
      <p>
        啟用後，會話在容量吃緊並有舊回合可整理時，會用你選定的模型另發摘要請求，並記錄用量。前景可繼續對話，最近的完整問答會保留。
      </p>
      {status && (
        <>
          <p>
            {status.enabled
              ? '已啟用 · ' +
                (status.selection.profile ? status.selection.profile + ' · ' : '') +
                status.selection.model
              : '未啟用。一般本機歷史縮減仍可使用。'}
          </p>
          {!status.exists && <small>這個會話還沒有已保存的輸入。建立會話後即可設定。</small>}
          {status.enabled ? (
            <button
              className="neo-action"
              type="button"
              disabled={busy}
              onClick={() =>
                act('context/configure-automatic', { selection: null, version: status.policyVersion })
              }
            >
              停用新的自動摘要
            </button>
          ) : (
            <button
              className="neo-action"
              type="button"
              disabled={busy || !status.exists || !current?.model}
              onClick={() =>
                act('context/configure-automatic', {
                  version: status.policyVersion,
                  selection: {
                    profile: current?.profile ?? null,
                    model: current.model,
                    ...(current.reasoningEffort && { reasoningEffort: current.reasoningEffort }),
                  },
                })
              }
            >
              用 {current?.model ?? '已選模型'} 啟用自動摘要
            </button>
          )}
          {status.enabled &&
            current?.model &&
            (current.model !== status.selection.model ||
              (current.profile ?? null) !== status.selection.profile ||
              (current.reasoningEffort ?? null) !== status.selection.reasoningEffort) && (
              <button
                className="neo-action"
                type="button"
                disabled={busy}
                onClick={() =>
                  act('context/configure-automatic', {
                    version: status.policyVersion,
                    selection: {
                      profile: current.profile ?? null,
                      model: current.model,
                      ...(current.reasoningEffort && { reasoningEffort: current.reasoningEffort }),
                    },
                  })
                }
              >
                改用 {current.model} 產生背景摘要
              </button>
            )}
          {status.pending && (
            <p role="status">
              摘要尚未套用。
              {status.jobEvidence?.usageRecorded
                ? '已保存原用量收據。'
                : status.jobEvidence?.dispatchRecorded
                  ? '原工作已有派送紀錄，用量仍待確認。'
                  : status.jobEvidence
                    ? '原工作已建立，尚未記錄模型派送。'
                    : status.pending.dispatchClaimed
                      ? '交接結果待核對，不會重送。'
                      : '已預留工作，尚未派送。'}
            </p>
          )}
          {last && (
            <p>
              最近一次 · {statuses[last.status] ?? last.status} · 涵蓋 {last.intent.evidence.source.turnCount}{' '}
              個已完成回合
            </p>
          )}
          {conflict && (
            <div role="status" aria-label="摘要結算證據">
              <strong>{conflict.title}</strong>
              <p>
                {conflict.versions} 原工作 <code title={conflict.jobId}>{conflict.jobId.slice(0, 12)}</code>
              </p>
            </div>
          )}
          {status.observation && reasons[status.observation.reason] && (
            <p>
              <small>{reasons[status.observation.reason]}</small>
            </p>
          )}
          {job && (
            <button className="neo-action" type="button" onClick={() => showJob(job)}>
              查看原摘要工作
            </button>
          )}
          {status.pending && (
            <button
              className="neo-action"
              type="button"
              disabled={busy}
              onClick={() => act('context/reconcile', {})}
            >
              核對原工作
            </button>
          )}
          {status.recovery && status.canRestore && (
            <button
              className="neo-action"
              type="button"
              disabled={busy}
              onClick={() => act('context/restore-automatic', { operationId: status.recovery.operationId })}
            >
              還原上次自動摘要前的選擇
            </button>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}

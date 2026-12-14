import React, { useEffect, useRef, useState } from 'react'
import { FileCode2, RefreshCw } from 'lucide-react'

export function ScriptGrants({ bridge }) {
  const [snapshot, show] = useState(null),
    [error, tell] = useState(''),
    [epoch, reload] = useState(0)
  const [pending, setPending] = useState(false),
    lock = useRef(false)
  const [confirm, arm] = useState()
  const refresh = () => reload((n) => n + 1)
  useEffect(
    () =>
      bridge.onEvent((e) => {
        if (e.type === 'extensions/changed') refresh()
      }),
    [bridge],
  )
  useEffect(() => {
    let current = true
    arm(null)
    void bridge.request('extensions/scripts').then(
      (row) => {
        if (current) show(row)
      },
      (e) => {
        if (current) {
          show(null)
          tell(e.message)
        }
      },
    )
    return () => {
      current = false
    }
  }, [bridge, epoch])
  async function change(release, action) {
    if (lock.current || !snapshot) return
    const { sourceId, pluginId } = release
    lock.current = true
    setPending(true)
    tell('')
    arm(null)
    try {
      await bridge.request('extensions/revoke-script', {
        expectedRevision: snapshot.revision,
        sourceId,
        pluginId,
        action,
      })
    } catch (e) {
      tell(e.message)
    } finally {
      refresh()
      lock.current = false
      setPending(false)
    }
  }
  return (
    <div className="neo-script-grants" role="group" aria-label="外掛腳本" aria-busy={pending}>
      <div className="neo-pref-subhead">
        <h4>外掛腳本</h4>
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            tell('')
            refresh()
          }}
        >
          <RefreshCw size={14} />
          重新整理
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!snapshot && !error && <p role="status">正在讀取腳本授權…</p>}
      {snapshot?.entries.map(({ release, status, entry }) => {
        const { sourceRevision, version, contentSha256, pluginId } = release
        const commit = sourceRevision.replace(/^git:/, '')
        const key = JSON.stringify([snapshot.revision, release.sourceId, pluginId])
        const active = status === 'approved'
        return (
          <div key={key} className="neo-setting-row">
            <div className="neo-script-identity">
              <strong>
                <FileCode2 size={15} />
                {pluginId}
              </strong>
              <small title={sourceRevision}>
                {version} · Git {commit.slice(0, 10)}
              </small>
              <details>
                <summary title="查看核准版本與內容摘要">{entry}</summary>
                <code>Git {commit}</code>
                <code>SHA-256 {contentSha256}</code>
                <p>限手動確認執行，離線讀取該次提交的檔案。</p>
              </details>
            </div>
            <div className="neo-pref-actions">
              <small className="neo-pref-status" data-active={active}>
                {active ? '已核准' : '已停用'}
              </small>
              {confirm === key ? (
                <>
                  <button type="button" disabled={pending} onClick={() => arm(null)}>
                    取消
                  </button>
                  <button type="button" disabled={pending} onClick={() => change(release, 'remove')}>
                    確認移除授權
                  </button>
                </>
              ) : (
                <>
                  {active && (
                    <button type="button" disabled={pending} onClick={() => change(release, 'disable')}>
                      停用
                    </button>
                  )}
                  <button type="button" disabled={pending} onClick={() => arm(key)}>
                    移除
                  </button>
                </>
              )}
            </div>
          </div>
        )
      })}
      {snapshot && (
        <p>
          {snapshot.entries.length
            ? '停用只影響後續執行。移除授權會保留專案檔案。'
            : '尚無已核准的腳本。請從提案檔案預覽外掛腳本並核准版本。'}
          匯入技能文字不會授予執行權。
        </p>
      )}
    </div>
  )
}

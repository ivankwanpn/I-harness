import React, { useEffect, useRef, useState } from 'react'
import { Box, Download, RefreshCw } from 'lucide-react'
import { ui, uiText } from './ui-language.mjs'
import { ScriptGrants } from './ScriptGrants.jsx'
import { bridgeErrorCode } from './bridge-errors.mjs'
const capabilityLabel = (c) => [c.field, c.label, c.declaredIn].filter(Boolean).join(' · ')

function extensionFailure({ bundleId, cause }) {
  const code = bridgeErrorCode(cause)
  if (bundleId === 'computer-use-control' && code === 'EXTENSION_CHANGE_DEPENDENCY_DISABLED')
    return '請先啟用「電腦使用 · 唯讀觀察與截圖」，再啟用受控操作。'
  if (bundleId === 'computer-use' && code === 'EXTENSION_CHANGE_REQUIRED_BY_ENABLED')
    return '請先停用「電腦使用 · 受控操作」，再停用唯讀觀察與截圖。'
  return cause.message
}

function extensionDescription(row) {
  // Only the bundled computer-use descriptions are authored UI. Other packages supply their own text.
  if (row.description) {
    const text = row.id === 'computer-use' || row.id === 'computer-use-control' ? ui(row.description) : row.description
    return text + ' · ' + (row.enabled ? '已啟用' : '尚未啟用')
  }
  switch (row.id) {
    case 'code-mode': return '允許模型按需合併搜尋和讀檔。關閉後仍可逐次讀取。'
    case 'todos': return '讓主代理在對話上方列出待辦事項並更新進度。'
    case 'project-skills': return '讓模型查找及閱讀這個專案的技能說明。'
    case 'connected-services': return '讓模型使用已連接的服務。各工具仍需遵守對話的核準設定。'
    case 'verification': return '讓模型針對 Git 提案執行已設定的驗證工作。'
    case 'workspace-context': return '讓模型查閱工作區筆記、追蹤目標和讀取先前的工具輸出。'
    case 'model-work': return '讓模型安排背景工作及整理會話摘要。'
    default: return row.enabled ? '已啟用' : '已停用'
  }
}

function useInstalledList(bridge, method) {
  const [revision, reload] = React.useReducer((n) => n + 1, 0)
  const [result, setResult] = useState(null)
  useEffect(() => {
    let live = true
    async function load() {
      try {
        const data = await bridge.request(method)
        if (live) setResult({ bridge, revision, data })
      } catch (cause) {
        const detail = typeof cause === 'string' ? cause : cause?.message
        if (live) setResult({ bridge, revision, failure: { detail } })
      }
    }
    void load()
    return () => {
      live = false
    }
  }, [bridge, method, revision])
  // Keep rows mounted during a refresh, but never act on an old snapshot or show another workspace's rows.
  const current = result?.bridge === bridge ? result : null
  return { data: current?.data, failure: current?.failure, pending: current?.revision !== revision, reload }
}

function InstalledListStatus({ source, loading, failed, retry }) {
  const { pending, failure, reload } = source
  if (!failure) return pending ? <p role="status">{loading}</p> : null
  return (
    <div role={pending ? 'status' : 'alert'}>
      <div className="neo-pref-subhead">
        <span>{pending ? loading : failed}</span>
        <button type="button" aria-disabled={pending} onClick={pending ? undefined : reload}>
          <RefreshCw size={14} />
          {retry}
        </button>
      </div>
      {!pending && failure.detail && (
        <details>
          <summary>錯誤詳情</summary>
          {failure.detail}
        </details>
      )}
    </div>
  )
}

export function InstalledExtensions({ bridge, useSkill }) {
  const noteId = React.useId()
  const activeDraft = useRef(null)
  React.useLayoutEffect(() => {
    activeDraft.current = useSkill
    return () => {
      activeDraft.current = null
    }
  }, [useSkill])
  const tools = useInstalledList(bridge, 'extensions/list')
  const market = useInstalledList(bridge, 'market/installed')
  const { data: catalog, reload: reloadTools } = tools
  const options = catalog?.entries.filter((row) => row.kind === 'optional') ?? []
  const { data: skills, reload: reloadSkills } = market
  const [error, issue] = useState(null),
    [busy, work] = useState(false),
    [confirm, remove] = useState(null)
  useEffect(
    () =>
      bridge.onEvent((e) => {
        if (e.type === 'extensions/changed') {
          reloadTools()
          reloadSkills()
        }
      }),
    [bridge, reloadTools, reloadSkills],
  )
  async function run(source, fn, bundleId) {
    if (busy) return
    work(true)
    issue(null)
    try {
      await fn()
      source.reload()
    } catch (cause) {
      issue({ cause, bundleId })
    } finally {
      work(false)
    }
  }
  return (
    <div className="neo-feature-form neo-installed-settings">
      {error && <p role="alert">{extensionFailure(error)}</p>}
      <InstalledListStatus
        source={tools}
        loading="正在載入工作區工具…"
        failed="無法載入工作區工具。"
        retry="重試載入工作區工具"
      />
      {catalog && (
        <div className="neo-pref-subhead">
          <h4>工作區工具</h4>
          <small>
            {uiText('{count}／{total} 已啟用', {
              count: options.filter((row) => row.enabled).length,
              total: options.length,
            })}
          </small>
        </div>
      )}
      {catalog && (
        <div className="neo-pref-card neo-workspace-tools">
          {options.map((r) => (
            <label className="neo-setting-row" key={r.id}>
              <span>
                {r.label === r.id ? r.label : ui(r.label)}
                <small
                  id={noteId + '-' + r.id}
                  className={
                    r.id === 'computer-use' || r.id === 'computer-use-control'
                      ? 'neo-computer-use-note'
                      : undefined
                  }
                >
                  {extensionDescription(r)}
                </small>
              </span>
              <input
                aria-label={r.label === r.id ? r.label : ui(r.label)}
                aria-describedby={noteId + '-' + r.id}
                type="checkbox"
                checked={r.enabled}
                disabled={busy || tools.pending}
                onChange={() =>
                  run(
                    tools,
                    () =>
                      bridge.request('extensions/change', {
                        operationId: crypto.randomUUID(),
                        expectedRevision: catalog.snapshot.revision,
                        bundleId: r.id,
                        action: r.enabled ? 'disable' : 'enable',
                      }),
                    r.id,
                  )
                }
              />
            </label>
          ))}
        </div>
      )}
      {catalog && <p>工具變更在下次載入時生效。正在執行的工作會繼續使用原設定。</p>}
      <ScriptGrants bridge={bridge} />
      <InstalledListStatus
        source={market}
        loading="正在載入已匯入的市集技能…"
        failed="無法載入已匯入的市集技能。"
        retry="重試載入市集技能"
      />
      {!!skills?.length && (
        <>
          <h4>已匯入的市集技能</h4>
          <div className="neo-pref-card">
            {skills.map((s) => (
              <div className="neo-setting-row" key={s.id}>
                <span>
                  {s.skill}
                  <small>
                    {s.source} · {s.plugin} · {s.commit.slice(0, 8)}
                    {s.pin ? ' · 已釘選' : ' · 舊版文字，尚未核對能力宣告'}
                  </small>
                </span>
                <div>
                  <button
                    disabled={busy || market.pending || !useSkill}
                    onClick={() =>
                      run(market, async () => {
                        const v = await bridge.request('market/read-skill', { id: s.id })
                        if (
                          !v ||
                          v.sha256 !== s.sha256 ||
                          v.commit !== s.commit ||
                          v.pin?.pinSha256 !== s.pin?.pinSha256
                        )
                          throw Error('技能版本已變更。')
                        if (!activeDraft.current) throw Error('會話已切換，請重新選擇要加入的內容。')
                        activeDraft.current(v)
                      })
                    }
                  >
                    加入輸入框
                  </button>
                  <button
                    disabled={busy || market.pending}
                    onClick={() =>
                      confirm === s.installedKey + s.afterRemoval
                        ? run(market, () =>
                            bridge.request('market/remove', {
                              id: s.id,
                              sha256: s.sha256,
                              expectedPinSha256: s.installedKey,
                              afterRemoval: s.afterRemoval,
                            }),
                          )
                        : remove(s.installedKey + s.afterRemoval)
                    }
                  >
                    {confirm === s.installedKey + s.afterRemoval ? '確認移除' : '移除'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
export function Marketplace({ bridge }) {
  const [source, choose] = useState('claude'),
    [search, filter] = useState(''),
    [offset, page] = useState(0),
    [data, set] = useState(null),
    [entry, inspect] = useState(null),
    [selected, review] = useState(null),
    [error, issue] = useState(''),
    [busy, work] = useState(false),
    [rev, reload] = useState(0),
    [installed, done] = useState(false)
  const scope = useRef(0)
  useEffect(() => {
    let active = true
    bridge.request('market/list', { source, query: search, offset }).then(
      (v) => {
        if (active) set(v)
      },
      (e) => {
        if (active) issue(e.message)
      },
    )
    return () => {
      active = false
    }
  }, [bridge, source, search, offset, rev])
  function reset() {
    scope.current++
    inspect(null)
    review(null)
    done(false)
    issue('')
  }
  async function act(fn) {
    if (busy) return
    const id = scope.current
    work(true)
    issue('')
    try {
      await fn(() => id === scope.current)
    } catch (e) {
      if (id === scope.current) issue(e.message)
    } finally {
      work(false)
    }
  }
  const selectedSource = data?.sources.find((s) => s.key === source)
  return (
    <div className="neo-feature-form neo-market">
      <p>瀏覽官方市集，只匯入你已檢閱的技能說明。外部 hooks、程式與 MCP 設定不會隨技能執行。</p>
      <div className="neo-market-toolbar">
        <label>
          來源
          <select
            value={source}
            onChange={(e) => {
              reset()
              choose(e.target.value)
              page(0)
              set(null)
            }}
          >
            <option value="claude">Claude Code 官方市集</option>
            <option value="codex">Codex 官方市集</option>
          </select>
        </label>
        <button
          type="button"
          className="neo-pref-primary"
          disabled={busy}
          onClick={() =>
            act(async (live) => {
              await bridge.request('market/refresh', { source })
              if (live()) {
                reset()
                reload((n) => n + 1)
              }
            })
          }
        >
          <RefreshCw size={14} />
          更新目錄
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {selected ? (
        <>
          <button
            type="button"
            onClick={() => {
              scope.current++
              review(null)
              done(false)
            }}
          >
            返回外掛詳情
          </button>
          <h4>{selected.skill}</h4>
          <small>
            {selected.path} · {selected.commit.slice(0, 12)}
          </small>
          <p>只匯入技能文字。外掛程式、MCP 與掛鉤不會啟動。</p>
          {selected.review.kind === 'update' && (
            <p>
              {selected.review.contentChanged ? '技能文字有變更。' : '技能文字相同，版本或宣告有變更。'}
              {selected.review.addedCapabilities.length > 0 &&
                ' 新增宣告 ' + selected.review.addedCapabilities.map(capabilityLabel).join('、') + '。'}
              {selected.review.removedCapabilities.length > 0 &&
                ' 移除宣告 ' + selected.review.removedCapabilities.map(capabilityLabel).join('、') + '。'}
            </p>
          )}
          {selected.review.kind === 'reconfirm' && (
            <p>這份技能先前只保留文字。請重新核對這個版本的來源與能力宣告。</p>
          )}
          <details>
            <summary>版本與能力宣告</summary>
            <p>
              版本 {selected.pin.manifest.version ?? selected.pin.pluginVersion ?? '未標示'} · SHA-256{' '}
              {selected.pin.pinSha256}
            </p>
            <ul>
              {selected.pin.capabilities.map((c, i) => (
                <li key={i}>{capabilityLabel(c)}</li>
              ))}
            </ul>
          </details>
          <pre className="neo-market-preview">{selected.text}</pre>
          <button
            type="button"
            disabled={busy || installed || selected.review.kind === 'unchanged'}
            onClick={() =>
              act(async (live) => {
                await bridge.request('market/install', {
                  source: selected.source,
                  plugin: selected.plugin,
                  skill: selected.skill,
                  commit: selected.commit,
                  sha256: selected.sha256,
                  reviewedPinSha256: selected.pin.pinSha256,
                  expectedPinSha256: selected.review.expectedPinSha256,
                  afterRemoval: selected.review.afterRemoval,
                })
                if (live()) done(true)
              })
            }
          >
            <Download size={14} />
            {installed || selected.review.kind === 'unchanged'
              ? '已匯入到此工作區'
              : selected.review.kind === 'update'
                ? '確認更新這份技能'
                : '匯入這份技能說明'}
          </button>
        </>
      ) : entry ? (
        <>
          <button type="button" onClick={reset}>
            返回市集清單
          </button>
          <h4>{entry.title}</h4>
          <p>{entry.description}</p>
          <small>
            {selectedSource?.repo} · {entry.commit.slice(0, 12)}
          </small>
          {!!entry.capabilities?.length && (
            <details>
              <summary>外掛宣告的能力</summary>
              <ul>
                {entry.capabilities.map((c, i) => (
                  <li key={i}>
                    {c.field} ·{' '}
                    {c.neo === 'skill-review-required' ? '可個別檢閱技能' : '僅顯示資訊，未啟用執行'}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {entry.skills.length ? (
            <>
              <strong>可個別檢閱的技能</strong>
              {entry.skills.map((s) => (
                <button
                  key={s.path}
                  disabled={busy}
                  onClick={() =>
                    act(async (live) => {
                      const v = await bridge.request('market/preview', {
                        source,
                        plugin: entry.name,
                        commit: entry.commit,
                        skill: s.name,
                      })
                      if (live()) {
                        review(v)
                        done(false)
                      }
                    })
                  }
                >
                  {s.name} · 檢閱
                </button>
              ))}
            </>
          ) : (
            <p>此項可瀏覽，目前沒有可直接匯入的技能。Neo 不會執行外部外掛。</p>
          )}
        </>
      ) : (
        <>
          <label>
            搜尋外掛
            <input
              type="search"
              value={search}
              onChange={(e) => {
                filter(e.target.value)
                page(0)
              }}
            />
          </label>
          {!data?.revision ? (
            <div className="neo-pref-empty neo-pref-card">
              <Box size={22} />
              <strong>這個來源還沒有本機目錄</strong>
              <span>按「更新目錄」才會連線到官方公開來源。</span>
            </div>
          ) : (
            <>
              <small>
                {data.total} 項 · 版本 {data.revision.slice(0, 12)}
                {data.rejected ? ' · ' + data.rejected + ' 項格式不支援' : ''}
              </small>
              <ul className="neo-connections-list neo-market-entries">
                {data.rows.map((e) => (
                  <li key={e.name}>
                    <button
                      disabled={busy}
                      onClick={() =>
                        act(async (live) => {
                          const v = await bridge.request('market/detail', {
                            source,
                            commit: data.revision,
                            plugin: e.name,
                          })
                          if (live()) inspect(v)
                        })
                      }
                    >
                      <Box size={14} />
                      {e.title}
                    </button>
                    <small>{e.category || e.name}</small>
                  </li>
                ))}
              </ul>
              <div className="neo-price-actions">
                <button disabled={!offset} onClick={() => page(Math.max(0, offset - 35))}>
                  上一頁
                </button>
                <button disabled={data.next == null} onClick={() => page(data.next)}>
                  下一頁
                </button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}

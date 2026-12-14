import React, { useEffect, useId, useRef, useState } from 'react'
import { CheckCircle2, FlaskConical, FolderOpen, Play, RefreshCw } from 'lucide-react'
import { bridgeErrorCode } from './bridge-errors.mjs'
const mb = (n) => (n / 1048576).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' MiB'
const labels = { os: '作業系統', cpu: '處理器', libc: '系統函式庫', binary: '原生模組' }
function RuntimeInfo({ profile }) {
  return (
    <small className="neo-source-detail" title={profile.runtimeSha256}>
      <span>Node {profile.version}</span>
      <span>Linux {profile.arch}</span>
      <span>{profile.libc === 'unknown' ? 'libc 未確認' : profile.libc}</span>
      <span>ABI {profile.modules}</span>
    </small>
  )
}
export function ProjectTests({ bridge, view, openJob, sandboxFocus }) {
  const details = useRef(null)
  const id = view.sessionId,
    listId = useId()
  const [open, setOpen] = useState(false),
    [dir, setDir] = useState('.'),
    [options, setOptions] = useState(null),
    [catalog, setCatalog] = useState(null)
  const [runtime, setRuntime] = useState(null),
    [checked, setChecked] = useState(null),
    [script, selectScript] = useState(''),
    [image, selectImage] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [last, setLast] = useState(null),
    [forget, setForget] = useState(null)
  const alive = useRef(true),
    intent = useRef(null),
    selected = useRef(dir),
    seq = useRef(0)
  selected.current = dir
  const rpc = (k, p = {}) => bridge.request(k, { sessionId: id, ...p })
  const report = (e) => {
    if (alive.current) setError(e.message)
  }
  useEffect(() => {
    if (!sandboxFocus || !details.current) return
    if (!details.current.open) {
      details.current.open = true
      setOpen(true)
      return
    }
    const section = details.current.querySelector('.neo-test-runtime')
    if (section) {
      section.querySelector('button:enabled')?.focus({ preventScroll: true })
      section.scrollIntoView?.({ block: 'nearest' })
      sandboxFocus()
    }
  }, [sandboxFocus, open, runtime])
  const depChange = view.jobs
    .filter((j) => j.kind === 'prepare_test_dependencies' && j.status === 'completed')
    .map((j) => j.id)
    .join('/')
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  async function load(where, rev) {
    const mine = ++seq.current
    const r = await rpc('tests/list', { query: { packageDir: where, ...(rev && { revision: rev }) } })
    if (!alive.current || selected.current !== where || seq.current !== mine) return
    setCatalog(r)
    selectScript((old) =>
      r.package?.scripts.some((t) => t.name === old)
        ? old
        : (r.package?.scripts.find((t) => t.supported)?.name ?? r.package?.scripts[0]?.name ?? ''),
    )
    selectImage((old) =>
      r.dependencies.some((d) => d.id === old)
        ? old
        : r.dependencies.length === 1
          ? r.dependencies[0].id
          : '',
    )
  }
  useEffect(() => {
    if (!open) return
    let active = true
    rpc('tests/runtime').then(
      (r) => {
        if (active) {
          setRuntime(r)
          setChecked((p) => (p?.revision === r?.revision && p?.file === r?.file ? p : null))
        }
      },
      (e) => {
        if (active) report(e)
      },
    )
    if (!catalog || catalog.packageDir === dir)
      void load(dir, catalog?.revision).catch((e) => {
        if (active) report(e)
      })
    return () => {
      active = false
    }
  }, [bridge, id, open, depChange])
  useEffect(() => {
    if (!open) return
    let active = true
    const timer = setTimeout(() => {
      void rpc('tests/list', {
        query: {
          view: 'packages',
          search: dir === '.' ? '' : dir,
          ...(catalog?.revision && { revision: catalog.revision }),
        },
      }).then(
        (r) => {
          if (active) setOptions(r)
        },
        (e) => {
          if (active) report(e)
        },
      )
    }, 120)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [bridge, id, open, dir, catalog?.revision])
  const current = catalog?.packageDir === dir && catalog,
    task = current?.package?.scripts.find((s) => s.name === script),
    match = current?.compatibility?.find((v) => v.dependencyId === image)
  async function changeRuntime(k) {
    if (busy) return
    setBusy(true)
    setError('')
    setChecked(null)
    try {
      const r = await rpc(k, { revision: runtime?.revision ?? 0 })
      if (r && alive.current) {
        if (k !== 'tests/check-runtime') setRuntime(r)
        else setChecked({ revision: runtime.revision, file: runtime.file, profile: r })
        seq.current++
        setCatalog(null)
        if (current) await load(dir, current.revision)
      }
    } catch (e) {
      report(e)
      if (alive.current) {
        seq.current++
        setCatalog(null)
        try {
          const update = await rpc('tests/runtime')
          if (alive.current) setRuntime(update)
          if (current) await load(dir, current.revision)
        } catch (err) {
          report(err)
        }
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  async function action(kind) {
    if (busy || !current) return
    const run = kind === 'tests/start',
      data = {
        revision: current.revision,
        packageDir: dir,
        ...(run && { script, dependencyId: image, runtimeKey: current.runtimeKey }),
      }
    const key = JSON.stringify([kind, data, run ? runtime?.revision : null])
    if (intent.current?.key !== key) intent.current = { key, operationId: crypto.randomUUID() }
    setBusy(true)
    setError('')
    try {
      const job = await rpc(kind, { intent: { ...data, operationId: intent.current.operationId } })
      if (!alive.current || !job) return
      intent.current = null
      setLast(job.id)
      if (run) openJob(job.id)
    } catch (e) {
      report(e)
      if (alive.current && bridgeErrorCode(e) === 'TEST_RUNTIME_REVISION_CHANGED') {
        intent.current = null
        setCatalog(null)
        try {
          const update = await rpc('tests/runtime')
          if (alive.current) setRuntime(update)
          await load(dir, current.revision)
        } catch (err) {
          report(err)
        }
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  return (
    <details
      ref={details}
      className="neo-project-tests neo-feature-form"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <FlaskConical size={15} />
        專案測試
      </summary>
      {open && (
        <>
          <div className="neo-test-package">
            <label>
              套件目錄
              <input
                value={dir}
                list={listId}
                aria-label="測試套件目錄"
                onChange={(e) => {
                  setDir(e.target.value)
                  setError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void load(dir).catch(report)
                  }
                }}
              />
            </label>
            <datalist id={listId}>
              {options?.packages.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
            <button
              className="neo-action"
              type="button"
              onClick={() => {
                setError('')
                void load(dir).catch(report)
              }}
            >
              <RefreshCw size={14} />
              讀取測試指令
            </button>
          </div>
          {current && (
            <>
              <small className="neo-source-detail">
                <span>Git {current.revision.slice(0, 10)}</span>
                <span>{current.package?.name ?? dir}</span>
              </small>
              {current.package?.scripts.length ? (
                <label>
                  測試指令
                  <select aria-label="測試指令" value={script} onChange={(e) => selectScript(e.target.value)}>
                    {current.package.scripts.map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name} · {t.command}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p>這個套件沒有宣告測試指令。</p>
              )}
              {task && !task.supported && (
                <p role="status">
                  這條指令含有本執行環境無法完整執行的步驟。<small>{task.reason}</small>
                </p>
              )}
              {current.cacheIssue && <p role="alert">測試快取位置無法使用。請選擇專案外的絕對路徑。</p>}
              <label>
                已準備的依賴
                <select aria-label="測試依賴" value={image} onChange={(e) => selectImage(e.target.value)}>
                  <option value="">
                    {current.dependencies.length ? '選擇依賴快照' : '尚未匯入相符的依賴'}
                  </option>
                  {current.dependencies.map((d, i) => (
                    <option key={d.id} value={d.id}>
                      Vitest {d.vitestVersion} · {d.id.slice(0, 12)} · {mb(d.bytes)}
                      {current.compatibility?.[i]?.state === 'incompatible' ? ' · 不相容' : ''}
                    </option>
                  ))}
                </select>
              </label>
              {match?.state === 'incompatible' && (
                <p role="alert">
                  {match.conflicts
                    .slice(0, 3)
                    .map((c) => c.name + '（' + labels[c.field] + '）')
                    .join('、')}
                  與 Linux {current.runtimeTarget.arch} 不相容。請選擇或匯入相容的依賴。
                </p>
              )}
              {match?.state === 'unverified' && runtime?.configured && !current.runtimeIssue && (
                <small>部分依賴無法事先確認相容性，請以隔離執行結果為準。</small>
              )}
              <small>
                執行時使用原提交和唯讀保存的依賴。在隔離的 Linux 副本中執行，測試產生的檔案不會寫回專案。
              </small>
              <div className="neo-price-actions">
                <button
                  className="neo-action"
                  disabled={
                    busy ||
                    !task?.supported ||
                    !image ||
                    !runtime?.configured ||
                    !current.runtimeKey ||
                    !!current.runtimeIssue ||
                    match?.state === 'incompatible'
                  }
                  onClick={() => void action('tests/start')}
                >
                  <Play size={14} />
                  執行測試
                </button>
                <button
                  className="neo-action"
                  disabled={busy || !current.package?.scripts.some((s) => s.supported)}
                  onClick={() => void action('tests/prepare')}
                >
                  匯入工作區依賴
                </button>
                <button
                  className="neo-icon"
                  title="從其他已安裝 Linux 依賴的專案根目錄匯入"
                  aria-label="選擇依賴來源"
                  disabled={busy || !current.package?.scripts.some((s) => s.supported)}
                  onClick={() => void action('tests/prepare-other')}
                >
                  <FolderOpen size={15} />
                </button>
              </div>
              {last && (
                <button className="neo-action" onClick={() => openJob(last)}>
                  查看最近的準備或執行收據
                </button>
              )}
              {!!image &&
                (forget === image ? (
                  <div className="neo-test-forget">
                    <small>從這個工作區移除共用快照。正在執行的測試保留原副本，歷史收據不變。</small>
                    <button
                      className="neo-action"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true)
                        setError('')
                        try {
                          await rpc('tests/forget', {
                            query: { revision: current.revision, packageDir: dir, dependencyId: image },
                          })
                          if (alive.current) {
                            setForget(null)
                            await load(dir, current.revision)
                          }
                        } catch (e) {
                          report(e)
                        } finally {
                          if (alive.current) setBusy(false)
                        }
                      }}
                    >
                      確認移除快照
                    </button>
                    <button className="neo-action" onClick={() => setForget(null)}>
                      保留快照
                    </button>
                  </div>
                ) : (
                  <button className="neo-action" onClick={() => setForget(image)}>
                    移除依賴快照
                  </button>
                ))}
            </>
          )}
          <div className="neo-test-runtime">
            <small>
              {runtime?.configured
                ? 'Linux Node 已設定' + (runtime.source === 'launch' ? ' · 啟動參數' : ' · 此工作區')
                : '執行前請選擇工作區外的 Linux Node。'}
            </small>
            {runtime?.configured && (
              <button
                className="neo-action"
                disabled={busy}
                onClick={() => void changeRuntime('tests/check-runtime')}
                title="只在隔離環境執行所選的 Linux Node，不載入專案或其依賴"
              >
                檢查執行環境
              </button>
            )}
            {runtime?.source !== 'launch' && (
              <button
                className="neo-action"
                disabled={busy}
                onClick={() => void changeRuntime('tests/pick-runtime')}
              >
                選擇 Linux Node
              </button>
            )}
            {runtime?.source === 'workspace' && (
              <button
                className="neo-action"
                disabled={busy}
                onClick={() => void changeRuntime('tests/clear-runtime')}
              >
                清除選擇
              </button>
            )}
          </div>
          {(checked?.profile || current?.runtimeProfile) && (
            <RuntimeInfo profile={checked?.profile ?? current.runtimeProfile} />
          )}
          {current?.runtimeIssue && (
            <p role="alert">無法核對 Linux Node，請重新選擇執行檔。{current.runtimeIssue}</p>
          )}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </details>
  )
}
function FailureMessage({ text }) {
  const split = text.search(/\n\s*(?:at\s|❯\s)/u),
    summary = split < 0 ? text : text.slice(0, split)
  return (
    <>
      <pre>{summary}</pre>
      {split >= 0 && (
        <details>
          <summary>顯示堆疊</summary>
          <pre>{text.slice(split + 1)}</pre>
        </details>
      )}
    </>
  )
}
export function ProjectTestReceipt({ job, choose }) {
  const r = job.result
  return (
    <section className="neo-project-test-receipt" aria-label="專案測試收據">
      <h3>{job.kind === 'prepare_test_dependencies' ? '測試依賴' : '專案測試'}</h3>
      <p>
        {job.packageDir === '.' ? '專案根目錄' : job.packageDir} · Git {job.revision.slice(0, 10)}
      </p>
      {r?.dependency && (
        <p>
          <CheckCircle2 size={14} /> Vitest {r.dependency.vitestVersion} · {mb(r.dependency.bytes)} ·{' '}
          <code>{r.dependency.id.slice(0, 16)}</code>
        </p>
      )}
      {job.status === 'preparing' && <p role="status">正在準備這個提交的執行副本。</p>}
      {r?.stage === 'setup' && <p>執行環境未就緒，尚未啟動測試程序。</p>}
      {r?.runtimeProfile && <RuntimeInfo profile={r.runtimeProfile} />}
      {r?.observedVerdict && <p>已接受停止要求。停止前觀察到的測試結果為 {r.observedVerdict}。</p>}
      {r?.command && (
        <p>
          <code>{r.command}</code> · Vitest {r.vitestVersion}
        </p>
      )}
      {r?.runtimeSha256 && (
        <small className="neo-source-detail">
          <span>Linux · 離線</span>
          <span title={r.runtimeSha256}>Node {r.runtimeSha256.slice(0, 10)}</span>
          <span title={r.dependencySha256}>依賴 {r.dependencySha256.slice(0, 10)}</span>
        </small>
      )}
      {r?.summary?.counts && (
        <p>
          Vitest 報告收集 {r.summary.counts.tests} 個測試 · {r.summary.counts.passed} 通過 ·{' '}
          {r.summary.counts.failed} 失敗 · {r.summary.counts.skipped} 略過 · {r.summary.counts.todo} 待辦
        </p>
      )}
      {r?.treeDrained && (
        <small>
          {r.launched && r.streams?.stdout?.eof && r.streams?.stderr?.eof
            ? '程序已退出，輸出已收齊，隔離程序已清理。'
            : '隔離程序已清理。'}
        </small>
      )}
      {r?.launched && r.reportStatus !== 'valid' && (
        <p>未取得可核對的 Vitest 報告。這次執行沒有可確認的通過數。</p>
      )}
      {!!r?.failures?.length && (
        <ul>
          {r.failures.map((f, i) => (
            <li key={i}>
              <small>
                {{ test: '案例回報', suite: '測試檔回報', process: '程序診斷' }[f.level] ?? '框架回報'}
              </small>{' '}
              <strong>{f.name}</strong>
              {f.file && f.version && choose && (
                <button
                  type="button"
                  className="neo-action"
                  onClick={() => choose(f.file, job.revision, true, { kind: 'version', version: f.version })}
                >
                  {f.file}
                </button>
              )}
              <FailureMessage text={f.message} />
            </li>
          ))}
        </ul>
      )}
      {r?.stderrPreview && job.status !== 'passed' && (
        <details>
          <summary>執行診斷</summary>
          <pre>{r.stderrPreview}</pre>
        </details>
      )}
      {job.code && (
        <p role="status">
          {job.code}
          {r?.message ? ' · ' + r.message : r?.diagnostic ? ' · ' + r.diagnostic : ''}
        </p>
      )}
    </section>
  )
}

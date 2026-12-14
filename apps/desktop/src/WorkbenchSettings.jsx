import React, { useLayoutEffect, useRef, useState } from 'react'
import { BarChart3, Folder, Info, ShieldCheck, SlidersHorizontal, Network } from 'lucide-react'
import { ServiceSettings } from './ServiceSettings.jsx'
import { InstalledExtensions, Marketplace } from './ExtensionSettings.jsx'
import { Appearance } from './Appearance.jsx'
import { languages, searchNames } from './ui-language.mjs'
import { ConnectionsSettings, CodingPlansSettings } from './ConnectionsSettings.jsx'
import { AutomationSettings } from './AutomationSettings.jsx'
import { CalendarClock } from 'lucide-react'
import { Cable, Sparkles } from 'lucide-react'
import { Palette, Search } from 'lucide-react'
import { UsageStatistics } from './UsageStatistics.jsx'
import { GeneralSettings, ProjectSettings, AccessSettings, AboutSettings } from './PreferenceSections.jsx'

const intros = {
  general: '調整訊息送出方式、等候時間、背景模型和子代理分工。',
  projects: '使用專案整理工作區，切換分組時保留現有檔案和會話。',
  access: '決定哪些操作需要詢問你，並核對目前會話的讀寫範圍。',
  extensions: '管理工作區裡的技能、外部工具與語言服務。',
  about: '查看目前版本和這台裝置的會話診斷。',
}
const sections = [
  ['general', '一般', SlidersHorizontal, '問題 略過 追問 佇列 引導 順序 背景工作 草稿'],
  ['appearance', '外觀與主題', Palette, '深色 淺色 配色 跟隨系統 語言'],
  ['projects', '專案與工作區', Folder, '資料夾 分組 目錄'],
  ['providers', '供應商與模型', Cable, 'API 金鑰 連線 協議 端點'],
  ['coding-plans', 'Coding Plan 訂閱', Sparkles, 'ChatGPT Codex 額度'],
  ['usage', '用量統計', BarChart3, '命中率 快取 緩存 權杖 Token cache 費用 計價 價目 重試 輸入比較'],
  ['access', '執行權限', ShieldCheck, '核准 審批 代審 沙箱 存取權 提案'],
  ['extensions', '擴充管理', Network, '已安裝 外掛 技能 市集 MCP 伺服器 語言服務 LSP plugin'],
  ['automations', '排程與自動化', CalendarClock, '任務 提醒 定時'],
  ['about', '關於 I-Harness', Info, '版本 本機 診斷'],
]
const groups = [
  ['偏好設定', ['general', 'appearance', 'projects']],
  ['模型與用量', ['providers', 'coding-plans', 'usage']],
  ['代理設定', ['access', 'extensions', 'automations']],
  ['', ['about']],
]
const normalize = (value) => value.normalize('NFKC').trim().toLowerCase()
const homeSections = new Set(['appearance', 'providers', 'coding-plans', 'about'])
export function WorkbenchSettings({
  bridge,
  section,
  navigate,
  info,
  nav,
  view,
  sort,
  setSort,
  setMode,
  modeBusy,
  approval,
  choice,
  useSkill,
  showDiagnostics,
}) {
  const [search, filter] = useState('')
  const sectionKey = ['mcp', 'language', 'market'].includes(section) ? 'extensions' : section
  const menu = useRef(null)
  const tabId = React.useId()
  function changeTab(e) {
    if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(e.key) || e.nativeEvent.isComposing) return
    const tabs = [...e.currentTarget.querySelectorAll('[role=tab]')]
    const index = tabs.indexOf(e.target)
    if (index < 0) return
    e.preventDefault()
    const next = {
      Home: 0,
      End: tabs.length - 1,
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
    }[e.key]
    tabs[next].focus()
    tabs[next].click()
  }
  const term = normalize(search)
  const roleTerms = normalize([searchNames('子代理的模型偏好'), searchNames('角色 思考強度')].join(' '))
  const revealRoles = useRef(false)
  const available = info.mode === 'home' ? sections.filter(([key]) => homeSections.has(key)) : sections
  const matches = available.filter(([key, label, , terms]) => {
    if (key === 'general' && roleTerms.includes(term) && !['模型', 'model'].includes(term)) return true
    const names =
      key === 'appearance' ? searchNames('介面語言') + ' ' + languages.map((v) => v.label).join(' ') : ''
    return normalize(label + ' ' + terms + ' ' + names).includes(term)
  })
  function open(key) {
    revealRoles.current = Boolean(key === 'general' && term && roleTerms.includes(term))
    const destination =
      key !== 'extensions'
        ? key
        : /mcp|伺服器|服务器|server/.test(term)
          ? 'mcp'
          : /lsp|語言|语言|language/.test(term)
            ? 'language'
            : /市集|市场|marketplace/.test(term)
              ? 'market'
              : 'extensions'
    filter('')
    navigate(destination)
  }
  useLayoutEffect(() => {
    const container = menu.current?.closest('.neo-navigation-page')
    if (container) container.scrollTop = 0
  }, [sectionKey])
  useLayoutEffect(() => {
    if (sectionKey !== 'general' || !revealRoles.current || term) return
    revealRoles.current = false
    const panel = menu.current?.closest('.neo-settings')?.querySelector('.neo-role-settings')
    panel?.scrollIntoView?.({ block: 'center' })
  }, [sectionKey, term])
  return (
    <div className="neo-settings neo-settings-layout">
      <nav aria-label="設定分類" ref={menu}>
        <label className="neo-settings-mobile">
          設定分類
          <select aria-label="切換設定頁面" value={sectionKey} onChange={(e) => navigate(e.target.value)}>
            {available.map(([key, title]) => (
              <option key={key} value={key}>
                {title}
              </option>
            ))}
          </select>
        </label>
        <div className="neo-settings-menu">
          <label className="neo-settings-search">
            <Search size={14} />
            <input
              type="search"
              aria-label="搜尋設定"
              placeholder="搜尋設定"
              value={search}
              onChange={(e) => filter(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && term && matches.length) {
                  e.preventDefault()
                  open(matches[0][0])
                }
              }}
            />
          </label>
          {groups.map(([heading, keys]) => {
            const members = matches.filter((s) => keys.includes(s[0]))
            return (
              members.length > 0 && (
                <div className="neo-settings-group" key={heading}>
                  {heading && <h4>{heading}</h4>}
                  {members.map(([key, title, Icon]) => (
                    <button
                      key={key}
                      autoFocus={!term && key === sectionKey}
                      aria-current={key === sectionKey ? 'page' : undefined}
                      onClick={() => open(key)}
                    >
                      <Icon size={16} />
                      {title}
                    </button>
                  ))}
                </div>
              )
            )
          })}
          {!matches.length && <small role="status">沒有符合的設定。</small>}
          {!term && info.workspace && (
            <button
              type="button"
              className="neo-settings-folder"
              onClick={() => open('projects')}
              title={info.workspace}
            >
              <Folder size={16} />
              <span>
                <strong>{info.workspace.split(/[\\/]/).at(-1) || info.workspace}</strong>
                <small>目前工作區</small>
              </span>
            </button>
          )}
        </div>
      </nav>
      <section
        className={sectionKey === 'usage' ? undefined : 'neo-preferences'}
        data-settings-page={sectionKey}
        aria-label={sections.find((s) => s[0] === sectionKey)?.[1]}
      >
        {section !== 'usage' && (
          <header className="neo-pref-heading">
            <h3>{sections.find((s) => s[0] === sectionKey)?.[1]}</h3>
            {intros[sectionKey] && info.mode !== 'home' && <p>{intros[sectionKey]}</p>}
          </header>
        )}
        {section === 'appearance' && <Appearance />}
        {section === 'providers' && <ConnectionsSettings bridge={bridge} navigate={navigate} />}
        {section === 'coding-plans' && <CodingPlansSettings bridge={bridge} navigate={navigate} />}
        {section === 'automations' && (
          <AutomationSettings
            key={JSON.stringify([info.sessionScope, view?.sessionId, view?.birth])}
            bridge={bridge}
            view={view}
            choice={choice}
          />
        )}
        {section === 'usage' && (
          <UsageStatistics key={info.sessionScope} bridge={bridge} workspace={info.workspace} />
        )}
        {sectionKey === 'extensions' && (
          <>
            <div className="neo-extension-tabs" role="tablist" aria-label="擴充分類" onKeyDown={changeTab}>
              {[
                ['extensions', '已安裝'],
                ['market', '市集'],
                ['mcp', 'MCP 伺服器'],
                ['language', '語言服務'],
              ].map(([tab, title]) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  id={tabId + '-' + tab}
                  aria-controls={tabId + '-panel'}
                  tabIndex={section === tab ? 0 : -1}
                  aria-selected={section === tab}
                  onClick={() => navigate(tab)}
                >
                  {title}
                </button>
              ))}
            </div>
            <div role="tabpanel" id={tabId + '-panel'} aria-labelledby={tabId + '-' + section} tabIndex={0}>
              {section === 'extensions' ? (
                <InstalledExtensions
                  key={JSON.stringify([info.sessionScope, view?.sessionId, view?.birth])}
                  bridge={bridge}
                  useSkill={useSkill}
                />
              ) : section === 'market' ? (
                <Marketplace bridge={bridge} />
              ) : (
                <ServiceSettings
                  key={info.sessionScope + section}
                  bridge={bridge}
                  workspace={info.workspace}
                  kind={section === 'language' ? 'lsp' : 'mcp'}
                />
              )}
            </div>
          </>
        )}
        {section === 'general' && (
          <GeneralSettings bridge={bridge} scope={info.sessionScope} sort={sort} setSort={setSort} />
        )}
        {section === 'projects' && <ProjectSettings info={info} nav={nav} />}
        {section === 'access' && (
          <AccessSettings
            bridge={bridge}
            info={info}
            view={view}
            approval={approval}
            modeBusy={modeBusy}
            setMode={setMode}
          />
        )}
        {section === 'about' && <AboutSettings build={info.build} showDiagnostics={showDiagnostics} />}
      </section>
    </div>
  )
}

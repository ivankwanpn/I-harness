import React, { useLayoutEffect, useRef, useState } from 'react'
import { useSettingsTarget } from './SettingsTarget.jsx'
import { SettingsLeave, useSettingsLeave } from './SettingsLeave.jsx'
import { DevicePrices } from './UsagePricing.jsx'
import './settings-directory.css'
import { BarChart3, Folder, Info, SlidersHorizontal, Network, Users } from 'lucide-react'
import { ServiceSettings } from './ServiceSettings.jsx'
import { WebSearchSettings } from './WebSearchSettings.jsx'
import { InstalledExtensions, Marketplace } from './ExtensionSettings.jsx'
import { Appearance } from './Appearance.jsx'
import { languages, searchNames } from './ui-language.mjs'
import { ConnectionsSettings, CodingPlansSettings } from './ConnectionsSettings.jsx'
import { AutomationSettings } from './AutomationSettings.jsx'
import { CalendarClock } from 'lucide-react'
import { Cable, Sparkles } from 'lucide-react'
import { Palette, Search } from 'lucide-react'
import { UsageStatistics } from './UsageStatistics.jsx'
import { SessionToolSettings } from './SessionToolSettings.jsx'
import { GeneralSettings, AgentSettings, AboutSettings } from './PreferenceSections.jsx'
import { ProjectLibrary } from './ProjectLibrary.jsx'

const intros = {
  general: '設定這台裝置的對話操作與排列方式。',
  agents: '為工作區設定子代理數量、角色模型、背景工作和問題等候時間。',
  extensions: '管理工作區裡的技能、外部工具與語言服務。',
  about: '查看目前版本和這台裝置的會話診斷。',
}
const sections = [
  ['general', '一般', SlidersHorizontal, '追問 佇列 引導 順序 視窗 背景 工作列 系統匣 關閉 通知區 tray'],
  ['appearance', '外觀與主題', Palette, '深色 淺色 配色 跟隨系統 語言'],
  ['projects', '專案與工作區', Folder, '資料夾 分組 目錄'],
  ['providers', '供應商與模型', Cable, 'API 金鑰 連線 協議 端點'],
  ['coding-plans', 'Coding Plan 訂閱', Sparkles, 'ChatGPT Codex 額度'],
  ['usage', '用量統計', BarChart3, '命中率 快取 緩存 權杖 Token cache 費用 計價 價目 重試 輸入比較'],
  ['agents', '代理偏好', Users, '角色模型 問題 略過 背景工作'],
  ['extensions', '擴充管理', Network, '已安裝 外掛 技能 市集 MCP 伺服器 語言服務 LSP plugin'],
  ['automations', '排程與自動化', CalendarClock, '任務 提醒 定時'],
  ['about', '關於 I-Harness', Info, '版本 本機 診斷'],
]
const groups = [
  ['偏好設定', ['general', 'appearance', 'projects']],
  ['模型與用量', ['providers', 'coding-plans', 'usage']],
  ['代理設定', ['agents', 'extensions', 'automations']],
  ['', ['about']],
]
const normalize = (value) => value.normalize('NFKC').trim().toLowerCase()
const scopeHints = {
  agents: '選擇要設定問題等待時間、背景模型、子代理和代審模型的工作區。',
  usage: '選擇工作區以查看供應商、模型和會話用量。',
  extensions: '選擇工作區以管理已安裝的技能、外掛和工具。',
  market: '選擇工作區以瀏覽市集和安裝技能。',
  mcp: '選擇工作區以管理 MCP 伺服器連線。',
  language: '選擇工作區以設定語言服務和等候時間。',
  'web-search': '選擇工作區以設定網頁搜尋。',
  automations: '選擇工作區以查看及管理排程。新增排程時，在要接收任務的會話中操作。',
}

export function WorkbenchSettings({ leaveRef, ...props }) {
  return <SettingsLeave leaveRef={leaveRef}><SettingsPage {...props} /></SettingsLeave>
}

function SettingsPage({
  bridge,
  section,
  navigate: go,
  info,
  nav,
  view,
  sort,
  setSort,
  choice,
  useSkill,
  showDiagnostics,
}) {
  const [search, filter] = useState('')
  const block = useSettingsLeave()
  function navigate(next) {
    if (next === section) return
    const leave = () => go(next)
    if (!block(leave)) leave()
  }
  const sectionKey = ['mcp', 'language', 'market', 'web-search'].includes(section) ? 'extensions' : section
  const target = useSettingsTarget(bridge, info, nav)
  const folder = target.info.workspace
  const scope = target.info.sessionScope
  const picker = target.picker(scopeHints[section])
  const conversation = target.conversation ? view : null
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
  const capacityTerms = normalize([searchNames('同時執行的子代理數'), searchNames('子代理上限 並行 並發')].join(' '))
  const reviewTerms = normalize([searchNames('代審模型'), searchNames('代我核准')].join(' '))
  const revealGroup = useRef(null)
  const matches = sections.filter(([key, label, , terms]) => {
    if (
      key === 'agents' &&
      (roleTerms.includes(term) || reviewTerms.includes(term) || capacityTerms.includes(term)) &&
      !['模型', 'model'].includes(term)
    )
      return true
    return normalize(
      [
        searchNames(label),
        searchNames(terms),
        key === 'extensions' ? searchNames('Code Mode · 批次讀取檔案') + ' code_mode ptc run_code ' + ' ' + searchNames('程式化工具') : '',
        key === 'extensions'
          ? [searchNames('電腦使用 · 唯讀觀察與截圖'), searchNames('電腦使用 · 受控操作'), 'computer-use-control'].join(' ')
          : '',
        key === 'extensions' ? searchNames('網頁搜尋') + ' web_fetch web_search deepseek search api ' + searchNames('讀取網址') : '',
        key === 'appearance' ? searchNames('介面語言') + ' ' + languages.map((v) => v.label).join(' ') : '',
      ].join(' '),
    ).includes(term)
  })
  function open(key) {
    revealGroup.current =
      key === 'agents' && term
        ? reviewTerms.includes(term)
          ? '.neo-pref-review'
          : roleTerms.includes(term)
            ? '.neo-role-settings'
            : capacityTerms.includes(term) ? '.neo-subagent-capacity' : null
        : null
    const destination =
      key !== 'extensions'
        ? key
        : term && (searchNames('網頁搜尋').toLowerCase().includes(term) ||
            searchNames('讀取網址').toLowerCase().includes(term) || 'web_fetch web_search deepseek search api'.includes(term))
          ? 'web-search'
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
    if (sectionKey !== 'agents' || !revealGroup.current || term) return
    const panel = menu.current?.closest('.neo-settings')?.querySelector(revealGroup.current)
    revealGroup.current = null
    panel?.scrollIntoView?.({ block: 'center' })
  }, [sectionKey, term])
  return (
    <div className="neo-settings neo-settings-layout">
      <nav aria-label="設定分類" ref={menu}>
        <label className="neo-settings-mobile">
          設定分類
          <select aria-label="切換設定頁面" value={sectionKey} onChange={(e) => navigate(e.target.value)}>
            {sections.map(([key, title]) => (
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
        </div>
      </nav>
      <section
        className={
          sectionKey === 'projects'
            ? 'neo-project-page'
            : sectionKey === 'usage' && folder
              ? undefined
              : 'neo-preferences'
        }
        data-settings-page={sectionKey}
        aria-label={sections.find((s) => s[0] === sectionKey)?.[1]}
      >
        {section !== 'projects' && (section !== 'usage' || !folder) && (
          <header className="neo-pref-heading">
            <h3>{sections.find((s) => s[0] === sectionKey)?.[1]}</h3>
            {intros[sectionKey] && (sectionKey !== 'about' || showDiagnostics) && <p>{intros[sectionKey]}</p>}
          </header>
        )}
        {section === 'appearance' && <Appearance />}
        {section === 'providers' && <ConnectionsSettings bridge={bridge} navigate={navigate} />}
        {section === 'coding-plans' && <CodingPlansSettings bridge={bridge} navigate={navigate} />}
        {section === 'automations' && (
          <>
            {picker}
            {folder && (
              <AutomationSettings
                key={JSON.stringify([scope, conversation?.sessionId, conversation?.birth])}
                bridge={target.bridge}
                view={conversation}
                choice={target.conversation ? choice : undefined}
              />
            )}
          </>
        )}
        {section === 'usage' && (
          <>
            {folder ? (
              <UsageStatistics key={scope} bridge={target.bridge} workspace={folder} targetPicker={picker} />
            ) : (
              <>
                {picker}
                <DevicePrices bridge={bridge} />
              </>
            )}
          </>
        )}
        {sectionKey === 'extensions' && (
          <>
            <div className="neo-extension-tabs" role="tablist" aria-label="擴充分類" onKeyDown={changeTab}>
              {[
                ['extensions', '已安裝'],
                ['market', '市集'],
                ['web-search', '網頁搜尋'],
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
              {picker}
              {folder && section === 'extensions' && (
                <SessionToolSettings bridge={bridge} view={conversation} />
              )}
              {folder &&
                (section === 'extensions' ? (
                  <InstalledExtensions
                    key={JSON.stringify([scope, conversation?.sessionId, conversation?.birth])}
                    bridge={target.bridge}
                    useSkill={target.conversation ? useSkill : undefined}
                  />
                ) : section === 'web-search' ? (
                  <WebSearchSettings key={scope} bridge={target.bridge} showTools={() => navigate('extensions')} showProviders={() => navigate('providers')} />
                ) : section === 'market' ? (
                  <Marketplace key={scope} bridge={target.bridge} />
                ) : (
                  <ServiceSettings
                    key={scope + section}
                    bridge={target.bridge}
                    workspace={folder}
                    kind={section === 'language' ? 'lsp' : 'mcp'}
                  />
                ))}
            </div>
          </>
        )}
        {section === 'general' && <GeneralSettings bridge={bridge} sort={sort} setSort={setSort} />}
        {section === 'agents' && (
          <AgentSettings bridge={target.bridge} scope={scope} targetPicker={picker} />
        )}
        {section === 'projects' && <ProjectLibrary nav={nav} />}
        {section === 'about' && <AboutSettings build={info.build} showDiagnostics={showDiagnostics} />}
      </section>
    </div>
  )
}

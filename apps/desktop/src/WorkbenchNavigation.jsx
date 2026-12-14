import React from 'react'
import {
  ChartNoAxesColumn,
  Folders,
  MessagesSquare,
  Puzzle,
  Search,
  Settings,
  SquarePen,
  SquareTerminal,
  SunMoon,
} from 'lucide-react'
import { toggleAppearance } from './Appearance.jsx'

export function WorkbenchNavigation({
  page,
  homeOpen,
  homeButtonRef,
  onHome,
  onHomePointerEnter,
  onHomePointerLeave,
  onOpenWorkspace,
  onCreate,
  canCreate,
  openPage,
  ready,
  report,
}) {
  const main =
    page === 'projects' || page === 'search' || page === 'usage'
      ? page
      : ['extensions', 'mcp', 'language', 'market'].includes(page)
        ? 'extensions'
        : page
          ? 'settings'
          : 'home'
  function item(id, Icon, label, open, attrs = {}) {
    return (
      <button
        type="button"
        className={'navigation-button navigation-' + id}
        aria-current={main === id ? 'page' : undefined}
        title={label}
        aria-label={label}
        onClick={open}
        {...attrs}
      >
        <Icon size={18} aria-hidden="true" />
      </button>
    )
  }
  return (
    <nav className="navigation-rail" aria-label="主導覽">
      <div className="neo-app-symbol" aria-hidden="true">
        <SquareTerminal size={18} />
      </div>
      {item('home', MessagesSquare, '首頁', onHome, {
        ref: homeButtonRef,
        'aria-expanded': homeOpen,
        'aria-controls': 'navigation-sidebar',
        onPointerEnter: onHomePointerEnter,
        onPointerLeave: onHomePointerLeave,
      })}
      {item('create', SquarePen, '新增會話', onCreate, { disabled: !canCreate })}
      {item(
        'projects',
        Folders,
        onOpenWorkspace ? '開啟工作區' : '專案',
        onOpenWorkspace ?? (() => openPage('projects')),
        { disabled: !ready && !onOpenWorkspace },
      )}
      {item('search', Search, '搜尋會話', () => openPage('search'), { disabled: !ready })}
      <span className="neo-rail-rule" />
      {item('extensions', Puzzle, '擴充管理', () => openPage('extensions'), { disabled: !ready })}
      {item('usage', ChartNoAxesColumn, '用量統計', () => openPage('usage'), { disabled: !ready })}
      <span className="neo-rail-space" />
      {item('theme', SunMoon, '切換深淺色', () => {
        try {
          toggleAppearance()
        } catch {
          report('無法儲存這台裝置的外觀偏好。')
        }
      })}
      {item('settings', Settings, '設定', () => openPage(onOpenWorkspace ? 'providers' : 'general'))}
    </nav>
  )
}

import { useEffect, useLayoutEffect, useRef } from 'react'
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChartNoAxesColumn, CircleDot, Compass, FileSearch, FolderOpen, Keyboard,
  ListChecks, MessageSquarePlus, MessagesSquare, PanelLeft, PanelRight, Search, Settings,
  SlidersHorizontal, SquarePen, TextCursorInput, Users,
} from 'lucide-react'
import { panelTools, launchers } from './PanelLaunchers.jsx'
import { adjacentSession, bindings, keyAction } from './workbench-commands.mjs'
import { sessionRows } from './ProjectSessions.jsx'
import { lastDirectoryEdit, turnTab } from './turn-locator.mjs'
import { ui } from './ui-language.mjs'

function workbenchActions({
  page, setPage, setPanel, findMessages, openPage, showTool, launchTool,
  toolTabs, sidebar, view, info, sessions, navigation, sort, editor, progress, teamTrigger,
  activity, create, canCreate, canChooseModel, loadModels, canOpenGoal, openSideChat,
  canSeeProgress, allowSideSession, offline, readingNavigation, showDiagnostics, chooseDocument,
}) {
  const enabled = Boolean(view && !offline)
  const commands = []
  const add = (id, label, Icon, run, alias, detail) => {
    if (typeof run === 'function') commands.push({ id, label, Icon, run, alias, detail, keys: bindings[id] })
  }
  const switcher = (scope) => () => setPanel('quick:' + scope)
  const inChat = (run) => () => {
    if (page) setPage(null)
    run()
  }
  const focus = (field) => requestAnimationFrame(() => {
    if (field && field === editor.current && !field.closest('[hidden]') &&
        !document.querySelector('dialog[open]')) field.focus({ preventScroll: true })
  })
  const move = (direction) => () => {
    const folder = navigation.state?.folders.find((f) => f.id === info.sessionScope)
    if (!folder) return
    const { rows } = sessionRows({ folders: [folder] }, new Map(), {
      scope: info.sessionScope, local: sessions, label: navigation.label, order: sort,
    })
    const id = adjacentSession(rows, view.sessionId, direction)
    if (id) navigation.pickConversation(folder, id)
  }
  const act = (jump) => () => {
    if (jump()) setPage(null)
  }
  add('create', ui('新增會話'), SquarePen, canCreate && create, 'new chat')
  add('workspace', ui('開啟工作區'), FolderOpen, !navigation.opening && (() => navigation.open()), 'open folder workspace')
  add('find', ui('在目前對話中尋找'), Search, enabled && view.birth && (() => findMessages('session')), 'find chat message')
  add('search', ui('搜尋所有對話'), FileSearch, () => findMessages('all'), 'search messages')
  if (enabled && navigation.visits) {
    const { back, forward, canBack, canForward } = navigation.visits
    add('back', ui('返回上一個對話'), ArrowLeft, canBack && back, 'history back')
    add('forward', ui('前進至下一個對話'), ArrowRight, canForward && forward, 'history forward')
  }
  add('pending', ui('下一個待處理對話'), CircleDot,
    activity.pendingCount && !navigation.opening && act(activity.nextPending), 'pending approval question', String(activity.pendingCount))
  add('unread', ui('下一個未讀對話'), MessagesSquare,
    activity.unreadCount && !navigation.opening && act(activity.nextUnread), 'unread', String(activity.unreadCount))
  add('running', ui('下一個執行中對話'), CircleDot,
    activity.runningCount && !navigation.opening && act(activity.nextRunning), 'running', String(activity.runningCount))
  const last = enabled && lastDirectoryEdit(view)
  if (last) add('last', ui('檢閱最近一次修改'), panelTools.changes.Icon,
    inChat(() => showTool(turnTab({ ...last, birth: view.birth }))), 'last diff changes')
  add('focus', ui('回到輸入框'), TextCursorInput, enabled && inChat(() => focus(editor.current)), 'focus composer input')
  if (readingNavigation && !page && enabled) {
    add('previousPrompt', ui('上一則提問'), ArrowUp, () => readingNavigation.current?.step(-1), 'previous prompt')
    add('nextPrompt', ui('下一則提問'), ArrowDown, () => readingNavigation.current?.step(1), 'next prompt')
  }
  add('models', ui('選擇模型'), SlidersHorizontal, canChooseModel && inChat(() => {
    setPanel('models')
    void loadModels(true)
  }), 'model provider')
  add('progress', ui('切換會話進度'), ListChecks,
    canSeeProgress && inChat(() => progress.trigger.current?.click()), 'progress todo')
  add('team', ui('查看團隊進度'), Users,
    canSeeProgress && inChat(() => teamTrigger.current?.click()), 'team agents')
  add('goal', ui('會話目標'), panelTools.goal.Icon,
    canOpenGoal && inChat(() => showTool('goal')), 'goal')
  add('aside', ui('新增側邊對話'), MessageSquarePlus,
    enabled && allowSideSession && inChat(() => openSideChat()), '/btw side chat')
  if (enabled && sessions.length > 1 && !navigation.opening) {
    add('previous', ui('上一個對話'), ArrowUp, move(-1), 'previous chat')
    add('next', ui('下一個對話'), ArrowDown, move(1), 'next chat')
  }
  add('sidebar', ui('切換側欄'), PanelLeft, inChat(sidebar.toggle), 'sidebar')
  add('right', ui('切換右側欄'), PanelRight, enabled && inChat(() => {
    if (toolTabs.snapshot().visible) toolTabs.hide()
    else toolTabs.reveal()
  }), 'panel')
  if (enabled) {
    if (chooseDocument) add('openDocument', ui('開啟工作區檔案'), FolderOpen, inChat(chooseDocument), 'open file document')
    for (const key of [...launchers, 'outputs', 'jobs', 'context', 'notes', 'instructions', 'skills', 'relations']) {
      const { label, Icon } = panelTools[key]
      add(key === 'files' ? 'picker' : key, label, Icon,
        inChat(() => launchers.includes(key) ? launchTool(key) : showTool(key)), key)
    }
  }
  add('general', ui('設定'), Settings, () => openPage(info ? 'general' : 'providers'), 'settings preferences')
  add('usage', ui('用量統計'), ChartNoAxesColumn, () => openPage('usage'), 'usage tokens')
  add('providers', ui('供應商與模型'), SlidersHorizontal, () => openPage('providers'), 'providers')
  add('projects', ui('專案'), FolderOpen, () => openPage('library'), 'projects')
  add('diagnostics', ui('查看會話診斷'), ListChecks, info && showDiagnostics && inChat(showDiagnostics), 'session diagnostics')
  add('quick', ui('快速開啟'), Compass, switcher('all'), 'quick open')
  add('actions', ui('搜尋操作'), Keyboard, switcher('actions'), 'commands')
  add('conversations', ui('切換對話'), MessagesSquare, switcher('conversations'), 'switch conversations')
  add('files', ui('快速開啟檔案'), FileSearch, enabled && switcher('files'), 'find file')
  add('shortcuts', ui('鍵盤快速鍵'), Keyboard, switcher('shortcuts'), 'keyboard shortcuts')

  return commands
}

export function useWorkbenchCommands(options) {
  const { embedded, editor, panel } = options
  // Build the list on demand, not for every streaming delta in every pane.
  const current = useRef(null)
  useLayoutEffect(() => {
    current.current = !panel && !embedded ? options : null
  })
  useEffect(() => {
    if (embedded) return
    function handleKey(event) {
      const live = current.current
      if (!live) return
      const key = keyAction(event, event.target === editor.current)
      const command = key && workbenchActions(live).find((row) => row.id === key)
      if (!command || document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')) return
      event.preventDefault()
      if (live.page && !['quick', 'actions', 'conversations', 'files', 'shortcuts', live.page].includes(key))
        live.leaveSettings(command.run)
      else command.run()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [embedded, editor])
  return !embedded && panel?.startsWith('quick:') ? workbenchActions(options) : []
}

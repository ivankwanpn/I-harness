import { sourceScope, sourcePosition, sourceLabel } from './source-tab.mjs'
import { turnAnchor } from './turn-locator.mjs'
import { agentAnchor } from './agent-tab.mjs'
import { sideAnchor } from './side-chat.mjs'
import { shellAnchor } from './command-activity.mjs'
const tools = new Set([
  'files',
  'context',
  'outputs',
  'changes',
  'jobs',
  'instructions',
  'todos',
  'skills',
  'notes',
  'services',
  'language',
  'model-work',
  'relations',
])
const instance =
  /^(new|browser|terminal|picker):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const closedTabLimit = 30
const ordered = (tabs) => [
  ...tabs.filter((key) => !key.startsWith('new:')),
  ...tabs.filter((key) => key.startsWith('new:')),
]
function restorable(key, url) {
  if (key.startsWith('terminal:') || key.startsWith('new:') || key.startsWith('picker:')) return false
  if (!key.startsWith('browser:')) return true
  try {
    const page = new URL(url)
    return (page.protocol === 'http:' || page.protocol === 'https:') && !page.username && !page.password
  } catch {
    return false
  }
}

function validTab(key) {
  if (typeof key !== 'string') return false
  if (tools.has(key) || instance.test(key)) return true
  if (sourceScope(key)) return true
  if (turnAnchor(key)) return true
  if (agentAnchor(key) || sideAnchor(key) || shellAnchor(key)) return true
  if (key.startsWith('output:')) return /^(?:ro1|rov1)\.[a-f0-9]{64}$/.test(key.slice(7))
  if (key.startsWith('job:')) return /^[0-9a-f]{64}$/.test(key.slice(4))
  if (!key.startsWith('file:')) return false
  const path = key.slice(5)
  return (
    Boolean(path) &&
    !/[\\:\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every((s) => s && s !== '.' && s !== '..')
  )
}

export function sidebarKey(info, sessionId) {
  return info && sessionId
    ? JSON.stringify(['neo-tool-tabs', 1, info.workspace, info.directoryId, sessionId])
    : null
}

export function fileTabsToClose(tabs, keep, rightOnly = false) {
  const position = tabs.indexOf(keep)
  if (position < 0) return []
  return tabs.filter((key, i) => key.startsWith('file:') && key !== keep && (!rightOnly || i > position))
}

/** Only navigation is stored. File contents, tool grants and running operations have their own owners. */
export function sidebarTabs(storage, scope, windowDrafts, sessionScope) {
  const memory = windowDrafts?.sideTabs(sessionScope, scope)
  let saved
  try {
    if (scope) saved = memory?.unsavedNavigation ?? JSON.parse(storage.getItem(scope))
  } catch {}
  const tabs = Array.isArray(saved?.tabs) ? [...new Set(saved.tabs.filter(validTab))] : []
  let recent = Array.isArray(saved?.recent)
    ? saved.recent
        .filter(
          (r, i, rows) =>
            r &&
            validTab(r.key) &&
            restorable(r.key, r.url) &&
            !tabs.includes(r.key) &&
            Number.isSafeInteger(r.index) &&
            r.index >= 0 &&
            rows.findIndex((x) => x?.key === r.key) === i,
        )
        .slice(0, closedTabLimit)
    : []
  let state = {
    tabs,
    current: tabs.includes(saved?.current) ? saved.current : (tabs.at(-1) ?? null),
    visible: Boolean(tabs.length && saved?.visible === true),
  }
  const listeners = new Set()
  const labels = new Map()
  // File positions, search hits and their previews are scoped to this live
  // tab set. Persist only the existing file tab names, never search contents.
  const fileSelections = new Map()
  // Zoom, reading offsets and an unfinished address are window-only. They
  // belong to the open tab, not to the persisted recent-pages list.
  const readers = memory ? (memory.readers ??= new Map()) : new Map()
  const sources = new Map()
  const turnPaths = new Map()
  const sideDrafts = memory?.drafts ?? new Map()
  const sideChoices = memory?.choices ?? new Map()
  // Only the controller that received a direct /btw submission may send it.
  // Reopening a tab, including a recent tab, restores the editable draft.
  let delivery
  function dropDelivery() {
    if (delivery) delivery.seed.deliver = false
    delivery = undefined
  }
  function rememberDraft(key, value, opening = false) {
    if (delivery?.key === key && (!value || value.draft !== delivery.seed.draft ||
        value.attachments !== delivery.seed.attachments || value.attempt || value.birth))
      dropDelivery()
    if (!value) return sideDrafts.delete(key)
    if (!Object.hasOwn(value, 'deliver')) {
      sideDrafts.set(key, value)
      return
    }
    const { deliver, ...draft } = value
    sideDrafts.set(key, draft)
    if (opening && deliver === true && draft.draft && !draft.attempt && !draft.birth) {
      dropDelivery()
      delivery = { key, seed: { ...draft, deliver: true } }
    }
  }
  const offsets = new Map()
  const expandedLogs = new Set()
  for (const key of [...tabs, ...recent.map((r) => r.key)]) {
    if (turnAnchor(key) && typeof saved?.turnPaths?.[key] === 'string')
      turnPaths.set(key, saved.turnPaths[key])
    const position = sourcePosition(key, saved?.sources?.[key])
    if (position) sources.set(key, position)
  }
  let preview
  function persist() {
    const kept = new Set([...state.tabs, ...recent.map((r) => r.key)])
    for (const key of sources.keys()) if (!kept.has(key)) sources.delete(key)
    for (const key of turnPaths.keys()) if (!kept.has(key)) turnPaths.delete(key)
    for (const key of sideChoices.keys()) if (!kept.has(key)) sideChoices.delete(key)
    for (const key of sideDrafts.keys()) if (!kept.has(key)) sideDrafts.delete(key)
    for (const key of offsets.keys()) if (!kept.has(key)) offsets.delete(key)
    for (const key of expandedLogs) if (!kept.has(key)) expandedLogs.delete(key)
    const navigation = {
      ...state, recent,
      ...(sources.size && { sources: Object.fromEntries(sources) }),
      ...(turnPaths.size && { turnPaths: Object.fromEntries(turnPaths) }),
    }
    try {
      storage.setItem(scope, JSON.stringify(navigation))
      if (memory) delete memory.unsavedNavigation
    } catch {
      if (memory) memory.unsavedNavigation = navigation
    }
  }
  function set(next) {
    for (const key of fileSelections.keys()) if (!next.tabs.includes(key)) fileSelections.delete(key)
    for (const key of readers.keys()) if (!next.tabs.includes(key)) readers.delete(key)
    if (!scope) return
    if (delivery && (!next.visible || next.current !== delivery.key)) dropDelivery()
    state = next
    persist()
    for (const notify of listeners) notify()
  }
  return {
    snapshot: () => state,
    sideChoice: (key) => sideChoices.get(key),
    saveSideChoice(key, choice) {
      if (!sideAnchor(key) || !state.tabs.includes(key)) return
      if (choice) sideChoices.set(key, choice)
      else sideChoices.delete(key)
    },
    sideDraft: (key) => delivery && delivery.key === key && delivery.seed.deliver ? delivery.seed : sideDrafts.get(key),
    saveSideDraft(key, draft) {
      if (!sideAnchor(key) || !state.tabs.includes(key)) return
      rememberDraft(key, draft)
    },
    agentOffset: (key) => offsets.get(key) ?? 0,
    agentLogExpanded: (key) => expandedLogs.has(key),
    rememberAgentLog(key, expanded) {
      if (!agentAnchor(key) || !state.tabs.includes(key)) return
      if (expanded) expandedLogs.add(key)
      else expandedLogs.delete(key)
    },
    rememberAgentOffset(key, value) {
      if (agentAnchor(key) && state.tabs.includes(key) && Number.isFinite(value) && value >= 0)
        offsets.set(key, value)
    },
    turnPath: (key) => turnPaths.get(key),
    rememberTurn(key, path) {
      if (!turnAnchor(key) || !state.tabs.includes(key) || typeof path !== 'string' || !path || turnPaths.get(key) === path) return
      turnPaths.set(key, path)
      set({ ...state })
    },
    sourcePosition: (key) => sources.get(key),
    rememberSource(key, chosen) {
      const position = sourcePosition(key, chosen)
      if (!scope || !state.tabs.includes(key) || !position) return
      const previous = sources.get(key)
      if (
        previous?.receipt === position.receipt &&
        previous.index === position.index &&
        previous.cursor === position.cursor &&
        previous.label === position.label &&
        previous.shortVersion === position.shortVersion
      )
        return
      sources.set(key, position)
      if (previous?.label !== position.label || previous?.shortVersion !== position.shortVersion)
        set({ ...state })
      else persist()
    },
    subscribe(notify) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    recent: () => recent,
    label: (key) => labels.get(key) ?? sourceLabel(key, sources, state.tabs),
    namePage(key, title) {
      if (
        !state.tabs.includes(key) ||
        !(key.startsWith('browser:') || key.startsWith('output:') || agentAnchor(key)) ||
        typeof title !== 'string' ||
        labels.get(key) === title
      )
        return
      labels.set(key, title)
      state = { ...state }
      for (const notify of listeners) notify()
    },
    preview: () => preview,
    readerState(key, birth) {
      if (!state.tabs.includes(key) || !(key.startsWith('file:') || key.startsWith('browser:'))) return
      const saved = readers.get(key)
      if (saved && saved.birth === birth) return saved.state
      const view = {}
      readers.set(key, { birth, state: view })
      return view
    },
    fileSelection: key => fileSelections.get(key),
    openFile(path, from, permanent = false, { revision, hit, location } = {}) {
      const key = 'file:' + path
      if (!validTab(key)) return
      readers.delete(key)
      // Every explicit open replaces the old target for this path. A file
      // link must not reveal an older version pinned by a content search.
      fileSelections.set(key, { revision, hit, location, sequence: (fileSelections.get(key)?.sequence ?? 0) + 1 })
      const existing = state.tabs.includes(key)
      const replace = from === 'files' || from?.startsWith('picker:') ? from : preview
      const index = state.tabs.indexOf(replace)
      const tabs = state.tabs.filter((item) => item !== replace || item === key)
      if (!existing) tabs.splice(index < 0 ? tabs.length : index, 0, key)
      preview = permanent || (existing && key !== preview) ? undefined : key
      recent = recent.filter((r) => r.key !== key)
      set({ tabs: ordered(tabs), current: key, visible: true })
    },
    pin(key) {
      if (preview === key) {
        preview = undefined
        set({ ...state })
      }
    },
    newTab() {
      const key = 'new:' + crypto.randomUUID()
      set({ tabs: [...state.tabs, key], current: key, visible: true })
      return key
    },
    reveal() {
      if (!state.current) return this.newTab()
      if (!state.visible) set({ ...state, visible: true })
    },
    show(key, seed) {
      if (!scope || !validTab(key) || (state.visible && state.current === key)) return
      const existing = state.tabs.includes(key)
      // Publish the initial draft and locator together. Focusing or reopening
      // an existing side conversation never arms another delivery.
      if (seed?.draft && !existing && !sideDrafts.has(key) && !recent.some(r => r.key === key) && sideAnchor(key))
        rememberDraft(key, seed, true)
      const tabs = existing ? state.tabs : [...state.tabs, key]
      recent = recent.filter((r) => r.key !== key)
      set({ tabs: ordered(tabs), current: key, visible: true })
    },
    // A chosen tool consumes only the launcher that opened it. Selecting an existing tab is plain navigation.
    launch(key, from) {
      if (!validTab(key)) return
      const replace = typeof from === 'string' && (from.startsWith('new:') || from.startsWith('picker:'))
      const old = state.tabs.indexOf(from)
      if (!replace || old < 0) {
        if (old >= 0 && state.current !== from) {
          if (!state.tabs.includes(key)) set({ ...state, tabs: ordered([...state.tabs, key]) })
          return
        }
        return this.show(key)
      }
      const tabs = state.tabs.filter((item) => item !== from)
      if (!tabs.includes(key)) tabs.splice(old, 0, key)
      recent = recent.filter((r) => r.key !== key)
      set({
        tabs: ordered(tabs),
        current: state.current === from ? key : state.current,
        visible: state.visible,
      })
    },
    reopen(key = recent[0]?.key, from, restoredKey = key) {
      const entry = recent.find((r) => r.key === key)
      if (!entry || !validTab(restoredKey)) return
      const tabs = state.tabs.filter((k) => k !== restoredKey && !(k === from && from.startsWith('new:')))
      tabs.splice(Math.min(tabs.length, entry.index), 0, restoredKey)
      recent = recent.filter((r) => r.key !== key)
      set({ tabs: ordered(tabs), current: restoredKey, visible: true })
    },
    hide() {
      if (state.visible) set({ ...state, visible: false })
    },
    move(key, target, after = false) {
      if (
        key === target ||
        key.startsWith('new:') ||
        target.startsWith('new:') ||
        !state.tabs.includes(key) ||
        !state.tabs.includes(target)
      )
        return
      const tabs = state.tabs.filter((k) => k !== key)
      tabs.splice(tabs.indexOf(target) + (after ? 1 : 0), 0, key)
      set({ ...state, tabs })
    },
    closeFiles(keep, rightOnly) {
      const removed = new Set(fileTabsToClose(state.tabs, keep, rightOnly))
      if (!removed.size) return
      // Publish once. Reopening leftmost first restores the original positions
      // without activating intervening terminals, side conversations or guests.
      const closed = []
      const tabs = state.tabs.filter((key, index) => {
        if (!removed.has(key)) return true
        closed.push({ key, index })
        return false
      })
      recent = [...closed, ...recent].slice(0, closedTabLimit)
      if (removed.has(preview)) preview = undefined
      set({ ...state, tabs, current: removed.has(state.current) ? keep : state.current })
    },
    close(key, page) {
      const index = state.tabs.indexOf(key)
      if (index < 0) return
      if (preview === key) preview = undefined
      if (restorable(key, page?.url))
        recent = [
          {
            key,
            index,
            ...(key.startsWith('browser:') && {
              url: page.url,
              label: page.title || new URL(page.url).hostname,
            }),
          },
          ...recent.filter((r) => r.key !== key),
        ].slice(0, closedTabLimit)
      labels.delete(key)
      const tabs = state.tabs.filter((item) => item !== key)
      const current = key === state.current ? (tabs[index] ?? tabs[index - 1] ?? null) : state.current
      set({ tabs, current, visible: state.visible && Boolean(current) })
    },
  }
}

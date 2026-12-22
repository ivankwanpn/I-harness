const { contextBridge, ipcRenderer, webUtils } = require('electron')
const prefix = '--ih-setup-language='
const setupLanguage = process.argv.findLast((arg) => arg.startsWith(prefix))?.slice(prefix.length)
const observers = new Set()
const visits = new Set()
function broadcast(_event, notice, visit) {
  for (const observer of [...observers]) {
    if (observer.visit !== undefined && visit !== observer.visit) continue
    try {
      observer.listener(notice)
    } catch {
      console.error('Neo could not deliver one desktop notice.')
    }
  }
}
function read(result) {
  if (result?.ok) return result.value
  const error = result?.error ?? {},
    explanation = error.message || error.code || 'Desktop operation failed'
  throw Object.assign(
    new Error(
      (error.code && !explanation.includes(error.code) ? error.code + ' · ' : '') +
        explanation +
        (error.cleanupCode ? ' · ' + error.cleanupCode : ''),
    ),
    { code: error.code },
  )
}
async function switchTo(ticket, worktreeModel) {
  const invoke = (kind, params = {}) => ipcRenderer.invoke('neo:request', kind, params, ticket).then(read)
  let config, history
  try {
    ;[config, history] = await Promise.all([invoke('bootstrap'), invoke('list', { withIssues: true })])
  } catch {
    // Abandon only the proposed destination. The original page is still mounted.
    await invoke('window/workspace-ready', { ok: false })
    throw Error('WORKSPACE_UNAVAILABLE')
  }
  const destination = await invoke('window/workspace-ready', { ok: true })
  for (const notify of [...visits]) notify({ ...destination, config, history, ...(worktreeModel && { worktreeModel }) })
}
function reopenWorkspace(_event, ticket, visit) {
  void switchTo(ticket).catch(() => broadcast(null, {
    type: 'navigation/launch-error', message: '無法開啟指定的工作區或對話，已保留目前的工作位置。',
  }, visit))
}
// Pin calls to the view that issued them, even if it has since unmounted.
function port(visit) {
  const call = (kind, params) => ipcRenderer.invoke('neo:request', kind, params, visit)
  return {
    changeSubscription: (params) => call('coding-plans/change', params),
    deliver(kind, params) {
      if (!['submit', 'steer', 'aside'].includes(kind)) throw Error('Unknown message delivery')
      return call(kind, params)
    },
    async request(kind, params = {}) {
      if (kind === 'composer/workspace-path') {
        // Only a File supplied by the OS has a native location. Keep the
        // absolute name inside the isolated bridge and the main process.
        const file = params.file && webUtils.getPathForFile(params.file)
        return file ? read(await call(kind, { file })) : null
      }
      // Carry only the user's model choice to the first chat at the new
      // location. It is not a grant and does not enter the native Git request.
      let worktreeModel
      if (kind === 'navigation/worktree' && params.selection) {
        const { profile, model, reasoningEffort } = params.selection
        worktreeModel = { profile, model, reasoningEffort }
        const { selection, ...locator } = params
        params = locator
      }
      const value = read(await call(kind, params))
      if (['navigation/choose', 'navigation/open', 'navigation/worktree', 'search/open'].includes(kind) && value?.workspaceTicket) {
        await switchTo(value.workspaceTicket, worktreeModel)
        return { opened: true, ...(kind === 'search/open' && { accepted: true }) }
      }
      return value
    },
    onEvent(listener) {
      const watcher = { visit, listener }
      if (!observers.size) ipcRenderer.on('neo:event', broadcast)
      observers.add(watcher)
      return () => {
        if (observers.delete(watcher) && !observers.size) ipcRenderer.removeListener('neo:event', broadcast)
      }
    },
  }
}
contextBridge.exposeInMainWorld(
  'neo',
  Object.freeze({
    setupLanguage: ['zh-Hant', 'zh-Hans', 'en'].includes(setupLanguage) ? setupLanguage : 'zh-Hant',
    windowsTray: process.platform === 'win32',
    ...port(),
    clipboard: {
      writeText: (text) => ipcRenderer.invoke('neo:request', 'window/copy-text', { text }).then(read),
    },
    media: {
      onEvent(listener) {
        const notify = (_event, data) => listener(data)
        ipcRenderer.on('neo:media', notify)
        return () => ipcRenderer.removeListener('neo:media', notify)
      },
      request(kind, params) {
        if (kind !== 'video/return' || !params?.workspaceScope) throw Error('Missing media source')
        return ipcRenderer.invoke('neo:request', kind, params).then(read)
      },
    },
    forWorkspace(visit) {
      if (typeof visit !== 'string' || !visit) throw Error('Missing workspace visit')
      return port(visit)
    },
    onWorkspace(listener) {
      if (!visits.size) ipcRenderer.on('neo:reopen-workspace', reopenWorkspace)
      visits.add(listener)
      return () => {
        if (visits.delete(listener) && !visits.size)
          ipcRenderer.removeListener('neo:reopen-workspace', reopenWorkspace)
      }
    },
  }),
)

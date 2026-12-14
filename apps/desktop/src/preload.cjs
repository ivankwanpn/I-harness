const { contextBridge, ipcRenderer } = require('electron')
const prefix = '--ih-setup-language='
const setupLanguage = process.argv.findLast((arg) => arg.startsWith(prefix))?.slice(prefix.length)
// One native subscription per window. Components still own their individual lifetimes.
const observers = new Set()
function broadcast(_event, notice) {
  for (const listener of [...observers]) {
    try {
      listener(notice)
    } catch {
      console.error('Neo could not deliver one desktop notice.')
    }
  }
}
contextBridge.exposeInMainWorld(
  'neo',
  Object.freeze({
    home: process.argv.includes('--ih-home'),
    handoff: process.argv.includes('--ih-handoff'),
    setupLanguage: ['zh-Hant', 'zh-Hans', 'en'].includes(setupLanguage) ? setupLanguage : 'zh-Hant',
    // Account races need a stable error code across Electron's context boundary.
    changeSubscription: (params) => ipcRenderer.invoke('neo:request', 'coding-plans/change', params),
    // Context isolation strips custom Error properties. Keep admission failures
    // structured so UI recovery never guesses an error code from message text.
    deliver: (kind, params) => {
      if (!['submit', 'steer', 'aside'].includes(kind)) throw Error('Unknown message delivery')
      return ipcRenderer.invoke('neo:request', kind, params)
    },
    request: async (kind, params = {}) => {
      const result = await ipcRenderer.invoke('neo:request', kind, params)
      if (!result?.ok) {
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
      return result.value
    },
    onEvent: (listener) => {
      const wrapped = (notice) => listener(notice)
      if (!observers.size) ipcRenderer.on('neo:event', broadcast)
      observers.add(wrapped)
      return () => {
        if (observers.delete(wrapped) && !observers.size) ipcRenderer.removeListener('neo:event', broadcast)
      }
    },
  }),
)

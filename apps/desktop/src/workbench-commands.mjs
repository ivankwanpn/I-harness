// One binding per action, shared by the chooser and the workbench. A disabled
// action neither consumes the keystroke nor dispatches a fallback action.
export const bindings = {
  quick: 'Ctrl+K', actions: 'Ctrl+Shift+P', conversations: 'Ctrl+Shift+K', files: 'Ctrl+P',
  shortcuts: 'Ctrl+/', create: 'Ctrl+N', find: 'Ctrl+F', search: 'Ctrl+Shift+F',
  focus: 'Ctrl+L', models: 'Ctrl+M', sidebar: 'Ctrl+B', general: 'Ctrl+,',
  openDocument: 'Ctrl+O',
  previous: 'Ctrl+Shift+[', next: 'Ctrl+Shift+]', pending: 'Ctrl+Shift+J',
  back: 'Ctrl+[', forward: 'Ctrl+]',
  previousPrompt: 'Ctrl+Alt+[', nextPrompt: 'Ctrl+Alt+]',
  changes: 'Ctrl+Alt+R', browser: 'Ctrl+Alt+B', terminal: 'Ctrl+Alt+T', picker: 'Ctrl+Alt+P',
}

const byKey = new Map(Object.entries(bindings).map(([action, binding]) => [binding, action]))
const punctuation = { BracketLeft: '[', BracketRight: ']', Comma: ',', Slash: '/' }

export function keyAction(event, inComposer = false) {
  if (
    event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 ||
    !(event.ctrlKey || event.metaKey) || (event.ctrlKey && event.metaKey) ||
    event.getModifierState?.('AltGraph') || event.key === 'Dead' || event.key === 'Process'
  ) return
  const target = event.target
  // Let the terminal, browser, embedded chat and foreground dialogs own input.
  if (target?.closest?.('.xterm, .neo-manual-terminal, .neo-linked-chat, [role="dialog"], [role="alertdialog"], dialog, [role="menu"], [contenteditable="true"]')) return
  const key = punctuation[event.code] ??
    (/^Key[A-Z]$/.test(event.code) ? event.code.slice(3) : event.key?.toUpperCase())
  const binding = 'Ctrl+' + (event.shiftKey ? 'Shift+' : '') + (event.altKey ? 'Alt+' : '') + key
  const action = byKey.get(binding)
  if (!action) return
  if (target?.closest?.('input,textarea,select') && !inComposer && action !== 'quick') return
  if (action === 'find' && target?.closest?.('.neo-tool-sidebar')) return
  return action
}

const normalized = (text) => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')

export function matchingCommands(rows, query) {
  const q = normalized(query)
  if (!q) return rows
  const words = q.split(' ')
  return rows
    .map((row) => {
      const title = normalized(row.label)
      const terms = normalized([row.label, row.names, row.detail, row.keys, row.alias].filter(Boolean).join(' '))
      if (!words.every((word) => terms.includes(word))) return null
      return { row, score: title === q ? 0 : title.startsWith(q) ? 1 : title.includes(q) ? 2 : 3 }
    })
    .filter(Boolean)
    .sort((a, b) => a.score - b.score)
    .map(({ row }) => row)
}

// A prefix is optional. Keep the unmodified input in the search field so it
// can be edited or cleared in one step, including while a composition is live.
export function commandQuery(raw, section) {
  const text = raw.trim()
  const scope = section === 'all' && ({ '>': 'actions', '#': 'conversations', '@': 'files' })[text[0]]
  return { section: scope || section, text: (scope ? text.slice(1) : text).trim() }
}

export function adjacentSession(rows, id, direction) {
  const index = rows.findIndex((row) => row.s.id === id)
  if (index < 0 || rows.length < 2) return
  return rows[(index + direction + rows.length) % rows.length].s.id
}

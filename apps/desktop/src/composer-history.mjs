import { useLayoutEffect, useMemo, useState } from 'react'
import { humanPrompt, promptAdmissions } from './prompt-admission.mjs'

// Read only the visible session's journal window. A queued input is not
// recallable until the host actually starts it. Keep file data and controls
// out of the draft, including literal slash text that could run a command.
export function loadedPrompts(records) {
  const inputs = promptAdmissions(records)
  const prompts = []
  for (let i = records.length - 1; i >= 0; i--) {
    const start = records[i]
    if (start.fact.type !== 'turn/start') continue
    const input = inputs.get(start.fact.inputId)
    if (!humanPrompt(input) || input.revision >= start.revision) continue
    const { fact, revision } = input
    if (!fact.text?.trim() || /^\s*\//u.test(fact.text)) continue
    const text = fact.text.replace(/\r\n?/g, '\n')
    const last = prompts.at(-1)
    if (last?.text === text) last.admissions.push(revision)
    else prompts.push({ text, admissions: [revision] })
  }
  return prompts
}

export function usePromptHistory({ history, sessionId, disabled, text, editor, replace }) {
  const owner = !disabled && history?.scope && history.sessionId === sessionId && history.birth
    ? JSON.stringify([history.scope, sessionId, history.birth]) : null
  const records = owner ? history.records : undefined
  const prompts = useMemo(() => records ? loadedPrompts(records) : [], [records])
  const [cursor, setCursor] = useState(null)
  // Anchor the walk to the original admission, not a changing index. Loading
  // older pages or receiving a new prompt must not move the caret.
  const index = cursor && cursor.owner === owner && cursor.text === text
    ? prompts.findIndex(row => row.admissions.includes(cursor.revision) && row.text === text)
    : -1
  const browsing = index >= 0
  useLayoutEffect(() => {
    if (!cursor) return
    if (!browsing) {
      setCursor(null)
      return
    }
    const field = editor.current
    if (field?.value === text) {
      field.setSelectionRange(text.length, text.length)
      field.scrollTop = field.scrollHeight
    }
  }, [cursor, browsing, editor, text])

  function key(event) {
    if (!prompts.length || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
    const { key, currentTarget: field } = event
    if (key === 'Escape' && browsing) {
      setCursor(null)
      replace(cursor.draft)
      return true
    }
    if (key !== 'ArrowUp' && key !== 'ArrowDown') return false
    if (!browsing && (key !== 'ArrowUp' || text.trim() || text.includes('\n'))) return false
    if (field.value !== text || field.selectionStart !== text.length || field.selectionEnd !== text.length) return false
    const next = index + (key === 'ArrowUp' ? 1 : -1)
    if (next >= prompts.length) return true
    const draft = browsing ? cursor.draft : text
    const row = prompts[next]
    setCursor(row ? { owner, draft, revision: row.admissions[0], text: row.text } : null)
    replace(row?.text ?? draft)
    return true
  }
  return { available: prompts.length > 0, browsing, key, reset: () => setCursor(null) }
}

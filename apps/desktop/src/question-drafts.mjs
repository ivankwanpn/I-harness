// The host allows one pending question batch per session. A touch changes its
// deadline, but neither the request nor the questions being answered.
const ownerKey = (scope, id) => JSON.stringify([scope, id])
const credential =
  /-----BEGIN [^\n-]*PRIVATE KEY-----|\bBearer\s+\S+|\b(?:sk-[\w-]{8,}|gh[pousr]_\w{12,})|(?:password|passphrase|secret|api[ _-]?key|token|密碼|密码|金鑰|密鑰|密钥)["']?\s*[:：=]/i
const privatePrompt =
  /password|passphrase|secret|api[ _-]?key|private[ _-]?key|(?:access|refresh)[ _-]?token|^token$|密碼|密码|金鑰|密鑰|密钥|私鑰|私钥/i

function sensitive(q) {
  return (
    q.sensitive ||
    [q.id, q.label, q.question].some((s) => privatePrompt.test(s) || credential.test(s)) ||
    q.options.some((o) => [o.id, o.label, o.description].some((s) => credential.test(s)))
  )
}

export function questionKey(scope, id, item) {
  return JSON.stringify([
    scope,
    id,
    item.scope?.sessionId ?? id,
    item.token,
    item.requestId,
    item.sensitive
      ? null
      : item.questions.map((q) =>
          sensitive(q)
            ? null
            : [q.id, q.label, q.question, q.options.map((o) => [o.id, o.label, o.description])],
        ),
  ])
}

// Created by Desktop, never shared with another window or the composer store.
export function createQuestionDrafts() {
  const sessions = new Map()

  // Only a confirmed snapshot or pending notice can invalidate an absent card.
  function sync(scope, id, item) {
    if (item === undefined || (item?.scope && item.scope.sessionId !== id)) return
    const draft = sessions.get(ownerKey(scope, id))
    if (draft && (item === null || draft.key !== questionKey(scope, id, item))) draft.close()
  }

  function open(scope, id, key) {
    const owner = scope && id && ownerKey(scope, id)
    const previous = sessions.get(owner)
    if (previous?.key === key) return previous
    let status = 'ready'
    const listeners = new Set()
    function change(next) {
      if (status === 'closed') return
      status = next
      for (const notify of listeners) notify()
    }
    const draft = {
      key,
      formId: crypto.randomUUID(),
      index: 0,
      answers: [],
      // Do not replace a live draft during a speculative React render.
      mount() {
        if (!owner || status === 'closed' || sessions.get(owner) === draft) return
        sessions.get(owner)?.close()
        sessions.set(owner, draft)
      },
      save(index, answers, questions) {
        if (!owner || status === 'closed') return
        draft.index = index
        draft.answers = answers.map((a, i) =>
          sensitive(questions[i]) || credential.test(a?.text) ? undefined : a,
        )
      },
      subscribe(notify) {
        listeners.add(notify)
        return () => listeners.delete(notify)
      },
      status: () => status,
      begin() {
        if (status !== 'ready') return false
        change('sending')
        return true
      },
      retry: () => change('ready'),
      close() {
        if (sessions.get(owner) === draft) sessions.delete(owner)
        draft.answers = []
        draft.index = 0
        change('closed')
      },
    }
    return draft
  }
  return { open, sync }
}

// Only explicit intent is stored in a draft. The busy-Enter preference is a live
// default. An already issued operation always wins over newly selected defaults.
export function draftDelivery(draft) {
  if (draft.inputId || draft.retryInputId) return 'queue'
  if (draft.steerId || draft.retrySteerId) return 'steer'
  if (draft.asideId || draft.retryAsideId) return 'aside'
  return ['queue', 'aside', 'steer'].includes(draft.delivery) ? draft.delivery : undefined
}

export function editDraft(draft, text) {
  if (text === draft.text) return draft
  return freshDraft(draft, text)
}

export function freshDraft(draft, text = draft.text) {
  const delivery = draft.inputId || draft.retryInputId ? draft.delivery : draftDelivery(draft)
  return delivery ? { text, delivery } : { text }
}

// An ordinary RPC is always a submit. The explicit override is a local editing
// preference for a rejected draft and never becomes a field of the RPC.
export function pendingSubmission(draft, bound) {
  return draft.delivery === 'queue' ? { ...bound, delivery: 'queue' } : bound
}

export const slashDelivery = (name) => (name === 'btw' ? 'aside' : name)

export function resolveDelivery(draft, active, preference) {
  const known = draftDelivery(draft)
  const command = !known && /^\/(btw|steer|queue)(?:\s+([\s\S]*))?$/u.exec(draft.text)
  const explicit = command ? slashDelivery(command[1]) : known
  const kind = explicit ?? (active ? preference : 'queue')
  const control = kind !== 'queue'
  const needsTurn = !active && (control || Boolean(command))
  const label =
    kind === 'aside'
      ? '送出旁問'
      : kind === 'steer'
        ? '引導目前回合'
        : active
          ? '加入下一回合佇列'
          : '送出訊息'
  return {
    kind,
    control,
    needsTurn,
    label,
    text: command ? (command[2] ?? '') : draft.text,
    typed: Boolean(command),
    hint: draft.inputId || (draft.retryInputId && !draft.delivery) ? undefined : explicit,
  }
}

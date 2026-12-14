import { ui } from './ui-language.mjs'

// Native errors are framed by the bridge as CODE · public message · CLEANUP.
// Only translate an exact authored explanation, never successful data, chat,
// tool output, a model's review text, arguments or an external diagnostic.
export function translatedFailure(raw) {
  if (typeof raw !== 'string') return raw
  const parts = raw.split(' · ')
  const first = /^[A-Z][A-Z0-9_]+$/.test(parts[0]) ? 1 : 0
  const last = parts.length > 1 && /^[A-Z][A-Z0-9_]+$/.test(parts.at(-1)) ? parts.length - 1 : parts.length
  if (first >= last) return raw
  return [...parts.slice(0, first), ui(parts.slice(first, last).join(' · ')), ...parts.slice(last)].join(
    ' · ',
  )
}
export function displayBridge(port) {
  return {
    async request(kind, params) {
      try {
        if (kind === 'coding-plans/change' && port.changeSubscription) {
          const result = await port.changeSubscription(params)
          if (result?.ok) return result.value
          const { code, message } = result?.error ?? {}
          throw Object.assign(Error(message || code || 'Subscription unavailable'), { code })
        }
        return await port.request(kind, params)
      } catch (err) {
        const text = translatedFailure(err?.message)
        if (!text || text === err.message) throw err
        throw Object.assign(new Error(text, { cause: err }), { code: err?.code })
      }
    },
    async deliver(kind, params) {
      const result = await port.deliver(kind, params)
      if (!result?.error?.message || result.ok) return result
      return { ...result, error: { ...result.error, message: translatedFailure(result.error.message) } }
    },
    onEvent(callback) {
      return port.onEvent((event) => {
        if (['fault', 'host/disconnected'].includes(event?.type) && event.message)
          callback({ ...event, message: translatedFailure(event.message) })
        else callback(event)
      })
    },
  }
}

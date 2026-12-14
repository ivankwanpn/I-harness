import { isToolDeadlineMs, startToolCall } from '@ih-neo/tool-deadline'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

/** @param {unknown} value @returns {number|null} */
function duration(value) {
  if (value === null || isToolDeadlineMs(value)) return value
  throw localFailure(
    'DEFINITION_TIMEOUT_INVALID',
    '等候期限須為 1 到 2147483647 之間的整數毫秒，也可以留白。',
  )
}

/** Operator-owned wait preference. Editing it never changes a language server's launch profile. */
export function definitionWaitSettings(storage, root, scope, authorize) {
  const journal = featureJournal(storage, root, scope, { kind: 'ih-neo/definition-wait', schema: 1, scope })
  const changed = () => localFailure('DEFINITION_WAIT_CHANGED', '等候期限已由其他視窗更新，請重新載入。')
  /** @returns {Promise<{revision:number, timeoutMs:number|null}>} */
  async function read() {
    await authorize()
    return journal.read((rows, decode) => ({
      revision: rows.length,
      timeoutMs: rows.length ? duration(decode(rows.at(-1))?.timeoutMs) : null,
    }))
  }
  /** @param {{revision:number,timeoutMs:number|null}} input */
  async function set(input) {
    const timeoutMs = duration(input?.timeoutMs)
    const before = await read()
    if (before.revision !== input.revision) throw changed()
    if (before.timeoutMs === timeoutMs) return before
    if (!(await journal.append(before.revision, { timeoutMs }, authorize))) throw changed()
    return { revision: before.revision + 1, timeoutMs }
  }
  return {
    read,
    set,
    /** @param {unknown} override */
    async forQuery(override) {
      return override === undefined ? (await read()).timeoutMs : duration(override)
    },
  }
}

/** The LSP client cancels the individual RPC. Its process and the parent turn stay alive.
 * @template T @param {(operation:AbortSignal)=>Promise<T>} send @param {AbortSignal} signal @param {number|null|undefined} timeoutMs @returns {Promise<T>}
 */
export async function waitForDefinition(send, signal, timeoutMs) {
  if (timeoutMs == null) return send(signal)
  const { outcome } = startToolCall(send, { signal, timeoutMs })
  const observed = await outcome
  switch (observed.kind) {
    case 'completed':
      return observed.value
    case 'cancelled':
      throw observed.reason
    case 'failed':
      throw observed.error
    case 'timed-out':
      throw localFailure(
        'TOOL_TIMEOUT',
        `尋找定義已等候 ${timeoutMs} 毫秒。已停止等候這次查詢，語言服務端是否已結束處理仍未知。`,
      )
  }
}

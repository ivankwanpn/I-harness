import { createHash } from 'node:crypto'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    )
  return value
}
/** An operator call can have external effects. Publish a reservation before sending its single request. */
export function serviceCalls(storage, root, workspaceId, sessionId, authorize) {
  const id = createHash('sha256')
    .update(JSON.stringify([workspaceId, sessionId]))
    .digest('hex')
  const log = featureJournal(storage, root, id, {
    kind: 'ih-neo/mcp-calls',
    schema: 1,
    workspaceId,
    sessionId,
  })
  function project(rows, decode) {
    const ops = new Map()
    for (const row of rows) {
      const v = decode(row),
        old = ops.get(v.id)
      if (v.type === 'submitted' && !old) ops.set(v.id, { ...v, at: row.at, status: 'unconfirmed' })
      else if (v.type === 'settled' && old?.type === 'submitted')
        ops.set(v.id, { ...old, type: v.type, status: v.outcome.status, outcome: v.outcome, at: row.at })
      else throw localFailure('MCP_CALL_HISTORY_INVALID', '無法核對本機工具呼叫紀錄。')
    }
    return ops
  }
  const get = async (id) => {
    await authorize()
    return log.read((rows, decode) => project(rows, decode).get(id))
  }
  async function list() {
    await authorize()
    return log.read((rows, decode) =>
      [...project(rows, decode).values()]
        .reverse()
        .map(({ id, instance, name, label, at, status }) => ({ id, instance, name, label, at, status })),
    )
  }
  async function run({ id, instance, name, label, args }, invoke, signal) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
      throw localFailure('MCP_CALL_ID_REQUIRED', '請使用此操作原來的身分。')
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(canonical(args)))
      .digest('hex')
    const check = (record) => {
      if (record.instance !== instance || record.name !== name || record.fingerprint !== fingerprint)
        throw localFailure('MCP_CALL_CONFLICT', '這個操作身分已屬於另一筆呼叫。')
      return record.outcome ?? { status: 'unconfirmed', name }
    }
    const existing = await get(id)
    if (existing) return check(existing)
    signal.throwIfAborted()
    const before = await log.change(
      (rows, decode) =>
        project(rows, decode).has(id)
          ? undefined
          : { type: 'submitted', id, instance, name, label, fingerprint },
      async () => {
        await authorize()
        signal.throwIfAborted()
      },
    )
    if (!before) return check(await get(id))
    let outcome
    try {
      outcome = await invoke()
    } catch (cause) {
      outcome = {
        status: cause.code === 'MCP_OUTCOME_UNKNOWN' ? 'unconfirmed' : 'failed',
        name,
        code: cause.code ?? 'MCP_CALL_FAILED',
        message: cause.publicMessage ?? cause.message,
      }
    }
    const written = await log.change((rows, decode) => {
      const record = project(rows, decode).get(id)
      if (record?.type !== 'submitted') return
      check(record)
      return { type: 'settled', id, outcome }
    }, authorize)
    if (!written) return check(await get(id))
    return outcome
  }
  return { get, list, run }
}

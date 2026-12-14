import { createHash } from 'node:crypto'
import { createCheckpointVault } from '@ih-neo/cache-checkpoints'
import { isSubscriptionShape } from '@ih-neo/ih-text-model'

const hash = (fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const hex = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const natural = (n) => Number.isSafeInteger(n) && n >= 0
const maxBytes = 1024 * 1024
const routeOf = (binding) =>
  binding &&
  /^codex-sub-[a-f0-9]{16}$/.test(binding.profile) &&
  hex(binding.fingerprint) &&
  typeof binding.model === 'string' &&
  binding.model
    ? hash([
        'subscription/v1',
        binding.profile,
        binding.model,
        binding.fingerprint,
        binding.reasoningEffort ?? null,
        binding.maxOutputTokens ?? null,
      ])
    : undefined

// Copy only fixed-size digests and numeric insertion coordinates. Neither the
// tool arguments nor the caller's objects can be written to this store.
function slotsOf(entries) {
  if (!Array.isArray(entries) || !entries.length) return
  const clean = []
  let last = -1,
    bytes = 0
  for (const entry of entries) {
    const shape = entry?.shape
    if (!natural(entry?.index) || entry.index <= last || !isSubscriptionShape(shape)) return
    const value = { index: entry.index, shape: structuredClone(shape) }
    const size = Buffer.byteLength(JSON.stringify(value))
    if ((bytes += size) > maxBytes) return
    clean.push(value)
    last = entry.index
  }
  return clean
}

function unpack(bytes) {
  const rows = new Map()
  if (bytes === undefined) return rows
  try {
    if (bytes.length > maxBytes) return
    const value = JSON.parse(Buffer.from(bytes).toString('utf8'))
    if (value?.version !== 1 || !Array.isArray(value.rows)) return
    for (const row of value.rows) {
      if (
        !Array.isArray(row) ||
        row.length !== 3 ||
        !natural(row[0]) ||
        !row[0] ||
        !hex(row[1]) ||
        rows.has(row[0])
      )
        return
      const slots = slotsOf(row[2])
      if (!slots) return
      rows.set(row[0], [row[1], slots])
    }
    return rows
  } finally {
    bytes.fill(0)
  }
}

// One native writer holds the session lease. Each receipt binds an observed
// batch and its terminal end, so a failed turn or an inherited fork cannot
// lend a call to a different model. Conflicts and unavailable storage leave
// the normal public journal projection intact.
export function subscriptionHistory({
  directory,
  scope,
  log,
  sessionId,
  binding,
  assertWorkspace,
  disabled = false,
  createVault = createCheckpointVault,
}) {
  const index = new Map(),
    recent = new Map(),
    prior = new WeakSet(),
    prepared = new WeakSet()
  const initial = log.records()
  const birth = initial[0].digest
  const startLength = initial.length
  const series = hash(['nullable-arguments/v1', scope, sessionId, birth])
  let vault,
    saved,
    abandoned = false,
    pending,
    staged = [],
    used = 0,
    currentBytes = 0,
    closed = false
  function store() {
    return (vault ??= createVault({ directory, scope }))
  }
  // Don't let an optional cold read stall a cancelled input or a later turn.
  // Abandon the disk index for this actor on timeout or cancellation. A stale
  // read can then neither publish its result nor race a replacement on close.
  async function read(signal) {
    signal?.throwIfAborted()
    const gate = Promise.withResolvers()
    const stop = () => {
      abandoned = true
      gate.resolve()
    }
    const timer = setTimeout(stop, 1000)
    signal?.addEventListener('abort', stop, { once: true })
    try {
      const load = async () => unpack(await store().read(birth, series))
      const rows = await Promise.race([load().catch(() => undefined), gate.promise])
      signal?.throwIfAborted()
      return rows ?? new Map()
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
    }
  }
  function stamp(route, batch, end) {
    return hash([route, batch, end])
  }
  function bind(client) {
    if (closed || disabled || client.protocol !== 'openai-responses' || client.billingKind !== 'subscription')
      return
    const route = routeOf(client.binding)
    if (!route) return
    if (!index.has(route)) index.set(route, new WeakMap())
    const known = index.get(route)
    return {
      lookup(call) {
        if (closed) return
        const position = known.get(call)
        if (!position) return
        const row = recent.get(position.revision) ?? saved?.get(position.revision)
        return row?.[1][position.entry]?.shape
      },
      record(coord, entries) {
        if (
          closed ||
          coord.sessionId !== sessionId ||
          !natural(coord.start) ||
          !natural(coord.step) ||
          coord.step < coord.start
        )
          return
        const slots = slotsOf(entries)
        if (slots) pending = { ...coord, route, slots }
      },
    }
  }
  function committed({ revision, fact }) {
    if (closed || !index.size) return
    if (fact.type === 'tool/request') {
      const received = pending
      pending = undefined
      if (
        received &&
        received.inputId === fact.inputId &&
        received.start === fact.start &&
        revision > received.step &&
        received.slots.at(-1).index < fact.calls.length
      ) {
        const size = Buffer.byteLength(JSON.stringify(received.slots))
        if ((used += size) <= maxBytes) staged.push({ revision, received })
      }
      return
    }
    if (!['turn/end', 'turn/failed', 'turn/interrupted', 'turn/stopped'].includes(fact.type)) return
    const rows = staged
    staged = []
    pending = undefined
    used = 0
    if (fact.type !== 'turn/end' || !rows.length) return
    const records = log.records(),
      end = records[revision]?.digest
    if (!hex(end) || records[0]?.digest !== birth) return
    for (const { revision: at, received } of rows) {
      const source = records[at]?.digest
      if (received.inputId === fact.inputId && received.start === fact.start && hex(source)) {
        const witness = stamp(received.route, source, end)
        const size = Buffer.byteLength(JSON.stringify([at, witness, received.slots])) + 1
        if (size + 24 > maxBytes) continue
        while (recent.size && currentBytes + size + 24 > maxBytes) {
          const key = recent.keys().next().value
          currentBytes -= recent.get(key)[2]
          recent.delete(key)
        }
        recent.set(at, [witness, received.slots, size])
        currentBytes += size
      }
    }
  }
  async function prepare(turns, current) {
    if (!index.size || closed || !turns.length || prepared.has(current.signal)) return
    current.signal.throwIfAborted()
    const route = routeOf(binding(current.inputId)),
      known = index.get(route)
    if (!known) return
    const eligible = turns.filter(
      (turn) =>
        !prior.has(turn) &&
        (!turn.sourceSessionId || turn.sourceSessionId === sessionId) &&
        routeOf(binding(turn.inputId)) === route &&
        turn.messages.some((m) => m.role === 'assistant' && m.toolCalls?.length),
    )
    // Fresh receipts are already available in memory. No disk access on
    // text-only history, inherited forks or another account's route.
    if (!abandoned && !saved && eligible.some((turn) => turn.end < startLength))
      saved = await read(current.signal)
    // Every passive measurement of this turn shares one completed prefix.
    prepared.add(current.signal)
    if (closed || !eligible.length || (!saved?.size && !recent.size)) return
    const records = log.records()
    for (const turn of eligible) {
      prior.add(turn)
      const end = records[turn.end]?.digest
      if (!hex(end)) continue
      for (const [i, revision] of turn.revisions.entries()) {
        const row = recent.get(revision) ?? saved?.get(revision)
        if (!row) continue
        const message = turn.messages[i],
          source = records[revision]?.digest
        if (
          message?.role !== 'assistant' ||
          !message.toolCalls ||
          !hex(source) ||
          row[0] !== stamp(route, source, end)
        )
          continue
        for (const [entry, { index }] of row[1].entries()) {
          const call = message.toolCalls[index]
          if (call) known.set(call, { revision, entry })
        }
      }
    }
  }
  async function close() {
    if (closed) return
    closed = true
    try {
      if (
        abandoned ||
        !recent.size ||
        log.mode !== 'write' ||
        !log.open ||
        log.records()[0]?.digest !== birth
      )
        return
      await assertWorkspace()
      await store().provision(birth)
      // A verified, provisioned generation can rebuild its optional index
      // from newer committed batches even if the old ciphertext was damaged.
      const previous = await read()
      if (abandoned) return
      for (const [key, value] of recent) previous.set(key, value)
      const rows = []
      let size = 24
      for (const [revision, [witness, entries]] of [...previous].reverse()) {
        const row = [revision, witness, entries]
        const bytes = Buffer.byteLength(JSON.stringify(row)) + 1
        if (size + bytes > maxBytes) break
        rows.push(row)
        size += bytes
      }
      if (!rows.length || !log.open || log.records()[0]?.digest !== birth) return
      const bytes = Buffer.from(JSON.stringify({ version: 1, rows: rows.reverse() }))
      try {
        await store().replace(birth, series, bytes)
      } finally {
        bytes.fill(0)
      }
    } catch {
      /* Optional optimization. Never create a plaintext fallback. */
    } finally {
      vault?.close()
      index.clear()
      recent.clear()
    }
  }
  return { bind, committed, prepare, close }
}

import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { createCheckpointVault } from '@ih-neo/cache-checkpoints'
import {
  createInputComparisonTracker,
  prepareInputBaseline,
  compareInputBaselines,
  readInputBaseline,
  readInputComparison,
  readUsageReceipt,
  sameInputCoordinate,
  isInputCoordinateOutOfOrder,
} from '@ih-neo/model-usage'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

const hex = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const id = () => randomBytes(32).toString('hex')
const hash = (v) =>
  createHash('sha256')
    .update(
      JSON.stringify(v, (_k, x) =>
        x && typeof x === 'object' && !Array.isArray(x)
          ? Object.fromEntries(
              Object.keys(x)
                .sort()
                .map((k) => [k, x[k]]),
            )
          : x,
      ),
    )
    .digest('hex')
const safeInt = (v) => Number.isSafeInteger(v) && v >= 0
const coord = (c, purpose) =>
  c &&
  typeof c.inputId === 'string' &&
  !!c.inputId &&
  safeInt(c.start) &&
  c.start > 0 &&
  safeInt(c.step) &&
  c.step >= c.start &&
  (c.contextRetry === undefined || (c.contextRetry === 1 && purpose === 'turn'))
const zero = { stamp: 0, revision: 0, enabled: false, generation: null, retired: [] }
const problem = (c, m) => localFailure(c, m)
const unavailable = () =>
  problem('CACHE_COMPARISON_UNAVAILABLE', '無法使用這個工作區的受保護比較資料。對話和原用量收據仍可使用。')
export const comparisonReceiptHash = (r) => hash(readUsageReceipt(r))

function cell(bytes, purpose) {
  if (bytes === undefined) return
  const v = JSON.parse(Buffer.from(bytes).toString('utf8'))
  if (v?.v !== 1 || !hex(v.host) || !hex(v.token) || !safeInt(v.at) || !coord(v.coordinate, purpose))
    throw unavailable()
  if (v.phase === 'pending')
    return { v: 1, phase: v.phase, host: v.host, token: v.token, at: v.at, coordinate: v.coordinate }
  const witness = readInputBaseline(v.witness)
  if (
    v.phase !== 'confirmed' ||
    !hex(v.proof) ||
    !witness ||
    !sameInputCoordinate(witness.coordinate, v.coordinate)
  )
    throw unavailable()
  return { ...v, witness }
}
function fold(rows, decode) {
  if (!rows.length) return zero
  const v = decode(rows.at(-1))
  if (
    v?.v !== 1 ||
    typeof v.enabled !== 'boolean' ||
    (v.enabled ? !hex(v.generation) : v.generation !== null)
  )
    throw unavailable()
  const retired = v.retired ?? []
  if (
    !Array.isArray(retired) ||
    retired.some((g) => !hex(g) || g === v.generation) ||
    new Set(retired).size !== retired.length
  )
    throw unavailable()
  const revision = v.revision ?? rows.length
  if (!safeInt(revision) || !revision || revision > rows.length) throw unavailable()
  return { stamp: rows.length, revision, enabled: v.enabled, generation: v.generation, retired }
}
const encode = (v) => Buffer.from(JSON.stringify(v))
const safeStatus = (p) => ({
  revision: p.revision,
  enabled: p.enabled,
  ...(p.retired.length && { cleanupPending: true }),
  protection: process.platform === 'win32' ? 'windows-current-user' : 'private-user-directory',
})
const timed = async (p, ms, fallback) => {
  let timer
  try {
    return await Promise.race([
      p,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** One workspace, with a short native writer lease shared by consent changes and private slot updates. */
export function cacheContinuity({
  storage,
  root,
  scope,
  assertWorkspace,
  verifyReceipt,
  vault,
  now = Date.now,
}) {
  const policy = featureJournal(storage, path.join(root, 'preferences'), scope, {
    kind: 'ih-neo/cache-comparison-policy',
    schema: 1,
    scope,
  })
  const processId = id(),
    recent = new Map()
  const privateStore = () =>
    (vault ??= createCheckpointVault({ directory: path.join(root, 'private'), scope }))
  let memory = createInputComparisonTracker(),
    warmed
  let attemptedCleanup = -1,
    hint = zero,
    tail = Promise.resolve(),
    refreshing,
    closing = false,
    done
  const internal = (p) => {
    if (p.stamp >= hint.stamp) {
      if (p.revision !== hint.revision) {
        memory = createInputComparisonTracker()
        recent.clear()
        warmed = undefined
      }
      hint = p
    }
    return hint
  }
  const read = () => policy.read((rows, decode) => fold(rows, decode))
  const dispatch = (fn) => {
    const next = tail.then(fn)
    tail = next.catch(() => {})
    return next
  }
  const remember = (map, key, value) => {
    map.delete(key)
    map.set(key, value)
    if (map.size > 16) map.delete(map.keys().next().value)
  }
  async function status() {
    await assertWorkspace()
    return safeStatus(internal(await read()))
  }
  let warmup
  function warm(generation) {
    if (warmed === generation || warmup?.generation === generation || closing) return
    const task = (async () => {
      const key = await privateStore().seriesKey(generation, hash(['warm', scope]))
      key.fill(0)
      if (hint.generation === generation) warmed = generation
    })().catch(() => {})
    const entry = { generation, task }
    warmup = entry
    void task.finally(() => {
      if (warmup === entry) warmup = undefined
    })
  }
  async function prime() {
    if (closing) return
    if (!refreshing) {
      const work = (async () => {
        const p = internal(await read())
        if (p.retired.length && attemptedCleanup !== p.revision && !closing) {
          attemptedCleanup = p.revision
          void dispatch(retire).catch(() => {})
        }
        if (p.enabled) warm(p.generation)
      })().catch(() => {})
      refreshing = work
      void work.finally(() => {
        if (refreshing === work) refreshing = undefined
      })
    }
    // Only a short local consent read is on actor admission. Key protection runs off that path.
    await timed(refreshing, 50, undefined)
  }
  async function withEpoch(generation, perform, fallback) {
    let value = fallback
    await policy.change(async (rows, decode) => {
      const p = fold(rows, decode)
      internal(p)
      if (p.enabled && p.generation === generation) {
        await assertWorkspace()
        value = await perform()
      }
    }, assertWorkspace)
    return value
  }
  // The consent record invalidates old writers before any erasure. A crash can be retried without
  // making a revoked generation active again. Failures leave an explicit erasure-pending status.
  async function retire() {
    await policy.change(async (rows, decode) => {
      const p = fold(rows, decode)
      internal(p)
      if (!p.retired.length) return
      const retired = []
      for (const g of p.retired) {
        try {
          await privateStore().discard(g)
        } catch {
          retired.push(g)
        }
      }
      if (retired.length === p.retired.length) return
      return { v: 1, revision: p.revision, enabled: p.enabled, generation: p.generation, retired }
    }, assertWorkspace)
  }
  async function edit(cmd, signal) {
    if (
      !cmd ||
      !safeInt(cmd.expected) ||
      !['enable', 'disable', 'clear', 'retry-erasure'].includes(cmd.action) ||
      Object.keys(cmd).some((k) => !['action', 'expected'].includes(k))
    )
      throw problem('INVALID_CACHE_PREFERENCE', '請選擇這個工作區的比較設定。')
    if (closing) throw unavailable()
    return dispatch(async () => {
      let created
      try {
        await policy.change(async (rows, decode) => {
          signal.throwIfAborted()
          const p = fold(rows, decode)
          internal(p)
          if (p.revision !== cmd.expected)
            throw problem('CACHE_PREFERENCE_CHANGED', '比較設定已更新，請重新讀取。')
          if (
            cmd.action === 'retry-erasure' ||
            (cmd.action === 'enable' && p.enabled) ||
            (cmd.action === 'disable' && !p.enabled) ||
            (!p.enabled && cmd.action === 'clear')
          )
            return
          const enabled = cmd.action !== 'disable',
            generation = enabled ? id() : null
          if (enabled) {
            created = generation
            await privateStore().provision(generation)
          }
          return {
            v: 1,
            revision: p.revision + 1,
            enabled,
            generation,
            retired: p.enabled ? [...p.retired, p.generation] : p.retired,
          }
        }, assertWorkspace)
        let p = internal(await read())
        if (cmd.action === 'clear' && !p.enabled) memory = createInputComparisonTracker()
        if (p.retired.length) {
          try {
            await retire()
          } catch {}
          p = internal(await read())
        }
        return safeStatus(p)
      } catch (e) {
        if (created) {
          try {
            const p = await read()
            if (p.generation !== created && !p.retired.includes(created))
              await privateStore().discard(created)
          } catch {}
        }
        if (['CACHE_PREFERENCE_CHANGED', 'INVALID_CACHE_PREFERENCE'].includes(e?.code)) throw e
        throw unavailable()
      }
    })
  }
  function begin(birth, route, request, observeVerifiedPrior) {
    if (closing || !hex(birth)) return
    if (!hint.enabled) return { comparison: memory.observe(scope + '/' + birth, route, request) }
    const prepared = prepareInputBaseline(route, request)
    if (!prepared) return
    const { sessionId, purpose, coordinate } = prepared
    const series = hash(['cache-comparison/v1', scope, sessionId, birth, purpose]),
      generation = hint.generation
    const base = { version: 1, messages: prepared.messages, tools: prepared.tools }
    const only = (state) => ({ ...base, checkpoint: { state } })
    const token = id(),
      at = now(),
      fallback = only('unavailable')
    let abandoned = false,
      witness,
      reserved = false,
      confirmation
    const comparison = dispatch(async () => {
      const lastConfirmedHere = recent.get(series)
      recent.delete(series)
      if (abandoned) return fallback
      if (warmup?.generation === generation) await warmup.task
      return withEpoch(
        generation,
        async () => {
          if (abandoned) return fallback
          const key = await privateStore().seriesKey(generation, series)
          try {
            witness = prepared.materialize(key, series)
          } finally {
            key.fill(0)
          }
          const prior = cell(await privateStore().read(generation, series), purpose)
          let result = only('first')
          if (prior) {
            if (isInputCoordinateOutOfOrder(prior.coordinate, coordinate, purpose))
              return only('out-of-order')
            if (prior.phase !== 'confirmed') result = only('unconfirmed')
            else {
              const warm = prior.host === processId && lastConfirmedHere === prior.token
              const original =
                warm ||
                (await verifyReceipt({
                  sessionId,
                  birth,
                  purpose,
                  previous: prior.coordinate,
                  current: coordinate,
                  proof: prior.proof,
                  observeVerifiedPrior,
                }))
              if (original === 'out-of-order') return only('out-of-order')
              if (!original) result = only('unconfirmed')
              else {
                const pair = compareInputBaselines(prior.witness, witness, purpose)
                if (!pair.advance) return pair.comparison
                const elapsedMs = at - prior.at
                result = {
                  ...pair.comparison,
                  checkpoint: {
                    state: prior.host === processId ? 'continued' : 'restored',
                    ...(safeInt(elapsedMs) && { elapsedMs }),
                  },
                }
              }
            }
          }
          if (abandoned) return fallback
          await privateStore().replace(
            generation,
            series,
            encode({ v: 1, phase: 'pending', host: processId, token, at, coordinate }),
          )
          reserved = true
          return readInputComparison(result, { ...coordinate, purpose }) ?? fallback
        },
        fallback,
      )
    }).catch(() => fallback)
    return {
      comparison,
      fallback,
      confirm(receipt) {
        if (confirmation) return confirmation
        if (closing) return
        confirmation = dispatch(async () => {
          if (
            abandoned ||
            !reserved ||
            !witness ||
            receipt.sessionId !== sessionId ||
            receipt.purpose !== purpose ||
            !sameInputCoordinate(receipt, coordinate)
          )
            return
          await withEpoch(generation, async () => {
            const prior = cell(await privateStore().read(generation, series), purpose)
            if (abandoned || prior?.phase !== 'pending' || prior.token !== token || prior.host !== processId)
              return
            await privateStore().replace(
              generation,
              series,
              encode({ ...prior, phase: 'confirmed', proof: comparisonReceiptHash(receipt), witness }),
            )
            remember(recent, series, token)
          })
        })
          .catch(() => {})
          .finally(() => {
            witness = undefined
          })
        return confirmation
      },
      abandon() {
        abandoned = true
        witness = undefined
      },
    }
  }
  function close() {
    if (!done) {
      closing = true
      done = (async () => {
        await refreshing
        await tail
        await warmup?.task
        recent.clear()
        warmed = undefined
        memory = undefined
        await vault?.close()
      })()
    }
    return done
  }
  return { status, edit, prime, begin, close }
}

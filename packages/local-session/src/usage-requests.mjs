import { createHash } from 'node:crypto'
import { describeCacheEvidence, describeUsageReceipt, usageId } from '@ih-neo/model-usage'
import { localFailure } from './resource.mjs'
import { openReceiptPrices } from './receipt-prices.mjs'
import { visitUsage, usageVersion, detailVersion } from './usage-rows.mjs'
import {
  usageScope,
  usageDay,
  matchesDay,
  matchesRoute,
  usageTimeZone,
  checkUsageZone,
} from './usage-scope.mjs'

const invalid = () => localFailure('INVALID_USAGE_PAGE', '請選擇有效的用途與用量頁面。')
const purposes = new Set(['turn', 'aside', 'review', 'summary'])
const knownTriggers = new Set(['goal-review', 'approval-review', 'operator', 'approved-tool'])
const recent = (a, b) =>
  a.at === b.at
    ? a.key === b.key
      ? 0
      : a.key < b.key
        ? -1
        : 1
    : a.at === null
      ? 1
      : b.at === null
        ? -1
        : a.at > b.at
          ? -1
          : 1
/** Only committed measurement events are listed. A turn start alone does not establish provider billing. */
export function createUsageRequestReader() {
  let saved
  return async function sessionUsagePage({ ledger, jobs, scope, id, birth, signal, readPrices }, query = {}) {
    if (
      !query ||
      typeof query !== 'object' ||
      Array.isArray(query) ||
      Object.keys(query).some(
        (k) =>
          ![
            'cursor',
            'limit',
            'purpose',
            'prices',
            'referenceFor',
            'filter',
            'expectedVersion',
            'receipt',
          ].includes(k),
      )
    )
      throw invalid()
    const { limit = 12, cursor, purpose, prices, referenceFor } = query
    const expected = query.expectedVersion
    const picked = query.receipt
    if (picked !== undefined && (!expected || typeof picked !== 'string' || !/^[a-f\d]{64}$/.test(picked)))
      throw invalid()
    if (
      expected !== undefined &&
      (!prices || typeof expected !== 'string' || !/^[a-f\d]{64}$/.test(expected))
    )
      throw invalid()
    const filter = usageScope(query.filter)
    const zone = filter.from && usageTimeZone()
    const referenceHasRetry = referenceFor != null && Object.hasOwn(referenceFor, 'contextRetry')
    if (
      referenceFor !== undefined &&
      (prices !== 'deepseek-public' ||
        !referenceFor ||
        typeof referenceFor !== 'object' ||
        Array.isArray(referenceFor) ||
        Object.keys(referenceFor).length !== (referenceHasRetry ? 5 : 4) ||
        Object.keys(referenceFor).some(
          (k) => !['inputId', 'start', 'step', 'purpose', 'contextRetry'].includes(k),
        ) ||
        (referenceHasRetry
          ? referenceFor.contextRetry !== 1 || referenceFor.purpose !== 'turn'
          : referenceFor.contextRetry !== undefined) ||
        (purpose !== undefined && purpose !== referenceFor.purpose) ||
        typeof referenceFor.inputId !== 'string' ||
        !referenceFor.inputId ||
        !purposes.has(referenceFor.purpose) ||
        !Number.isSafeInteger(referenceFor.start) ||
        referenceFor.start < 1 ||
        !Number.isSafeInteger(referenceFor.step) ||
        referenceFor.step < referenceFor.start)
    )
      throw invalid()
    const referenceKey = referenceFor && usageId(referenceFor)
    if (prices !== undefined && !['configured', 'deepseek-public'].includes(prices)) throw invalid()
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 64 ||
      (purpose !== undefined && !purposes.has(purpose))
    )
      throw invalid()
    const m =
      cursor !== undefined &&
      typeof cursor === 'string' &&
      /^u1\.(0|[1-9]\d{0,14})\.([0-9a-f]{64})$/.exec(cursor)
    if (cursor !== undefined && (!m || (m[1] === '0' && !prices))) throw invalid()
    signal?.throwIfAborted()
    const identity = JSON.stringify([
      scope,
      id,
      birth,
      purpose ?? null,
      ...(prices ? ['with-prices/v1'] : []),
      ...(Object.keys(filter).length ? ['filter/v1', filter] : []),
      ...(zone ? ['local-zone', zone] : []),
      ...(expected ? ['overview', expected] : []),
      ...(picked ? ['receipt', picked] : []),
    ])
    function output(snapshot, start) {
      if (start > 0 && start >= snapshot.rows.length)
        throw localFailure('USAGE_PAGE_CHANGED', '此用量頁面已失效，請重新載入。')
      const list = snapshot.rows.slice(start, start + limit).map(({ r, at, origin, key }) => {
        const detail = describeUsageReceipt(r)
        return {
          ...detail,
          ...(snapshot.price &&
            snapshot.price.describe(
              r,
              prices === 'deepseek-public' && (!referenceKey || key === referenceKey),
            )),
          ...(r.billingKind && { billingKind: r.billingKind }),
          cacheEvidence: describeCacheEvidence(detail, r.inputComparison),
          recordedAt: at,
          origin,
          ...(r.inputComparison && { inputComparison: r.inputComparison }),
        }
      })
      return {
        sessionId: id,
        purpose: purpose ?? null,
        ...(snapshot.price && {
          priceRevision: snapshot.price.revision,
          ...(snapshot.rows.length && { priceCursor: 'u1.' + start + '.' + snapshot.digest }),
        }),
        totalRequests: snapshot.rows.length,
        unconfirmedJobs: snapshot.unconfirmed,
        offset: start,
        rows: list,
        next:
          start + list.length < snapshot.rows.length
            ? 'u1.' + (start + list.length) + '.' + snapshot.digest
            : null,
      }
    }
    // A settings window can page its original receipt snapshot while new requests continue. Cold clients
    // must reconstruct the same snapshot before following the cursor. A fresh first page always reads storage.
    if (m && saved?.identity === identity && saved.digest === m[2]) return output(saved, Number(m[1]))
    const rows = []
    const version = expected && usageVersion(birth)
    const modelWork = await visitUsage({ ledger, jobs, id, birth, signal }, (r, p, job, key) => {
      version?.observe(p, job)
      if (picked && p.digest !== picked) return
      if (purpose !== undefined && r.purpose !== purpose) return
      if (!matchesRoute(r, filter) || (zone && !matchesDay(usageDay(p.at), filter))) return
      const t = typeof p.at === 'string' ? Date.parse(p.at) : NaN,
        at = Number.isFinite(t) ? new Date(t).toISOString() : null
      rows.push({
        key,
        r,
        digest: p.digest,
        at,
        origin: job && knownTriggers.has(p.trigger) ? p.trigger : r.purpose,
      })
    })
    signal?.throwIfAborted()
    rows.sort(recent)
    const price = prices ? await openReceiptPrices(readPrices) : undefined
    signal?.throwIfAborted()
    checkUsageZone(zone)
    if (picked && rows.length !== 1)
      throw localFailure('USAGE_SNAPSHOT_CHANGED', '這筆收據與目前日期或模型不符，請更新用量。')
    if (version && expected !== detailVersion(version.finish(modelWork.unconfirmed), price))
      throw localFailure('USAGE_SNAPSHOT_CHANGED', '收據或價目已經更新，請重新整理用量後再檢視。')
    const hash = createHash('sha256').update(identity)
    if (price) hash.update(JSON.stringify(['catalog', price.revision, price.stamp]))
    for (const item of rows) hash.update(item.digest)
    const snapshot = hash.digest('hex'),
      offset = m ? Number(m[1]) : 0
    if (m && (m[2] !== snapshot || offset >= rows.length))
      throw localFailure('USAGE_PAGE_CHANGED', '用量收據或查詢範圍已變更，請重新載入第一頁。')
    saved = { identity, digest: snapshot, rows, price, unconfirmed: modelWork.unconfirmed }
    return output(saved, offset)
  }
}

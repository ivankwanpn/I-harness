import {
  conversationTitle,
  inspectForkSourceCut,
  locateCommittedToolResult,
} from '@ih-neo/commit-log-journal'
import { isForkTargetId, readForkLineage } from '@ih-neo/session-fork'
import { buildSessionRelations } from '@ih-neo/session-relations'
import { localFailure, withResource } from './resource.mjs'

const digest = /^[0-9a-f]{64}$/
const unavailable = () => localFailure('RELATION_UNAVAILABLE', '無法核對這項會話關係。')
const invalid = () => localFailure('INVALID_RELATION_QUERY', '請重新選擇要查看的會話關係。')
const hidden = (e) => ['WORKSPACE_MISMATCH', 'SESSION_NOT_FOUND', 'RELATION_UNAVAILABLE'].includes(e?.code)

function identity(log) {
  const genesis = log.records()[0],
    birth = genesis?.digest,
    sessionId = log.sessionId
  if (typeof birth !== 'string' || !digest.test(birth)) throw unavailable()
  const title = conversationTitle(log)?.slice(0, 160)
  return {
    sessionId,
    birth,
    ...(title && { title }),
    ...(typeof genesis.at === 'string' && { createdAt: genesis.at }),
  }
}

function projectReview(log, meta, row, detail = false, current) {
  const { jobId, status, trigger, createdAt, parentCall } = row
  const value = {
    jobId,
    status,
    trigger,
    createdAt,
    parentSessionId: meta.sessionId,
    parentBirth: meta.birth,
    verified: true,
    readOnly: true,
  }
  if (row.parentBirth !== meta.birth || row.parentSessionId !== meta.sessionId) throw unavailable()
  if (row.sourceKind === 'workspace') value.evidence = { kind: 'workspace' }
  if (row.sourceKind === 'proposal' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.revision ?? ''))
    value.evidence = {
      kind: 'proposal',
      revision: row.revision,
      comparison: current ? (row.revision === current.revision ? 'same' : 'different') : 'unknown',
    }
  if (trigger === 'approved-tool' && parentCall) {
    const match = locateCommittedToolResult(log, {
      sessionId: meta.sessionId,
      birth: meta.birth,
      ...parentCall,
      toolName: 'start_readonly_review',
    })
    if (match && !match.errorCode) {
      let data
      try {
        data = JSON.parse(match.content)
      } catch {}
      if (
        data?.id === jobId &&
        data.kind === 'review' &&
        data.trigger === trigger &&
        data.birth === meta.birth &&
        data.sessionId === meta.sessionId
      ) {
        value.relatedAnchor = match.requestAnchor
        value.relatedAnchorVerified = true
        value.relatedInputId = parentCall.inputId
      }
    }
  }
  if (!detail) return value
  const { verified, readOnly, parentSessionId, parentBirth, relatedAnchorVerified, ...publicValue } = value
  return {
    ...publicValue,
    ...(row.lastObservedStatus && { lastObservedStatus: row.lastObservedStatus }),
    ...(row.incomplete && { incomplete: true }),
    ...(typeof row.result === 'string' && { result: row.result }),
    ...(row.code && { code: row.code }),
  }
}
const joinReads = async (tasks) => {
  const results = await Promise.allSettled(tasks),
    failed = results.find((r) => r.status === 'rejected')
  if (failed) throw failed.reason
  return results.map((r) => r.value)
}
export function createWorkspaceRelations({
  location,
  candidates,
  assertWorkspace,
  jobs: defaultJobs,
  ownsJobs,
  signal: ownerSignal,
  proposalSnapshot,
}) {
  const scoped = (signal) =>
    ownerSignal && signal ? AbortSignal.any([ownerSignal, signal]) : (ownerSignal ?? signal)
  const cache = new Map()
  async function currentTree(log, signal) {
    const binding = log.header().proposal
    if (!binding || !proposalSnapshot) return
    try {
      return await proposalSnapshot(binding, signal)
    } catch {
      signal?.throwIfAborted()
      return
    }
  }
  async function read(id, signal, visit) {
    signal?.throwIfAborted()
    const reader = await location(id).read(true)
    if (!reader) throw unavailable()
    return withResource(reader, async (log) => {
      signal?.throwIfAborted()
      const result = await visit(log)
      signal?.throwIfAborted()
      return result
    })
  }
  function node(log) {
    const meta = identity(log)
    const fork = readForkLineage(log.header(), meta.sessionId)
    return { ...meta, ...(fork && { fork }) }
  }
  async function root(id, birth, signal, fn) {
    if (birth !== undefined && (typeof birth !== 'string' || !digest.test(birth))) throw invalid()
    await assertWorkspace()
    try {
      return await read(id, signal, async (log) => {
        if (birth !== undefined && log.records()[0]?.digest !== birth) throw unavailable()
        const result = await fn(log, node(log))
        await assertWorkspace()
        return result
      })
    } catch (error) {
      signal?.throwIfAborted()
      if (hidden(error)) throw unavailable()
      throw error
    }
  }
  async function sourceOf(fork, signal) {
    if (!fork) return
    try {
      return await read(fork.sourceSessionId, signal, (log) => {
        const cut = inspectForkSourceCut(log, fork)
        return cut ? { identity: identity(log), cut } : undefined
      })
    } catch (error) {
      signal?.throwIfAborted()
      if (error?.code === 'CLEANUP_FAILED') throw error
      return
    }
  }
  /** @param {string} id @param {{birth?:string,cursor?:string,limit?:number}} [options]
   * @param {AbortSignal} [signal] @param {ReturnType<typeof import('./jobs.mjs').createWorkspaceJobs>} [jobs]
   * @returns {Promise<import('@ih-neo/session-relations').SessionRelationsPage>} */
  async function page(id, options = {}, signal, jobs = defaultJobs) {
    if (!ownsJobs(jobs)) throw invalid()
    const { birth, cursor, limit } = options
    signal = scoped(signal)
    return root(id, birth, signal, async (log, meta) => {
      let incomplete = false
      const [source, all, work] = await joinReads([
        sourceOf(meta.fork, signal),
        candidates(
          signal,
          () => {
            incomplete = true
          },
          isForkTargetId,
        ),
        jobs.listReviews(id, meta.birth, signal),
      ])
      const possible = all.filter((row) => isForkTargetId(row.id) && row.id !== id)
      const present = new Set(all.map((row) => row.id))
      for (const key of cache.keys()) if (!present.has(key)) cache.delete(key)
      const iterator = possible[Symbol.iterator](),
        children = []
      await joinReads(
        Array.from({ length: Math.min(3, possible.length) }, async () => {
          for (const row of iterator) {
            signal?.throwIfAborted()
            let record = cache.get(row.id)
            if (record?.version !== row.version) {
              try {
                const found = await read(row.id, signal, node)
                record = { version: row.version, node: found }
                cache.set(row.id, record)
              } catch (error) {
                signal?.throwIfAborted()
                if (error?.code === 'CLEANUP_FAILED') throw error
                if (!hidden(error)) incomplete = true
                continue
              }
            }
            const child = record.node,
              edge = child.fork
            if (!edge || edge.sourceSessionId !== id || edge.sourceBirth !== meta.birth) continue
            const cut = inspectForkSourceCut(log, edge)
            if (!cut) {
              incomplete = true
              continue
            }
            children.push({ ...child, fork: { ...edge, ...cut }, verified: true })
          }
        }),
      )
      const current = work.rows.some((r) => r.sourceKind === 'proposal')
        ? await currentTree(log, signal)
        : undefined
      const selected = source ? { ...meta, fork: { ...meta.fork, ...source.cut } } : meta
      return buildSessionRelations({
        root: selected,
        source: source?.identity,
        children,
        reviews: work.rows.map((r) => projectReview(log, meta, r, false, current)),
        incomplete: incomplete || work.incomplete,
      }).page({ cursor, limit })
    })
  }
  /** @param {string} id @param {string} birth
   * @param {{kind:'source'|'fork',sessionId:string,birth:string}|{kind:'review-origin',jobId:string}} desired
   * @param {AbortSignal} [signal] @param {ReturnType<typeof import('./jobs.mjs').createWorkspaceJobs>} [jobs]
   * @returns {Promise<{sessionId:string,birth:string,anchor?:string}>} */
  async function target(id, birth, desired, signal, jobs = defaultJobs) {
    if (desired?.kind === 'review-origin' && birth) {
      const info = await review(id, birth, desired.jobId, signal, jobs)
      if (!info.relatedAnchor) throw unavailable()
      return { sessionId: id, birth, anchor: info.relatedAnchor }
    }
    if (
      !birth ||
      !desired ||
      !['source', 'fork'].includes(desired.kind) ||
      typeof desired.sessionId !== 'string' ||
      !digest.test(desired.birth ?? '')
    )
      throw invalid()
    signal = scoped(signal)
    return root(id, birth, signal, async (log, meta) => {
      if (desired.kind === 'source') {
        const f = meta.fork
        if (!f || f.sourceSessionId !== desired.sessionId || f.sourceBirth !== desired.birth)
          throw unavailable()
        const source = await sourceOf(f, signal)
        if (!source) throw unavailable()
        return {
          sessionId: source.identity.sessionId,
          birth: source.identity.birth,
          ...(!source.cut.sourceAnchor.startsWith('0.') && { anchor: source.cut.sourceAnchor }),
        }
      }
      if (!isForkTargetId(desired.sessionId)) throw unavailable()
      return read(desired.sessionId, signal, (other) => {
        const dst = node(other),
          f = dst.fork
        if (
          dst.birth !== desired.birth ||
          !f ||
          f.sourceSessionId !== id ||
          f.sourceBirth !== meta.birth ||
          !inspectForkSourceCut(log, f)
        )
          throw unavailable()
        return { sessionId: dst.sessionId, birth: dst.birth }
      })
    })
  }
  /** @param {string} id @param {string|undefined} birth @param {string} jobId
   * @param {AbortSignal} [signal] @param {ReturnType<typeof import('./jobs.mjs').createWorkspaceJobs>} [jobs]
   * @returns {Promise<{
   * jobId:string,status:import('@ih-neo/session-relations').SessionReviewStatus,trigger:import('@ih-neo/session-relations').SessionReviewTrigger,
   * createdAt?:string,relatedInputId?:string,relatedAnchor?:string,result?:string,code?:string,lastObservedStatus?:string,incomplete?:boolean,
   * evidence?:import('@ih-neo/session-relations').SessionReviewEvidence,comparedRevision?:string,
   * sources:readonly {path:string,offset:number,bytes:number,totalBytes:number,blob?:string,excerptSha256?:string,comparison:'same'|'different'|'unknown'|'unavailable'}[]
   * }>} */
  async function review(id, birth, jobId, signal, jobs = defaultJobs) {
    if (!ownsJobs(jobs)) throw invalid()
    if (typeof jobId !== 'string' || !digest.test(jobId)) throw invalid()
    signal = scoped(signal)
    return root(id, birth, signal, async (log, meta) => {
      const result = await jobs.getReview(id, meta.birth, jobId, signal)
      if (!result) throw unavailable()
      const current = result.sourceKind === 'proposal' ? await currentTree(log, signal) : undefined
      const detail = projectReview(log, meta, result, true, current)
      const sources = result.sources ?? []
      let versions
      if (current && sources.length) {
        try {
          versions = await current.blobs(
            sources.map((s) => s.path),
            signal,
          )
        } catch {
          signal?.throwIfAborted()
        }
      }
      return {
        ...detail,
        ...(current && { comparedRevision: current.revision }),
        sources: sources.map((s) => ({
          ...s,
          comparison:
            !s.blob || !versions
              ? 'unknown'
              : !versions.has(s.path)
                ? 'unavailable'
                : versions.get(s.path) === s.blob
                  ? 'same'
                  : 'different',
        })),
      }
    })
  }
  return { page, target, review, dispose: () => cache.clear() }
}

import path from 'node:path'
import { createHash } from 'node:crypto'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
import { publicJobReceipt, jobSummary } from './jobs.mjs'
import { relatedIndex } from './related-index.mjs'

const hash = (value) =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_k, x) =>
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
const oid = (v) => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)
const sha = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const invalid = () =>
  localFailure('INVALID_RELATED_QUERY', '請提供檢索文字、工作區內的目錄或有效的原工作分頁。')
const denied = () => localFailure('RELATED_JOB_UNAVAILABLE', '無法核對這個會話的檢索結果。')
const allow = (o, keys) =>
  o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k))
const pageSize = 6
function options(q) {
  if (!allow(q, ['text', 'directory', 'revision', 'limit']) || typeof q.text !== 'string') throw invalid()
  const text = q.text.trim()
  if (
    !text ||
    text.length > 1024 ||
    !text.isWellFormed() ||
    text.includes('\0') ||
    (q.directory !== undefined &&
      (typeof q.directory !== 'string' ||
        !q.directory
          .split('/')
          .every(
            (s) => s && s !== '.' && s !== '..' && s.toLowerCase() !== '.git' && !/[\\:\0]/u.test(s),
          ))) ||
    (q.revision !== undefined && !oid(q.revision)) ||
    (q.limit !== undefined && (!Number.isSafeInteger(q.limit) || q.limit < 1 || q.limit > 100))
  )
    throw invalid()
  return {
    text,
    limit: q.limit ?? 6,
    ...(q.directory && { directory: q.directory }),
    ...(q.revision && { revision: q.revision }),
  }
}
export function relatedWork({ storage, root, identity, assertWorkspace, owner }) {
  const engine = relatedIndex(identity)
  function block(j, i) {
    return featureJournal(storage, path.join(root, j.id), String(i), {
      kind: 'ih-neo/related-code',
      schema: 1,
      id: j.id,
      birth: j.birth,
      part: i,
    })
  }
  async function start(sessionId, op, raw, jobs, signal, parentCall, initialProposal = false) {
    if (typeof op !== 'string' || !/^[-\w]{1,128}$/.test(op)) throw invalid()
    const q = options(raw),
      s = await owner(sessionId, q, signal, initialProposal),
      sourceKind = s.binding || s.initial ? 'proposal' : 'workspace'
    if (sourceKind === 'proposal' && !q.revision) q.revision = s.revision
    if (sourceKind === 'workspace' && q.revision) throw invalid()
    const origin = {
      trigger: 'code-retrieval',
      kind: 'find_related_code',
      sourceKind,
      sessionId,
      birth: s.birth,
      operationId: op,
      requestDigest: hash(['related-code/v1', s.birth, s.binding ?? sourceKind, q]),
      ...(q.revision && { revision: q.revision }),
      ...(parentCall && { parentCall }),
    }
    return jobs.start(
      origin,
      async (lifetime, stage, { id }) => {
        try {
          await stage('running')
          const { hits, ...meta } = await engine.query(
            { ...(s.binding && { binding: s.binding }), ...(s.initial && { initial: true }) },
            q,
            lifetime,
          )
          const blocks = []
          for (let i = 0; i < hits.length; i += pageSize) {
            const rows = hits.slice(i, i + pageSize),
              sum = hash(rows)
            await block({ id, birth: s.birth }, blocks.length).change(
              (records, decode) => {
                if (!records.length) return rows
                if (records.length !== 1 || hash(decode(records[0])) !== sum) throw denied()
              },
              async () => {
                lifetime.throwIfAborted()
                await assertWorkspace()
              },
            )
            blocks.push(sum)
          }
          lifetime.throwIfAborted()
          return {
            status: 'completed',
            result: { kind: 'related-code', schema: 1, ...meta, total: hits.length, blocks },
          }
        } catch (e) {
          return lifetime.aborted
            ? { status: 'stopped', code: 'RELATED_CANCELLED' }
            : {
                status: 'failed',
                code: e.code ?? 'RELATED_INDEX_FAILED',
                result: { message: e.publicMessage ?? '無法完成程式碼檢索。' },
              }
        }
      },
      signal,
    )
  }
  async function page(sessionId, q, jobs, signal) {
    if (!allow(q, ['id', 'cursor']) || !sha(q.id)) throw invalid()
    await assertWorkspace()
    signal.throwIfAborted()
    const job = await jobs.get(sessionId, q.id, true)
    if (job?.kind !== 'find_related_code') throw denied()
    if (job.status !== 'completed')
      return { ...jobSummary(job), ...(job.result?.message && { message: job.result.message }) }
    const r = job.result
    if (
      r?.kind !== 'related-code' ||
      r.schema !== 1 ||
      !Number.isSafeInteger(r.total) ||
      r.total < 0 ||
      !Array.isArray(r.blocks) ||
      r.blocks.length !== Math.ceil(r.total / pageSize) ||
      r.source !== job.sourceKind ||
      (r.source === 'proposal' && r.revision !== job.revision)
    )
      throw denied()
    const start = q.cursor == null ? 0 : Number(/^k1\.([1-9]\d*)\.[a-f0-9]{64}$/.exec(q.cursor)?.[1])
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      start % pageSize ||
      (start && start >= r.total) ||
      (q.cursor ?? null) !== (start ? 'k1.' + start + '.' + job.id : null)
    )
      throw invalid()
    const part = start / pageSize
    const hits = r.total
      ? await block(job, part).read((records, decode) => {
          const rows = records.length === 1 && decode(records[0])
          if (
            !Array.isArray(rows) ||
            rows.length !== Math.min(pageSize, r.total - start) ||
            hash(rows) !== r.blocks[part]
          )
            throw denied()
          return rows
        })
      : []
    await assertWorkspace()
    signal.throwIfAborted()
    if ((await jobs.get(sessionId, q.id))?.birth !== job.birth) throw denied()
    return {
      ...publicJobReceipt(job).result,
      id: job.id,
      sessionId,
      status: 'completed',
      start,
      hits,
      nextCursor: start + hits.length < r.total ? 'k1.' + (start + hits.length) + '.' + job.id : null,
    }
  }
  function tools({ sessionId, jobs, proposal }) {
    if (!jobs) return []
    const str = { type: 'string' }
    const tool = (name, description, properties, required, run) => ({
      effect: 'read',
      deferred: true,
      requiresLiveAdmission: false,
      definition: {
        name,
        description,
        inputSchema: { type: 'object', additionalProperties: false, properties, required },
      },
      async execute(args, ctx) {
        try {
          const value = await run(args, ctx)
          return {
            content: JSON.stringify(value),
            ...(['failed', 'stopped', 'unconfirmed'].includes(value.status) && {
              errorCode: value.code ?? 'RELATED_UNCONFIRMED',
            }),
          }
        } catch (e) {
          ctx.signal.throwIfAborted()
          return {
            errorCode: e.code ?? 'RELATED_UNCONFIRMED',
            content: e.publicMessage ?? '檢索結果無法核對。',
          }
        }
      },
    })
    return [
      tool(
        'find_related_code',
        'Start a background offline search for relevant versioned source snippets using identifier, path and content terms. Specify a directory for a narrower scope. Scores indicate lexical relevance. Read the job receipt before relying on a hit.',
        {
          text: str,
          directory: str,
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          ...(proposal && { revision: str }),
        },
        proposal ? ['text', 'revision'] : ['text'],
        async (args, ctx) => {
          const parentCall = {
            inputId: ctx.inputId,
            start: ctx.start,
            request: ctx.request,
            callId: ctx.callId,
          }
          return start(sessionId, hash(['related-tool', parentCall]), args, jobs, ctx.signal, parentCall)
        },
      ),
      tool(
        'read_related_code',
        'Read the original page, byte ranges, file versions and index coverage from a related-code background job. A pending job has no confirmed hits.',
        { id: str, cursor: str },
        ['id'],
        (args, ctx) => page(sessionId, args, jobs, ctx.signal),
      ),
    ]
  }
  return { start, page, tools, close: engine.close }
}

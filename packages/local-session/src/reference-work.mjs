import path from 'node:path'
import { createHash } from 'node:crypto'
import { featureJournal } from './feature-journal.mjs'
import { jobSummary } from './jobs.mjs'
import { proposalReferences } from './reference-locations.mjs'
import { localFailure } from './resource.mjs'

// Native storage canonicalizes object keys. Hash the same JSON value before and after reopening.
const sha = (v) =>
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
const size = 16,
  str = { type: 'string' },
  pos = { type: 'integer', minimum: 1 }
const safePath = (v) =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.split('/').every((p) => p && p !== '.' && p !== '..' && !/[\\:\x00-\x1f\x7f]/u.test(p))
const oid = (v) => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)
const invalid = () => localFailure('INVALID_REFERENCE_QUERY', '請選擇原版本內的檔案、位置及對應的分析來源。')
const absent = () => localFailure('REFERENCE_JOB_UNAVAILABLE', '無法讀取這筆符號引用。')
const allowed = (o, fields) =>
  o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => fields.includes(k))
function validate(q, proposal) {
  const fields = [
    'path',
    'line',
    'column',
    'offset',
    'version',
    'includeDeclaration',
    ...(proposal ? ['revision', 'project'] : ['instanceId']),
  ]
  if (
    !allowed(q, fields) ||
    !safePath(q.path) ||
    (q.version !== undefined &&
      !(proposal ? oid(q.version) : typeof q.version === 'string' && /^[a-f0-9]{64}$/.test(q.version))) ||
    (q.includeDeclaration !== undefined && typeof q.includeDeclaration !== 'boolean') ||
    (q.offset !== undefined && !(Number.isSafeInteger(q.offset) && q.offset >= 0)) ||
    ((q.offset === undefined || q.line !== undefined || q.column !== undefined) &&
      ![q.line, q.column].every((v) => Number.isSafeInteger(v) && v > 0)) ||
    (proposal
      ? !oid(q.revision) || (q.project !== undefined && !safePath(q.project))
      : typeof q.instanceId !== 'string' || !q.instanceId)
  )
    throw invalid()
  return Object.fromEntries(fields.filter((k) => q[k] !== undefined).map((k) => [k, q[k]]))
}
export function referenceWork({ storage, root, workspace, services, assertWorkspace }) {
  function chunk(job, part, projects = false) {
    return featureJournal(
      storage,
      projects ? path.join(root, job.id, 'project-scope') : path.join(root, job.id),
      String(part),
      {
        kind: projects ? 'ih-neo/reference-projects' : 'ih-neo/symbol-references',
        schema: 1,
        id: job.id,
        birth: job.birth,
        part,
      },
    )
  }
  async function saveRows(job, values, projects, signal) {
    const blocks = []
    for (let at = 0; at < values.length; at += size) {
      signal.throwIfAborted()
      const rows = values.slice(at, at + size),
        digest = sha(rows),
        book = chunk(job, blocks.length, projects)
      await book.change(
        (records, decode) => {
          if (!records.length) return rows
          if (records.length !== 1 || sha(decode(records[0])) !== digest) throw absent()
        },
        async () => {
          signal.throwIfAborted()
          await assertWorkspace()
        },
      )
      blocks.push(digest)
    }
    signal.throwIfAborted()
    return blocks
  }
  async function capture(job, data, signal) {
    const { matches, projectRows, ...meta } = data
    const blocks = await saveRows(job, matches, false, signal)
    const projectBlocks = projectRows && (await saveRows(job, projectRows, true, signal))
    return { ...meta, total: matches.length, blocks, ...(projectBlocks && { projectBlocks }) }
  }
  async function start(
    { sessionId, birth, proposal, operationId, jobs, parentCall, previousReference },
    raw,
    signal,
  ) {
    await assertWorkspace()
    signal.throwIfAborted()
    if (typeof operationId !== 'string' || !/^[-\w]{1,128}$/.test(operationId)) throw invalid()
    const args = validate(raw, !!proposal),
      sourceKind = proposal ? 'proposal' : 'workspace'
    const origin = {
      kind: 'find_references',
      trigger: 'symbol-reference',
      sessionId,
      birth,
      operationId,
      sourceKind,
      requestDigest: sha([sourceKind, args, ...(previousReference ? [previousReference] : [])]),
      ...(previousReference && { previousReference }),
      ...(proposal && { revision: args.revision }),
      ...(parentCall && { parentCall }),
    }
    return jobs.start(
      origin,
      async (lifetime, stage, { id }) => {
        try {
          if (!proposal) await stage('running')
          const data = proposal
            ? await proposalReferences(proposal, workspace, args, lifetime, (thread) =>
                stage('running', 'thread-' + thread),
              )
            : await services.references(sessionId, args, lifetime)
          const result = await capture({ id, birth }, data, lifetime)
          return { status: 'completed', result }
        } catch (e) {
          if (lifetime.aborted) return { status: 'stopped', code: 'REFERENCE_CANCELLED' }
          return {
            status: 'failed',
            code: typeof e.code === 'string' ? e.code : 'REFERENCE_QUERY_FAILED',
            result: { message: e.publicMessage ?? e.message },
          }
        }
      },
      signal,
    )
  }
  async function page({ sessionId, birth, jobs, sourceKind }, input, signal) {
    if (
      !allowed(input, ['id', 'cursor', 'view']) ||
      (input.view !== undefined && !['matches', 'projects'].includes(input.view)) ||
      typeof input.id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(input.id)
    )
      throw invalid()
    await assertWorkspace()
    signal.throwIfAborted()
    const j = await jobs.get(sessionId, input.id, true)
    if (
      j?.kind !== 'find_references' ||
      (birth && birth !== j.birth) ||
      (sourceKind && sourceKind !== j.sourceKind)
    )
      throw absent()
    if (j.status !== 'completed')
      return { ...jobSummary(j), ...(j.result?.message && { message: j.result.message }) }
    const { source, engine, revision, query, coverage } = j.result
    const projects = input.view === 'projects'
    if (projects && !coverage)
      throw localFailure('REFERENCE_SCOPE_UNRECORDED', '這份收據沒有已保存的 TypeScript 專案範圍。')
    const total = projects ? coverage.projects : j.result.total,
      blocks = projects ? j.result.projectBlocks : j.result.blocks
    const tag = projects ? 'g1.' : 'r1.'
    const start =
      input.cursor == null ? 0 : Number(/^(?:g1|r1)\.([1-9]\d*)\.[a-f0-9]{64}$/.exec(input.cursor)?.[1])
    const cursor = start === 0 ? null : tag + start + '.' + j.id
    if (
      (input.cursor ?? null) !== cursor ||
      !Number.isSafeInteger(start) ||
      start % size !== 0 ||
      (start !== 0 && start >= total) ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      blocks?.length !== Math.ceil(total / size)
    )
      throw invalid()
    const part = start / size
    const matches =
      total === 0
        ? []
        : await chunk(j, part, projects).read((records, decode) => {
            if (records.length !== 1) throw absent()
            const rows = decode(records[0])
            if (
              !Array.isArray(rows) ||
              rows.length !== Math.min(size, total - start) ||
              sha(rows) !== blocks[part]
            )
              throw absent()
            return rows
          })
    await assertWorkspace()
    signal.throwIfAborted()
    if ((await jobs.get(sessionId, input.id))?.birth !== j.birth) throw absent()
    return {
      kind: projects ? 'reference-projects' : 'symbol-references',
      schema: 1,
      status: 'completed',
      id: j.id,
      source,
      engine,
      ...(revision && { revision }),
      ...(coverage && { coverage }),
      query,
      total,
      start,
      cursor,
      nextCursor: start + matches.length < total ? tag + (start + matches.length) + '.' + j.id : null,
      ...(projects ? { projects: matches } : { matches }),
    }
  }
  function tools(scope) {
    if (!scope.jobs) return []
    const { proposal } = scope,
      sourceKind = proposal ? 'proposal' : 'workspace'
    const wrap = (name, description, properties, required, run) => ({
      deferred: true,
      requiresLiveAdmission: false,
      effect: 'read',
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
              errorCode: value.code ?? 'REFERENCE_QUERY_FAILED',
            }),
          }
        } catch (e) {
          ctx.signal.throwIfAborted()
          return { errorCode: e.code ?? 'REFERENCE_QUERY_FAILED', content: e.publicMessage ?? e.message }
        }
      },
    })
    return [
      wrap(
        'find_references',
        proposal
          ? 'Find semantic TypeScript/JavaScript references across the selected tsconfig and its project references in the exact Git proposal commit. Omit project for automatic selection, or name a solution config to include downstream projects. Supply a 1-based UTF-16 position or absolute UTF-8 byte offset.'
          : 'Find semantic references in the working tree through a connected language server that advertises references. Supply a 1-based UTF-16 position or absolute UTF-8 byte offset.',
        {
          path: str,
          line: pos,
          column: pos,
          offset: { type: 'integer', minimum: 0 },
          version: str,
          includeDeclaration: { type: 'boolean' },
          ...(proposal ? { revision: str, project: str } : { instanceId: str }),
        },
        ['path', proposal ? 'revision' : 'instanceId'],
        async (args, ctx) => {
          const parentCall = {
            inputId: ctx.inputId,
            start: ctx.start,
            request: ctx.request,
            callId: ctx.callId,
          }
          const job = await start({ ...scope, parentCall, operationId: sha(parentCall) }, args, ctx.signal)
          if (job.owned && !['completed', 'failed', 'stopped', 'unconfirmed'].includes(job.status)) {
            let timer
            try {
              await Promise.race([
                scope.jobs.join(scope.sessionId, job.id),
                new Promise((resolve) => {
                  timer = setTimeout(resolve, 100)
                }),
              ])
            } finally {
              clearTimeout(timer)
            }
          }
          return page({ ...scope, sourceKind }, { id: job.id }, ctx.signal)
        },
      ),
      wrap(
        'read_references',
        'Read one original page from a find_references job. Omit cursor for the first page. Use view=projects for the recorded TypeScript config scope. Pending jobs have no source evidence.',
        { id: str, cursor: str, view: { type: 'string', enum: ['matches', 'projects'] } },
        ['id'],
        (args, ctx) => page({ ...scope, sourceKind }, args, ctx.signal),
      ),
    ]
  }
  return { start, page, tools }
}

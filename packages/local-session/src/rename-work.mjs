import path from 'node:path'
import { createHash } from 'node:crypto'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
import { visitReferenceTexts, queryPosition } from './reference-locations.mjs'
import { resolvedReferenceProject, captureReferenceScope } from './reference-projects.mjs'
import { jobSummary, publicJobReceipt } from './jobs.mjs'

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
const oid = (v) => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const pos = (v) => Number.isSafeInteger(v) && v > 0
const byte = (v) => Number.isSafeInteger(v) && v >= 0
const relative = (p) =>
  typeof p === 'string' &&
  p.length > 0 &&
  p
    .split('/')
    .every(
      (s) => s && s !== '.' && s !== '..' && s.toLowerCase() !== '.git' && !/[\\:\x00-\x1f\x7f]/u.test(s),
    )
const allows = (o, keys) =>
  o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k))
const bad = () => localFailure('INVALID_RENAME_QUERY', '請指定原提案提交、檔案、符號位置及新名稱。')
const missing = () => localFailure('RENAME_PREVIEW_UNAVAILABLE', '無法核對這個會話的重新命名預覽。')
const wrong = () => localFailure('RENAME_CONFIRMATION_MISMATCH', '提交或摘要與原預覽不符，請重新打開原預覽。')
const size = 16
function validate(q) {
  if (
    !allows(q, ['revision', 'path', 'version', 'line', 'column', 'offset', 'project', 'newName']) ||
    !oid(q.revision) ||
    !relative(q.path) ||
    (q.version !== undefined && !oid(q.version)) ||
    (q.project !== undefined && !relative(q.project)) ||
    typeof q.newName !== 'string' ||
    !q.newName.trim() ||
    !q.newName.isWellFormed() ||
    /[\r\n\0]/u.test(q.newName) ||
    (q.offset === undefined && (!pos(q.line) || !pos(q.column))) ||
    (q.offset !== undefined && !byte(q.offset)) ||
    (q.line === undefined) !== (q.column === undefined) ||
    (q.line !== undefined && (!pos(q.line) || !pos(q.column)))
  )
    throw bad()
  return { ...q }
}
const change = ({ line, column, endLine, endColumn, oldText, newText }) => ({
  line,
  column,
  endLine,
  endColumn,
  oldText,
  newText,
})
function token(origin, result) {
  const r = result
  const evidence = [
    origin.id,
    origin.birth,
    origin.requestDigest,
    origin.proposalTag,
    r.revision,
    r.query,
    r.oldName,
    r.newName,
    r.compilerVersion,
    r.baselineErrorCount,
    r.coverage,
    r.gitDigest,
    r.total,
    r.fileCount,
    r.blocks,
    r.scopeBlocks,
  ]
  if (r.schema === 1) return sha(['symbol-rename-preview/v1', ...evidence])
  return sha([
    'symbol-rename-preview/v2',
    ...evidence,
    r.symbolKind,
    r.exportedDeclaration === true,
    r.warningCodes,
  ])
}
function checkedWarnings(report) {
  const codes = report.warningCodes
  if (
    typeof report.symbolKind !== 'string' ||
    !report.symbolKind ||
    !Array.isArray(codes) ||
    new Set(codes).size !== codes.length ||
    codes.some((c) => !['exported-name', 'runtime-name'].includes(c)) ||
    (report.exportedDeclaration !== undefined && report.exportedDeclaration !== true) ||
    (report.exportedDeclaration === true) !== codes.includes('exported-name')
  )
    throw missing()
  return {
    symbolKind: report.symbolKind,
    ...(report.exportedDeclaration && { exportedDeclaration: true }),
    warningCodes: [...codes],
  }
}
export function renameWork({ storage, root, workspace, assertWorkspace, withOwner }) {
  function block(j, i, scope = false) {
    return featureJournal(
      storage,
      scope ? path.join(root, j.id, 'scope') : path.join(root, j.id),
      String(i),
      {
        kind: scope ? 'ih-neo/rename-scope' : 'ih-neo/rename-edits',
        schema: 1,
        id: j.id,
        birth: j.birth,
        part: i,
      },
    )
  }
  async function save(j, edits, signal, scope = false) {
    const blocks = []
    for (let at = 0; at < edits.length; at += size) {
      signal.throwIfAborted()
      const v = edits.slice(at, at + size),
        digest = sha(v)
      await block(j, blocks.length, scope).change(
        (rows, decode) => {
          if (!rows.length) return v
          if (rows.length !== 1 || sha(decode(rows[0])) !== digest) throw missing()
        },
        async () => {
          signal.throwIfAborted()
          await assertWorkspace()
        },
      )
      blocks.push(digest)
    }
    return blocks
  }
  async function chunk(j, i, signal, scope = false) {
    signal.throwIfAborted()
    const total = scope ? j.result.coverage.projects : j.result.total,
      blocks = scope ? j.result.scopeBlocks : j.result.blocks
    return block(j, i, scope).read((rows, decode) => {
      const v = rows.length === 1 && decode(rows[0])
      if (!Array.isArray(v) || v.length !== Math.min(size, total - i * size) || sha(v) !== blocks[i])
        throw missing()
      return v
    })
  }
  async function preview(owner, q, signal, stage) {
    const { planTypeScriptRename, TYPESCRIPT_SNAPSHOT_LIMITS } = await import('@ih-neo/typescript-check')
    const source = await owner.proposal.contentSource(signal, q.revision)
    if (source.revision !== q.revision) throw wrong()
    const project = await resolvedReferenceProject(source, q)
    let point
    await visitReferenceTexts(
      source,
      [q.path],
      TYPESCRIPT_SNAPSHOT_LIMITS.fileBytes,
      signal,
      (d) => {
        const p = queryPosition(d.index, q)
        point = { ...p, version: d.version, compilerColumn: p.column - Number(d.bom && p.line === 1) }
      },
      q.version,
    )
    if (!point || !pos(point.compilerColumn)) throw bad()
    const report = await planTypeScriptRename({
      source,
      workspace,
      project,
      file: q.path,
      line: point.line,
      column: point.compilerColumn,
      newName: q.newName,
      signal,
      onStage: (s, d) => (s === 'checking' ? stage('running', 'thread-' + d.workerThreadId) : undefined),
    })
    signal.throwIfAborted()
    if (report.status !== 'completed') {
      const issue = report.issues?.[0]
      throw localFailure(
        'RENAME_' + String(issue?.code ?? 'UNCONFIRMED').toUpperCase(),
        issue?.message ?? '編譯器沒有確認可用的重新命名位置。',
      )
    }
    if (
      report.revision !== q.revision ||
      report.config !== project ||
      report.newName !== q.newName ||
      typeof report.oldName !== 'string' ||
      !report.oldName ||
      !report.edits?.length
    )
      throw missing()
    const { coverage, projectRows } = await captureReferenceScope(report, source, signal)
    const files = new Map()
    for (const e of report.edits) {
      const v = source.metadata(e.path)?.oid
      if (!relative(e.path) || !oid(v)) throw missing()
      if (!files.has(e.path)) files.set(e.path, { path: e.path, version: v, edits: [] })
      files.get(e.path).edits.push(change(e))
    }
    const requestFiles = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    for (const f of requestFiles) {
      const distinct = new Map(f.edits.map((e) => [JSON.stringify(e), e]))
      f.edits = [...distinct.values()].sort(
        (a, b) =>
          a.line - b.line || a.column - b.column || a.endLine - b.endLine || a.endColumn - b.endColumn,
      )
    }
    const git = await owner.proposal.previewTextEdits({ revision: q.revision, files: requestFiles }, signal)
    const rows = []
    for (const f of git.files) {
      for (const e of f.edits)
        rows.push({
          path: f.path,
          version: f.before,
          afterVersion: f.after,
          ...change(e),
          offset: e.offset,
          length: e.length,
          before: e.before,
          after: e.after,
          clipped: e.clipped,
        })
    }
    if (
      git.revision !== q.revision ||
      !hex(git.digest) ||
      git.totalEdits !== rows.length ||
      !rows.length ||
      git.files.length !== files.size
    )
      throw missing()
    const query = {
      path: q.path,
      version: point.version,
      line: point.line,
      column: point.column,
      offset: point.offset,
      project,
    }
    return {
      rows,
      projectRows,
      meta: {
        kind: 'rename-preview',
        schema: 2,
        ...checkedWarnings(report),
        revision: q.revision,
        query,
        oldName: report.oldName,
        newName: q.newName,
        compilerVersion: report.compilerVersion,
        baselineErrorCount: report.baselineErrorCount ?? 0,
        coverage,
        gitDigest: git.digest,
        total: rows.length,
        fileCount: git.files.length,
      },
    }
  }
  async function start(sessionId, operationId, raw, jobs, signal, parentCall) {
    const q = validate(raw)
    if (typeof operationId !== 'string' || !/^[-\w]{1,128}$/.test(operationId)) throw bad()
    return withOwner(sessionId, signal, async (owner) => {
      const origin = {
        kind: 'preview_symbol_rename',
        trigger: 'symbol-rename',
        sourceKind: 'proposal',
        sessionId,
        birth: owner.birth,
        proposalTag: owner.tag,
        revision: q.revision,
        operationId,
        requestDigest: sha(['rename/v1', owner.tag, q]),
        ...(parentCall && { parentCall }),
      }
      return jobs.start(
        origin,
        async (lifetime, stage, { id }) => {
          try {
            const j = { ...origin, id }
            const { rows, projectRows, meta } = await preview(owner, q, lifetime, stage)
            const blocks = await save(j, rows, lifetime),
              scopeBlocks = await save(j, projectRows, lifetime, true)
            lifetime.throwIfAborted()
            const result = { ...meta, blocks, scopeBlocks }
            result.digest = token(j, result)
            return { status: 'completed', result }
          } catch (e) {
            if (lifetime.aborted) return { status: 'stopped', code: 'RENAME_CANCELLED' }
            return {
              status: 'failed',
              code: typeof e?.code === 'string' ? e.code : 'RENAME_ANALYSIS_FAILED',
              result: { message: e.publicMessage ?? e.message ?? '無法完成重新命名分析。' },
            }
          }
        },
        signal,
      )
    })
  }
  async function original(sessionId, id, owner, jobs) {
    if (!hex(id)) throw bad()
    const j = await jobs.get(sessionId, id, true, owner.birth)
    if (j?.kind !== 'preview_symbol_rename' || j.birth !== owner.birth || j.proposalTag !== owner.tag)
      throw missing()
    const r = j.result
    if (
      j.status === 'completed' &&
      (r?.kind !== 'rename-preview' ||
        ![1, 2].includes(r.schema) ||
        r.revision !== j.revision ||
        !hex(r.digest) ||
        !hex(r.gitDigest) ||
        !pos(r.total) ||
        !pos(r.fileCount) ||
        !Array.isArray(r.blocks) ||
        r.blocks.length !== Math.ceil(r.total / size) ||
        r.blocks.some((x) => !hex(x)) ||
        !pos(r.coverage?.projects) ||
        !Array.isArray(r.scopeBlocks) ||
        r.scopeBlocks.length !== Math.ceil(r.coverage.projects / size) ||
        token(j, r) !== r.digest)
    )
      throw missing()
    if (j.status === 'completed' && r.schema === 2) checkedWarnings(r)
    return j
  }
  async function page(sessionId, q, jobs, signal) {
    if (
      !allows(q, ['id', 'cursor', 'view']) ||
      (q.view !== undefined && !['projects', 'edits'].includes(q.view))
    )
      throw bad()
    return withOwner(sessionId, signal, async (owner) => {
      const j = await original(sessionId, q.id, owner, jobs)
      if (j.status !== 'completed')
        return { ...jobSummary(j), ...(j.result?.message && { message: j.result.message }) }
      const r = j.result,
        scope = q.view === 'projects',
        total = scope ? r.coverage.projects : r.total,
        tag = scope ? 'p1.' : 'n1.',
        at = q.cursor == null ? 0 : Number(/^(?:n1|p1)\.([1-9]\d*)\.[a-f0-9]{64}$/.exec(q.cursor)?.[1])
      if (
        !byte(at) ||
        at % size ||
        at >= total ||
        (q.cursor ?? null) !== (at ? tag + at + '.' + r.digest : null)
      )
        throw bad()
      const rows = await chunk(j, at / size, signal, scope)
      await assertWorkspace()
      signal.throwIfAborted()
      return {
        ...publicJobReceipt(j).result,
        sessionId,
        id: j.id,
        status: j.status,
        start: at,
        ...(scope ? { projects: rows } : { rows }),
        nextCursor: at + rows.length < total ? tag + (at + rows.length) + '.' + r.digest : null,
      }
    })
  }
  async function publication(sessionId, q, jobs, signal, apply) {
    if (!allows(q, ['id', 'revision', 'digest']) || !oid(q.revision) || !hex(q.digest)) throw bad()
    return withOwner(sessionId, signal, async (owner) => {
      const j = await original(sessionId, q.id, owner, jobs),
        r = j.result
      if (j.status !== 'completed') throw missing()
      if (q.revision !== r.revision || q.digest !== r.digest) throw wrong()
      const files = new Map()
      for (let i = 0; i < r.blocks.length; i++) {
        const rows = await chunk(j, i, signal)
        for (const e of rows) {
          if (!files.has(e.path)) files.set(e.path, { path: e.path, version: e.version, edits: [] })
          if (files.get(e.path).version !== e.version) throw missing()
          files.get(e.path).edits.push(change(e))
        }
      }
      const req = { revision: r.revision, files: [...files.values()] }
      const ctx = {
        sessionId,
        inputId: 'symbol-rename/' + j.id,
        start: 1,
        request: 1,
        callId: 'publish',
        signal,
      }
      await assertWorkspace()
      signal.throwIfAborted()
      const { receipt, created } = apply
        ? await owner.proposal.publishTextEdits(req, r.gitDigest, ctx)
        : { receipt: await owner.proposal.observeTextEdits(req, r.gitDigest, ctx) }
      if (receipt) {
        if (
          receipt.base !== r.revision ||
          !oid(receipt.revision) ||
          receipt.digest !== r.gitDigest ||
          receipt.changes.length !== r.fileCount
        )
          throw missing()
        return {
          status: 'published',
          ...(apply === 'tool' && { created }),
          id: j.id,
          digest: r.digest,
          base: r.revision,
          revision: receipt.revision,
          operation: receipt.operation,
          total: r.total,
          fileCount: r.fileCount,
        }
      }
      if (apply) throw missing()
      const current = (await owner.proposal.status()).revision
      return {
        status: current === r.revision ? 'not-published' : 'stale',
        id: j.id,
        digest: r.digest,
        base: r.revision,
        current,
      }
    })
  }
  async function approval(sessionId, proof, jobs, signal) {
    if (
      !allows(proof, ['id', 'revision', 'digest']) ||
      !hex(proof.id) ||
      !oid(proof.revision) ||
      !hex(proof.digest)
    )
      throw bad()
    return withOwner(sessionId, signal, async (owner) => {
      const j = await original(sessionId, proof.id, owner, jobs),
        r = j.result
      if (j.status !== 'completed' || r.digest !== proof.digest || r.revision !== proof.revision)
        throw wrong()
      const meta = {
        id: j.id,
        digest: r.digest,
        revision: r.revision,
        oldName: r.oldName,
        newName: r.newName,
        config: r.query.project,
        fileCount: r.fileCount,
        total: r.total,
        ...(r.schema === 2 && checkedWarnings(r)),
      }
      // The reviewer already limits its entire request description. A human can open any number of original pages.
      let used = Buffer.byteLength(JSON.stringify(meta)),
        changes = []
      for (let i = 0; i < r.blocks.length; i++) {
        for (const e of await chunk(j, i, signal)) {
          const item = {
            path: e.path,
            line: e.line,
            column: e.column,
            oldText: e.oldText,
            newText: e.newText,
          }
          used += Buffer.byteLength(JSON.stringify(item)) + 1
          if (used > 6500) return { ...meta, complete: false }
          changes.push(item)
        }
      }
      return { ...meta, complete: true, changes }
    })
  }
  return {
    start,
    page,
    approval,
    apply: (id, q, jobs, signal) => publication(id, q, jobs, signal, true),
    applyTool: (id, q, jobs, signal) => publication(id, q, jobs, signal, 'tool'),
    observe: (id, q, jobs, signal) => publication(id, q, jobs, signal, false),
  }
}

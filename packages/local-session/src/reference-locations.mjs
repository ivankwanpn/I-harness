import { indexSourceText } from '@ih-neo/workspace-tools'
import { localFailure } from './resource.mjs'
import { captureReferenceScope, resolvedReferenceProject } from './reference-projects.mjs'

export function queryPosition(index, q) {
  try {
    const { line, column } = q.offset === undefined ? q : index.positionAtByte(q.offset)
    const offset = index.offsetAt(line, column)
    if ((q.line !== undefined && q.line !== line) || (q.column !== undefined && q.column !== column))
      throw new RangeError()
    return { line, column, offset }
  } catch {
    throw localFailure('REFERENCE_POSITION_INVALID', '選取位置超出原始檔案或落在字元中間。')
  }
}
// Git's batch reader authenticates each original blob before end(). Hold at most one target's text.
export async function visitReferenceTexts(source, paths, limit, signal, accept, expected) {
  if (!paths.length) return
  const need = new Set(paths)
  const invalid = () => localFailure('REFERENCE_SOURCE_UNCONFIRMED', 'Git 原文與查詢版本無法核對。')
  if (need.size !== paths.length) throw invalid()
  for (const path of paths)
    if (!source.files.has(path)) throw localFailure('REFERENCE_INPUT', '此檔案不是所選提交中的一般原始檔。')
  let active
  await source.visit(
    paths,
    {
      begin(path, version, size) {
        signal.throwIfAborted()
        if (
          active ||
          !need.delete(path) ||
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(version) ||
          !Number.isSafeInteger(size) ||
          size < 0
        )
          throw invalid()
        if (expected && version !== expected)
          throw localFailure('STALE_PROPOSAL', '選取的 Git 檔案版本不符。')
        if (size > limit)
          throw localFailure('REFERENCE_SNAPSHOT', '檔案超過 TypeScript 分析器可處理的單檔大小。')
        active = {
          path,
          version,
          size,
          bytes: 0,
          decoder: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }),
          parts: [],
        }
      },
      data(bytes) {
        signal.throwIfAborted()
        if (!active || active.bytes + bytes.byteLength > active.size) throw invalid()
        if (bytes.includes(0)) throw localFailure('NOT_A_TEXT_FILE', '引用位置需要 UTF-8 原始碼。')
        active.bytes += bytes.byteLength
        try {
          active.parts.push(active.decoder.decode(bytes, { stream: true }))
        } catch {
          throw localFailure('INVALID_TEXT_RANGE', '原文不是可核對的 UTF-8。')
        }
      },
      end() {
        if (!active || active.bytes !== active.size) throw invalid()
        try {
          active.parts.push(active.decoder.decode())
        } catch {
          throw localFailure('INVALID_TEXT_RANGE', '原文不是完整的 UTF-8。')
        }
        const text = active.parts.join('')
        accept({
          path: active.path,
          version: active.version,
          index: indexSourceText(text),
          bom: text.startsWith('\uFEFF'),
        })
        active = undefined
      },
      done: () => false,
    },
    signal,
  )
  if (active || need.size) throw invalid()
  signal.throwIfAborted()
}

export async function proposalReferences(proposal, workspace, args, signal, onWorker) {
  const { findTypeScriptReferences, TYPESCRIPT_SNAPSHOT_LIMITS } = await import('@ih-neo/typescript-check')
  const source = await proposal.contentSource(signal, args.revision)
  if (source.revision !== args.revision) throw localFailure('STALE_PROPOSAL', '提案版本已變更。')
  const project = await resolvedReferenceProject(source, args)
  let from
  await visitReferenceTexts(
    source,
    [args.path],
    TYPESCRIPT_SNAPSHOT_LIMITS.fileBytes,
    signal,
    (d) => {
      from = d
    },
    args.version,
  )
  const point = queryPosition(from.index, args)
  const query = {
    path: args.path,
    version: from.version,
    ...point,
    includeDeclaration: args.includeDeclaration ?? false,
    project,
  }
  const report = await findTypeScriptReferences({
    source,
    workspace,
    project: query.project,
    file: args.path,
    line: point.line,
    column: point.column - Number(from.bom && point.line === 1),
    includeDeclaration: query.includeDeclaration,
    signal,
    onStage: (stage, detail) => (stage === 'checking' ? onWorker?.(detail.workerThreadId) : undefined),
  })
  signal.throwIfAborted()
  if (report.status !== 'completed' || report.revision !== source.revision) {
    const issue = report.issues[0]
    throw localFailure(
      'REFERENCE_' + (issue?.code?.toUpperCase() ?? 'UNCONFIRMED'),
      issue?.message ?? '無法核對 TypeScript 分析結果。',
    )
  }
  const groups = new Map(),
    matches = Array(report.locations.length)
  for (const [i, hit] of report.locations.entries()) {
    if (!groups.has(hit.path)) groups.set(hit.path, [])
    groups.get(hit.path).push(i)
  }
  const collect = (d) => {
    for (const i of groups.get(d.path) ?? []) {
      const { line, column, endLine, endColumn } = report.locations[i]
      matches[i] = {
        path: d.path,
        version: d.version,
        ...d.index.range({
          line,
          column: column + Number(d.bom && line === 1),
          endLine,
          endColumn: endColumn + Number(d.bom && endLine === 1),
        }),
      }
    }
  }
  collect(from)
  groups.delete(from.path)
  from = undefined
  await visitReferenceTexts(source, [...groups.keys()], TYPESCRIPT_SNAPSHOT_LIMITS.fileBytes, signal, collect)
  return {
    source: 'proposal',
    engine: 'typescript',
    revision: source.revision,
    query,
    matches,
    ...(await captureReferenceScope(report, source, signal)),
    compilerVersion: report.compilerVersion,
    worker: report.worker,
  }
}

import { createHash, randomUUID } from 'node:crypto'
import { parseCodingEdits, prepareCodingTask } from '@ih-neo/delegated-sessions'
import { openGitProposal, proposalBinding } from '@ih-neo/git-workspace'
import { localFailure } from './resource.mjs'

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stale = () => localFailure('CODING_SUGGESTION_CHANGED', '編輯建議或父提案版本已變更，請重新檢閱。')
const missing = () => localFailure('CODING_SUGGESTION_UNAVAILABLE', '無法核對原子工作及選取的原始檔案。')
const operation = (sessionId, jobId, callId, signal) => ({
  sessionId,
  inputId: 'suggestion-' + jobId,
  start: 1,
  request: 1,
  callId,
  signal,
})
const sensitive =
  /(?:^|\/)(?:\.env(?:\.|$)|\.ssh(?:\/|$)|\.npmrc$|\.netrc$|id_(?:rsa|ed25519)$|credentials(?:\.json)?$)|\.(?:pem|key|p12|pfx)$/i
const privateText =
  /-----BEGIN [^\n-]*PRIVATE KEY-----|\bAuthorization:\s*Bearer\s+\S+|\b(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*['"]?[a-z0-9_./+-]{12,}/i

export async function codingTask(input, files) {
  if (!files.length || files.some(({ source }) => source.offset !== 0 || source.totalBytes !== source.bytes))
    throw localFailure('CODING_WHOLE_FILES_REQUIRED', '產生編輯建議須選擇完整的 Git 檔案。')
  if (
    privateText.test(input.brief) ||
    files.some(({ source, content }) => sensitive.test(source.path) || privateText.test(content))
  )
    throw localFailure('CODING_SENSITIVE_SOURCE', '說明或所選檔案可能含有憑證，請移除後再建立建議。')
  try {
    return await prepareCodingTask({
      revision: input.revision,
      brief: input.brief,
      files: files.map(({ source, content }) => ({
        path: source.path,
        version: source.version,
        text: content,
      })),
    })
  } catch {
    throw localFailure('CODING_SOURCE_INVALID', '請選擇內容完整、版本可核對且不重複的 UTF-8 檔案。')
  }
}

// Parse the answer into edits over the exact supplied blobs. The model has no handle to either
// proposal. Only this host creates a child ref, based on the parent commit at dispatch.
export function codingBinding(binding, revision) {
  return proposalBinding({ ...binding, base: revision, ref: 'refs/ih-neo/proposals/' + randomUUID() })
}
export async function stageCodingSuggestion(workspace, parent, origin, id, task, answer, signal) {
  let edits
  try {
    edits = parseCodingEdits(task, answer)
  } catch {
    throw localFailure('CODING_EDITS_INVALID', '子工作沒有回傳可唯一定位的選檔編輯。')
  }
  signal.throwIfAborted()
  const child = await openGitProposal(workspace, origin.childProposal)
  const preview = await child.previewTextEdits(edits, signal)
  let parentDigest
  try {
    const proposal = await openGitProposal(workspace, parent)
    parentDigest = (await proposal.previewTextEdits(edits, signal)).digest
  } catch (e) {
    signal.throwIfAborted()
    if (e.code !== 'STALE_PROPOSAL') throw e
  }
  const receipt = await child.applyTextEdits(
    edits,
    preview.digest,
    operation(origin.sessionId, id, 'prepare', signal),
  )
  const observed = await child.review({}, signal)
  if (observed.revision !== receipt.revision || observed.skippedNames || !observed.files?.length)
    throw stale()
  return {
    suggestion: {
      revision: receipt.revision,
      version: observed.version,
      files: receipt.changes.map((c) => c.path),
      count: preview.totalEdits,
    },
    codingRequest: { edits, childDigest: preview.digest, ...(parentDigest && { parentDigest }) },
    text: '已建立獨立編輯建議，共 ' + preview.totalEdits + ' 處，等待你檢閱。',
  }
}

export function codingReview(workspace, run, ownsJobs, mayApply) {
  async function perform(kind, id, query, jobs, signal) {
    if (!ownsJobs(jobs) || typeof query?.id !== 'string' || !/^[a-f0-9]{64}$/.test(query.id)) throw missing()
    const { id: jobId, digest: approved, path } = query
    return run(id, kind === 'apply', signal, async (parent, log) => {
      const birth = log.records()[0].digest
      const job = await jobs.get(id, jobId, true, birth)
      const proposal = log.header().proposal
      const childBinding = job?.childProposal
      const saved = job?.result?.codingRequest
      if (
        !saved ||
        !childBinding ||
        job.trigger !== 'operator' ||
        job.kind !== 'review' ||
        job.purpose !== 'coding' ||
        job.status !== 'completed' ||
        job.stopRequested ||
        job.lastObservedStatus ||
        job.birth !== birth ||
        childBinding.base !== job.revision ||
        childBinding.repositoryId !== proposal.repositoryId ||
        childBinding.ref === proposal.ref ||
        saved.edits.revision !== job.revision
      )
        throw missing()
      const { revision: target, version, files } = job.result.suggestion
      const fingerprint = digest([
        'coding-approval/v1',
        birth,
        jobId,
        proposal.ref,
        childBinding.ref,
        job.revision,
        target,
        version,
        saved.childDigest,
        saved.parentDigest ?? null,
      ])
      if (kind !== 'preview' && approved !== fingerprint) throw stale()
      const ctx = operation(id, jobId, 'adopt', signal)
      // Recover a lost confirmation from the original published operation. It includes
      // the exact parent, before/after blobs and request digest, even after later edits.
      const parentRevision = kind !== 'detail' ? (await parent.status()).revision : undefined
      const current = parentRevision === job.revision
      const previous =
        kind !== 'detail' &&
        !current &&
        saved.parentDigest &&
        (await parent.observeTextEdits(saved.edits, saved.parentDigest, ctx))
      if (kind === 'apply' && previous) return previous
      const held = kind !== 'detail' && !previous && mayApply && !(await mayApply(id, job))
      if (kind === 'apply' && held)
        throw localFailure('TEAM_REVIEW_REQUIRED', '團隊尚未完成核對，請先查看團隊結果。')
      if (kind === 'apply' && (!current || !saved.parentDigest)) throw stale()
      const child = await openGitProposal(workspace, childBinding)
      if (kind === 'detail') {
        if (!files.includes(path)) throw missing()
        const detail = await child.review({ path, version }, signal)
        if (detail.revision !== target) throw stale()
        return detail
      }
      const preview = await child.review({ version }, signal)
      if (preview.revision !== target || preview.skippedNames || !preview.files?.length) throw stale()
      if (kind === 'preview')
        return {
          revision: job.revision,
          parentRevision,
          target,
          digest: fingerprint,
          ...(held && { teamReviewRequired: true }),
          files: preview.files,
          ...(previous
            ? { applied: previous.revision }
            : !current || !saved.parentDigest
              ? { stale: true }
              : {}),
        }
      // Revalidate both sides independently before an actual adoption. Looking at the
      // same child diff does not need to replay the edit engine for every selected path.
      const [receipt, fresh] = await Promise.all([
        child.observeTextEdits(saved.edits, saved.childDigest, operation(id, jobId, 'prepare', signal)),
        parent.previewTextEdits(saved.edits, signal),
      ])
      if (!receipt || receipt.revision !== target) throw missing()
      if (
        fresh.digest !== saved.parentDigest ||
        fresh.files.length !== receipt.changes.length ||
        fresh.files.some(
          (f) =>
            !receipt.changes.some((c) => c.path === f.path && c.before === f.before && c.after === f.after),
        )
      )
        throw stale()
      signal.throwIfAborted()
      return parent.applyTextEdits(saved.edits, fresh.digest, ctx)
    })
  }
  return {
    preview: (id, query, jobs, signal) => perform('preview', id, query, jobs, signal),
    detail: (id, query, jobs, signal) => perform('detail', id, query, jobs, signal),
    apply: (id, query, jobs, signal) => perform('apply', id, query, jobs, signal),
  }
}

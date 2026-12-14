import { jobParentInput } from './job-origin.mjs'
import { withResource } from './resource.mjs'
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { delegationLimits } from '@ih-neo/delegated-sessions'
import { describeUsageReceipt, readRetryUsage } from '@ih-neo/model-usage'
import {
  jobMeasurement,
  jobMeasurements,
  modelJobVersion,
  recordModelUsage,
  scopedReview,
  startModelStep,
} from './model-job-usage.mjs'

const hash = (value) => createHash('sha256').update(value).digest('hex')
export const operatorJobId = (sessionId, birth, operationId) =>
  hash(JSON.stringify(['operator-work-v1', sessionId, birth, operationId]))
const paid = (origin) =>
  ['operator', 'approved-tool', 'approval-review', 'goal-review', 'automatic-summary'].includes(
    origin?.trigger,
  )
const reference = (o) => o?.trigger === 'symbol-reference'
const projectTest = (o) => o?.trigger === 'project-test'
const projectCommand = (o) => o?.trigger === 'project-command'
const rename = (o) => o?.trigger === 'symbol-rename'
const related = (o) => o?.trigger === 'code-retrieval'
const navigationWork = (o) => reference(o) || related(o)
const bound = (o) => paid(o) || navigationWork(o) || projectTest(o) || rename(o) || projectCommand(o)
const versionFor = (o) =>
  projectCommand(o)
    ? 7
    : related(o)
      ? 6
      : rename(o)
        ? 5
        : projectTest(o)
          ? 4
          : reference(o)
            ? 3
            : paid(o)
              ? modelJobVersion(o)
              : 1
const validCommand = (o) =>
  projectCommand(o) &&
  typeof o.sessionId === 'string' &&
  !!o.sessionId &&
  sha(o.birth) &&
  sha(o.runtimeSha256) &&
  sha(o.requestDigest) &&
  typeof o.operationId === 'string' &&
  /^[\w-]{1,128}$/.test(o.operationId) &&
  typeof o.revision === 'string' &&
  /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(o.revision) &&
  ((o.kind === 'node_script' && typeof o.entry === 'string' && o.entry.endsWith('.mjs')) ||
    (o.kind === 'project_shell' &&
      sha(o.commandSha256) &&
      typeof o.interactive === 'boolean' &&
      (o.target?.platform === 'linux' ||
        (o.target?.platform === 'wsl2' && typeof o.target.distribution === 'string')))) &&
  (!o.parentCall ||
    (typeof o.parentCall.inputId === 'string' &&
      typeof o.parentCall.callId === 'string' &&
      [o.parentCall.start, o.parentCall.request].every((n) => Number.isSafeInteger(n) && n > 0)))
const relatedId = (o) => hash(JSON.stringify(['related-code/v1', o.sessionId, o.birth, o.operationId]))
const validRelated = (o) =>
  related(o) &&
  o.kind === 'find_related_code' &&
  typeof o.sessionId === 'string' &&
  !!o.sessionId &&
  sha(o.birth) &&
  sha(o.requestDigest) &&
  typeof o.operationId === 'string' &&
  /^[-\w]{1,128}$/.test(o.operationId) &&
  ['workspace', 'proposal'].includes(o.sourceKind) &&
  (o.sourceKind === 'workspace' || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(o.revision))
export const renameJobId = (sessionId, birth, operationId) =>
  hash(JSON.stringify(['symbol-rename/v1', sessionId, birth, operationId]))
const validRename = (o) =>
  rename(o) &&
  o.kind === 'preview_symbol_rename' &&
  o.sourceKind === 'proposal' &&
  typeof o.sessionId === 'string' &&
  o.sessionId.length > 0 &&
  sha(o.birth) &&
  sha(o.requestDigest) &&
  sha(o.proposalTag) &&
  typeof o.operationId === 'string' &&
  /^[-\w]{1,128}$/.test(o.operationId) &&
  /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(o.revision) &&
  (!o.parentCall ||
    (typeof o.parentCall.inputId === 'string' &&
      typeof o.parentCall.callId === 'string' &&
      [o.parentCall.start, o.parentCall.request].every((n) => Number.isSafeInteger(n) && n > 0)))
const testJobId = (o) => hash(JSON.stringify(['project-test/v1', o.sessionId, o.birth, o.operationId]))
const validTest = (o) =>
  projectTest(o) &&
  (o.runtimeSha256 === undefined || o.runtimeSha256 === null || sha(o.runtimeSha256)) &&
  ['prepare_test_dependencies', 'verify_project_tests'].includes(o.kind) &&
  typeof o.sessionId === 'string' &&
  o.sessionId.length > 0 &&
  sha(o.birth) &&
  sha(o.requestDigest) &&
  typeof o.operationId === 'string' &&
  /^[\w-]{1,128}$/.test(o.operationId) &&
  typeof o.packageDir === 'string' &&
  !!o.packageDir &&
  /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(o.revision) &&
  (o.kind === 'prepare_test_dependencies' ||
    (sha(o.dependencyId) && typeof o.script === 'string' && !!o.script)) &&
  (!o.parentCall ||
    (typeof o.parentCall.inputId === 'string' &&
      typeof o.parentCall.callId === 'string' &&
      [o.parentCall.start, o.parentCall.request].every((n) => Number.isSafeInteger(n) && n > 0)))
export const referenceJobId = (sessionId, birth, operationId) =>
  hash(JSON.stringify(['symbol-references/v1', sessionId, birth, operationId]))
const validReference = (o) =>
  reference(o) &&
  o.kind === 'find_references' &&
  typeof o.sessionId === 'string' &&
  !!o.sessionId &&
  sha(o.birth) &&
  sha(o.requestDigest) &&
  typeof o.operationId === 'string' &&
  /^[\w-]{1,128}$/.test(o.operationId) &&
  ['workspace', 'proposal'].includes(o.sourceKind) &&
  (o.sourceKind === 'workspace' || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(o.revision))
const sha = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const gitOid = (v) => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v) && !/^0+$/.test(v)
const conversationReview = (o) =>
  o.kind === 'review' &&
  ['operator', 'approved-tool'].includes(o.trigger) &&
  ['workspace', 'proposal'].includes(o.sourceKind)

async function reviewSnapshot(storage, spec, sessionId, birth, signal) {
  let incomplete = false
  const reader = await storage.openCommitLog(
    {
      ...spec,
      io: {
        async open(file, flags) {
          signal?.throwIfAborted()
          if (flags !== 'r' || !(await lstat(file)).isFile())
            throw fail('JOB_HISTORY_INVALID', '無法核對審閱紀錄。')
          return open(file, flags)
        },
        async readFile(file) {
          const bytes = await readFile(file, { signal })
          // Observe the very bytes the native reader will verify. It returns the committed prefix of a torn log.
          incomplete = bytes.length > 0 && bytes.at(-1) !== 10
          return bytes
        },
      },
    },
    'read',
  )
  return withResource(reader, (log) => {
    signal?.throwIfAborted()
    const header = log.header()
    const records = log.records()
    const genesis = records[0]
    const origin = header?.origin
    if (
      genesis?.entries.length ||
      genesis?.ops.length !== 1 ||
      genesis.ops[0]?.kind !== 'header' ||
      new Date(genesis.at).toISOString() !== genesis.at ||
      header?.kind !== 'ih-neo/background-job' ||
      header.version !== modelJobVersion(origin) ||
      !validModelOrigin(origin) ||
      header.id !== spec.sessionId ||
      jobId(origin) !== spec.sessionId ||
      origin.sessionId !== sessionId
    )
      throw fail('JOB_IDENTITY_MISMATCH', '審閱工作的身分無法核對。')
    // Goal and approval reviews are internal evaluations. Only conversation reviews are projected here.
    if (origin.birth !== birth || !conversationReview(origin)) return
    return { job: readJob(log, sessionId, spec.sessionId), origin, records, incomplete }
  })
}

function reviewParentCall(job) {
  if (job.trigger !== 'approved-tool' || !job.parentCall) return
  const { inputId, start, request, callId } = job.parentCall
  if (
    typeof inputId === 'string' &&
    inputId &&
    typeof callId === 'string' &&
    callId &&
    [start, request].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return { inputId, start, request, callId }
}

function reviewSourcePath(filename) {
  return (
    typeof filename === 'string' &&
    filename.trim().length > 0 &&
    Buffer.byteLength(filename) <= 4096 &&
    Buffer.from(filename).toString('utf8') === filename &&
    !/[\\:\x00-\x1f\x7f]/.test(filename) &&
    filename
      .split('/')
      .every(
        (part) =>
          part &&
          part !== '.' &&
          part !== '..' &&
          part.toLowerCase() !== '.git' &&
          !/[. ]$/.test(part) &&
          !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
      )
  )
}

function reviewSources(origin, revision) {
  const sources = []
  for (const item of origin.sources.slice(0, delegationLimits.readRefs)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const { path: filename, offset, bytes, totalBytes, version, excerptSha256 } = item
    if (
      !reviewSourcePath(filename) ||
      ![offset, bytes, totalBytes].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      bytes > totalBytes - offset
    )
      continue
    sources.push({
      path: filename,
      offset,
      bytes,
      totalBytes,
      // Proposal capture only returns a version for regular Git files. Workspace versions are stat tokens.
      ...(revision && gitOid(version) && version.length === revision.length && { blob: version }),
      ...(sha(excerptSha256) && { excerptSha256 }),
    })
  }
  return sources
}

function reviewRow(job, attached, origin) {
  const parentCall = reviewParentCall(job)
  const unconfirmed = !attached && !terminal.has(job.status)
  const revision = origin.sourceKind === 'proposal' && gitOid(origin.revision) ? origin.revision : undefined
  return {
    jobId: job.id,
    parentSessionId: job.sessionId,
    parentBirth: job.birth,
    trigger: job.trigger,
    status: unconfirmed ? 'unconfirmed' : job.status,
    ...(unconfirmed && { lastObservedStatus: job.status }),
    ...(parentCall && { relatedInputId: parentCall.inputId, parentCall }),
    sourceKind: origin.sourceKind,
    ...(revision && { revision }),
    ...(origin.sources.length <= delegationLimits.readRefs && { sourceCount: origin.sources.length }),
    seq: job.seq,
    createdAt: job.createdAt,
  }
}

const publicReviewCodes = new Set([
  'JOB_OUTCOME_UNKNOWN',
  'JOB_STOPPED_BEFORE_LAUNCH',
  'JOB_USAGE_UNCONFIRMED',
  'REVIEW_MODEL_FAILED',
  'REVIEW_RESULT_TOO_LARGE',
])

function checkReviewParent(sessionId, birth) {
  if (typeof sessionId !== 'string' || !sessionId || !sha(birth))
    throw fail('INVALID_REVIEW_PARENT', '需要可核對的原會話身分。')
}

function validModelOrigin(o) {
  if (
    !paid(o) ||
    (o.maxModelAttempts !== undefined && !scopedReview(o)) ||
    ['earlierSteps', 'attemptsBeforeStep', 'modelDispatch', 'usageReceipt', 'usagePoint', 'retryUsage'].some(
      (k) => Object.hasOwn(o, k),
    ) ||
    !['review', 'summary'].includes(o.kind) ||
    typeof o.sessionId !== 'string' ||
    !o.sessionId ||
    !sha(o.birth) ||
    !sha(o.requestDigest) ||
    typeof o.operationId !== 'string' ||
    !/^[\w-]{1,128}$/.test(o.operationId) ||
    !o.binding ||
    typeof o.binding.model !== 'string' ||
    !o.binding.model ||
    !(o.binding.profile === null || typeof o.binding.profile === 'string') ||
    typeof o.protocol !== 'string' ||
    !o.protocol ||
    typeof o.revision !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(o.revision)
  )
    return false
  if (
    ['approved-tool', 'approval-review', 'goal-review'].includes(o.trigger) &&
    (!o.parentCall ||
      !o.parentCall.inputId ||
      !o.parentCall.callId ||
      ![o.parentCall.start, o.parentCall.request].every((v) => Number.isSafeInteger(v) && v > 0))
  )
    return false
  if (
    o.trigger === 'automatic-summary' &&
    (o.kind !== 'summary' ||
      !o.autoTurn ||
      typeof o.autoTurn.inputId !== 'string' ||
      ![o.autoTurn.admitted, o.autoTurn.start, o.autoTurn.end].every(
        (v) => Number.isSafeInteger(v) && v > 0,
      ) ||
      !(o.autoTurn.admitted < o.autoTurn.start && o.autoTurn.start < o.autoTurn.end))
  )
    return false
  return o.kind === 'review'
    ? ['workspace', 'proposal', 'permission', 'goal'].includes(o.sourceKind) &&
        Array.isArray(o.sources) &&
        typeof o.brief === 'string'
    : o.sourceKind === 'history' &&
        typeof o.through?.sourceSessionId === 'string' &&
        Number.isSafeInteger(o.through.end) &&
        typeof o.summaryKey === 'string' &&
        /^history-summary\/v1\/[a-f0-9]{64}$/.test(o.summaryKey)
}
const jobId = (o) =>
  projectCommand(o)
    ? hash(JSON.stringify(['project-command/v1', o.sessionId, o.birth, o.operationId]))
    : related(o)
      ? relatedId(o)
      : rename(o)
        ? renameJobId(o.sessionId, o.birth, o.operationId)
        : projectTest(o)
          ? testJobId(o)
          : reference(o)
            ? referenceJobId(o.sessionId, o.birth, o.operationId)
            : paid(o)
              ? operatorJobId(o.sessionId, o.birth, o.operationId)
              : hash(
                  JSON.stringify([
                    o.sessionId,
                    o.inputId,
                    o.start,
                    o.request,
                    o.callId,
                    o.kind,
                    o.revision,
                    ...(o.project === undefined ? [] : [o.project]),
                  ]),
                )
const terminal = new Set(['passed', 'completed', 'failed', 'stopped', 'incomplete', 'unconfirmed'])
const stopCodeByKind = new Map([
  ['verify_tests', 'VERIFY_STOPPED'],
  ['verify_types', 'TYPECHECK_STOPPED'],
  ['verify_project_tests', 'VERIFY_STOPPED'],
  ['node_script', 'COMMAND_STOPPED'],
  ['project_shell', 'COMMAND_STOPPED'],
])
const fail = (code, message) => Object.assign(new Error(message), { code, publicMessage: message })
function sameTestRuntime(earlier, expected) {
  if (!projectTest(expected) || expected.kind !== 'verify_project_tests') return true
  if (earlier.runtimeSha256 !== undefined || expected.runtimeSha256 === undefined)
    return earlier.runtimeSha256 === expected.runtimeSha256
  // Older headers have no pin. Only an existing terminal receipt can establish their actual runtime.
  return (
    terminal.has(earlier.status) &&
    sha(expected.runtimeSha256) &&
    earlier.result?.runtimeSha256 === expected.runtimeSha256
  )
}
const same = (a, b) =>
  bound(a) || bound(b)
    ? a.trigger === b.trigger &&
      a.sessionId === b.sessionId &&
      a.birth === b.birth &&
      a.operationId === b.operationId &&
      a.kind === b.kind &&
      sameTestRuntime(a, b) &&
      a.requestDigest === b.requestDigest
    : ['sessionId', 'inputId', 'start', 'request', 'callId', 'kind', 'revision', 'project'].every(
        (key) => a[key] === b[key],
      )
function matchOrigin(earlier, expected) {
  if (!same(earlier, expected))
    throw fail('JOB_IDENTITY_MISMATCH', '這個操作身分已用於另一份工作或模型選擇。')
}

function publicJob(header, seq, status, detail = {}) {
  if (bound(header.origin)) return { ...header.origin, id: header.id, seq, status, ...detail }
  return {
    id: header.id,
    kind: header.origin.kind,
    sessionId: header.origin.sessionId,
    inputId: header.origin.inputId,
    start: header.origin.start,
    request: header.origin.request,
    callId: header.origin.callId,
    revision: header.origin.revision,
    ...(header.origin.project !== undefined && { project: header.origin.project }),
    seq,
    status,
    ...detail,
  }
}
function readJob(log, sessionId, id, includeReceipt = false) {
  const h = log.header(),
    records = log.records()
  if (
    h.kind !== 'ih-neo/background-job' ||
    h.version !== versionFor(h.origin) ||
    (h.version === 7 && !validCommand(h.origin)) ||
    (h.version === 6 && !validRelated(h.origin)) ||
    (h.version === 5 && !validRename(h.origin)) ||
    (h.version === 4 && !validTest(h.origin)) ||
    (h.version === 3 && !validReference(h.origin)) ||
    (paid(h.origin) && !validModelOrigin(h.origin)) ||
    h.id !== id ||
    h.origin?.sessionId !== sessionId ||
    jobId(h.origin) !== id
  )
    throw fail('JOB_IDENTITY_MISMATCH', '背景工作的身分無法核對。')
  let job = publicJob(h, 1, 'accepted', { createdAt: records[0].at })
  for (const r of records.slice(1)) {
    const e = r.ops[0]?.patch?.neoJob
    if (
      r.seq !== job.seq + 1 ||
      r.entries.length ||
      r.ops.length !== 1 ||
      r.ops[0].kind !== 'meta' ||
      !e ||
      terminal.has(job.status)
    )
      throw fail('JOB_HISTORY_INVALID', '背景工作紀錄順序無法核對。')
    if (
      e.type === 'stage' &&
      (['running', 'output', 'draining'].includes(e.stage) ||
        ((projectTest(h.origin) || projectCommand(h.origin)) && e.stage === 'preparing'))
    ) {
      const phases = ['accepted', 'preparing', 'running', 'output', 'draining']
      if (phases.indexOf(e.stage) <= phases.indexOf(job.status))
        throw fail('JOB_HISTORY_INVALID', '背景工作的階段順序無法核對。')
      job = { ...job, seq: r.seq, status: e.stage, ...(e.runId && { runId: e.runId }) }
    } else if (
      e.type === 'model-dispatch' &&
      paid(h.origin) &&
      job.status === 'running' &&
      !job.stopRequested
    ) {
      job = { ...startModelStep(job, e), seq: r.seq }
    } else if (paid(h.origin) && (e.type === 'model-usage' || e.type === 'model-retry')) {
      const point = { at: r.at, digest: r.digest, trigger: job.trigger }
      job = { ...recordModelUsage(job, e, point), seq: r.seq }
    } else if (
      e.type === 'process-input' &&
      job.kind === 'project_shell' &&
      job.runId === e.runId &&
      job.interactive &&
      !job.inputClosed &&
      sha(e.inputId) &&
      typeof e.eof === 'boolean' &&
      typeof e.confirmed === 'boolean' &&
      Number.isSafeInteger(e.bytes) &&
      e.bytes >= 0 &&
      e.bytes <= 4096
    ) {
      job = {
        ...job,
        seq: r.seq,
        inputClosed: e.eof || !e.confirmed,
        inputCount: (job.inputCount ?? 0) + 1,
        lastInput: { bytes: e.bytes, confirmed: e.confirmed, eof: e.eof },
      }
    } else if (e.type === 'cancel-requested' && !job.stopRequested) {
      job = { ...job, seq: r.seq, stopRequested: true }
    } else if (e.type === 'settled' && terminal.has(e.status)) {
      job = { ...job, seq: r.seq, status: e.status, result: e.result, code: e.code }
    } else throw fail('JOB_HISTORY_INVALID', '背景工作事件無法核對。')
  }
  if (!includeReceipt) return job
  const record = records.at(-1)
  return { ...job, receipt: { sequence: record.seq, at: record.at, sha256: record.digest } }
}
// Transfer must apply the same dispatch and usage rules as the original reader.
export function verifyModelJobRecords(header, records) {
  if (!paid(header.origin)) throw fail('JOB_IDENTITY_MISMATCH', '不是模型工作。')
  return readJob({ header: () => header, records: () => records }, header.origin.sessionId, header.id)
}

export function publicJobReceipt(job, { includeUsage = false } = {}) {
  if (includeUsage && paid(job)) {
    const usageSteps = jobMeasurements(job).map(({ receipt }) => describeUsageReceipt(receipt))
    return { ...publicJobReceipt(job), usageSteps }
  }
  if (job?.purpose === 'coding') {
    const { childProposal, result, ...info } = job
    if (!result) return info
    const { codingRequest, ...visible } = result
    return { ...info, result: visible }
  }
  if (projectCommand(job) && job.result) {
    const { outputRefs, ...result } = job.result
    return { ...job, result }
  }
  if ((!reference(job) && !rename(job) && !related(job)) || !job.result) return job
  const { blocks, projectBlocks, scopeBlocks, gitDigest, ...result } = job.result
  return { ...job, result }
}
export function jobSummary(job) {
  const {
    result,
    usageReceipt,
    retryUsage,
    usagePoint,
    earlierSteps,
    attemptsBeforeStep,
    sources,
    brief,
    requestDigest,
    childProposal,
    ...row
  } = job
  if (sources) row.sourceCount = sources.length
  if (brief) row.title = brief.slice(0, 120)
  if (scopedReview(job)) {
    row.modelSteps = (earlierSteps?.length ?? 0) + Number(!!job.modelDispatch)
    row.modelAttempts = (attemptsBeforeStep ?? 0) + ((usageReceipt ?? retryUsage)?.attempts.length ?? 0)
  }
  if (usageReceipt) row.usageRecorded = true
  if (retryUsage) row.usagePending = true
  if (job.kind === 'summary' && result?.originalJob) row.originalJob = result.originalJob
  if (result && typeof result === 'object') {
    if (reference(job) && Number.isSafeInteger(result.total)) {
      row.referenceCount = result.total
      if (result.coverage) row.referenceConfig = result.coverage.config
    }
    if (related(job) && result.kind === 'related-code') row.relatedCount = result.total
    if (rename(job) && result.kind === 'rename-preview') {
      row.renameCount = result.total
      row.renameFiles = result.fileCount
      row.renameFrom = result.oldName
      row.renameTo = result.newName
    }
    row.exitCode = result.exitCode
    row.treeDrained = result.treeDrained
    row.counts = result.summary?.counts
    if (job.kind === 'verify_types') {
      row.checkedFiles = result.checkedFiles
      row.workerExitCode = result.worker?.exitCode
    }
  }
  return row
}

/** A host-lifetime owner of independent native work. A model turn borrows only start/read capabilities. */
export function createWorkspaceJobs({
  root,
  storage,
  onEvent,
  sessionBirth,
  navigationBirth,
  beforeDispatch,
  afterRetry,
  afterUsage,
}) {
  let publicationVersion = 0
  const live = new Map(),
    starts = new Map(),
    failures = new Map()
  let closing = false,
    shutdown
  const location = (sessionId, id, operator = false) => ({
    root: path.join(root, hash(sessionId), operator ? 'models' : ''),
    sessionId: id,
    lease: { deadlineMs: 0 },
  })
  const publish = (job) => {
    publicationVersion++
    try {
      onEvent?.(Object.freeze(jobSummary(job)))
    } catch {
      /* An observer cannot settle work. */
    }
  }
  async function saved(sessionId, id, includeReceipt = false, operator = false, observe) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))
      throw fail('INVALID_JOB_ID', '請選擇此會話的背景工作。')
    let reader
    try {
      reader = await storage.openCommitLog(location(sessionId, id, operator), 'read', observe)
    } catch (e) {
      if (e instanceof storage.CommitLogNotFoundError) return
      throw e
    }
    try {
      return readJob(reader, sessionId, id, includeReceipt)
    } finally {
      await reader.close()
    }
  }
  // A file navigator can start work before a conversation exists. Once the conversation
  // is created its birth takes precedence for listing, reading, and cancelling alike.
  const matchesBirth = (job, sessionId, birth) =>
    !bound(job) || job.birth === (birth ?? (navigationWork(job) && navigationBirth?.(sessionId)))
  async function get(sessionId, id, includeReceipt = false, birth) {
    const own = live.get(id)
    if (own?.job.sessionId === sessionId && (!includeReceipt || own.log.open)) {
      if (bound(own.job) && !matchesBirth(own.job, sessionId, birth ?? (await sessionBirth?.(sessionId))))
        return
      return {
        ...(includeReceipt ? readJob(own.log, sessionId, id, true) : own.job),
        owned: true,
        ...(own.liveOutput && !terminal.has(own.job.status) && { liveOutput: own.liveOutput }),
      }
    }
    const observed =
      (await saved(sessionId, id, includeReceipt)) ?? (await saved(sessionId, id, includeReceipt, true))
    if (bound(observed) && !matchesBirth(observed, sessionId, birth ?? (await sessionBirth?.(sessionId))))
      return
    return observed && passive(observed)
  }
  function passive(job) {
    return terminal.has(job.status)
      ? { ...job, owned: false }
      : {
          ...job,
          owned: false,
          lastObservedStatus: job.status,
          status: 'unconfirmed',
          code: 'JOB_OWNER_NOT_ATTACHED',
        }
  }
  async function visitIds(sessionId, operator, accept) {
    let files
    try {
      files = await readdir(location(sessionId, '', operator).root, { withFileTypes: true })
    } catch (e) {
      if (e.code === 'ENOENT') return
      throw e
    }
    const dirs = files.filter((d) => d.isDirectory() && /^[0-9a-f]{64}$/.test(d.name))[Symbol.iterator]()
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (const d of dirs) await accept(d.name)
      }),
    )
  }
  async function visitRows(sessionId, operator, visit) {
    await visitIds(sessionId, operator, async (id) => {
      const own = live.get(id)
      if (own?.job.sessionId === sessionId)
        visit({
          ...own.job,
          owned: true,
          ...(own.liveOutput && !terminal.has(own.job.status) && { liveOutput: own.liveOutput }),
        })
      else {
        const job = await saved(sessionId, id, false, operator)
        if (job) visit(passive(job))
      }
    })
  }
  async function list(sessionId, birth) {
    const rows = []
    await Promise.all(
      [false, true].map((paid) => visitRows(sessionId, paid, (j) => rows.push(jobSummary(j)))),
    )
    const current = birth ?? (rows.some(bound) ? await sessionBirth?.(sessionId) : undefined)
    return rows
      .filter((j) => matchesBirth(j, sessionId, current))
      .sort(
        (a, b) =>
          Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
          (b.request ?? 0) - (a.request ?? 0) ||
          a.id.localeCompare(b.id),
      )
  }
  async function observedReview(spec, sessionId, birth, signal) {
    const snap = await reviewSnapshot(storage, spec, sessionId, birth, signal)
    signal?.throwIfAborted()
    if (!snap) return
    const owner = live.get(spec.sessionId)
    let attached = false
    if (owner?.log.open && owner.job.sessionId === sessionId && owner.job.birth === birth) {
      // A full line can be visible before the local writer acknowledges its append. Use its
      // published state only when the native snapshot matches that owner's verified prefix.
      const seq = Math.min(owner.job.seq, snap.records.length)
      attached = owner.log.records()[seq - 1]?.digest === snap.records[seq - 1]?.digest
    }
    const job = attached ? owner.job : snap.job
    return {
      job,
      origin: snap.origin,
      row: reviewRow(job, attached, snap.origin),
      incomplete: snap.incomplete,
    }
  }
  /** List reviews for the exact native parent birth. Incomplete means a candidate could not be fully checked. */
  async function listReviews(sessionId, birth, signal) {
    checkReviewParent(sessionId, birth)
    signal?.throwIfAborted()
    const rows = []
    let entries
    try {
      entries = await readdir(location(sessionId, '', true).root, { withFileTypes: true })
    } catch (cause) {
      signal?.throwIfAborted()
      return { rows, incomplete: cause.code !== 'ENOENT' }
    }
    signal?.throwIfAborted()
    let incomplete = false
    const candidates = entries.filter((entry) => sha(entry.name))[Symbol.iterator]()
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (const entry of candidates) {
          signal?.throwIfAborted()
          if (!entry.isDirectory()) {
            incomplete = true
            continue
          }
          try {
            const observed = await observedReview(
              location(sessionId, entry.name, true),
              sessionId,
              birth,
              signal,
            )
            if (!observed) continue
            incomplete ||= observed.incomplete
            rows.push(observed.row)
          } catch {
            signal?.throwIfAborted()
            incomplete = true
          }
        }
      }),
    )
    signal?.throwIfAborted()
    rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.jobId.localeCompare(b.jobId))
    return { rows, incomplete }
  }
  /** Read only the selected conversation review. An absent or unrelated ID returns undefined. */
  async function getReview(sessionId, birth, id, signal) {
    checkReviewParent(sessionId, birth)
    if (!sha(id)) throw fail('INVALID_JOB_ID', '請選擇此會話的審閱工作。')
    signal?.throwIfAborted()
    const spec = location(sessionId, id, true)
    let dir
    try {
      dir = await lstat(path.join(spec.root, id))
    } catch (cause) {
      signal?.throwIfAborted()
      if (cause.code === 'ENOENT') return
      throw fail('RELATION_UNAVAILABLE', '無法核對這項審閱。')
    }
    try {
      if (!dir.isDirectory()) throw fail('RELATION_UNAVAILABLE', '無法核對這項審閱。')
      const observed = await observedReview(spec, sessionId, birth, signal)
      if (!observed) return
      const { job, origin, row, incomplete } = observed
      const result = row.status === 'completed' ? job.result?.text : undefined
      const code = row.lastObservedStatus ? 'JOB_OWNER_NOT_ATTACHED' : job.code
      return {
        ...row,
        sources: reviewSources(origin, row.revision),
        ...(typeof result === 'string' && { result }),
        ...((code === 'JOB_OWNER_NOT_ATTACHED' || publicReviewCodes.has(code)) && { code }),
        ...(incomplete && { incomplete }),
      }
    } catch {
      signal?.throwIfAborted()
      throw fail('RELATION_UNAVAILABLE', '無法核對這項審閱。')
    }
  }
  async function usage(sessionId, birth, accept) {
    let unconfirmed = 0,
      count = 0
    await visitRows(sessionId, true, (job) => {
      if (job.birth !== birth) return
      for (const { receipt, point } of jobMeasurements(job)) {
        accept(receipt, point)
        if (receipt.outcome !== 'retry-pending') count++
      }
      if (job.modelDispatch && !job.usageReceipt) unconfirmed++
    })
    return { receipts: count, unconfirmed }
  }
  // One projection per executing conversation. A different process can append
  // to any paid job without publishing an event to this host. Check the file
  // identity on an actual foreground receipt, never on a timer.
  function observeUsage(sessionId, birth) {
    const root = location(sessionId, '', true).root
    const file = 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl'
    let previous = new Map()
    return async () => {
      const entries = new Map(),
        receipts = new Map()
      await visitIds(sessionId, true, async (id) => {
        let entry = previous.get(id)
        if (entry?.revision && storage.sameCommitGenerationVersion) {
          const actual = await lstat(path.join(root, id, file), { bigint: true }).catch((e) => {
            if (e.code !== 'ENOENT') throw e
          })
          if (!actual || !storage.sameCommitGenerationVersion(entry.revision, actual)) entry = undefined
        } else entry = undefined
        if (!entry) {
          let revision
          const job = await saved(sessionId, id, false, true, (v) => {
            revision = v
          })
          if (!job) return
          entry = { revision, measures: job.birth === birth ? jobMeasurements(job) : [] }
        }
        entries.set(id, entry)
        for (const { receipt, point } of entry.measures)
          receipts.set(receipt.step === 1 ? id : id + '/' + receipt.step, { digest: point.digest, receipt })
      })
      previous = entries
      return receipts
    }
  }
  async function forGoal(sessionId, birth, inputs) {
    const result = []
    if (!inputs?.size) return result
    await Promise.all(
      [false, true].map((isPaid) =>
        visitRows(sessionId, isPaid, (j) => {
          const linked = jobParentInput(j) ?? j.inputId
          if (inputs.has(linked) && (!bound(j) || j.birth === birth)) result.push(j)
        }),
      ),
    )
    return result
  }
  async function prior(sessionId, birth, operationId, requestDigest, kind, trigger = 'operator') {
    const id = operatorJobId(sessionId, birth, operationId)
    const job = await get(sessionId, id, false, birth)
    if (job) matchOrigin(job, { trigger, sessionId, birth, operationId, requestDigest, kind })
    return job && jobSummary(job)
  }
  async function join(sessionId, id) {
    const own = live.get(id)
    if (own?.job.sessionId === sessionId) await own.done
    return get(sessionId, id, true)
  }
  const missingRetry = Symbol('retry-not-committed')
  function write(run, event) {
    const pending = run.writes.then(async () => {
      if (terminal.has(run.job.status)) {
        if (event.type === 'cancel-requested') return
        throw fail('JOB_ALREADY_SETTLED', '背景工作已有終止收據。')
      }
      if (event.type === 'cancel-requested' && run.job.stopRequested) return
      if (event.type === 'model-retry' || event.type === 'model-usage') {
        const receipt = jobMeasurement(run.job, event)
        if (event.type === 'model-retry' && run.job.retryUsage?.attempts.length === receipt.attempts.length)
          return false
      }
      if (event.type === 'model-dispatch') {
        if (run.controller.signal.aborted || run.job.stopRequested) return false
        if (!paid(run.job) || run.job.status !== 'running')
          throw fail('JOB_DISPATCH_REFUSED', '這筆工作無法取得新的模型呼叫收據。')
        startModelStep(run.job, event)
      }
      if (event.type === 'stage') {
        const phases = ['accepted', 'preparing', 'running', 'output', 'draining']
        if (phases.indexOf(event.stage) <= phases.indexOf(run.job.status))
          throw fail('JOB_STAGE_INVALID', '背景程序階段無法核對。')
      }
      const seq = run.job.seq
      const data = JSON.parse(JSON.stringify(event))
      if (
        data.type === 'settled' &&
        run.job.purpose === 'coding' &&
        run.job.stopRequested &&
        data.status === 'completed'
      ) {
        data.status = 'stopped'
        data.code = 'CODING_STOPPED'
        data.result = {
          status: 'cancelled',
          ...(data.result?.suggestion?.revision && { producedRevision: data.result.suggestion.revision }),
        }
      }
      // The queue orders stop and settlement, including the gap between guest exit and local cleanup.
      // Keep the native observation, but do not advertise a pass after accepting a stop.
      const stopCode = stopCodeByKind.get(run.job.kind)
      if (
        data.type === 'settled' &&
        stopCode &&
        run.job.stopRequested &&
        ['completed', 'passed', 'failed', 'incomplete'].includes(data.status)
      ) {
        data.result = {
          ...(typeof data.result === 'string' ? { message: data.result } : data.result),
          observedVerdict: data.result?.verdict ?? data.status,
          stopRequested: true,
          verdict: 'stopped',
        }
        data.status = 'stopped'
        data.code = stopCode
      }
      const before =
        data.type === 'model-retry' || data.type === 'model-usage' ? run.log.records().at(-1) : undefined
      let receipt
      try {
        receipt = await run.log.append(({ lastRecord }) => {
          if (lastRecord.seq !== seq) throw fail('JOB_REVISION_CHANGED', '背景工作的寫入位置已變更。')
          return { ops: [{ kind: 'meta', patch: { neoJob: data } }] }
        })
      } catch (cause) {
        if (!before || before.seq !== seq || !run.log.open) throw cause
        // Use only the original writer's acknowledged prefix. A failed sync
        // leaves the old head. Fail this confirmation without poisoning the
        // final usage write or permitting the provider to advance.
        const last = run.log.records().at(-1)
        if (data.type === 'model-retry' && last?.seq === seq && last.digest === before.digest)
          return missingRetry
        // The caller may have lost the acknowledgement after a durable append.
        // Accept only the exact expected successor and validate the full event below.
        if (last?.seq !== seq + 1 || last.prev !== before.digest || last.entries.length !== 0)
          throw fail('JOB_RECEIPT_UNCONFIRMED', '無法確認模型用量的原始寫入位置。')
        receipt = last
      }
      if (
        receipt.seq !== seq + 1 ||
        !isDeepStrictEqual(receipt.ops, [{ kind: 'meta', patch: { neoJob: data } }])
      )
        throw fail('JOB_RECEIPT_UNCONFIRMED', '背景工作的提交與收據不符。')
      run.job = readJob(run.log, run.job.sessionId, run.job.id)
      if (terminal.has(run.job.status)) run.liveOutput = undefined
      publish({ ...run.job, owned: true, ...(run.liveOutput && { liveOutput: run.liveOutput }) })
      return true
    })
    run.writes = pending
    // A lost write receipt fences this owner; its task is never dispatched again.
    void pending.catch(() => run.controller.abort())
    return pending
  }
  async function execute(run, runner) {
    let completion
    try {
      const report = await runner(
        run.controller.signal,
        (stage, runId) => {
          if (
            !['running', 'output', 'draining'].includes(stage) &&
            !((projectTest(run.job) || projectCommand(run.job)) && stage === 'preparing')
          )
            throw fail('JOB_STAGE_INVALID', '未知的背景工作階段。')
          return write(run, { type: 'stage', stage, ...(runId && { runId }) })
        },
        {
          id: run.job.id,
          recordInput: ({ requestId, bytes, eof, confirmed }) =>
            write(run, {
              type: 'process-input',
              inputId: hash(requestId),
              runId: run.job.runId,
              bytes,
              eof,
              confirmed,
            }),
          output: (preview) => {
            if (!projectCommand(run.job) || terminal.has(run.job.status) || run.controller.signal.aborted)
              return
            run.liveOutput = preview
            publish({ ...run.job, owned: true, liveOutput: preview })
          },
          dispatch: async (step) => {
            await beforeDispatch?.(run.job, run.controller.signal)
            if (
              !(await write(run, {
                type: 'model-dispatch',
                ...(step !== undefined && step !== 1 && { step }),
              }))
            )
              throw fail('JOB_STOPPED_BEFORE_LAUNCH', '模型請求送出前已取消。')
          },
          recordRetry: async (observation) => {
            const result = await write(run, { type: 'model-retry', observation: readRetryUsage(observation) })
            if (result === missingRetry)
              throw fail('MODEL_RETRY_UNCONFIRMED', '重試用量沒有寫入，已停止重試。')
            if (
              scopedReview(run.job) &&
              (run.job.attemptsBeforeStep ?? 0) + run.job.retryUsage.attempts.length >=
                run.job.maxModelAttempts
            )
              return false
            return afterRetry?.(run.job, run.job.retryUsage)
          },
          beforeRetry: async (pending) => {
            const job = run.job
            if (
              run.controller.signal.aborted ||
              job.stopRequested ||
              !job.retryUsage ||
              !isDeepStrictEqual(job.retryUsage, pending) ||
              (scopedReview(job) &&
                (job.attemptsBeforeStep ?? 0) + pending.attempts.length >= job.maxModelAttempts)
            )
              return false
            const allowed = await afterRetry?.(job, job.retryUsage)
            if (run.controller.signal.aborted || run.job !== job || allowed === false) return false
          },
          recordUsage: async (receipt) => {
            await write(run, { type: 'model-usage', receipt })
            await afterUsage?.(run.job, receipt)
          },
        },
      )
      if (!terminal.has(report.status)) throw fail('JOB_OUTCOME_INVALID', '缺少背景工作的終止收據。')
      completion = {
        type: 'settled',
        status: report.status,
        result: report.result,
        ...(report.code && { code: report.code }),
      }
    } catch (e) {
      completion = {
        type: 'settled',
        status: 'unconfirmed',
        code: typeof e.code === 'string' ? e.code : 'JOB_OUTCOME_UNKNOWN',
      }
    }
    try {
      await write(run, completion)
    } catch (cause) {
      throw Object.assign(new Error('Background job receipt could not be verified', { cause }), {
        code: 'JOB_RECEIPT_UNCONFIRMED',
      })
    } finally {
      try {
        await run.log.close()
      } finally {
        live.delete(run.job.id)
      }
    }
  }
  async function birth(origin, id, runner, signal) {
    const operator = paid(origin)
    const prev = await saved(origin.sessionId, id, false, operator)
    if (prev) {
      matchOrigin(prev, origin)
      return jobSummary(passive(prev))
    }
    const spec = location(origin.sessionId, id, operator)
    signal?.throwIfAborted()
    await mkdir(spec.root, { recursive: true })
    signal?.throwIfAborted()
    let log
    try {
      log = await storage.createCommitLog(spec, {
        header: {
          kind: 'ih-neo/background-job',
          version: versionFor(origin),
          id,
          origin,
        },
      })
    } catch (e) {
      const raced = await saved(origin.sessionId, id, false, operator)
      if (raced) {
        matchOrigin(raced, origin)
        return jobSummary(passive(raced))
      }
      throw e
    }
    const job = readJob(log, origin.sessionId, id)
    const run = {
      log,
      job,
      controller: new AbortController(),
      writes: Promise.resolve(),
      done: undefined,
      stopping: undefined,
    }
    live.set(id, run)
    publish({ ...job, owned: true })
    const task = signal?.aborted
      ? async () => ({ status: 'stopped', code: 'JOB_STOPPED_BEFORE_LAUNCH', result: { launched: false } })
      : runner
    run.done = Promise.resolve().then(() => execute(run, task))
    void run.done.catch((cause) => {
      failures.set(id, cause)
      if (terminal.has(run.job.status))
        publish({ ...run.job, cleanupCode: 'JOB_CLEANUP_UNCONFIRMED', owned: false })
      else publish({ ...run.job, status: 'unconfirmed', code: 'JOB_RECEIPT_UNCONFIRMED', owned: false })
    })
    return jobSummary({ ...job, owned: true })
  }
  function start(origin, runner, signal) {
    if (closing) throw fail('JOB_HOST_CLOSED', '背景工作主機正在關閉。')
    if (related(origin)) {
      if (!validRelated(origin)) throw fail('INVALID_JOB_ORIGIN', '程式碼檢索缺少有效的來源或工作身分。')
    } else if (rename(origin)) {
      if (!validRename(origin)) throw fail('INVALID_JOB_ORIGIN', '重新命名工作缺少原會話或提案版本。')
    } else if (projectCommand(origin)) {
      if (!validCommand(origin)) throw fail('INVALID_JOB_ORIGIN', '專案指令缺少原會話、提交或執行環境。')
    } else if (projectTest(origin)) {
      if (!validTest(origin)) throw fail('INVALID_JOB_ORIGIN', '專案測試需要原會話與已選的提交。')
    } else if (reference(origin)) {
      if (!validReference(origin)) throw fail('INVALID_JOB_ORIGIN', '符號引用缺少原始查詢身分。')
    } else if (paid(origin)) {
      if (!validModelOrigin(origin)) throw fail('INVALID_JOB_ORIGIN', '模型工作缺少原會話、操作或選定路由。')
    } else if (
      !origin ||
      !['sessionId', 'inputId', 'callId', 'kind', 'revision'].every(
        (k) => typeof origin[k] === 'string' && origin[k].length,
      ) ||
      !Number.isSafeInteger(origin.start) ||
      origin.start < 1 ||
      !Number.isSafeInteger(origin.request) ||
      origin.request < 1
    )
      throw fail('INVALID_JOB_ORIGIN', '背景工作需要已提交的來源。')
    const descriptor = bound(origin)
      ? Object.freeze(structuredClone(origin))
      : Object.freeze(
          Object.fromEntries(
            [
              'sessionId',
              'inputId',
              'start',
              'request',
              'callId',
              'kind',
              'revision',
              ...(origin.project === undefined ? [] : ['project']),
            ].map((k) => [k, origin[k]]),
          ),
        )
    const id = jobId(descriptor)
    const own = live.get(id)
    if (own) {
      if (!same(own.log.header().origin, descriptor))
        throw fail('JOB_IDENTITY_MISMATCH', '背景工作身分衝突。')
      return Promise.resolve(jobSummary({ ...own.job, owned: true }))
    }
    const pending = starts.get(id)
    if (pending) {
      matchOrigin(pending.origin, descriptor)
      return pending.promise
    }
    const opening = birth(descriptor, id, runner, signal)
    starts.set(id, { origin: descriptor, promise: opening })
    void opening.then(
      () => starts.delete(id),
      () => starts.delete(id),
    )
    return opening
  }
  async function cancel(sessionId, id) {
    const run = live.get(id)
    if (run && bound(run.job) && !matchesBirth(run.job, sessionId, await sessionBirth?.(sessionId)))
      throw fail('JOB_NO_LIVE_OWNER', '這個視窗沒有該背景工作的原始控制權。')
    if (!run || run.job.sessionId !== sessionId) {
      const record = await get(sessionId, id)
      if (record && !record.lastObservedStatus && terminal.has(record.status))
        return jobSummary({ ...record, owned: false })
      throw fail('JOB_NO_LIVE_OWNER', '這個視窗沒有該背景工作的原始控制權。')
    }
    if (!run.stopping)
      run.stopping = (async () => {
        if (!terminal.has(run.job.status)) {
          await write(run, { type: 'cancel-requested' })
          run.controller.abort()
        }
      })()
    await run.stopping
    return jobSummary({ ...run.job, owned: true })
  }
  function close() {
    if (!shutdown) {
      closing = true
      shutdown = (async () => {
        await Promise.allSettled([...starts.values()].map((s) => s.promise))
        const workers = [...live.values()]
        // Shutdown owns these exact handles, including work whose original on-disk session was replaced.
        const stops = await Promise.allSettled(
          workers.map(async (r) => {
            if (!terminal.has(r.job.status) && !r.job.stopRequested)
              await write(r, { type: 'cancel-requested' })
            r.controller.abort()
          }),
        )
        const results = await Promise.allSettled(workers.map((r) => r.done))
        const errors = [
          ...new Set([
            ...failures.values(),
            ...[...stops, ...results].filter((r) => r.status === 'rejected').map((r) => r.reason),
          ]),
        ]
        if (errors.length) throw new AggregateError(errors, 'Background job shutdown incomplete')
      })()
    }
    return shutdown
  }
  return {
    start,
    get,
    list,
    listReviews,
    getReview,
    usage,
    observeUsage,
    forGoal,
    revision: () => publicationVersion,
    prior,
    join,
    cancel,
    close,
    lookup: (sessionId, birth, operationId) =>
      get(sessionId, operatorJobId(sessionId, birth, operationId), true, birth),
  }
}

export function startVerification(jobs, makeVerifier, name, description) {
  const preview = makeVerifier()
  const start = {
    deferred: preview.deferred,
    requiresLiveAdmission: true,
    effect: 'execute',
    definition: {
      ...preview.definition,
      name,
      description,
    },
    async execute(args, ctx) {
      if (preview.validate) {
        const invalid = preview.validate(args)
        if (invalid) return invalid
      } else if (
        Object.keys(args).length !== 1 ||
        typeof args.revision !== 'string' ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(args.revision)
      )
        return {
          errorCode: 'VERIFY_REVISION_REQUIRED',
          content: 'Supply the full observed Git proposal revision.',
        }
      ctx.signal.throwIfAborted()
      const origin = {
        sessionId: ctx.sessionId,
        inputId: ctx.inputId,
        start: ctx.start,
        request: ctx.request,
        callId: ctx.callId,
        kind: preview.definition.name,
        revision: args.revision,
        ...(preview.definition.name === 'verify_types' && { project: args.project ?? 'tsconfig.json' }),
      }
      const accepted = await jobs.start(
        origin,
        async (signal, stage) => {
          const verifier = makeVerifier((event) =>
            stage(event.stage === 'launched' ? 'running' : event.stage, event.runId),
          )
          const out = await verifier.execute(args, { ...ctx, signal })
          let result
          try {
            result = JSON.parse(out.content)
          } catch {
            result = out.content
          }
          const verdict = result?.verdict
          const status =
            verdict === 'passed'
              ? 'passed'
              : verdict === 'stopped'
                ? 'stopped'
                : verdict === 'unconfirmed'
                  ? 'unconfirmed'
                  : verdict === 'incomplete'
                    ? 'incomplete'
                    : 'failed'
          return { status, result, code: out.errorCode }
        },
        ctx.signal,
      )
      return { content: JSON.stringify(accepted) }
    },
  }
  return start
}
export function jobStatusTool(jobs, present = (_id, value) => value) {
  return {
    requiresLiveAdmission: false,
    effect: 'read',
    definition: {
      name: 'read_job',
      description:
        'Read the last durable status or terminal receipt of a background job in this conversation. Omit id to list. The host publishes completion events; repeated checks are unnecessary.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
    },
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      if (
        Object.keys(args).some((k) => k !== 'id') ||
        (args.id !== undefined && (typeof args.id !== 'string' || !/^[0-9a-f]{64}$/.test(args.id)))
      )
        return { errorCode: 'INVALID_JOB_ID', content: 'Provide an original job id or omit id to list.' }
      const rows = args.id
        ? await jobs.get(ctx.sessionId, args.id)
        : (await jobs.list(ctx.sessionId)).map(({ liveOutput, ...summary }) => summary)
      const value = await present(ctx.sessionId, rows)
      return value
        ? {
            content: JSON.stringify(
              navigationWork(value) || rename(value) ? jobSummary(value) : publicJobReceipt(value),
            ),
          }
        : { errorCode: 'JOB_NOT_FOUND', content: 'No such background job in this conversation.' }
    },
  }
}

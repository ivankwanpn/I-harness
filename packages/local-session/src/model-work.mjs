import path from 'node:path'
import { createHash } from 'node:crypto'
import { modelFormat } from '@ih-neo/contracts'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { createDelegatedSessions, delegationLimits } from '@ih-neo/delegated-sessions'
import { openGitProposal } from '@ih-neo/git-workspace'
import { completedInputs } from './completed-inputs.mjs'
import { automaticSummaries } from './auto-summary.mjs'
import { reviewPrompt, goalReviewPrompt, permissionPrompt } from './prompts.mjs'
import { routeProof, sameRoute, summaryOutputLimit, worthwhileSummary } from './auto-summary-plan.mjs'
import {
  prepareCompaction,
  prepareHistorySummary,
  prepareIncrementalHistorySummary,
  summaryInstructions,
  summaryPrompt,
  summaryTranscriptPrompt,
} from '@ih-neo/compaction'
import { DEFAULT_HISTORY_BYTES, historyByteBudget } from '@ih-neo/history-context'
import { readGoalRoundReport } from '@ih-neo/session-goal'
import { effectiveInstructions, ihTextModel } from '@ih-neo/ih-text-model'
import { meteredModel } from '@ih-neo/model-usage'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { readForkHistory } from './fork-history.mjs'
import { localFailure, withResource } from './resource.mjs'
import { sessionSummaries } from './summary-cache.mjs'
import { codingTask, codingBinding, stageCodingSuggestion } from './coding-suggestions.mjs'
import { publicJobReceipt } from './jobs.mjs'
import { teamWork } from './team-work.mjs'
import { checkedRoleModel, teamModelSettings } from './team-model-settings.mjs'
import { teamChanged, teamDigest, reservedTeamOperation } from './team-ledger.mjs'
import { reviewSnapshotBytes, runScopedReview, scopedReviewPrompt } from './scoped-review.mjs'

const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const fail = (code, message) => {
  throw localFailure(code, message)
}
async function disposeQuietly(client) {
  try {
    await client?.dispose?.()
  } catch {
    /* Preserve the primary error when cleanup also fails. */
  }
}
// Only an invoked runner takes ownership. The caller's catch handles throws
// before transfer; a successful duplicate/early stop can return without a runner.
async function startOwnedJob(client, ownership, start, runner) {
  const job = await start(async (...args) => {
    ownership.transferred = true
    try {
      return await runner(...args)
    } finally {
      await client?.dispose?.()
    }
  })
  if (!ownership.transferred) await disposeQuietly(client)
  return job
}
const cutOf = (t, id) => ({ sourceSessionId: t.sourceSessionId ?? id, inputId: t.inputId, end: t.end })
const nonblank = (v) => typeof v === 'string' && v.trim().length > 0
const only = (v, names) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => names.includes(k))
function intent(request) {
  if (
    !request ||
    !['review', 'summary'].includes(request.kind) ||
    !only(request, [
      'kind',
      'operationId',
      'selection',
      'maxRequestBytes',
      'maxOutputTokens',
      ...(request.kind === 'review'
        ? ['brief', 'files', 'revision', 'purpose', 'maxModelAttempts']
        : ['through', 'maxSummaryBytes', 'retryOf', 'instructions']),
    ]) ||
    !only(request.selection, ['model', 'profile', 'reasoningEffort']) ||
    typeof request.operationId !== 'string' ||
    !/^[\w-]{1,128}$/.test(request.operationId) ||
    !nonblank(request.selection?.model) ||
    !(request.selection.profile === null || nonblank(request.selection.profile)) ||
    (request.selection.reasoningEffort !== undefined && !nonblank(request.selection.reasoningEffort))
  )
    fail('INVALID_MODEL_WORK', '請選擇此次工作的模型並保留操作身分。')
  const selection = {
    profile: request.selection.profile,
    model: request.selection.model,
    ...(request.selection.reasoningEffort !== undefined && {
      reasoningEffort: request.selection.reasoningEffort,
    }),
  }
  const common = { kind: request.kind, selection }
  for (const k of ['maxRequestBytes', 'maxOutputTokens'])
    if (request[k] !== undefined) {
      if (!Number.isSafeInteger(request[k]) || request[k] < 1)
        fail('INVALID_MODEL_WORK', '模型請求預算須為正整數。')
      common[k] = request[k]
    }
  if (request.kind === 'summary') {
    const { through, retryOf, maxSummaryBytes, instructions } = request
    const focus = instructions === undefined ? undefined : (nonblank(instructions) ? instructions.trim() : undefined)
    if (
      !only(through, ['inputId', 'sourceSessionId', 'end', 'messageIndex']) ||
      !nonblank(through.inputId) ||
      !nonblank(through.sourceSessionId) ||
      !Number.isSafeInteger(through.end) ||
      through.end < 1 ||
      (through.messageIndex !== undefined &&
        (!Number.isSafeInteger(through.messageIndex) || through.messageIndex < 0)) ||
      (retryOf !== undefined && !/^[0-9a-f]{64}$/.test(retryOf)) ||
      (maxSummaryBytes !== undefined && (!Number.isSafeInteger(maxSummaryBytes) || maxSummaryBytes < 1)) ||
      (instructions !== undefined && (typeof instructions !== 'string' || focus === undefined || focus.length > 2000))
    )
      fail('INVALID_SUMMARY_CUT', '請選擇已完成的來源回合。')
    return {
      ...common,
      through: {
        sourceSessionId: through.sourceSessionId,
        inputId: through.inputId,
        end: through.end,
        ...(through.messageIndex !== undefined && { messageIndex: through.messageIndex }),
      },
      ...(retryOf !== undefined && { retryOf }),
      ...(maxSummaryBytes !== undefined && { maxSummaryBytes }),
      ...(focus !== undefined && { instructions: focus }),
    }
  }
  const files = request.files ?? []
  if (request.purpose !== undefined && (request.purpose !== 'coding' || !request.revision || !files.length))
    fail('INVALID_REVIEW_SOURCE', '編輯建議需要完整的提案提交與選取的檔案。')
  if (
    !nonblank(request.brief) ||
    Buffer.byteLength(request.brief) > delegationLimits.briefBytes ||
    !Array.isArray(files) ||
    files.length > delegationLimits.readRefs ||
    (request.revision !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(request.revision))
  )
    fail('INVALID_REVIEW', '請提供審閱說明與所選檔案。')
  if (request.maxModelAttempts !== undefined) {
    if (
      request.purpose ||
      !files.length ||
      !Number.isSafeInteger(request.maxModelAttempts) ||
      request.maxModelAttempts < 2
    )
      fail('INVALID_REVIEW_LIMIT', '多步審閱需要選取檔案，且請求次數至少為 2。')
    common.maxModelAttempts = request.maxModelAttempts
  }
  const grants = files.map((f) => {
    if (typeof f === 'string') f = { path: f }
    if (
      !only(f, ['path', 'offset', 'maxBytes', 'version']) ||
      !nonblank(f.path) ||
      f.path
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            part.toLowerCase() === '.git' ||
            /[\\:\x00-\x1f]/.test(part),
        ) ||
      (f.offset !== undefined && (!Number.isSafeInteger(f.offset) || f.offset < 0)) ||
      (f.maxBytes !== undefined && (!Number.isSafeInteger(f.maxBytes) || f.maxBytes < 4)) ||
      (f.version !== undefined && !nonblank(f.version))
    )
      fail('INVALID_REVIEW_SOURCE', '請指定工作區內的檔案或有效的位元組範圍。')
    return {
      path: f.path,
      offset: f.offset ?? 0,
      ...(f.maxBytes !== undefined && { maxBytes: f.maxBytes }),
      ...(f.version !== undefined && { version: f.version }),
    }
  })
  return {
    ...common,
    brief: request.brief,
    ...(request.purpose === 'coding' && { purpose: 'coding' }),
    files: grants,
    ...(request.revision && { revision: request.revision }),
  }
}
async function turnsOf(log) {
  const local = completedInputs(readTextJournal(log))
  return [...(readForkHistory(log.header())?.turns ?? []), ...local]
}
async function excerpt(read, grant, signal, budget = Infinity) {
  const chunks = []
  let offset = grant.offset,
    version = grant.version,
    remaining = grant.maxBytes ?? Infinity,
    page
  do {
    signal.throwIfAborted()
    if (remaining < 4) break
    page = await read(
      { path: grant.path, offset, maxBytes: Math.min(65536, remaining), ...(version && { version }) },
      signal,
    )
    version = page.version
    if (Math.min(page.totalBytes - grant.offset, grant.maxBytes ?? Infinity) > budget)
      fail('MODEL_WORK_REQUEST_BUDGET', '所選檔案超出此次請求預算。')
    chunks.push(page.content)
    remaining -= Buffer.byteLength(page.content)
    if (page.nextOffset === undefined) break
    if (page.nextOffset <= offset) fail('INVALID_REVIEW_SOURCE', '來源檔案沒有可核對的下一頁。')
    offset = page.nextOffset
  } while (remaining > 0)
  const content = chunks.join(''),
    bytes = Buffer.byteLength(content)
  const source = { path: grant.path, version, offset: grant.offset, bytes, totalBytes: page.totalBytes }
  return { id: hash(source), source, content }
}
function checkRequest(size, maxRequestBytes) {
  if (maxRequestBytes !== undefined && (size?.bodyBytes === undefined || size.bodyBytes > maxRequestBytes))
    fail('MODEL_WORK_REQUEST_BUDGET', '所選來源超出此次可核對的請求預算。')
  if (size?.inputCeilingTokens !== undefined && size.estimatedInputTokens > size.inputCeilingTokens)
    fail('MODEL_WORK_CONTEXT_LIMIT', '所選來源超出這個模型的輸入容量，請縮小來源範圍。')
}
function createJobMeter(
  client,
  { kind, binding, protocol, scope, birth, systemText, maxModelAttempts },
  compareInput,
) {
  const compiled =
    typeof client.generate === 'function'
      ? client
      : ihTextModel(client, systemText ?? (kind === 'review' ? reviewPrompt : summaryPrompt), undefined, {
          namespace: scope,
          ...(maxModelAttempts && { isSubagent: true }),
          disabled: process.env.IH_NEO_PROMPT_CACHE === 'off',
        })
  return (events) => {
    let meteringError
    const model = meteredModel(compiled, {
      model: binding.model,
      profile: binding.profile,
      protocol,
      ...(client.billingKind === 'subscription' && { billingKind: 'subscription' }),
      beginPreparedInput: (r, measurement) =>
        birth &&
        compareInput?.(
          birth,
          { ...binding, protocol },
          {
            ...r,
            instructions: effectiveInstructions(
              systemText ?? (kind === 'review' ? reviewPrompt : summaryPrompt),
              r,
            ),
          },
          measurement,
        ),
      recordRetry: events.recordRetry,
      beforeRetry: events.beforeRetry,
      record: events.recordUsage,
      recordError: (cause) => {
        meteringError = cause
      },
    })

    return {
      model,
      checkUsage() {
        if (meteringError) throw localFailure('JOB_USAGE_UNCONFIRMED', '模型已執行，用量收據待確認。')
      },
    }
  }
}
function createModelCaller(client, spec, compareInput) {
  const { sessionId, kind, maxRequestBytes, beforeDispatch, beforeRetry } = spec
  const meter = createJobMeter(client, spec, compareInput)
  return async (events, signal, text, inspectOnly = false, requireKnownCapacity = false) => {
    const { model, checkUsage } = meter(events)
    const request = {
      ...modelFormat,
      sessionId,
      inputId: events.id,
      start: 1,
      step: 1,
      purpose: kind,
      // Native TextModel clients bypass the adapter that installs the system prompt.
      ...(spec.trigger === 'approval-review' && typeof client.generate === 'function' && {
        instructions: permissionPrompt,
      }),
      ...(beforeRetry && { beforeRetry }),
      tools: [],
      signal,
      messages: [{ role: 'user', content: text }],
    }
    const prepared = model.prepare && (await model.prepare(request))
    signal.throwIfAborted()
    const size = prepared?.measurement
    if (inspectOnly) {
      if (
        requireKnownCapacity &&
        (size?.coverage !== 'complete' ||
          size?.estimatedInputTokens === undefined ||
          size.inputCeilingTokens === undefined)
      )
        return 'unknown'
      if (maxRequestBytes !== undefined && size?.bodyBytes === undefined) return 'unknown'
      return (maxRequestBytes !== undefined && size.bodyBytes > maxRequestBytes) ||
        (size?.inputCeilingTokens !== undefined && size?.estimatedInputTokens > size.inputCeilingTokens)
        ? 'oversized'
        : 'fits'
    }
    checkRequest(size, maxRequestBytes)
    if (beforeDispatch) await beforeDispatch(() => events.dispatch())
    else await events.dispatch()
    signal.throwIfAborted()
    const chunks = [],
      emit = (part) => {
        if (typeof part !== 'string') fail('MODEL_WORK_REPLY_INVALID', '模型輸出格式無效。')
        chunks.push(part)
      }
    const reply = prepared ? await prepared.generate(emit) : await model.generate(request, emit)
    checkUsage()
    signal.throwIfAborted()
    if (reply?.type !== 'end' || !chunks.join('').trim())
      fail('MODEL_WORK_REPLY_INCOMPLETE', '未取得完整的文字結果。')
    return chunks.join('')
  }
}
export function createModelWork({
  workspace,
  identity,
  scope,
  root,
  storage,
  location,
  authorize,
  resolveModel,
  teamChoices,
  teamRoot,
  teamLocks,
  compareInput,
  inspectJob,
  ownsJobs,
}) {
  function checkHost(jobs) {
    if (!ownsJobs(jobs)) fail('MODEL_WORK_OWNER_MISMATCH', '請使用原工作區主機的背景工作管理器。')
  }
  const modelCaller = (client, spec) => createModelCaller(client, spec, compareInput)
  const approvals = new WeakMap()
  const vault = (id, birth) => sessionSummaries(storage, root, id, birth, authorize)
  async function reviewSource(header, input, signal, limit) {
    let read, revision
    if (header.proposal) {
      const tree = await (
        await openGitProposal(workspace, header.proposal)
      ).fileSnapshot(signal, input.revision)
      revision = tree.revision
      read = tree.read
    } else {
      if (input.revision) fail('REVIEW_SOURCE_CHANGED', '此會話使用實體工作區。')
      read = await workspaceFileReader(workspace, identity, { physical: true })
    }
    const files = []
    let remaining = limit ?? Infinity
    for (const grant of input.files) {
      const f = await excerpt(read, grant, signal, remaining)
      remaining -= f.source.bytes
      files.push(f)
    }
    return { revision, files }
  }
  function summaryFor(id, birth, turns, input, client, operationId, prior) {
    const recipeId =
      'neo-summary-v3-' +
      hash([
        client.binding,
        client.protocol,
        summaryInstructions(input.maxSummaryBytes, false, input.instructions),
        client.binding.fingerprint ? null : operationId,
      ])
    const options = {
      sessionId: id,
      sessionBirth: birth,
      completed: turns,
      through: input.through,
      recipeId,
      maxSummaryBytes: input.maxSummaryBytes,
    }
    if (!prior) return prepareHistorySummary(options)
    // A repeated manual compaction extends the verified previous checkpoint
    // instead of replaying the already summarized prefix.
    return prepareIncrementalHistorySummary({
      ...options,
      previous: {
        sessionId: id,
        sessionBirth: birth,
        completed: turns,
        through: prior.source.through,
        record: prior,
      },
    })
  }
  const toolKind = (name) =>
    name === 'start_readonly_review' ? 'review' : name === 'start_history_summary' ? 'summary' : undefined
  const parentOf = (ctx) => ({
    inputId: ctx.inputId,
    start: ctx.start,
    request: ctx.request,
    callId: ctx.callId,
  })
  const operationOf = (ctx) => 'tool-' + hash([scope, ctx.sessionId, parentOf(ctx)])
  async function approval(call, ctx, defaults) {
    const kind = toolKind(call.name)
    if (!kind) return
    approvals.delete(ctx)
    const args = JSON.parse(call.argumentsJson)
    if (
      !only(
        args,
        kind === 'review'
          ? ['selection', 'brief', 'files', 'revision']
          : ['selection', 'through', 'maxSummaryBytes'],
      )
    )
      fail('INVALID_MODEL_WORK', '模型工作參數不符。')
    const operationId = operationOf(ctx),
      input = intent({ ...args, kind, operationId }),
      id = ctx.sessionId
    const signal = defaults.approvalSignal ?? ctx.signal
    const { maxOutputTokens, maxRequestBytes } = defaults
    signal.throwIfAborted()
    const client = await resolveModel(input.selection, maxOutputTokens, signal)
    let authorized, preview
    try {
      signal.throwIfAborted()
      // Denial need not abort the question or invoke the launcher. Only keep a
      // resource-free client in the weak grant. SDK owners must be released now,
      // and subscriptions must repeat the host's live account check at launch.
      const pin = !client.dispose && client.billingKind !== 'subscription'
      const route = routeProof(client)
      if (!pin && !route)
        fail('MODEL_BINDING_UNVERIFIABLE', '無法在核準後核對這個模型路由。')
      const { birth, evidence, summary } = await withResource(await location(id).read(), async (log) => {
        const birth = log.records()[0].digest
        const evidence =
          kind === 'review' ? await reviewSource(log.header(), input, signal, maxRequestBytes) : undefined
        const summary =
          kind === 'summary' ? summaryFor(id, birth, await turnsOf(log), input, client, operationId) : undefined
        return { birth, evidence, summary }
      })
      authorized = {
        birth,
        evidence,
        summaryKey: summary?.key,
        requestDigest: hash(input),
        signal,
        maxOutputTokens,
        route,
        billingKind: client.billingKind,
        client: pin ? client : undefined,
      }
      preview = {
        kind,
        model: client.binding.model,
        fingerprint: client.binding.fingerprint,
        profile: client.binding.profile,
        protocol: client.protocol,
        ...(evidence && { revision: evidence.revision, files: evidence.files.map((f) => ({ ...f.source })) }),
        ...(summary && {
          through: summary.source.through,
          turnCount: summary.source.turnCount,
          sourceDigest: summary.source.sha256,
        }),
      }
    } finally {
      await client.dispose?.()
    }
    signal.throwIfAborted()
    approvals.set(ctx, authorized)
    return preview
  }
  async function context(id, before, signal) {
    const log = await location(id).read(true)
    if (!log) return { exists: false, cuts: [], selected: { version: 0, summary: null } }
    return withResource(log, async (reader) => {
      const birth = reader.records()[0].digest
      const turns = await turnsOf(reader)
      const end = before ?? turns.length
      if (!Number.isSafeInteger(end) || end < 0 || end > turns.length)
        fail('INVALID_WORK_CURSOR', '請重新載入歷史切點。')
      const from = Math.max(0, end - 50)
      const binding = reader.header().proposal
      const revision = binding && (await (await openGitProposal(workspace, binding)).status()).revision
      let selected = await vault(id, birth).selected()
      if (selected.summary) {
        const record = selected.summary
        try {
          const prepared = prepareHistorySummary({
            sessionId: id,
            sessionBirth: birth,
            completed: turns,
            through: record.source.through,
            recipeId: record.recipeId,
            maxSummaryBytes: record.maxSummaryBytes,
          })
          if (!prepared.restore(record)) throw Error('Invalid record')
        } catch {
          selected = { version: selected.version, summary: null, issue: 'SUMMARY_SOURCE_CHANGED' }
        }
      }
      signal?.throwIfAborted()
      return {
        exists: true,
        birth,
        revision,
        cuts: turns
          .slice(from, end)
          .reverse()
          .map((t) => ({ ...cutOf(t, id), label: t.messages[0].content.slice(0, 140) })),
        nextBefore: from || null,
        selected,
      }
    })
  }
  async function start(
    id,
    request,
    jobs,
    signal,
    defaults = {},
    parentCall,
    authorized,
    automatic,
    team,
    summaryPrior,
  ) {
    signal.throwIfAborted()
    checkHost(jobs)
    if (reservedTeamOperation(request.operationId) !== Boolean(team)) throw teamChanged()
    const input = intent(request),
      requestDigest = team ? teamDigest([input, team]) : hash(input)
    const coding = input.purpose === 'coding'
    const multi = input.maxModelAttempts !== undefined
    if (multi && (parentCall || authorized || automatic))
      fail('REVIEW_OPERATOR_REQUIRED', '多步審閱只能由使用者明確啟動。')
    if (coding && (parentCall || authorized || automatic))
      fail('CODING_OPERATOR_REQUIRED', '編輯建議只能由使用者明確啟動。')
    const cap = (requested, host) =>
      requested === undefined ? host : host === undefined ? requested : Math.min(requested, host)
    const outputLimit = cap(input.maxOutputTokens, defaults.maxOutputTokens)
    let chosen
    const loc = location(id, { workspaceEdits: defaults.workspaceEdits === true })
    let reader = await loc.read(true)
    if (!reader) {
      if (team) throw teamChanged()
      if (parentCall || input.kind !== 'review' || input.revision)
        fail('MODEL_WORK_SESSION_MISSING', '請先選擇有原始資料的會話。')
      chosen = await resolveModel(input.selection, outputLimit, signal)
      try {
        signal.throwIfAborted()
        try {
          await withResource(await loc.writer(false), (log) => loc.check(log.header()))
        } catch (cause) {
          if (!(cause instanceof storage.CommitLogConflictError)) throw cause
        }
        reader = await loc.read()
      } catch (error) {
        await disposeQuietly(chosen)
        chosen = undefined
        throw error
      }
    }
    try {
      return await withResource(reader, async (log) => {
        let client
        const ownership = { transferred: false }
        try {
      const birth = log.records()[0].digest,
        header = log.header()
      if (team && (birth !== team.birth || scope !== team.scope)) throw teamChanged()
      if (
        parentCall &&
        (!authorized ||
          authorized.birth !== birth ||
          authorized.requestDigest !== requestDigest ||
          authorized.maxOutputTokens !== outputLimit)
      )
        fail('MODEL_WORK_APPROVAL_CHANGED', '此次模型工作與已核準的來源不符。')
      const trigger = automatic
        ? 'automatic-summary'
        : parentCall || team?.parentCall
          ? 'approved-tool'
          : 'operator'
      const old = await jobs.prior(id, birth, request.operationId, requestDigest, input.kind, trigger)
      if (old) return old
      if (coding && (!header.proposal || (await loc.priorReadOnly(log).restricted())))
        fail('PROPOSAL_WRITES_DISABLED', '請先選擇可編輯的獨立 Git 提案。')
      const confirmSource = async (active) => {
        active.throwIfAborted()
        await withResource(await loc.read(), async (current) => {
          if (
            current.records()[0].digest !== birth ||
            !current.header().proposal ||
            (await loc.priorReadOnly(current).restricted()) ||
            (await (await openGitProposal(workspace, current.header().proposal)).status()).revision !==
              input.revision
          )
            fail('REVIEW_SOURCE_CHANGED', '父提案已變更，請重新檢閱選取的檔案。')
        })
        active.throwIfAborted()
      }
      if (coding) await confirmSource(signal)
      client =
        authorized?.client ??
        automatic?.client ??
        chosen ??
        (await resolveModel(input.selection, outputLimit, signal))
      if (chosen) {
        if (client !== chosen) await disposeQuietly(chosen)
        chosen = undefined
      }
      signal.throwIfAborted()
      const binding = client.binding,
        protocol = client.protocol
      if (
        authorized &&
        (client.billingKind !== authorized.billingKind ||
          (authorized.route ? !sameRoute(routeProof(client), authorized.route) : client !== authorized.client))
      )
        fail('MODEL_WORK_APPROVAL_CHANGED', '此次模型路由與已核準的連線不符，請重新核準。')
      if (team && !sameRoute(routeProof(client), team.route)) throw teamChanged()
      if (
        !binding ||
        binding.profile !== input.selection.profile ||
        binding.model !== input.selection.model ||
        binding.reasoningEffort !== input.selection.reasoningEffort ||
        !protocol
      )
        fail('MODEL_WORK_BINDING_MISMATCH', '實際模型與此次選擇不符。')
      if (
        automatic &&
        (!sameRoute(routeProof(client), automatic.selection) ||
          automatic.prepared.source.sessionBirth !== birth ||
          input.kind !== 'summary')
      )
        fail('AUTO_MODEL_CHANGED', '原會話或自動摘要路由已變更。')
      const maxRequestBytes = cap(input.maxRequestBytes, defaults.maxRequestBytes)
      const base = {
        trigger,
        sessionId: id,
        birth,
        operationId: request.operationId,
        requestDigest,
        kind: input.kind,
        binding,
        protocol,
        ...(multi && { maxModelAttempts: input.maxModelAttempts }),
        ...(parentCall && { parentCall }),
        ...(team?.parentCall && { parentCall: team.parentCall }),
        ...(automatic && { autoTurn: automatic.turn }),
        ...(maxRequestBytes !== undefined && { maxRequestBytes }),
      }
      const callOptions = {
        ...base,
        sessionId: id,
        scope,
        maxRequestBytes,
        ...(team && { systemText: team.instructions }),
        ...(input.kind === 'summary' && {
          systemText: summaryInstructions(input.maxSummaryBytes, Boolean(automatic), input.instructions),
        }),
        ...(automatic && {
          beforeDispatch: automatic.check,
          beforeRetry: automatic.beforeRetry,
        }),
      }
      const call = multi ? null : modelCaller(client, callOptions)
      if (input.kind === 'review') {
        const { files, revision } =
          authorized?.evidence ??
          (await reviewSource(header, input, signal, multi ? reviewSnapshotBytes : maxRequestBytes))
        if (multi && new Set(files.map((f) => f.id)).size !== files.length)
          fail('INVALID_REVIEW_SOURCE', '請勿重複選取相同檔案範圍。')
        const task = coding ? await codingTask(input, files) : null
        const sources = files.map((f) => f.source),
          refs = files.map((f) => f.id)
        const parent = {
          kind: header.fork ? 'independent-fork' : 'conversation',
          sessionId: id,
          workspaceId: scope,
        }
        const origin = {
          ...base,
          ...(task && { purpose: 'coding', childProposal: codingBinding(header.proposal, revision) }),
          revision: revision ?? hash(sources),
          sourceKind: revision ? 'proposal' : 'workspace',
          brief: input.brief,
          sources: files.map(({ source, content }) => ({
            ...source,
            excerptSha256: createHash('sha256').update(content, 'utf8').digest('hex'),
          })),
        }
        const body = multi
          ? undefined
          : (task?.text ??
            JSON.stringify({
              brief: input.brief,
              source: origin.sourceKind,
              revision,
              files: files.map(({ source, content }) => ({ ...source, content })),
            }))
        const text = team ? JSON.stringify({ ...JSON.parse(body), handoff: JSON.parse(team.data) }) : body
        return await startOwnedJob(
          client,
          ownership,
          (runner) => jobs.start(origin, runner, signal),
          async (active, stage, events) => {
            await stage('running')
            const children = createDelegatedSessions({
              parent,
              readGrants: refs,
              port: {
                async run(_task, worker) {
                  try {
                    const invoke = task
                      ? modelCaller(client, {
                          ...callOptions,
                          systemText: [team?.instructions, task.systemText].filter(Boolean).join('\n\n'),
                          beforeDispatch: async (dispatch) => {
                            await confirmSource(worker.signal)
                            await dispatch()
                          },
                        })
                      : call
                    const answer = multi
                      ? await runScopedReview({
                          origin,
                          files,
                          events,
                          signal: worker.signal,
                          meter: createJobMeter(
                            client,
                            { ...callOptions, systemText: scopedReviewPrompt },
                            compareInput,
                          ),
                          checkRequest,
                        })
                      : await invoke(events, worker.signal, text)
                    if (Buffer.byteLength(answer) > delegationLimits.resultBytes)
                      fail('REVIEW_RESULT_TOO_LARGE', '審閱結果超出此套件的文字收據大小。')
                    worker.report({ status: 'completed', result: answer })
                  } catch (cause) {
                    if (worker.signal.aborted) worker.report({ status: 'cancelled' })
                    else if (cause.code === 'JOB_USAGE_UNCONFIRMED') throw cause
                    else worker.report({ status: 'failed', error: cause.code ?? 'REVIEW_MODEL_FAILED' })
                  }
                },
              },
            })
            children.open({
              kind: 'delegated-read-only',
              childId: events.id,
              purpose: task ? 'coding' : 'review',
              brief: input.brief,
              readRefs: refs,
            })
            const stop = () => {
              void children.stop(events.id).catch(() => {})
            }
            active.addEventListener('abort', stop, { once: true })
            if (active.aborted) stop()
            try {
              const outcome = await children.join(events.id)
              const status = {
                completed: 'completed',
                cancelled: 'stopped',
                failed: 'failed',
                lost: 'unconfirmed',
              }[outcome.status]
              if (task && outcome.status === 'completed') {
                try {
                  const staged = await stageCodingSuggestion(
                    workspace,
                    header.proposal,
                    origin,
                    events.id,
                    task,
                    outcome.result,
                    active,
                  )
                  return { status: 'completed', result: { status: 'completed', sources, ...staged } }
                } catch (e) {
                  if (active.aborted)
                    return { status: 'stopped', code: 'CODING_STOPPED', result: { status: 'cancelled' } }
                  if (e.code === 'CODING_EDITS_INVALID')
                    return {
                      status: 'failed',
                      code: e.code,
                      result: { status: 'failed', message: e.publicMessage },
                    }
                  throw e
                }
              }
              return {
                status,
                result: { status: outcome.status, text: outcome.result, code: outcome.error, sources },
                code: outcome.error,
              }
            } finally {
              active.removeEventListener('abort', stop)
            }
          },
        )
      }
      const prepared =
        automatic?.prepared ??
        summaryFor(
          id,
          birth,
          await turnsOf(log),
          input,
          client,
          request.operationId,
          summaryPrior,
        )
      if (authorized && authorized.summaryKey !== prepared.key)
        fail('SUMMARY_SOURCE_CHANGED', '要傳送的歷史已變更，請重新核準。')
      const source = prepared.source
      const anchor = source.through.sourceSessionId === id ? log.records()[source.through.end]?.digest : birth
      if (!anchor) fail('SUMMARY_SOURCE_CHANGED', '無法核對摘要的原始切點。')
      const verifySource = async (active) => {
        active.throwIfAborted()
        await withResource(await location(id).read(), (reader) => {
          if (
            reader.records()[0].digest !== birth ||
            (automatic && reader.records()[automatic.turn.end]?.digest !== automatic.turn.digest) ||
            (source.through.sourceSessionId === id && reader.records()[source.through.end]?.digest !== anchor)
          )
            fail('SUMMARY_SOURCE_CHANGED', '來源會話或已選前綴已變更。')
        })
        active.throwIfAborted()
      }
      return await startOwnedJob(
        client,
        ownership,
        (runner) =>
          jobs.start(
            {
          ...base,
          revision: source.sha256,
          sourceKind: 'history',
          through: source.through,
          summaryKey: prepared.key,
          ...(input.maxSummaryBytes !== undefined && { maxSummaryBytes: input.maxSummaryBytes }),
            },
            runner,
            signal,
          ),
        async (active, stage, events) => {
          await stage('running')
          try {
            const result = await vault(id, birth).generate(prepared, {
              jobId: events.id,
              retryOf: input.retryOf,
              signal: active,
              verifySource,
              async summarize(req) {
                return {
                  complete: true,
                  text: await call(events, req.signal, summaryTranscriptPrompt(req.transcriptJson)),
                }
              },
            })
            if (['published', 'cached'].includes(result.status)) return { status: 'completed', result }
            return {
              status: result.status === 'publication-unknown' ? 'unconfirmed' : 'incomplete',
              code: 'SUMMARY_' + result.status.toUpperCase().replaceAll('-', '_'),
              result,
            }
          } catch (cause) {
            return {
              status: active.aborted
                ? 'stopped'
                : cause.code === 'JOB_USAGE_UNCONFIRMED'
                  ? 'unconfirmed'
                  : 'failed',
              code: cause.code ?? 'SUMMARY_FAILED',
              result: { key: prepared.key },
            }
          }
        },
      )
        } catch (error) {
          if (!ownership.transferred) await disposeQuietly(client)
          throw error
        }
      })
    } finally {
      if (chosen) {
        const pending = chosen
        chosen = undefined
        await disposeQuietly(pending)
      }
    }
  }
  // The desktop may invalidate a stale meter after a confirmed choice. A
  // generated summary alone never publishes this event.
  const selectionListeners = new Set()
  async function select(id, version, key) {
    return withResource(await location(id).read(), async (log) => {
      const cache = vault(id, log.records()[0].digest)
      const state = key && (await cache.read(key))
      if (key && state?.phase !== 'published') fail('SUMMARY_NOT_READY', '請選擇已完成的摘要。')
      const result = await cache.select(version, key ? state.record : null, key ? await turnsOf(log) : [])
      for (const listener of selectionListeners) {
        try { listener(id, log.records()[0].digest, result.version, result.summary?.key ?? null) } catch {}
      }
      return result
    })
  }
  async function compact(id, request, jobs, signal, defaults = {}) {
    checkHost(jobs)
    signal.throwIfAborted()
    if (
      !request ||
      typeof request !== 'object' ||
      !only(request, ['operationId', 'selection', 'instructions']) ||
      typeof request.operationId !== 'string' ||
      !/^[\w-]{1,128}$/.test(request.operationId) ||
      !only(request.selection, ['model', 'profile', 'reasoningEffort']) ||
      !nonblank(request.selection?.model) ||
      !(request.selection.profile === null || nonblank(request.selection.profile)) ||
      (request.selection.reasoningEffort !== undefined && !nonblank(request.selection.reasoningEffort)) ||
      (request.instructions !== undefined &&
        (typeof request.instructions !== 'string' || request.instructions.length > 2000))
    )
      fail('INVALID_MODEL_WORK', '請選擇此次工作的模型並保留操作身分。')
    const instructions = request.instructions?.trim() || undefined
    if (request.instructions !== undefined && instructions === undefined)
      fail('INVALID_MODEL_WORK', '摘要指示不能是空白。')
    const selection = {
      profile: request.selection.profile,
      model: request.selection.model,
      ...(request.selection.reasoningEffort !== undefined && {
        reasoningEffort: request.selection.reasoningEffort,
      }),
    }
    const historyBytes =
      defaults.historyBytes === undefined ? undefined : historyByteBudget(defaults.historyBytes)
    const outputBytes = summaryOutputLimit(historyBytes ?? DEFAULT_HISTORY_BYTES)
    if (!outputBytes) fail('COMPACTION_SUMMARY_BUDGET', '目前的歷史預算無法容納摘要。')
    const reader = await location(id).read(true)
    if (!reader) fail('MODEL_WORK_SESSION_MISSING', '請先在此會話送出第一則訊息。')
    let plan
    try {
      plan = await withResource(reader, async (log) => {
        const birth = log.records()[0].digest
        const turns = await turnsOf(log)
        const active = (await jobs.list(id, birth)).find(
          (job) =>
            job.kind === 'summary' &&
            job.trigger === 'operator' &&
            !['completed', 'passed', 'failed', 'stopped', 'unconfirmed', 'incomplete'].includes(job.status),
        )
        if (active) return { busy: active.id }
        const selected = await vault(id, birth).selected()
        let prior
        if (selected.summary) {
          const record = selected.summary
          try {
            const prepared = prepareHistorySummary({
              sessionId: id,
              sessionBirth: birth,
              completed: turns,
              through: record.source.through,
              recipeId: record.recipeId,
              maxSummaryBytes: record.maxSummaryBytes,
            })
            if (prepared.restore(record)) prior = record
          } catch {
            // A selected record that no longer matches its source is treated as absent.
          }
        }
        const previous = prior
          ? { summary: prior.text, through: prior.source.through }
          : undefined
        const preparation = prepareCompaction({
          sessionId: id,
          completed: turns,
          retainTokens: 0,
          ...(previous && { previous }),
        })
        if (!preparation) return { skip: true, reason: prior ? 'already-compacted' : 'too-small' }
        const coveredBytes = preparation.messagesToSummarize.reduce(
          (total, item) => total + Buffer.byteLength(JSON.stringify(item.message)) + 1,
          0,
        )
        if (!worthwhileSummary(coveredBytes, outputBytes)) return { skip: true, reason: 'too-small' }
        return {
          birth,
          selectionVersion: selected.version,
          priorKey: prior?.key ?? null,
          ...(prior && { prior }),
          through: preparation.through,
          coveredTurns: preparation.coveredTurns,
          coveredMessages: preparation.coveredMessages,
        }
      })
    } catch (cause) {
      signal.throwIfAborted()
      throw cause
    }
    if (plan?.busy) return { status: 'busy', jobId: plan.busy }
    if (plan?.skip) return { status: 'nothing', reason: plan.reason }
    let job
    try {
      job = await start(
        id,
        {
          kind: 'summary',
          operationId: request.operationId,
          selection,
          through: plan.through,
          maxSummaryBytes: outputBytes,
          ...(instructions !== undefined && { instructions }),
        },
        jobs,
        signal,
        defaults,
        undefined,
        undefined,
        undefined,
        undefined,
        plan.prior,
      )
    } catch (cause) {
      signal.throwIfAborted()
      throw cause
    }
    const cancel = () => {
      if (job?.owned) void jobs.cancel(id, job.id).catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    let done
    try {
      done = await jobs.join(id, job.id)
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    signal.throwIfAborted()
    if (!done) fail('COMPACTION_UNCONFIRMED', '無法確認壓縮工作結果。')
    if (done.status !== 'completed')
      return {
        status: done.status === 'stopped' ? 'stopped' : done.status === 'unconfirmed' ? 'unconfirmed' : 'failed',
        jobId: job.id,
        ...(done.code && { code: done.code }),
      }
    const summary = done.result?.summary
    if (
      !summary ||
      !nonblank(summary.key) ||
      (job.summaryKey !== undefined && job.summaryKey !== summary.key) ||
      (done.summaryKey !== undefined && done.summaryKey !== summary.key)
    )
      fail('COMPACTION_RESULT_INVALID', '摘要工作沒有產生可核對的紀錄。')
    let applied
    try {
      applied = await select(id, plan.selectionVersion, summary.key)
    } catch (cause) {
      if (cause.code === 'SUMMARY_SELECTION_CHANGED' || cause.code === 'SUMMARY_SOURCE_CHANGED')
        return {
          status: 'completed',
          applied: false,
          jobId: job.id,
          reason: cause.code === 'SUMMARY_SELECTION_CHANGED' ? 'selection-changed' : 'source-changed',
          summaryKey: summary.key,
          coveredTurns: plan.coveredTurns,
        }
      throw cause
    }
    return {
      status: 'completed',
      applied: true,
      jobId: job.id,
      summaryKey: summary.key,
      selectionVersion: applied.version,
      coveredTurns: plan.coveredTurns,
      summaryTurns: summary.source?.turnCount,
      text: summary.text,
    }
  }
  async function lookup(id, operationId, jobs) {
    checkHost(jobs)
    if (typeof operationId !== 'string' || !/^[\w-]{1,128}$/.test(operationId))
      fail('INVALID_MODEL_WORK', '請提供原操作身分。')
    const reader = await location(id).read(true)
    if (!reader) return null
    return withResource(reader, async (log) =>
      publicJobReceipt(await jobs.lookup(id, log.records()[0].digest, operationId)),
    )
  }
  function tools(id, jobs, defaults) {
    const str = { type: 'string' },
      num = { type: 'integer', minimum: 1 }
    const source = {
      deferred: true,
      requiresLiveAdmission: false,
      effect: 'read',
      definition: {
        name: 'model_work_sources',
        description:
          'List completed input boundaries and the current proposal revision for a delegated review or historical summary.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { before: { type: 'integer', minimum: 0 } },
        },
      },
      async execute(args, ctx) {
        const source = await context(id, args.before, ctx.signal)
        return {
          content: JSON.stringify({
            cuts: source.cuts,
            nextBefore: source.nextBefore,
            revision: source.revision,
          }),
        }
      },
    }
    if (!jobs) return [source]
    const selection = {
      type: 'object',
      required: ['profile', 'model'],
      additionalProperties: false,
      properties: { profile: { type: ['string', 'null'] }, model: str, reasoningEffort: str },
    }
    const launcher = (kind, description, props, required) => ({
      deferred: true,
      confirmEachCall: true,
      requiresLiveAdmission: true,
      effect: 'execute',
      definition: {
        name: kind === 'review' ? 'start_readonly_review' : 'start_history_summary',
        description,
        inputSchema: {
          type: 'object',
          required: ['selection', ...required],
          additionalProperties: false,
          properties: { selection, ...props },
        },
      },
      async execute(args, ctx) {
        const authorized = approvals.get(ctx)
        approvals.delete(ctx)
        if (!authorized || ctx.sessionId !== id)
          fail('MODEL_WORK_APPROVAL_REQUIRED', '此次模型工作沒有當前的核準。')
        authorized.signal.throwIfAborted()
        const result = await start(
          id,
          { ...args, kind, operationId: operationOf(ctx) },
          jobs,
          ctx.signal,
          defaults,
          parentOf(ctx),
          authorized,
        )
        return { content: JSON.stringify(result) }
      },
    })
    return [
      source,
      {
        deferred: true,
        requiresLiveAdmission: false,
        effect: 'execute',
        definition: {
          name: 'decide_role_model',
          description:
            'Decide a pending operator-requested model change for a running team task. Check progress and interruption risks first. Keep active work unless stopping it to reassign is justified. This cannot select a destination, alter scope or stop any other task.',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['teamId', 'requestId', 'decision', 'reason'],
            properties: {
              teamId: str,
              requestId: str,
              decision: { type: 'string', enum: ['keep', 'reassign'] },
              reason: str,
            },
          },
        },
        async execute(args, ctx) {
          if (!only(args, ['teamId', 'requestId', 'decision', 'reason']))
            return { content: 'Invalid model change decision.', errorCode: 'TEAM_DECISION_INVALID' }
          try {
            return { content: JSON.stringify(await teams.modelDecision(args.teamId, args, ctx)) }
          } catch (e) {
            ctx.signal.throwIfAborted()
            return {
              errorCode: 'TEAM_DECISION_EXPIRED',
              content:
                'No model change was confirmed. Inspect the current team receipts. Do not resubmit this decision.',
            }
          }
        },
      },
      launcher(
        'review',
        'Request one operator-approved read-only child model call on the exact brief and selected files. The returned job continues independently.',
        { brief: str, files: { type: 'array', items: str }, revision: str },
        ['brief'],
      ),
      launcher(
        'summary',
        'Request one operator-approved summary of the completed prefix through the selected boundary. Matching summaries can be reused without another model call.',
        {
          through: {
            type: 'object',
            additionalProperties: false,
            required: ['sourceSessionId', 'inputId', 'end'],
            properties: { sourceSessionId: str, inputId: str, end: num, messageIndex: num },
          },
          maxSummaryBytes: num,
        },
        ['through'],
      ),
    ]
  }
  const auto = automaticSummaries({
    storage,
    root: path.join(root, 'automatic'),
    location,
    turnsOf,
    vault,
    resolveModel,
    inspectJob,
    inspectPacket: (
      id,
      birth,
      client,
      jobId,
      prepared,
      outputBytes,
      limit,
      signal,
      requireKnownCapacity = false,
    ) => {
      const transcript = prepared.inspectInput()
      if (typeof transcript !== 'string') return Promise.resolve('unknown')
      return modelCaller(client, {
        kind: 'summary',
        binding: client.binding,
        protocol: client.protocol,
        sessionId: id,
        scope,
        birth,
        maxRequestBytes: limit,
        systemText: summaryInstructions(outputBytes, true),
      })({ id: jobId }, signal, summaryTranscriptPrompt(transcript), true, requireKnownCapacity)
    },
    startJob: (id, request, jobs, signal, defaults, automatic) =>
      start(id, request, jobs, signal, defaults, undefined, undefined, automatic),
    select,
    authorize,
  })
  const roleModels = teamModelSettings({
    storage,
    root: path.join(teamRoot ?? root, 'settings'),
    scope,
    authorize,
    teamChoices,
    resolveModel,
  })
  const teams = teamWork({
    root: teamRoot,
    storage,
    scope,
    location,
    authorize,
    checkHost,
    roleModels,
    selectTarget: async (value, signal) => checkedRoleModel(value, await teamChoices(), resolveModel, signal),
    locks: teamLocks,
    signature: (request, team) => teamDigest([intent(request), team]),
    async prepare(id, signal, limits) {
      signal.throwIfAborted()
      const loc = location(id)
      const reader = await loc.read(true)
      if (!reader) fail('MODEL_WORK_SESSION_MISSING', '請先在此會話送出第一則訊息。')
      const { birth, header, restricted } = await withResource(reader, async (log) => ({
        birth: log.records()[0].digest,
        header: log.header(),
        restricted: log.header().proposal && (await loc.priorReadOnly(log).restricted()),
      }))
      const revision =
        header.proposal && (await (await openGitProposal(workspace, header.proposal)).status()).revision
      const choices = await teamChoices()
      return {
        birth,
        revision,
        choices,
        resolveRoute: async (selection, active) => {
          const client = await resolveModel(selection, limits.maxOutputTokens, active)
          try {
            return routeProof(client)
          } finally {
            await client.dispose?.()
          }
        },
        async inspect(request, active) {
          const input = intent(request)
          if (input.purpose === 'coding' && (!revision || restricted))
            fail('PROPOSAL_WRITES_DISABLED', '請先選擇可編輯的獨立 Git 提案。')
          const { files } = await reviewSource(header, input, active, limits.maxRequestBytes)
          if (input.purpose === 'coding') await codingTask(input, files)
          return files.map(({ source }) => source)
        },
      }
    },
    dispatch: (id, request, jobs, signal, team) =>
      start(id, request, jobs, signal, team.limits, undefined, undefined, undefined, team),
  })
  return {
    teams,
    context,
    auto,
    start: (id, request, jobs, signal, defaults = {}) => start(id, request, jobs, signal, defaults),
    compact,
    select,
    onSelection(listener) {
      selectionListeners.add(listener)
      return () => selectionListeners.delete(listener)
    },
    vault,
    lookup,
    tools,
    approval,
    async suggestTitle(id, spec, jobs, signal, limits = {}) {
      checkHost(jobs)
      const { birth, selection, request, check } = spec
      if (!/^[a-zA-Z0-9_-]{1,90}$/.test(spec.operationId ?? ''))
        fail('INVALID_TITLE_REQUEST', '請重新選取標題來源。')
      const operationId = 'title-' + spec.operationId
      const digest = hash(['title/v1', selection, request])
      let job = await jobs.prior(id, birth, operationId, digest, 'review', 'operator')
      if (!job) {
        await check()
        const client = await resolveModel(selection, limits.maxOutputTokens, signal)
        const ownership = { transferred: false }
        try {
          const origin = {
          trigger: 'operator',
          kind: 'review',
          sessionId: id,
          birth,
          operationId,
          requestDigest: digest,
          sourceKind: 'workspace',
          revision: hash([]),
          brief: '會話標題建議',
          sources: [],
          binding: client.binding,
          protocol: client.protocol,
          }
          const invoke = modelCaller(client, {
          ...origin,
          scope,
          maxRequestBytes: limits.maxRequestBytes,
          systemText: request.instructions,
          })
          job = await startOwnedJob(
            client,
            ownership,
            (runner) => jobs.start(origin, runner, signal),
            async (active, stage, events) => {
              await stage('running')
              await check()
              active.throwIfAborted()
              const text = await invoke(events, active, request.messages[0].content)
              return { status: 'completed', result: { status: 'completed', text, sources: [] } }
            }
          )
        } catch (error) {
          if (!ownership.transferred) await disposeQuietly(client)
          throw error
        }
      }
      const cancel = () => {
        if (job.owned) void jobs.cancel(id, job.id).catch(() => {})
      }
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      try {
        const receipt = await jobs.join(id, job.id)
        signal.throwIfAborted()
        if (receipt?.status !== 'completed' || receipt.birth !== birth || !receipt.result?.text)
          fail('TITLE_RESULT_UNCONFIRMED', '沒有可核對的標題建議。請先查看背景工作的紀錄。')
        return { jobId: job.id, answer: receipt.result.text }
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    },
    async reviewGoal(id, spec, jobs, signal) {
      checkHost(jobs)
      const {
        birth,
        parentCall,
        selection,
        fingerprint,
        packet,
        purpose,
        maxRequestBytes,
        maxOutputTokens,
        authorize,
      } = spec
      const operationId = 'goal-check-' + hash([scope, id, birth, parentCall, purpose]),
        digest = hash([selection, fingerprint, packet, purpose])
      let job = await jobs.prior(id, birth, operationId, digest, 'review', 'goal-review')
      if (!job) {
        await authorize('reserve')
        const client = await resolveModel(selection, maxOutputTokens, signal)
        const ownership = { transferred: false }
        try {
          if (!fingerprint || client.binding.fingerprint !== fingerprint)
            fail('GOAL_MODEL_CHANGED', '目標核對所用的模型路由已變更。')
          const origin = {
          trigger: 'goal-review',
          kind: 'review',
          sessionId: id,
          birth,
          parentCall,
          operationId,
          requestDigest: digest,
          revision: hash(packet),
          sourceKind: 'goal',
          brief: '目標回合核對',
          sources: [],
          binding: client.binding,
          protocol: client.protocol,
          }
          const call = modelCaller(client, {
          ...origin,
          scope,
          maxRequestBytes,
          systemText: goalReviewPrompt,
          })
          job = await startOwnedJob(
            client,
            ownership,
            (runner) => jobs.start(origin, runner, signal),
            async (active, stage, events) => {
              await stage('running')
              await authorize('dispatch')
              active.throwIfAborted()
              const text = await call(events, active, JSON.stringify(packet))
              const result = readGoalRoundReport(text.trim())
              return result
                ? { status: 'completed', result: { report: result } }
                : { status: 'incomplete', code: 'GOAL_REVIEW_INVALID', result: { status: 'invalid' } }
            }
          )
        } catch (error) {
          if (!ownership.transferred) await disposeQuietly(client)
          throw error
        }
      }
      const cancel = () => {
        if (job.owned) void jobs.cancel(id, job.id).catch(() => {})
      }
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      try {
        const result = await jobs.join(id, job.id)
        signal.throwIfAborted()
        if (
          result?.status !== 'completed' ||
          result.binding.fingerprint !== fingerprint ||
          !result.result?.report
        )
          fail('GOAL_REVIEW_UNCONFIRMED', '目標核對沒有完整且可驗證的回覆。')
        return { jobId: job.id, report: result.result.report }
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    },
    async reviewPermission(id, spec, jobs, signal) {
      checkHost(jobs)
      const { birth, parentCall, selection, fingerprint, scopeDigest, description } = spec
      signal.throwIfAborted()
      if (
        !only(description, ['tool', 'effect', 'source', 'authorization', 'instructions', 'impact', 'arguments']) ||
        !nonblank(description.tool) || !nonblank(description.source) || !nonblank(description.impact) ||
        !['read', 'write', 'execute'].includes(description.effect) ||
        description.authorization?.policy !== 'delegate' ||
        !Array.isArray(description.instructions) || !description.instructions.length ||
        !description.instructions.every(row => only(row, ['origin', 'text']) && only(row.origin, ['kind']) &&
          row.origin.kind === 'human' && nonblank(row.text)) ||
        !description.arguments || typeof description.arguments !== 'object' || Array.isArray(description.arguments)
      ) fail('REVIEW_SCOPE_UNCONFIRMED', '代審缺少可核對的使用者指示或操作範圍。')
      // Freeze the reviewed input before any async lookup. Only digests and
      // the tool name belong in job metadata, never the user's text or code.
      const payload = JSON.stringify(description)
      if (Buffer.byteLength(payload) > 16384)
        fail('REVIEW_SCOPE_UNCONFIRMED', '代審資料超出範圍，請由使用者核對。')
      const validDecision = value =>
        only(value, ['decision', 'reason']) &&
        ['allow', 'deny', 'ask'].includes(value.decision) &&
        nonblank(value.reason) && value.reason.length <= 1000
      const operationId = 'permission-' + hash([scope, id, birth, parentCall]),
        digest = hash([scopeDigest, selection, fingerprint, permissionPrompt, payload])
      let job = await jobs.prior(id, birth, operationId, digest, 'review', 'approval-review')
      if (!job) {
        const client = await resolveModel(selection, 512, signal)
        const ownership = { transferred: false }
        try {
          if (!fingerprint || client.binding.fingerprint !== fingerprint)
            fail('REVIEW_ROUTE_CHANGED', '原代審模型路由已變更。')
          const origin = {
            trigger: 'approval-review',
            sessionId: id,
            birth,
            kind: 'review',
            operationId,
            requestDigest: digest,
            revision: scopeDigest,
            sourceKind: 'permission',
            sources: [],
            brief: '核準評估 · ' + description.tool,
            parentCall,
            binding: client.binding,
            protocol: client.protocol,
          }
          const call = modelCaller(client, {
            ...origin,
            scope,
            systemText: permissionPrompt,
          })
          job = await startOwnedJob(
            client,
            ownership,
            (runner) => jobs.start(origin, runner, signal),
            async (active, stage, events) => {
              await stage('running')
              const text = await call(events, active, payload)
              let value
              try {
                value = JSON.parse(text.trim())
              } catch {}
              return {
                status: 'completed',
                result: validDecision(value) ? value : { decision: 'ask', reason: '代審沒有傳回可核對的決定。' },
              }
            }
          )
        } catch (error) {
          if (!ownership.transferred) await disposeQuietly(client)
          throw error
        }
      }
      const stop = () => {
        if (job.owned) void jobs.cancel(id, job.id).catch(() => {})
      }
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
      try {
        const result = await jobs.join(id, job.id)
        signal.throwIfAborted()
        if (result?.status !== 'completed' || result.id !== job.id || result.binding?.fingerprint !== fingerprint ||
            !validDecision(result.result))
          fail('REVIEW_DECISION_UNCONFIRMED', '代審結果待核對。')
        return { jobId: result.id, decision: result.result.decision, reason: result.result.reason }
      } finally {
        signal.removeEventListener('abort', stop)
      }
    },
  }
}

import { isDeepStrictEqual } from 'node:util'
import { goalRoundInputId, assessGoalRound } from '@ih-neo/session-goal'
import { openTextEventHistory, findTextJournalInput } from '@ih-neo/commit-log-journal'
import { goalDigest } from './goal-run-store.mjs'
import { localFailure, withResource } from './resource.mjs'
const fail = (code, msg) => {
  throw localFailure(code, msg)
}
const unfinished = (i) => i.status === 'queued' || i.status === 'started'
const terminal = new Set(['paused', 'blocked', 'budget-exhausted', 'complete'])
const explicit = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v)
const equal = (a, b) => goalDigest(a) === goalDigest(b)
const roundText = ({ objective, nextAction }, number) =>
  [
    // The first line also supplies the conversation title.
    '目標工作 · ' + (nextAction ?? objective),
    ...(nextAction ? ['Overall goal', objective] : []),
    `I-Harness generated goal round ${number}. The user enabled this run under existing permissions.`,
    'Work, then call report_goal_round. For continue, give a concrete nextAction. For wait, cite owned jobIds and a nextAction on success. If blocked, say why.',
    'Use complete only if current evidence proves every requirement. A test pass needs a successful final receipt.',
    'In citations, pair modelContext.goalEvidence.id with an exact file quote or zero-based hit index. Recover IDs via read_goal_evidence. Cite "answer" only for a deliverable in this reply.',
    "Reply briefly in the user's language. Note what truncation left unverified.",
  ].join('\n')

/** Same-session driver. Only an explicit arm opens an owner; passive display never starts or recovers work. */
export function createGoalRunner(ws, host) {
  const owners = new Map(),
    pendingStarts = new Set(),
    locks = new Map(),
    priorities = new Map()
  let closed = false
  const safelyEmit = (id, data) => {
    try {
      host.notice?.(id, data)
    } catch {}
  }
  const locked = (id, fn) => {
    const old = locks.get(id) ?? Promise.resolve(),
      current = old.catch(() => {}).then(fn)
    locks.set(id, current)
    void current
      .finally(() => {
        if (locks.get(id) === current) locks.delete(id)
      })
      .catch(() => {})
    return current
  }
  async function useLog(id, fn, optional = false) {
    const loc = ws.location(id),
      log = await loc.read(optional)
    return log ? withResource(log, (l) => fn(loc, l)) : null
  }
  const inOwner = (x) => !closed && owners.get(x.id) === x && !x.signal.aborted
  function assertOwner(x) {
    if (!inOwner(x)) fail('GOAL_OWNER_NOT_ATTACHED', '原目標執行已停止。')
  }
  function summary(x) {
    if (!x) return null
    return { ...x.owner.view(), waitingFor: x.hint ?? null }
  }
  const announce = (x) => safelyEmit(x.id, summary(x))
  function hint(x, v) {
    if (x.hint !== v) {
      x.hint = v
      announce(x)
    }
  }
  async function inspect(id, expectedBirth) {
    const current = owners.get(id)
    return useLog(
      id,
      async (loc, l) => {
        const birth = l.records()[0].digest
        if (expectedBirth !== undefined && birth !== expectedBirth)
          fail('GOAL_SOURCE_CHANGED', '原始會話已變更。')
        if (current?.birth === birth) return summary(current)
        const result = await ws.goalRuns.inspect(id, birth)
        if (result?.phase === 'verifying' && result.completion) {
          const proof = await loc.goalPort(l).lookup(result.completion.commandId)
          if (
            proof?.type === 'complete' &&
            proof.actor === 'host' &&
            proof.expected.id === result.goalId &&
            equal(proof.evidence, result.completion.evidence)
          )
            return {
              ...result,
              phase: 'complete',
              owned: false,
              reconciled: true,
              requiresResume: false,
              last: result.completion.last,
              reason: proof.evidence[0],
            }
        }
        return result ? { ...result, requiresResume: !result.owned && !terminal.has(result.phase) } : null
      },
      true,
    )
  }
  function clearPermit(x) {
    if (x.owner.permit) x.owner.permit.controller.abort()
    x.owner.permit = null
  }
  async function release(x) {
    clearPermit(x)
    x.unwatch?.()
    x.unwatch = null
    try {
      await x.owner.close()
    } finally {
      if (owners.get(x.id) === x) owners.delete(x.id)
    }
  }
  async function phase(x, status, details = {}) {
    await x.owner.write((d) => {
      assertOwner(x)
      return {
        type: 'phase',
        phase: status,
        runId: d.state.runId,
        goalId: d.state.goalId,
        round: d.state.round,
        ...details,
      }
    })
    x.hint = null
    announce(x)
    if (terminal.has(status)) {
      try {
        await release(x)
        safelyEmit(x.id, { ...x.owner.view(), owned: false, waitingFor: null })
      } catch (e) {
        safelyEmit(x.id, {
          ...x.owner.view(),
          phase: 'blocked',
          owned: false,
          issue: 'GOAL_RELEASE_UNCONFIRMED',
          reason: '目標已禁止繼續派送，原持有人釋放結果待核對。',
        })
        throw e
      }
    }
  }
  // A human steer only counts once committed into this turn's model context.
  // Standalone messages have their own turns and can narrow a live plan
  // without being consumed or cancelled by the Goal driver.
  function redirected(x, snapshot, input) {
    const steer = input?.start && snapshot.steering?.findLast(row =>
      row.inputId === input.inputId && row.start === input.start && row.admitted > x.openedThrough &&
      row.origin?.kind === 'human' && row.status === 'applied')
    const message = snapshot.inputs.findLast(row =>
      row.admitted > x.openedThrough && row.origin?.kind === 'human' && row.status !== 'cancelled' &&
      (host.holdRequested?.(row.text) || host.continuationRequested?.(row.text)))
    const latest = (message?.admitted ?? 0) > (steer?.admitted ?? 0) ? message : steer
    return !!latest && !host.continuationRequested?.(latest.text)
  }
  async function stateOf(x, includeInput = false, allowExhausted = false) {
    return useLog(x.id, async (loc, log) => {
      if (log.records()[0].digest !== x.birth) fail('GOAL_SOURCE_CHANGED', '會話已被替換，沒有動到新的會話。')
      const domain = loc.goalPort(log),
        meta = await domain.state(),
        g = meta.goal,
        s = x.owner.data.state
      if (g?.ref.id !== s.goalId || g.objective !== s.objective || meta.controlRevision !== s.controlRevision)
        fail('GOAL_CHANGED', '目標已修改，請核對後再開始。')
      if (g.status !== 'active' && !(allowExhausted && g.status === 'budget-exhausted'))
        fail(
          g.status === 'budget-exhausted' ? 'GOAL_BUDGET_EXHAUSTED' : 'GOAL_NOT_ACTIVE',
          '目標已暫停、完成或達到預算。',
        )
      if (!includeInput) return g
      const snapshot = openTextEventHistory(log),
        active = snapshot.inputs.filter(unfinished),
        input = s.current ? snapshot.inputs.find((i) => i.inputId === s.current) : undefined
      return { g, input, active, redirected: redirected(x, snapshot, input), proposal: !!log.header().proposal }
    })
  }
  async function settleCosts(x) {
    return useLog(x.id, async (loc, log) => {
      if (log.records()[0].digest !== x.birth) fail('GOAL_SOURCE_CHANGED', '會話來源不同。')
      return loc.goalCharges(log, x.owner, host.jobs)
    })
  }
  async function checkBudget(x, usage) {
    const g = await stateOf(x)
    if (g.budgetTokens != null) {
      if (g.usedTokens >= g.budgetTokens) fail('GOAL_BUDGET_EXHAUSTED', '目標用量已達設定的預算。')
      if (!usage.totals.complete || usage.aux.length)
        fail('GOAL_USAGE_UNCONFIRMED', '有無法核對的模型用量，未發出下一筆付費請求。')
    }
  }
  function humanAhead(x, active = []) {
    return (priorities.get(x.id) ?? 0) > 0 || active.some((i) => i.inputId !== x.owner.data.state.current)
  }
  function assertAdmission(x, inputId) {
    assertOwner(x)
    const s = x.owner.data.state
    if (
      x.controlPending ||
      s.current !== inputId ||
      s.phase !== 'reserved' ||
      !x.owner.permit ||
      x.owner.permit.inputId !== inputId
    )
      fail('GOAL_NO_LONGER_READY', '本次目標工作已變更。')
    if (humanAhead(x)) fail('GOAL_USER_INPUT_FIRST', '正在優先處理使用者訊息。')
  }
  function permit(x, r) {
    if (x.owner.permit?.inputId === r.inputId && !x.owner.permit.signal.aborted) return x.owner.permit
    clearPermit(x)
    const controller = new AbortController()
    return (x.owner.permit = {
      inputId: r.inputId,
      controller,
      signal: controller.signal,
      check: () => assertAdmission(x, r.inputId),
    })
  }
  async function observing(x, r, rows) {
    return useLog(x.id, async (loc, log) => {
      if (log.records()[0].digest !== x.birth) fail('GOAL_SOURCE_CHANGED', '目標原始會話已變更。')
      return loc.goalObservation(log, r.inputId, x.owner.data, rows)
    })
  }
  async function review(x, r, ob, report, purpose) {
    const s = x.owner.data.state,
      lookup = new Map(ob.evidence.map((e) => [e.id, e]))
    const refs = report?.evidence?.map((id) => lookup.get(id)).filter(Boolean) ?? []
    const precise = refs.some((e) => e.coverage?.kind === 'exact-bytes' || e.coverage?.kind === 'search-hit')
    const latest = precise
      ? ob.evidence.filter((e) => e.id.startsWith('job:')).slice(-6)
      : ob.evidence.filter((e) => e.id !== 'answer').slice(-16)
    const included = [...new Map([...latest, ...refs].map((e) => [e.id, e])).values()]
    const packet = {
      objective: s.objective,
      round: r.number,
      reported: report ?? null,
      finalAnswer: ob.evidence.find((e) => e.id === 'answer')?.summary ?? null,
      evidence: included.map(({ id, digest, summary, usable, coverage }) => ({
        id,
        digest,
        ...(id !== 'answer' && { summary }),
        usable,
        ...(coverage && { coverage }),
      })),
      jobs: ob.jobs,
    }
    if (s.phase !== 'verifying')
      await phase(x, 'verifying', {
        reason: purpose === 'completion' ? '正在核對完成依據。' : '正在核對本輪結果。',
      })
    const authorize = async (stage) => {
      assertOwner(x)
      if ((await stateOf(x, true)).redirected) {
        x.dirty = true
        fail('GOAL_USER_INPUT_FIRST', '使用者已更新指示，停止原核對。')
      }
      if (x.controlPending || (stage !== 'dispatch' && humanAhead(x)))
        fail('GOAL_USER_INPUT_FIRST', '先處理已到達的使用者訊息。')
    }
    x.owner.reviewSignal = x.signal
    let checked
    try {
      checked = await ws.modelWork.reviewGoal(
        x.id,
        {
          birth: x.birth,
          selection: s.anchor.selection,
          fingerprint: s.anchor.fingerprint,
          packet,
          purpose,
          parentCall: {
            inputId: r.inputId,
            start: ob.input.start,
            request: ob.end.revision,
            callId: 'goal-check-' + purpose,
          },
          maxRequestBytes: host.maxRequestBytes,
          maxOutputTokens: host.maxOutputTokens,
          authorize,
        },
        host.jobs,
        x.signal,
      )
    } catch (error) {
      // A failed review can still end a paid physical attempt. Apply its
      // original receipt before selecting the durable stop reason.
      if (inOwner(x) && !x.controlPending) await checkBudget(x, await settleCosts(x))
      throw error
    } finally {
      x.owner.reviewSignal = null
    }
    assertOwner(x)
    return checked
  }
  async function pauseRedirected(x, input) {
    clearPermit(x)
    await settleCosts(x)
    await phase(x, 'paused', {
      code: 'GOAL_USER_REDIRECTED',
      reason: '使用者已更新指示，原目標已暫停。',
      clear: true,
      ...(input && { last: { number: x.owner.data.state.round, inputId: input.inputId, status: input.status } }),
    })
    return false
  }
  async function processRound(x, r, source) {
    const s = x.owner.data.state
    if (humanAhead(x, source.active)) {
      hint(x, 'user-input')
      return false
    }
    clearPermit(x)
    const costs = await settleCosts(x)
    if (source.g.budgetTokens != null) await checkBudget(x, costs)
    if (source.input.status !== 'completed') {
      const code = source.input.code
      await phase(x, code === 'GOAL_BUDGET_EXHAUSTED' ? 'budget-exhausted' : 'blocked', {
        code: code ?? 'GOAL_ROUND_INTERRUPTED',
        reason:
          code === 'TOOL_REPEAT_NO_PROGRESS' && source.input.component === 'session'
            ? '同一批唯讀工具連續五次傳回相同結果。這一輪已停止派送。背景工作的結果仍可從原收據查看，可補充方向後再恢復目標。'
            : '原回合未成功結束 · ' + (code ?? source.input.status),
        clear: true,
        last: { number: r.number, inputId: r.inputId, status: source.input.status },
      })
      return false
    }
    const ob = await observing(x, r, costs.rows)
    if (!ob.end || ob.end.type !== 'turn/end') fail('GOAL_SOURCE_CHANGED', '無法核對回合結束收據。')
    const last = { number: r.number, inputId: r.inputId, status: 'completed', end: ob.end.revision }
    let report = ob.report,
      verified = null
    if (s.phase === 'waiting' && s.wait?.length) {
      if (s.wait.some((id) => ob.jobs.some((j) => j.id === id && j.owned && j.status === 'running'))) {
        hint(x, 'background-job')
        return false
      }
      if (!report && s.last?.report) report = s.last.report
    }
    if (!report) {
      verified = await review(x, r, ob, null, 'missing-report')
      report = verified.report
    }
    let decision = assessGoalRound(report, { evidence: ob.evidence, jobs: ob.jobs, previous: s.progress })
    if (decision.status === 'verify-completion' && ob.jobs.some((j) => j.status === 'running' && j.owned)) {
      const ids = ob.jobs.filter((j) => j.status === 'running' && j.owned).map((j) => j.id)
      await phase(x, 'waiting', {
        reason: '正在等候這個目標啟動的工作完成。',
        wait: ids,
        last: { ...last, report },
      })
      return false
    }
    if (decision.status === 'verify-completion' && !verified) {
      verified = await review(x, r, ob, report, 'completion')
      decision = assessGoalRound(verified.report, {
        evidence: ob.evidence,
        jobs: ob.jobs,
        previous: s.progress,
      })
    }
    if (verified) {
      last.reviewJob = verified.jobId
      await settleCosts(x)
    }
    assertOwner(x)
    const current = await stateOf(x, true, !!verified && decision.status === 'verify-completion')
    if (current.redirected) return pauseRedirected(x, current.input)
    if (x.controlPending || humanAhead(x, current.active)) {
      hint(x, 'user-input')
      return false
    }
    if (current.input?.status !== 'completed' || current.input.start !== ob.input.start)
      fail('GOAL_SOURCE_CHANGED', '已核對的回合不再相符。')
    const thisRound = ob.evidence.filter(
      (e) =>
        e.usable &&
        (e.id.startsWith('round:' + r.number + '/tool:') ||
          e.id.startsWith('job:') ||
          (e.id === 'answer' && report.evidence?.includes('answer'))),
    )
    const newEvidence = [
      ...new Set(thisRound.map((e) => e.digest).filter((d) => !x.owner.data.progressDigests.has(d))),
    ]
    const noEvidence =
      decision.status === 'continue' && !newEvidence.length ? (s.progress?.noEvidence ?? 0) + 1 : 0
    if (decision.status === 'continue' && noEvidence >= 3)
      decision = {
        ...decision,
        status: 'blocked',
        reason: '連續三輪沒有新增可核對的工具結果、工作收據或明確交付的內容。',
      }
    const progress = { fingerprint: decision.fingerprint, repeat: decision.repeat, noEvidence }
    const evidence = [...new Map([...thisRound, ...(decision.evidence ?? [])].map((e) => [e.id, e])).values()]
      .map((e) => ({ ...e, id: e.id === 'answer' ? 'round:' + r.number + '/answer' : e.id }))
      .filter((e) => x.owner.data.evidence.get(e.id)?.digest !== e.digest)
    if (decision.status === 'verify-completion') {
      if (!verified) fail('GOAL_VERIFICATION_REQUIRED', '缺少獨立完成核對。')
      const finalOb = await observing(
        x,
        r,
        await host.jobs.forGoal(x.id, x.birth, x.owner.data.roundsByGoal.get(s.goalId)),
      )
      if (
        decision.evidence.some(
          (e) => !finalOb.evidence.some((v) => v.id === e.id && v.usable && v.digest === e.digest),
        )
      )
        fail('GOAL_EVIDENCE_CHANGED', '完成依據已改變，未結案。')
      const proof = decision.evidence.map((e) => e.id + ' · ' + e.digest + ' · ' + e.summary)
      const completion = {
        commandId: 'verified-' + s.runId + '-' + r.number,
        controlRevision: s.controlRevision,
        evidence: [decision.reason, ...proof],
        facts: decision.evidence,
        last,
      }
      await phase(x, 'verifying', { reason: '正在保存核對結果。', completion })
      x.finishing = true
      try {
        await useLog(x.id, (loc, log) => {
          assertOwner(x)
          if (humanAhead(x) || x.controlPending) fail('GOAL_USER_INPUT_FIRST', '先處理使用者訊息。')
          return loc
            .goalPort(log)
            .finish(s.goalId, s.objective, s.controlRevision, completion.commandId, completion.evidence)
        })
        await phase(x, 'complete', { reason: decision.reason, last, evidence, progress, clear: true })
      } finally {
        x.finishing = false
      }
      return false
    }
    if (decision.status === 'blocked') {
      await phase(x, 'blocked', {
        reason: decision.reason,
        code: 'GOAL_STEP_BLOCKED',
        last,
        evidence,
        progress,
        clear: true,
      })
      return false
    }
    if (decision.status === 'wait') {
      await phase(x, 'waiting', {
        reason: decision.reason,
        wait: decision.jobIds,
        nextAction: decision.nextAction,
        last: { ...last, report },
      })
      return false
    }
    await phase(x, 'ready', {
      reason: decision.reason,
      nextAction: decision.nextAction,
      last,
      evidence,
      progress,
      newEvidence,
      clear: true,
    })
    return true
  }
  async function tick(x) {
    assertOwner(x)
    if (x.controlPending) return false
    const s = x.owner.data.state,
      source = await stateOf(x, true, !!s.current)
    assertOwner(x)
    if (terminal.has(s.phase)) return false
    // Let the live round answer the new direction. Once it ends, no old
    // report or missing-report review can authorize further work.
    if (source.redirected && (!source.input || !unfinished(source.input)))
      return pauseRedirected(x, source.input)
    if (source.g.status === 'budget-exhausted' && (!source.input || source.input.status === 'queued'))
      fail('GOAL_BUDGET_EXHAUSTED', '目標用量已達設定的預算。')
    if (s.current) {
      const r = x.owner.data.rounds.get(s.current)
      if (source.input) {
        if (unfinished(source.input)) {
          if (!host.isLocal(x.id, s.current)) {
            if (
              source.input.status === 'queued' &&
              x.recovering &&
              host.recoverQueued &&
              !humanAhead(x, source.active)
            ) {
              await host.recoverQueued(x.id, r, s.anchor, permit(x, r))
              x.recovering = false
              return false
            }
            if (source.input.status === 'started')
              fail('GOAL_ORIGINAL_TURN_UNCONFIRMED', '原回合仍缺少終止收據，沒有重送。')
            hint(x, 'queued')
            return false
          }
          hint(x, source.input.status === 'queued' ? 'queued' : 'running')
          return false
        }
        return processRound(x, r, source)
      }
      if (
        s.phase !== 'reserved' ||
        [...x.owner.data.dispatches.values()].some((c) => c.inputId === r.inputId)
      )
        fail('GOAL_ROUND_UNCONFIRMED', '原回合已有不完整的派送紀錄，請先核對。')
      if (humanAhead(x, source.active)) {
        hint(x, 'user-input')
        return false
      }
      const ticket = permit(x, r)
      await host.submit(x.id, r, s.anchor, ticket)
      hint(x, 'running')
      return false
    }
    if (humanAhead(x, source.active)) {
      hint(x, 'user-input')
      return false
    }
    const usage = await settleCosts(x)
    await checkBudget(x, usage)
    assertOwner(x)
    const number = s.round + 1
    const r = {
      number,
      inputId: goalRoundInputId({ birth: x.birth, runId: s.runId, goalId: s.goalId, round: number }),
      text: roundText(s, number),
    }
    await x.owner.write((d) => {
      assertOwner(x)
      if (x.controlPending || humanAhead(x)) fail('GOAL_USER_INPUT_FIRST', '先處理使用者訊息。')
      if (d.state.phase !== 'ready' || d.state.round !== s.round)
        fail('GOAL_STATE_CHANGED', '目標回合已變更。')
      return { type: 'reserve', runId: s.runId, goalId: s.goalId, round: r }
    })
    announce(x)
    return true
  }
  function wake(id) {
    const x = owners.get(id)
    if (!x || !inOwner(x)) return
    x.dirty = true
    if (x.pumping) return
    x.pumping = Promise.resolve()
      .then(async () => {
        do {
          x.dirty = false
          while (inOwner(x) && (await tick(x))) {}
        } while (inOwner(x) && x.dirty)
      })
      .catch(async (e) => {
        if (!inOwner(x) || x.controlPending) return
        if (e.code === 'GOAL_USER_INPUT_FIRST') {
          hint(x, 'user-input')
          return
        }
        const code = e.code ?? 'GOAL_ROUND_UNCONFIRMED'
        try {
          await phase(x, code === 'GOAL_BUDGET_EXHAUSTED' ? 'budget-exhausted' : 'blocked', {
            code,
            reason: e.publicMessage ?? '無法核對下一步，沒有重送模型請求。',
          })
        } catch {
          await release(x).catch(() => {})
          safelyEmit(id, { ...x.owner.view(), owned: false, issue: code })
        }
      })
      .finally(() => {
        x.pumping = null
        if (x.dirty && inOwner(x) && !x.controlPending) wake(id)
      })
  }
  async function takeOwner(id, birth) {
    try {
      return await ws.goalRuns.open(id, birth, { exclusive: true })
    } catch (e) {
      if (e.name === 'SessionLockConflictError' || e.code === 'SESSION_LOCK_CONFLICT')
        fail('GOAL_RUN_OWNED_ELSEWHERE', '另一個主機仍持有此目標，沒有接手。')
      throw e
    }
  }
  async function start(id, p) {
    const fields = (v, allowed) =>
      v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => allowed.includes(k))
    if (
      !fields(p, ['operationId', 'expected', 'selection', 'mode', 'approval', 'resume']) ||
      !explicit(p.operationId) ||
      !fields(p.expected, ['sessionId', 'id', 'revision']) ||
      p.expected.sessionId !== id ||
      typeof p.expected.id !== 'string' ||
      !p.expected.id ||
      !Number.isSafeInteger(p.expected.revision) ||
      p.expected.revision < 1 ||
      !fields(p.selection, ['model', 'profile', 'reasoningEffort']) ||
      typeof p.selection.model !== 'string' ||
      !p.selection.model.trim() ||
      !(
        p.selection.profile === null ||
        (typeof p.selection.profile === 'string' && p.selection.profile.trim())
      ) ||
      (p.selection.reasoningEffort !== undefined && typeof p.selection.reasoningEffort !== 'string') ||
      !['read', 'proposal'].includes(p.mode) ||
      (p.resume != null &&
        (!fields(p.resume, ['runId', 'version']) ||
          !explicit(p.resume.runId) ||
          !Number.isSafeInteger(p.resume.version) ||
          p.resume.version < 1))
    )
      fail('INVALID_GOAL_START', '請明確選擇目標、模型與工作範圍。')
    const digest = goalDigest([
      [p.expected.sessionId, p.expected.id, p.expected.revision],
      [p.selection.profile, p.selection.model, p.selection.reasoningEffort ?? null],
      p.mode,
      p.approval ?? 'scoped',
      p.resume ? [p.resume.runId, p.resume.version] : null,
    ])
    // A stop must be able to interrupt route resolution even before a local
    // owner exists. Only starts already received for the same run are revoked.
    const stopped = Promise.withResolvers()
    const pending = {
      id,
      runId: p.resume?.runId ?? p.operationId,
      cancelled: false,
      stop() {
        pending.cancelled = true
        stopped.resolve()
      },
    }
    const checkStart = () => {
      if (closed) fail('GOAL_RUN_CLOSED', '目標執行主機已關閉。')
      if (pending.cancelled) fail('GOAL_RESUME_REQUIRED', '原執行已停止，請重新核對最新紀錄。')
    }
    pendingStarts.add(pending)
    return locked(id, async () => {
      checkStart()
      const startInfo = await useLog(id, async (loc, log) => ({
        birth: log.records()[0].digest,
        openedThrough: log.records().length - 1,
        domain: await loc.goalPort(log).state(),
        proposal: !!log.header().proposal,
      }))
      const { birth, domain } = startInfo
      function recover(d, owned) {
        const known = d.operations.get(p.operationId)
        if (!known) return
        if (known.requestDigest !== digest)
          fail('GOAL_START_CONFLICT', '同一啟動身分已用於不同的目標或設定。')
        return known.runId === d.state.runId
          ? { ...d.state, owned, version: d.events }
          : { runId: known.runId, owned: false, phase: 'superseded' }
      }
      async function original(prior) {
        const latest = await inspect(id, birth)
        return latest?.runId === prior.runId ? latest : { ...prior, phase: 'superseded', owned: false }
      }
      const prior = await ws.goalRuns.read(id, birth, recover)
      if (prior) return original(prior)
      if (owners.has(id)) fail('GOAL_ALREADY_RUNNING', '這個會話已有正在維護的目標。')
      if (!equal(domain.goal?.ref, p.expected) || domain.goal.status !== 'active')
        fail('GOAL_NOT_ACTIVE', '請重新讀取並啟用目標。')
      checkStart()
      const selected = await Promise.race([host.resolve(p.selection, id, p.mode, p.approval), stopped.promise])
      checkStart()
      if (!selected?.fingerprint) fail('GOAL_MODEL_UNVERIFIABLE', '這條模型路由無法核對；未啟動持續工作。')
      const anchor = {
        birth,
        selection: {
          profile: selected.profile ?? null,
          model: selected.model,
          ...(selected.reasoningEffort !== undefined && { reasoningEffort: selected.reasoningEffort }),
        },
        fingerprint: selected.fingerprint,
        mode: p.mode,
        approval: p.approval ?? 'scoped',
        reviewPolicy: selected.reviewPolicy ?? null,
      }
      if (p.mode === 'proposal' && !startInfo.proposal)
        fail('GOAL_PROPOSAL_REQUIRED', '這個會話沒有可使用的 Git 提案。')
      const owner = await takeOwner(id, birth)
      const controller = new AbortController(),
        x = {
          id,
          birth,
          openedThrough: startInfo.openedThrough,
          owner,
          controller,
          signal: controller.signal,
          hint: null,
          controlPending: false,
          dirty: false,
          pumping: null,
          recovering: !!p.resume,
        }
      try {
        const duplicate = recover(owner.data, true)
        if (duplicate) {
          await owner.close()
          return original(duplicate)
        }
        const latest = await useLog(id, (loc, l) => loc.goalPort(l).state())
        if (!equal(latest.goal?.ref, p.expected) || latest.controlRevision !== domain.controlRevision)
          fail('GOAL_CHANGED', '目標在啟動前已變更。')
        const old = owner.data.state,
          same = old && old.goalId === domain.goal.ref.id
        if (same && (!p.resume || p.resume.runId !== old.runId || p.resume.version !== owner.data.events))
          fail('GOAL_RESUME_REQUIRED', '請從原執行紀錄核對並恢復。')
        if (p.resume && !same) fail('GOAL_CHANGED', '指定恢復的執行不屬於目前目標。')
        const activeRound = same && old.current ? owner.data.rounds.get(old.current) : null
        let keep = !!activeRound
        if (activeRound) {
          const input = await useLog(id, (_, l) => findTextJournalInput(l, activeRound.inputId))
          if (input?.status === 'started')
            fail('GOAL_ORIGINAL_TURN_UNCONFIRMED', '原回合未確認終止。請先在原會話核對中斷，不能重新派送。')
          if (input && !unfinished(input) && input.status !== 'completed') keep = false
          // The journal can reorder object keys, including those inside selection.
          if (keep && !isDeepStrictEqual(old.anchor, anchor))
            fail('GOAL_ORIGINAL_ROUTE_REQUIRED', '有待核對的原回合，請使用原模型及範圍。')
        }
        const state = {
          sessionId: id,
          birth,
          runId: same ? old.runId : p.operationId,
          goalId: domain.goal.ref.id,
          controlRevision: domain.controlRevision,
          objective: domain.goal.objective,
          anchor,
          phase: keep ? (old.phase === 'waiting' ? 'waiting' : 'reserved') : 'ready',
          round: same ? old.round : 0,
          current: keep ? old.current : null,
          reason: null,
          code: null,
          wait: keep ? old.wait : [],
          nextAction: same ? old.nextAction : null,
          last: same ? old.last : null,
          progress: keep ? old.progress : null,
        }
        await owner.write(() => {
          checkStart()
          return {
            type: same ? 'resume' : 'start',
            operationId: p.operationId,
            requestDigest: digest,
            request: {
              expected: p.expected,
              selection: p.selection,
              mode: p.mode,
              approval: p.approval ?? 'scoped',
              resume: p.resume ?? null,
            },
            state,
          }
        })
        checkStart()
        owners.set(id, x)
        const changed = () => {
          if (!inOwner(x) || x.controlPending || x.finishing) return
          x.watchDirty = true
          if (x.watching) return
          x.watching = (async () => {
            do {
              x.watchDirty = false
              const current = await useLog(id, (loc, l) =>
                l.records()[0].digest === birth ? loc.goalPort(l).state() : null,
              )
              if (!inOwner(x) || x.controlPending || x.finishing) return
              if (!current || current.controlRevision !== owner.data.state.controlRevision) {
                await locked(id, () =>
                  inOwner(x) && !x.controlPending && !x.finishing
                    ? stopInstance(
                        x,
                        current?.goal?.status === 'complete' ? 'complete' : 'paused',
                        '原目標已由另一個入口變更。',
                        'GOAL_SOURCE_CONTROL',
                      )
                    : undefined,
                )
                return
              }
            } while (x.watchDirty && inOwner(x))
          })()
            .catch(() => {
              if (inOwner(x)) wake(id)
            })
            .finally(() => {
              x.watching = null
              if (x.watchDirty && inOwner(x)) changed()
            })
        }
        x.unwatch = await useLog(id, (loc, l) => {
          const failed = () => {
              if (inOwner(x)) wake(id)
            },
            stopDomain = loc.goalPort(l).observe(changed, failed)
          try {
            const stopSession = loc.watchGoalActivity(() => {
              if (inOwner(x) && (x.hint === 'user-input' || x.hint === 'queued')) wake(id)
            }, failed)
            return () => {
              stopDomain()
              stopSession()
            }
          } catch (e) {
            stopDomain()
            throw e
          }
        })
        checkStart()
        announce(x)
        wake(id)
        return summary(x)
      } catch (e) {
        if (owners.get(id) === x) owners.delete(id)
        x.unwatch?.()
        await owner.close().catch(() => {})
        throw e
      }
    }).finally(() => pendingStarts.delete(pending))
  }
  // A second stop on an already detached run must advance its durable
  // version too. A resume sent later with the previous version is stale.
  async function stopDetached(id, runId) {
    return useLog(id, async (loc, log) => {
      const birth = log.records()[0].digest
      const prior = await ws.goalRuns.read(id, birth, d => d.state)
      if (!prior) return
      if (prior.runId !== runId) fail('GOAL_CHANGED', '目前執行已變更。')
      const { goal } = await loc.goalPort(log).state()
      if (prior.phase === 'complete' || goal?.ref.id !== prior.goalId || goal.status === 'complete') return
      const owner = await takeOwner(id, birth)
      try {
        await owner.write(({ state }) => {
          if (state?.runId !== runId || state.goalId !== prior.goalId)
            fail('GOAL_CHANGED', '目前執行已變更。')
          if (state.phase === 'complete') return
          return {
            type: 'phase', runId, goalId: state.goalId, round: state.round,
            phase: 'paused', reason: '使用者停止了這個目標回合。', code: 'GOAL_OPERATOR_STOP',
            wait: state.wait, nextAction: state.nextAction, completion: state.completion,
          }
        })
      } finally {
        await owner.close()
      }
      safelyEmit(id, { ...owner.view(), owned: false, waitingFor: null })
    }, true)
  }
  function revoke(x) {
    x.controlPending = true
    x.controller.abort()
    clearPermit(x)
  }
  async function stopInstance(x, status, reason, code) {
    revoke(x)
    const current = x.owner.data.state.current
    let stopIssue
    if (current)
      try {
        await host.cancelOwned?.(x.id, current)
      } catch (e) {
        stopIssue = e.code ?? 'GOAL_STOP_UNCONFIRMED'
      }
    await x.pumping
    if (owners.get(x.id) !== x) return
    try {
      await settleCosts(x)
    } catch {}
    try {
      await x.owner.write((d) => ({
        type: 'phase',
        runId: d.state.runId,
        goalId: d.state.goalId,
        round: d.state.round,
        phase: status,
        reason: stopIssue ? '後續派送已暫停；原回合的停止結果待核對。' : reason,
        code: stopIssue ?? code,
      }))
    } finally {
      try {
        await release(x)
      } finally {
        safelyEmit(x.id, {
          ...x.owner.view(),
          owned: false,
          ...(x.owner.closed &&
            x.owner.data.state.phase !== status && { phase: 'blocked', issue: 'GOAL_STOP_UNCONFIRMED' }),
        })
      }
    }
  }
  async function edit(id, command, write) {
    const x = owners.get(id)
    if (!x || x.owner.data.state.goalId !== command?.expected?.id) return write()
    x.controlPending = true
    try {
      const g = await write()
      if (['pause', 'change', 'complete', 'clear'].includes(command.type))
        await stopInstance(
          x,
          g?.status === 'complete' ? 'complete' : 'paused',
          command.type === 'clear' ? '使用者已移除目標。' :
            command.type === 'change' ? '目標已修改，可重新核對後開始。' : '使用者已結束或暫停持續工作。',
          'GOAL_OPERATOR_CONTROL',
        )
      return g
    } finally {
      x.controlPending = false
      wake(id)
    }
  }
  return {
    start,
    inspect,
    edit,
    wake,
    lookup: (id, op) =>
      useLog(
        id,
        async (_loc, l) => {
          const birth = l.records()[0].digest,
            opRecord = await ws.goalRuns.read(id, birth, (d) => d.operations.get(op))
          if (!opRecord) return null
          const latest = await inspect(id, birth)
          return {
            ...opRecord,
            owned: latest?.runId === opRecord.runId && latest.owned,
            phase: latest?.runId === opRecord.runId ? latest.phase : 'superseded',
          }
        },
        true,
      ),
    ownsInput: (id, inputId) =>
      typeof inputId === 'string' && owners.get(id)?.owner.data.state?.current === inputId,
    permitsControl(id, inputId, birth) {
      const x = owners.get(id)
      return (
        !!x &&
        inOwner(x) &&
        !x.controlPending &&
        x.birth === birth &&
        x.owner.data.state.phase === 'reserved' &&
        x.owner.data.state.current === inputId &&
        x.owner.permit?.inputId === inputId &&
        !x.owner.permit.signal.aborted
      )
    },
    usesProposal: (id) => owners.get(id)?.owner.data.state?.anchor?.mode === 'proposal',
    userPending(id) {
      priorities.set(id, (priorities.get(id) ?? 0) + 1)
      return () => {
        const n = (priorities.get(id) ?? 1) - 1
        if (n) priorities.set(id, n)
        else priorities.delete(id)
        wake(id)
      }
    },
    async stop(id, runId) {
      const x = owners.get(id)
      const target = runId ?? x?.owner.data.state.runId
      if (!target) return
      if (x && x.owner.data.state.runId !== target) fail('GOAL_CHANGED', '目前執行已變更。')
      for (const pending of pendingStarts)
        if (pending.id === id && pending.runId === target) pending.stop()
      if (x) revoke(x)
      await locked(id, () => {
        const current = owners.get(id)
        if (!current) return stopDetached(id, target)
        if (current !== x || current.owner.data.state.runId !== target)
          fail('GOAL_CHANGED', '目前執行已變更。')
        return stopInstance(current, 'paused', '使用者停止了這個目標回合。', 'GOAL_OPERATOR_STOP')
      })
    },
    async close() {
      closed = true
      for (const pending of pendingStarts) pending.stop()
      await Promise.allSettled([...locks.values()])
      await Promise.all(
        [...owners.values()].map((x) =>
          stopInstance(x, 'paused', '原主機已關閉；恢復前不會自動花費模型用量。', 'GOAL_HOST_CLOSED'),
        ),
      )
    },
  }
}

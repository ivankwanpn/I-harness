import { goalSources, goalToolKey } from './goal-sources.mjs'
import { readGoalRoundReport, describeGoalReportTool } from '@ih-neo/session-goal'
import { goalDigest, isGoalInput } from './goal-run-store.mjs'
import { localFailure } from './resource.mjs'
import { openGitProposal } from '@ih-neo/git-workspace'
const ignored = new Set([
  'find_tools',
  'tool_search',
  'search_tools',
  'get_tool_details',
  'report_goal_round',
  'read_goal_evidence',
  'read_session_goal',
  'ask_user_questions',
])
const short = (s, n = 1200) => (s.length <= n ? s : s.slice(0, n) + '… (' + s.length + ' characters)')
const success = new Set(['passed', 'completed'])
const versioned = new Set([
  'verify_types',
  'verify_tests',
  'verify_project_tests',
  'node_script',
  'project_shell',
])
function verifiedCommand(job) {
  const result = job.result
  const bound =
    job.kind === 'node_script'
      ? result?.recipe === 'node:script-v1' && result.entry === job.entry
      : result?.recipe === 'shell:command-v1' &&
        result.verified === true &&
        result.commandSha256 === job.commandSha256 &&
        job.lastInput?.confirmed !== false &&
        result.policyDigest === job.requestDigest
  return (
    bound &&
    result.verdict === 'passed' &&
    result.terminalReason === 'natural-exit' &&
    result.launched === true &&
    result.treeDrained === true &&
    result.exitCode === 0 &&
    result.streams?.stdout?.eof === true &&
    result.streams?.stderr?.eof === true &&
    result.revision === job.revision &&
    !!job.runtimeSha256 &&
    result.runtimeSha256 === job.runtimeSha256 &&
    !job.stopRequested &&
    !result.stopRequested &&
    !result.outputIssue
  )
}
export function goalJobView(row) {
  const proven =
    success.has(row.status) &&
    !row.lastObservedStatus &&
    (!['node_script', 'project_shell'].includes(row.kind) || verifiedCommand(row))
  const live =
    row.owned &&
    !row.lastObservedStatus &&
    !['failed', 'stopped', 'incomplete', 'unconfirmed', 'passed', 'completed'].includes(row.status)
  const material = {
    kind: row.kind,
    ...(row.kind === 'project_shell' && {
      commandSha256: row.commandSha256,
      policyDigest: row.result?.policyDigest,
      sourceSha256: row.result?.sourceSha256,
      runtimeSha256: row.runtimeSha256,
      streams: row.result?.streams,
    }),
    ...(row.kind === 'node_script' && {
      entry: row.entry,
      recipe: row.result?.recipe,
      sourceSha256: row.result?.sourceSha256,
      runtimeSha256: row.runtimeSha256,
      streams: row.result?.streams,
    }),
    ...(row.kind === 'verify_project_tests' && {
      script: row.script,
      packageDir: row.packageDir,
      recipe: row.result?.recipe,
      dependencySha256: row.result?.dependencySha256,
      runtimeSha256: row.result?.runtimeSha256,
    }),
    revision: row.revision,
    status: row.status,
    exitCode: row.result?.exitCode,
    verdict: row.result?.verdict,
    counts: row.result?.summary?.counts,
    checkedFiles: row.result?.checkedFiles,
    dependencyHash: row.result?.dependencies?.sha256,
    tests: row.result?.failures ?? row.result?.summary?.failures,
    diagnostics: row.result?.diagnostics,
    text: row.result?.text,
    code: row.code,
  }
  return {
    id: row.id,
    status: proven ? 'succeeded' : live ? 'running' : success.has(row.status) ? 'unconfirmed' : row.status,
    owned: proven || !!live,
    evidence: {
      id: 'job:' + row.id,
      digest: goalDigest(material),
      summary: short(JSON.stringify(material)),
      usable:
        proven &&
        row.purpose !== 'coding' &&
        !['find_references', 'prepare_test_dependencies'].includes(row.kind),
    },
  }
}
function* observedOperations(entries) {
  for (const record of entries) {
    if (!record.effects) yield record
    else for (const step of record.effects)
      yield { revision: record.revision, fact: step.result, nested: step.call }
  }
}

export function goalRoundObservation(log, inputId, data, rawJobs = []) {
  const info = data.rounds.get(inputId),
    sources = goalSources(log, data),
    entries = sources.entriesFor(inputId)
  if (!entries.length || info?.goalId !== data.state.goalId)
    return { input: null, report: null, evidence: [], jobs: [], end: null }
  const input = { inputId, start: null, answer: null, status: null }
  const evidence = new Map(
      [...data.evidence].filter(
        ([id]) => !id.startsWith('job:') && id !== 'answer' && !sources.isIndirect(id),
      ),
    ),
    requests = new Map()
  let report = null,
    end = null,
    lastEffect = 0,
    reportAt = 0
  let order = 0
  for (const { revision, fact: f, nested } of observedOperations(entries)) {
    order++
    if (f.type === 'turn/start') {
      input.start = revision
      input.status = 'started'
    }
    if (f.type === 'turn/end' && f.start === input.start) {
      input.answer = f.answer
      input.status = 'completed'
    }
    if (f.type === 'tool/request') for (const c of f.calls) requests.set(revision + '|' + c.id, c)
    if (
      f.type === 'turn/end' ||
      f.type === 'turn/failed' ||
      f.type === 'turn/stopped' ||
      f.type === 'turn/interrupted' ||
      f.type === 'input/cancelled'
    )
      end = { revision, type: f.type }
    if (f.type !== 'tool/result') continue
    const call = nested ?? requests.get(f.request + '|' + f.callId)
    if (!call) continue
    if (call.name === 'report_goal_round') {
      if (!f.errorCode) {
        try {
          const v = JSON.parse(f.content)
          if (v.recorded === true) {
            report = readGoalRoundReport(v.report) ?? null
            reportAt = order
          }
        } catch {}
      }
      continue
    }
    if (ignored.has(call.name) || sources.isIndirect(goalToolKey(info.number, f.request, f.callId))) continue
    lastEffect = order
    // A job acknowledgement identifies work; only its terminal receipt can attest completion.
    let v
    try {
      v = JSON.parse(f.content)
    } catch {}
    if (
      call.name.startsWith('start_') ||
      (v?.id &&
        typeof v.status === 'string' &&
        !(call.name.endsWith('_references') && v.kind === 'symbol-references' && v.status === 'completed'))
    )
      continue
    const key = goalToolKey(info.number, f.request, f.callId),
      usable = !f.errorCode
    const recorded = sources.evidence(key)
    const fileTool = ['read_file', 'search_text', 'find_references', 'read_references'].includes(call.name)
    const item = recorded ?? {
      id: key,
      digest: goalDigest([call.name, call.argumentsJson, f.errorCode ?? null, f.content]),
      label: call.name === 'apply_patch' ? 'Git 提案修改' : '工具 · ' + call.name,
      summary: short(call.name + ' ' + short(call.argumentsJson, 280) + ' → ' + short(f.content, 900)),
      usable: usable && !fileTool,
    }
    evidence.set(key, item)
  }
  if (report && reportAt < lastEffect) report = null
  for (const ref of new Set([...(report?.evidence ?? []), ...evidence.keys()])) {
    if (!/^(?:bytes:|hit:)/.test(ref) && !evidence.get(ref)?.source && !report?.evidence?.includes(ref))
      continue
    const confirmed = sources.evidence(ref)
    if (confirmed) evidence.set(ref, confirmed)
    else if (/^(?:bytes:|hit:)/.test(ref) || evidence.get(ref)?.source) evidence.delete(ref)
  }
  if (input.status === 'completed' && input.answer?.trim())
    evidence.set('answer', {
      id: 'answer',
      label: '本輪交付的回答',
      digest: goalDigest(input.answer),
      summary: short(input.answer, 4200),
      usable: true,
      coverage: {
        kind: 'delivered-answer',
        characters: input.answer.length,
        previewOnly: input.answer.length > 4200,
      },
    })
  const jobs = rawJobs
    .filter((j) => j.trigger !== 'goal-review' && j.trigger !== 'approval-review')
    .map(goalJobView)
  for (const j of jobs) evidence.set(j.evidence.id, j.evidence)
  return { input, end, report, evidence: [...evidence.values()], jobs: jobs.map(({ evidence, ...j }) => j) }
}
export async function verifiedGoalJobs(workspace, binding, rawJobs) {
  if (binding && rawJobs.some((j) => versioned.has(j.kind) && success.has(j.status))) {
    let revision
    try {
      revision = (await (await openGitProposal(workspace, binding)).status()).revision
    } catch {}
    rawJobs = rawJobs.map((j) =>
      versioned.has(j.kind) && success.has(j.status) && j.revision !== revision
        ? { ...j, status: 'stale-revision', owned: false }
        : j,
    )
  }
  return !binding
    ? rawJobs.map((j) =>
        ['node_script', 'project_shell'].includes(j.kind) && success.has(j.status)
          ? { ...j, status: 'unconfirmed', owned: false }
          : j,
      )
    : rawJobs
}
export async function verifiedGoalObservation(workspace, log, inputId, data, rawJobs = []) {
  return goalRoundObservation(
    log,
    inputId,
    data,
    await verifiedGoalJobs(workspace, log.header().proposal, rawJobs),
  )
}
export function goalRoundTools({ workspace, sessionId, inputId, log, owner, jobs, ensure }) {
  if (!owner || !isGoalInput(inputId) || !owner.permit || owner.permit.inputId !== inputId) return []
  const active = (ctx) => {
    ctx.signal.throwIfAborted()
    if (ctx.sessionId !== sessionId || ctx.inputId !== inputId || !ensure())
      throw localFailure('GOAL_RUN_INACTIVE', '這筆工具已失去目標回合的執行權。')
  }
  const def = describeGoalReportTool()
  const citationSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: {
      id: { type: 'string', description: 'Copy modelContext.goalEvidence.id from the original result.' },
      quote: { type: 'string', description: 'Exact recorded text, including whitespace.' },
      index: { type: 'integer', minimum: 0, description: 'Zero-based hit on the recorded result page.' },
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'Absolute UTF-8 byte offset for repeated quotes or byte ranges.',
      },
      bytes: { type: 'integer', minimum: 1, maximum: 8192 },
    },
  }
  const parameters = {
    ...def.parameters,
    properties: {
      ...def.parameters.properties,
      citations: {
        type: 'array',
        items: citationSchema,
        description:
          'For reads, add quote or both offset and bytes. For search or reference hits, add index. Use "answer" in evidence only for a deliverable in this reply.',
      },
    },
  }
  const forModel = (e) => ({
    id: e.id,
    label: e.label,
    summary: e.summary,
    usable: e.usable,
    ...(e.coverage && { coverage: e.coverage }),
  })
  const denied = (e) => ({
    errorCode: e.code ?? 'INVALID_GOAL_CITATION',
    content: e.publicMessage ?? 'The cited source could not be confirmed.',
  })
  return [
    {
      effect: 'read',
      requiresLiveAdmission: false,
      definition: { name: def.name, description: def.description, inputSchema: parameters },
      execute(raw, ctx) {
        active(ctx)
        const { citations, ...body } = raw
        let report = readGoalRoundReport(body)
        if (report && citations !== undefined) {
          if (!Array.isArray(citations) || !citations.length) return denied({})
          try {
            const sources = goalSources(log, owner.data)
            const chosen = citations.map((c) => sources.select(c).id)
            report = { ...report, evidence: [...new Set([...(report.evidence ?? []), ...chosen])] }
          } catch (e) {
            return denied(e)
          }
        }
        return report
          ? {
              content: JSON.stringify({
                recorded: true,
                report,
                note: 'Give the user the result now. The host checks this report after the turn commits.',
              }),
            }
          : {
              errorCode: 'INVALID_GOAL_ROUND_REPORT',
              content:
                'Give status and reason. Add nextAction for continue, owned jobIds for wait, or usable evidence for complete. If blocked, say why.',
            }
      },
    },
    {
      effect: 'read',
      requiresLiveAdmission: false,
      definition: {
        name: 'read_goal_evidence',
        description:
          'List goal evidence IDs and running jobs. Pass next as offset for more. Send citation alone to check a source. "answer" is this round’s final reply. Test claims need a terminal verification receipt.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { offset: { type: 'integer', minimum: 0 }, citation: citationSchema },
        },
      },
      async execute(args, ctx) {
        active(ctx)
        if (args.citation !== undefined) {
          if (Object.keys(args).length !== 1) return denied({})
          try {
            return { content: JSON.stringify(forModel(goalSources(log, owner.data).select(args.citation))) }
          } catch (e) {
            return denied(e)
          }
        }
        const offset = args.offset ?? 0
        if (!Number.isSafeInteger(offset) || offset < 0 || Object.keys(args).some((k) => k !== 'offset'))
          return { errorCode: 'INVALID_GOAL_EVIDENCE_PAGE', content: 'Supply a nonnegative offset.' }
        const d = owner.data,
          rows = jobs ? await jobs.forGoal(sessionId, d.state.birth, d.roundsByGoal.get(d.state.goalId)) : [],
          obs = await verifiedGoalObservation(workspace, log, inputId, d, rows)
        active(ctx)
        const all = obs.evidence.toReversed(),
          items = all.slice(offset, offset + 12)
        return {
          content: JSON.stringify({
            items: items.map(forModel),
            jobs: obs.jobs.filter((j) => j.status === 'running'),
            next: offset + items.length < all.length ? offset + items.length : null,
          }),
        }
      },
    },
  ]
}

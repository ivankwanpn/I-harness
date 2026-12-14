import { createHash } from 'node:crypto'

const reportStatuses = ['continue', 'wait', 'blocked', 'complete'] as const
type ReportStatus = (typeof reportStatuses)[number]

export interface GoalRoundReport {
  status: ReportStatus
  reason: string
  nextAction?: string
  evidence?: string[]
  jobIds?: string[]
}

export interface GoalRoundEvidence {
  id: string
  digest: string
  summary: string
  usable: boolean
}

export interface GoalRoundJob {
  id: string
  status: string
  owned: boolean
}

export interface GoalRoundProgress {
  fingerprint: string
  repeat: number
}

export interface GoalRoundContext {
  evidence: readonly GoalRoundEvidence[]
  jobs: readonly GoalRoundJob[]
  previous?: GoalRoundProgress
}

interface AssessmentDetails extends GoalRoundProgress {
  reason: string
  evidence?: readonly GoalRoundEvidence[]
  jobIds?: readonly string[]
}

type Decision =
  | { status: 'continue'; nextAction: string }
  | { status: 'wait'; nextAction?: string; jobIds: readonly string[] }
  | { status: 'blocked'; nextAction?: never }
  | { status: 'verify-completion'; nextAction?: never; evidence: readonly GoalRoundEvidence[] }

export type GoalRoundAssessment = AssessmentDetails & Decision

const reportKeys = new Set(['status', 'reason', 'nextAction', 'evidence', 'jobIds'])

function readText(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function readReferences(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined

  const references = new Set<string>()
  for (const item of value) {
    const reference = readText(item)
    if (!reference) return undefined
    references.add(reference)
  }
  return [...references]
}

export function readGoalRoundReport(raw: unknown): GoalRoundReport | undefined {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (Object.keys(value).some((key) => !reportKeys.has(key))) return undefined

  const status = reportStatuses.find((candidate) => candidate === value.status)
  const reason = readText(value.reason)
  if (!Object.hasOwn(value, 'status') || !Object.hasOwn(value, 'reason') || !status || !reason) {
    return undefined
  }

  const report: GoalRoundReport = { status, reason }
  if (Object.hasOwn(value, 'nextAction')) {
    const nextAction = readText(value.nextAction)
    if (!nextAction) return undefined
    report.nextAction = nextAction
  }
  for (const field of ['evidence', 'jobIds'] as const) {
    if (!Object.hasOwn(value, field)) continue
    const references = readReferences(value[field])
    if (!references) return undefined
    report[field] = references
  }
  return report
}

export function describeGoalReportTool() {
  const nonblank = { type: 'string', pattern: '\\S' } as const

  return {
    type: 'function',
    name: 'report_goal_round',
    description: 'Report the status of the current goal round using host-observed references.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'reason'],
      properties: {
        status: { type: 'string', enum: [...reportStatuses] },
        reason: { ...nonblank, description: 'Explain the status of this round.' },
        nextAction: {
          ...nonblank,
          description: 'A concrete follow-up for continue, or for a wait whose jobs have already succeeded.',
        },
        evidence: {
          type: 'array',
          items: nonblank,
          description:
            'Supply usable host evidence IDs for complete. Use answer only when the host supplied that reference.',
        },
        jobIds: {
          type: 'array',
          items: nonblank,
          description:
            'Host job IDs owned by this goal. Supply at least one running job or successful receipt for wait.',
        },
      },
    },
  } as const
}

function findUnique<T extends { id: string }>(observations: readonly T[], id: string): T | undefined {
  const matches = observations.filter((observation) => observation.id === id)
  return matches.length === 1 ? matches[0] : undefined
}

function isConcreteAction(action: string): boolean {
  const placeholder =
    /^(?:tbd|todo|n\/a|none|unknown|next(?: step)?|continue(?: working)?|keep going|proceed|try again|do (?:the )?next step)$/iu
  const normalized = action
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .replace(/[。.!?！？…]+$/u, '')
    .trim()
  const genericChinese =
    /^(?:繼續|继续|繼續工作|继续工作|下一步|待定|不清楚|再試一次|再试一次|照原計畫繼續|照原计划继续)$/u
  return /[\p{L}\p{N}]/u.test(normalized) && !placeholder.test(normalized) && !genericChinese.test(normalized)
}

function assessProgress(
  decision: Decision,
  reason: string,
  evidence: readonly GoalRoundEvidence[],
  jobIds: readonly string[],
  jobPhases: readonly string[],
  previous?: GoalRoundProgress,
): GoalRoundAssessment {
  const proposal = [
    decision.status,
    decision.nextAction?.replace(/\s+/gu, ' ') ?? '',
    [...new Set(evidence.map(({ digest }) => digest))].sort(),
    [...new Set(jobPhases)].sort(),
  ]
  const fingerprint = createHash('sha256').update(JSON.stringify(proposal)).digest('hex')
  const repeat =
    previous?.fingerprint === fingerprint && Number.isSafeInteger(previous.repeat) && previous.repeat > 0
      ? Math.min(previous.repeat + 1, Number.MAX_SAFE_INTEGER)
      : 1
  const details = {
    reason,
    fingerprint,
    repeat,
    ...(evidence.length ? { evidence } : {}),
    ...(jobIds.length ? { jobIds } : {}),
  }

  if (decision.status !== 'blocked' && repeat >= 3) {
    return {
      ...details,
      status: 'blocked',
      reason: 'The same proposal produced no new host evidence for three consecutive rounds.',
    }
  }
  return { ...details, ...decision }
}

export function assessGoalRound(raw: unknown, context: GoalRoundContext): GoalRoundAssessment {
  const report = readGoalRoundReport(raw)
  const evidence: GoalRoundEvidence[] = []
  const jobIds: string[] = []
  const runningJobIds: string[] = []
  const jobPhases: string[] = []

  const assess = (decision: Decision, reason: string) =>
    assessProgress(decision, reason, evidence, jobIds, jobPhases, context.previous)
  const block = (reason: string) => assess({ status: 'blocked' }, reason)

  if (!report) return block('A valid goal round report is required.')

  for (const id of report.evidence ?? []) {
    const observation = findUnique(context.evidence, id)
    if (!observation || observation.usable !== true || !readText(observation.digest)) {
      return block('The report references evidence the host cannot verify.')
    }
    evidence.push(observation)
  }
  for (const id of report.jobIds ?? []) {
    const job = findUnique(context.jobs, id)
    if (!job || job.owned !== true) {
      return block('The report references a job the host cannot verify as owned by this goal.')
    }
    if (job.status === 'running') {
      runningJobIds.push(id)
      jobPhases.push('running')
    } else if (job.status === 'succeeded' || job.status === 'completed') {
      jobPhases.push('succeeded')
    } else {
      return block('The report references a job without a running state or a successful receipt.')
    }
    jobIds.push(id)
  }

  const { status, reason, nextAction } = report
  if (status === 'blocked') return block(reason)
  if (status === 'complete') {
    if (!evidence.length) return block('Completion requires usable host evidence.')
    if (runningJobIds.length) return block('Completion references a job that is still running.')
    return assess({ status: 'verify-completion', evidence }, reason)
  }
  if (nextAction && !isConcreteAction(nextAction)) {
    return block('The report needs a concrete next action.')
  }
  if (status === 'wait') {
    if (!jobIds.length) return block('Waiting requires an observable job owned by this goal.')
    if (runningJobIds.length) {
      return assess(
        {
          status: 'wait',
          jobIds: runningJobIds,
          ...(nextAction ? { nextAction } : {}),
        },
        reason,
      )
    }
  }
  if (!nextAction) return block('The report needs a concrete next action.')
  return assess({ status: 'continue', nextAction }, reason)
}

export interface GoalRoundLocation {
  birth: string | number
  runId: string
  goalId: string
  round: number
}

export function goalRoundInputId({ birth, runId, goalId, round }: GoalRoundLocation): string {
  if (typeof birth === 'number' && !Number.isFinite(birth)) {
    throw new RangeError('Numeric birth must be finite.')
  }
  if (!Number.isSafeInteger(round) || round < 0) {
    throw new RangeError('Round must be a nonnegative safe integer.')
  }
  const tuple = JSON.stringify([birth, runId, goalId, round])
  return 'goal-round:' + createHash('sha256').update('ih-neo/goal-round/v1\0').update(tuple).digest('hex')
}

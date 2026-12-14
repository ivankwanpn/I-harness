import { createHash } from 'node:crypto'
import { oid, Refusal, stale } from './git-values.ts'
import type { ProposalBinding, ProposalCommand } from './index.ts'
import type { ReviewFileStatistics, ReviewStatistics } from './review-statistics.ts'

export type ProposalTurnStep = { parent: string; revision: string; operation: string }
export type ProposalTurnReviewRequest = {
  steps: readonly ProposalTurnStep[]
  path?: string
  version?: string
}
type TurnVersion = { source: 'proposal'; revision: string; version: string }
export type ProposalTurnReviewSummary = TurnVersion & {
  files: ReviewFileStatistics[]
  skippedNames: number
  statistics: ReviewStatistics
}
export type ProposalTurnReviewDetail = TurnVersion & { path: string; diff: string }

type ReadHead = (signal: AbortSignal) => Promise<{ revision: string; expected: string }>
type PrepareReview = (
  parent: string,
  revision: string,
  path: string | undefined,
  signal: AbortSignal,
) => Promise<{
  summary: TurnVersion & { skippedNames: number }
  counts?: { files: ReviewFileStatistics[]; statistics: ReviewStatistics }
  detail: () => Promise<ProposalTurnReviewDetail>
}>

const invalid = () => new Refusal('INVALID_TURN_REVIEW_REQUEST', '請提供依序排列的完整提案提交與操作識別碼。')
const unconfirmed = () => new Refusal('TURN_REVIEW_UNCONFIRMED', '無法在目前提案歷史中核對這個回合的提交。')
const changed = () => new Refusal('REVIEW_CHANGED', '請重新整理此回合的檢閱清單。')

// Copy all evidence before the first await. Neither ref expressions nor abbreviated IDs are accepted.
function copySteps(input: readonly ProposalTurnStep[], length: number) {
  if (!Array.isArray(input) || !input.length) throw invalid()
  const steps: ProposalTurnStep[] = []
  for (const item of input) {
    if (!item) throw invalid()
    const { parent, revision, operation } = item
    if (
      !oid(parent) ||
      parent.length !== length ||
      !oid(revision) ||
      revision.length !== length ||
      typeof operation !== 'string' ||
      !/^[a-f0-9]{64}$/.test(operation)
    )
      throw invalid()
    if (steps.length && steps.at(-1)!.revision !== parent) throw unconfirmed()
    steps.push({ parent, revision, operation })
  }
  return steps
}

// Only the binding's verified endpoints enter the walk. Omitting merges leaves a detectable gap.
async function verifyHistory(
  command: ProposalCommand,
  base: string,
  tip: string,
  steps: readonly ProposalTurnStep[],
  signal: AbortSignal,
) {
  const width = base.length
  let next = tip,
    index = steps.length - 1,
    partial = ''
  // rev-list emits "<commit> <parent>\n". Retain at most one partial row across chunks.
  function consume(chunk: Buffer) {
    const rows = (partial + chunk.toString('latin1')).split('\n')
    partial = rows.pop()!
    if (partial.length > 2 * width + 1) throw unconfirmed()
    for (const row of rows) {
      const parent = row.slice(width + 1)
      if (row.slice(0, width) !== next || row[width] !== ' ' || parent.length !== width || !oid(parent))
        throw unconfirmed()
      const step = steps[index]
      if (step && step.revision === next) {
        if (step.parent !== parent) throw unconfirmed()
        index--
      }
      next = parent
    }
  }
  await command(
    ['rev-list', '--first-parent', '--max-parents=1', '--parents', base + '..' + tip, '--'],
    { signal, ignoreGrafts: true, consume },
  )
  if (partial || next !== base || index !== -1) throw unconfirmed()
}

// Read only proven members of the bound history. Git frames each unformatted commit by byte length.
async function verifyOperations(
  command: ProposalCommand,
  steps: readonly ProposalTurnStep[],
  signal: AbortSignal,
) {
  const data = await command(['cat-file', '--batch'], {
    input: steps.map(({ revision }) => revision + '\n').join(''),
    signal,
    ignoreGrafts: true,
  })
  let offset = 0
  for (const { parent, revision, operation } of steps) {
    const lf = data.indexOf(10, offset)
    if (lf < 0) throw unconfirmed()
    const header = data.toString('latin1', offset, lf)
    const size = Number(header.split(' ')[2])
    const end = lf + 1 + size
    if (
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      header !== revision + ' commit ' + size ||
      data[end] !== 10
    )
      throw unconfirmed()
    const commit = data.subarray(lf + 1, end)
    const id = createHash(revision.length === 64 ? 'sha256' : 'sha1')
      .update('commit ' + size + '\0')
      .update(commit)
      .digest('hex')
    const boundary = commit.indexOf('\n\n')
    if (id !== revision || boundary < 0) throw unconfirmed()
    const parents = commit
      .toString('latin1', 0, boundary)
      .split('\n')
      .filter((line) => line.startsWith('parent '))
    if (parents.length !== 1 || parents[0] !== 'parent ' + parent) throw unconfirmed()
    // publishProposal writes one subject, one operation and an optional request digest.
    const message = commit.toString('latin1', boundary + 2)
    const marker =
      /^[^\0\r\n]+\n\nIH-Neo-Operation: ([a-f0-9]{64})\n(?:IH-Neo-Request: [a-f0-9]{64}\n)?$/.exec(message)
    if (message.startsWith('IH-Neo-Operation:') || marker?.[1] !== operation)
      throw unconfirmed()
    offset = end + 1
  }
  if (offset !== data.length) throw unconfirmed()
}

export function proposalTurnReview(
  command: ProposalCommand,
  binding: ProposalBinding,
  head: ReadHead,
  prepare: PrepareReview,
) {
  // One immutable ancestry proof per open binding. Never reuse Git's attribute-dependent line counts.
  let verifiedHistory: string | undefined
  function reviewTurn(
    request: ProposalTurnReviewRequest & { path?: undefined },
    signal?: AbortSignal,
  ): Promise<ProposalTurnReviewSummary>
  function reviewTurn(
    request: ProposalTurnReviewRequest & { path: string; version: string },
    signal?: AbortSignal,
  ): Promise<ProposalTurnReviewDetail>
  function reviewTurn(
    request: ProposalTurnReviewRequest,
    signal?: AbortSignal,
  ): Promise<ProposalTurnReviewSummary | ProposalTurnReviewDetail>
  async function reviewTurn(request: ProposalTurnReviewRequest, signal = new AbortController().signal) {
    signal.throwIfAborted()
    if (!request) throw invalid()
    const { path, version: requested } = request
    if (path !== undefined && (typeof path !== 'string' || !path || requested === undefined)) throw changed()
    const { repositoryId, ref, base } = binding
    const steps = copySteps(request.steps, base.length)
    const current = await head(signal)
    const history = createHash('sha256').update(JSON.stringify([current.revision, steps])).digest('hex')
    if (history !== verifiedHistory) await verifyHistory(command, base, current.revision, steps, signal)
    await verifyOperations(command, steps, signal)
    const { summary, counts, detail } = await prepare(steps[0]!.parent, steps.at(-1)!.revision, path, signal)
    if (!counts) throw unconfirmed()
    // Bind the version to this proposal and turn, independent of later commits (including rewinds).
    const proof = ['git-proposal-turn-v1', repositoryId, ref, base, steps, summary.version, counts.files]
    const version = createHash('sha256').update(JSON.stringify(proof)).digest('hex')
    if (requested !== undefined && version !== requested) throw changed()
    const result =
      path === undefined ? { ...summary, ...counts, version } : { ...(await detail()), version }
    if ((await head(signal)).expected !== current.expected) return stale()
    signal.throwIfAborted()
    verifiedHistory = history
    return result
  }
  return reviewTurn
}

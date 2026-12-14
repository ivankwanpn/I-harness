import { createHash, randomBytes } from 'node:crypto'
import type { ProposalBinding, ProposalCommand } from './index.ts'
import { oid, Refusal, stale } from './git-values.ts'
import { publishProposal } from './patch/publish.ts'

export type ProposalRewindRequest = { revision: string; target?: string }
export type ProposalRewindConfirmation = { revision: string; target: string; digest: string }
export type ProposalRewindReviewRequest = ProposalRewindConfirmation & { path: string }
export type ProposalRewindReview = {
  source: 'proposal'
  revision: string
  version: string
  path: string
  diff: string
}
type File = { path: string; status: string }
export type ProposalRewindPreview = ProposalRewindConfirmation & { base: string; files: File[] }
export type ProposalRewindReceipt = ProposalRewindConfirmation & {
  parent: string
  operation: string
  files: File[]
}

type ReadHead = (signal?: AbortSignal) => Promise<{ revision: string; expected: string }>
type PrepareReview = (
  revision: string,
  target: string,
  path: string | undefined,
  signal: AbortSignal,
) => Promise<{
  summary: { version: string; files: File[]; skippedNames: number }
  detail: () => Promise<ProposalRewindReview>
}>

const invalid = () =>
  new Refusal('INVALID_REWIND_REQUEST', 'Supply full proposal commit IDs and confirm the exact preview.')
const unchanged = () => new Refusal('NO_CHANGE', 'There are no proposal changes to rewind.')

// Only Git's pinned tip and base enter the walk. Never resolve an input as a ref, tag or revision expression.
async function ancestor(
  command: ProposalCommand,
  base: string,
  revision: string,
  requested: string | undefined,
  signal: AbortSignal,
) {
  const unavailable = () =>
    new Refusal('REWIND_TARGET_UNAVAILABLE', 'Select an ancestor in the linear history of this proposal.')
  const history = await command(
    ['rev-list', '--first-parent', '--max-parents=1', '--parents', base + '..' + revision, '--'],
    { signal, ignoreGrafts: true },
  )
  let next = revision
  let target: string | undefined
  for (const row of history.toString('utf8').trimEnd().split('\n')) {
    const [commit, parent, extra] = row.split(' ')
    // A merge is omitted by --max-parents, leaving a gap. Never cross it, even via its first parent.
    if (commit !== next || !oid(parent) || extra !== undefined) throw unavailable()
    if (requested === parent || (requested === undefined && commit === revision)) target = parent
    next = parent
  }
  if (next !== base || !target) throw unavailable()
  return target
}

export function proposalRewinds(
  command: ProposalCommand,
  binding: ProposalBinding,
  head: ReadHead,
  prepareReview: PrepareReview,
) {
  async function plan(
    { revision, target: requested }: ProposalRewindRequest,
    signal: AbortSignal,
    path?: string,
  ) {
    signal.throwIfAborted()
    const { repositoryId, ref, base } = binding
    if (
      !oid(revision) ||
      revision.length !== base.length ||
      (requested !== undefined && (!oid(requested) || requested.length !== base.length))
    )
      throw invalid()
    const current = await head(signal)
    if (revision !== current.revision) return stale()
    if (revision === base || revision === requested) throw unchanged()
    const target = await ancestor(command, base, revision, requested, signal)
    const { summary, detail } = await prepareReview(revision, target, path, signal)
    const { version, files, skippedNames } = summary
    if (skippedNames)
      throw new Refusal('REWIND_PREVIEW_INCOMPLETE', 'Cannot show every changed path in this rewind.')
    if (!files.length) throw unchanged()
    const evidence = ['git-proposal-rewind-v1', repositoryId, ref, base, revision, target, version]
    const digest = createHash('sha256').update(JSON.stringify(evidence)).digest('hex')
    return { current, preview: { base, revision, target, digest, files }, detail }
  }

  async function verified(confirmation: ProposalRewindConfirmation, signal: AbortSignal, path?: string) {
    if (!confirmation) throw invalid()
    const { revision, target, digest } = confirmation
    if (!oid(target)) throw invalid()
    const prepared = await plan({ revision, target }, signal, path)
    if (prepared.preview.digest !== digest)
      throw new Refusal('REWIND_DIGEST_MISMATCH', 'The rewind differs from the approved preview.')
    return prepared
  }

  async function requireCurrent(expected: string, signal: AbortSignal) {
    if ((await head(signal)).expected !== expected) return stale()
    signal.throwIfAborted()
  }

  return {
    async preview(
      request: ProposalRewindRequest,
      signal = new AbortController().signal,
    ): Promise<ProposalRewindPreview> {
      if (!request) throw invalid()
      const { current, preview } = await plan(request, signal)
      await requireCurrent(current.expected, signal)
      return preview
    },
    async review(
      request: ProposalRewindReviewRequest,
      signal = new AbortController().signal,
    ): Promise<ProposalRewindReview> {
      const path = request?.path
      if (typeof path !== 'string' || !path) throw invalid()
      const { current, detail } = await verified(request, signal, path)
      const result = await detail()
      await requireCurrent(current.expected, signal)
      return result
    },
    async apply(
      confirmation: ProposalRewindConfirmation,
      signal = new AbortController().signal,
    ): Promise<ProposalRewindReceipt> {
      const { current, preview } = await verified(confirmation, signal)
      await requireCurrent(current.expected, signal)
      const { revision, target, digest } = preview
      const tree = (await command(['rev-parse', '--verify', target + '^{tree}'], { signal }))
        .toString('utf8')
        .trimEnd()
      if (!oid(tree)) throw Error('Unexpected proposal tree identity')
      // A unique publication ID distinguishes two simultaneous confirmations of the same preview.
      const done = await publishProposal(
        command,
        binding,
        head,
        current,
        tree,
        'Rewind proposal to ' + target,
        { signal, operation: randomBytes(32).toString('hex') },
      )
      return { ...done, parent: revision, target, digest, files: preview.files }
    },
  }
}

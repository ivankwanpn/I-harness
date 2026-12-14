import { createHash } from 'node:crypto'
import type { ToolContext } from '@ih-neo/contracts'
import type { ProposalBinding, ProposalCommand } from '../index.ts'
import { oid, Refusal, stale } from '../git-values.ts'
import type { Delta, PatchChange, PatchRequest } from './plan.ts'

type Head = { revision: string; expected: string }
type ReadHead = (signal?: AbortSignal) => Promise<Head>
const output = (b: Buffer) => b.toString('utf8').trimEnd()
export function operationId(
  binding: ProposalBinding,
  ctx: Pick<ToolContext, 'sessionId' | 'inputId' | 'start' | 'request' | 'callId'>,
) {
  return createHash('sha256')
    .update(JSON.stringify([binding.ref, ctx.sessionId, ctx.inputId, ctx.start, ctx.request, ctx.callId]))
    .digest('hex')
}
export function operationRef(binding: ProposalBinding, operation: string) {
  return 'refs/ih-neo/operations/' + binding.ref.split('/').at(-1) + '/' + operation
}
export async function publishProposal(
  command: ProposalCommand,
  binding: ProposalBinding,
  head: ReadHead,
  current: Head,
  tree: string,
  title: string,
  ctx: ToolContext | { signal: AbortSignal; operation: string },
  request?: string,
) {
  const operation = 'callId' in ctx ? operationId(binding, ctx) : ctx.operation
  const revision = output(
    await command(['commit-tree', tree, '-p', current.revision], {
      input:
        title +
        '\n\nIH-Neo-Operation: ' +
        operation +
        '\n' +
        (request ? 'IH-Neo-Request: ' + request + '\n' : ''),
      signal: ctx.signal,
    }),
  )
  if (!oid(revision)) throw Error('Unexpected commit identity')
  ctx.signal.throwIfAborted()
  const anchor = binding.ref.replace('refs/ih-neo/proposals/', 'refs/ih-neo/bases/')
  const birth = /^0+$/.test(current.expected)
  const transaction = [
    'start',
    birth ? 'create ' + anchor + ' ' + binding.base : 'verify ' + anchor + ' ' + binding.base,
    'update ' + binding.ref + ' ' + revision + ' ' + current.expected,
    ...(request ? ['create ' + operationRef(binding, operation) + ' ' + revision] : []),
    'prepare',
    'commit',
    '',
  ].join('\n')
  try {
    await command(['update-ref', '--no-deref', '--create-reflog', '--stdin'], {
      input: transaction,
      signal: ctx.signal,
      finishIssued: true,
    })
  } catch (cause) {
    if (ctx.signal.aborted && cause === ctx.signal.reason) throw cause
    // Request-based publications verify their operation ref and complete delta in the caller.
    if (request) throw cause
    let confirmed = false,
      competed = false
    try {
      const actual = await head()
      confirmed = actual.revision === revision && actual.expected === revision
      competed = actual.expected !== current.expected
      if (!confirmed && competed) {
        try {
          await command(['merge-base', '--is-ancestor', revision, actual.revision])
          confirmed = true
        } catch (check) {
          if ((check as { exitCode?: number }).exitCode !== 1) throw check
        }
      }
    } catch (readback) {
      throw Object.assign(
        new AggregateError([cause, readback], 'Proposal publication could not be reconciled', { cause }),
        { code: 'PROPOSAL_PUBLICATION_UNCONFIRMED' },
      )
    }
    if (!confirmed) {
      if (competed) return stale()
      throw cause
    }
  }
  return { revision, operation }
}
type RecordedRequest = { revision: string; digest: string }
type ReceiptKind = 'patch' | 'text edits'
const patchTitle = 'Apply proposal patch'
export const textEditTitle = 'Apply proposal text edits'

export async function publishedOperation(
  command: ProposalCommand,
  binding: ProposalBinding,
  head: ReadHead,
  operation: string,
  request: RecordedRequest,
  signal: AbortSignal,
  kind: ReceiptKind,
) {
  const ref = operationRef(binding, operation)
  const rows = output(
    await command(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)', ref], {
      signal,
    }),
  ).split('\n')
  const item = rows.map((s) => s.split('\0')).find((f) => f[0] === ref)
  if (!item) return
  const revision = item[1]
  const patch = kind === 'patch'
  const unconfirmed = () =>
    new Refusal(
      patch ? 'PATCH_RECEIPT_UNCONFIRMED' : 'TEXT_EDIT_RECEIPT_UNCONFIRMED',
      'The recorded ' + kind + ' publication could not be verified in this proposal.',
    )
  if (!oid(revision) || item[2] !== 'commit' || item[3]) throw unconfirmed()
  const raw = (await command(['cat-file', 'commit', revision], { signal })).toString('utf8'),
    boundary = raw.indexOf('\n\n')
  const parents = raw
    .slice(0, boundary)
    .split('\n')
    .filter((s) => s.startsWith('parent '))
    .map((s) => s.slice(7))
  const marker =
    /^(Apply proposal (?:patch|text edits))\n\nIH-Neo-Operation: ([a-f0-9]{64})\nIH-Neo-Request: ([a-f0-9]{64})\n$/.exec(
      raw.slice(boundary + 2),
    )
  if (boundary < 0 || parents.length !== 1 || !marker || marker[2] !== operation) throw unconfirmed()
  if (patch && marker[1] !== patchTitle) throw unconfirmed()
  const parent = parents[0]!
  if (
    marker[1] !== (patch ? patchTitle : textEditTitle) ||
    marker[3] !== request.digest ||
    parent !== request.revision
  )
    throw new Refusal(
      patch ? 'PATCH_ID_CONFLICT' : 'TEXT_EDIT_ID_CONFLICT',
      'This tool-call identity already published a different ' + kind + ' request.',
    )
  const current = await head(signal)
  if (/^0+$/.test(current.expected)) throw unconfirmed()
  try {
    if (parent !== binding.base)
      await command(['merge-base', '--is-ancestor', binding.base, parent], { signal })
    if (revision !== current.revision)
      await command(['merge-base', '--is-ancestor', revision, current.revision], { signal })
  } catch (cause) {
    signal.throwIfAborted()
    if ((cause as { exitCode?: number }).exitCode === 1) throw unconfirmed()
    throw cause
  }
  return revision
}
export function publishedPatch(
  command: ProposalCommand,
  binding: ProposalBinding,
  head: ReadHead,
  operation: string,
  request: PatchRequest,
  signal: AbortSignal,
) {
  return publishedOperation(command, binding, head, operation, request, signal, 'patch')
}
/** Check exact paths, modes and blob OIDs, including any file/directory displacement caused by update-index. */
export async function verifyDelta(
  command: ProposalCommand,
  parent: string,
  tree: string,
  delta: Delta[],
  signal: AbortSignal,
) {
  const expected = new Map(delta.map((c) => [c.path, c]))
  const zero = '0'.repeat(parent.length)
  let partial = Buffer.alloc(0),
    header: string | undefined
  const mismatch = () =>
    new Refusal(
      'PROPOSAL_DELTA_MISMATCH',
      'The staged tree differs from the declared paths, modes or blob versions.',
    )
  await command(
    [
      'diff-tree',
      '-r',
      '--no-commit-id',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--no-abbrev',
      '--no-relative',
      '--ignore-submodules=none',
      '--raw',
      '-z',
      parent,
      tree,
      '--',
    ],
    {
      signal,
      consume(chunk) {
        const data = partial.length ? Buffer.concat([partial, chunk]) : chunk
        let pos = 0,
          end
        while ((end = data.indexOf(0, pos)) !== -1) {
          const field = data.subarray(pos, end)
          pos = end + 1
          if (header === undefined) {
            header = field.toString('ascii')
            continue
          }
          const file = field.toString('utf8'),
            c = expected.get(file)
          if (!c || !Buffer.from(file, 'utf8').equals(field)) throw mismatch()
          const a = c.before,
            b = c.after,
            status = a ? (b ? 'M' : 'D') : 'A'
          if (
            header !==
            ':' +
              (a?.mode ?? '000000') +
              ' ' +
              (b?.mode ?? '000000') +
              ' ' +
              (a?.id ?? zero) +
              ' ' +
              (b?.id ?? zero) +
              ' ' +
              status
          )
            throw mismatch()
          expected.delete(file)
          header = undefined
        }
        partial = Buffer.from(data.subarray(pos))
      },
    },
  )
  if (expected.size || partial.length || header !== undefined) throw mismatch()
}
export function patchReceipt(
  binding: ProposalBinding,
  parent: string,
  revision: string,
  operation: string,
  changes: PatchChange[],
) {
  const shape = (blob: NonNullable<PatchChange['after']>) => ({
    version: blob.id,
    mode: blob.mode,
    bytes: blob.size,
  })
  return {
    ref: binding.ref,
    parent,
    revision,
    operation,
    changes: changes.map((c) => ({
      kind: c.kind,
      path: c.path,
      ...(c.to && { to: c.to }),
      ...(c.before && { before: shape(c.before) }),
      ...(c.after && { after: shape(c.after) }),
    })),
  }
}

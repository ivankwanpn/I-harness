import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ToolContext } from '@ih-neo/contracts'
import type { ProposalBinding, ProposalCommand } from '../index.ts'
import { oid, Refusal, result, stale, type Args } from '../git-values.ts'
import {
  patchRequest,
  planPatch,
  proposalTrees,
  type Delta,
  type PatchRequest,
  type TreeLookup,
} from './plan.ts'
import { operationId, patchReceipt, publishedPatch, publishProposal, verifyDelta } from './publish.ts'

export async function withProposalIndex<T extends object>(
  run: (temp: string, index: string) => Promise<T>,
): Promise<T & { cleanup?: string }> {
  const root = await realpath(os.tmpdir()),
    temp = await mkdtemp(path.join(root, 'ih-neo-proposal-index-'))
  let published: T | undefined,
    primary: unknown,
    failed = false
  try {
    published = await run(temp, path.join(temp, 'index'))
  } catch (cause) {
    failed = true
    primary = cause
    throw cause
  } finally {
    try {
      if (
        path.dirname(temp) !== root ||
        !path.basename(temp).startsWith('ih-neo-proposal-index-') ||
        path.relative(temp, await realpath(temp)) !== ''
      )
        throw Error('Unexpected temporary index directory')
      await rm(temp, { recursive: true, force: true })
    } catch (cause) {
      if (published) return { ...published, cleanup: 'TEMP_INDEX_CLEANUP_FAILED' }
      if (failed)
        throw new AggregateError([primary, cause], 'Git operation and temporary index cleanup failed', {
          cause: primary,
        })
      throw cause
    }
  }
  return published
}
export async function stageProposalDelta(
  command: ProposalCommand,
  parent: string,
  index: string,
  delta: Delta[],
  signal: AbortSignal,
  preserveGitTreeNames = false,
) {
  // These commands use a private index and never perform a checkout.
  const flags = preserveGitTreeNames ? ['-c', 'core.protectNTFS=false'] : []
  await command([...flags, 'read-tree', parent], { index, signal })
  const zero = '0'.repeat(parent.length)
  const deletes = delta.filter((d) => d.before).map((d) => '0 ' + zero + '\t' + d.path + '\0')
  const writes = delta
    .filter((d) => d.after)
    .map((d) => d.after!.mode + ' ' + d.after!.id + '\t' + d.path + '\0')
  await command([...flags, 'update-index', '-z', '--index-info'], {
    index,
    input: deletes.join('') + writes.join(''),
    signal,
  })
  const tree = (await command([...flags, 'write-tree'], { index, signal })).toString('ascii').trim()
  if (!oid(tree)) throw Error('Unexpected Git tree identity')
  return tree
}
type Head = () => Promise<{ revision: string; expected: string }>
type Plan = Awaited<ReturnType<typeof planPatch>>
export function atomicPatches(
  command: ProposalCommand,
  binding: ProposalBinding,
  head: (signal?: AbortSignal) => ReturnType<Head>,
) {
  async function observe(request: PatchRequest, operation: string, signal: AbortSignal, prepared?: Plan) {
    const revision = await publishedPatch(command, binding, head, operation, request, signal)
    if (!revision) return
    const lookup = proposalTrees(command, signal)
    const plan = prepared ?? (await planPatch(request, command, lookup, signal))
    try {
      await verifyDelta(command, request.revision, revision, plan.delta, signal)
      await verifyDestinations(lookup, revision, plan)
    } catch (cause) {
      if (cause instanceof Refusal && ['PROPOSAL_DELTA_MISMATCH', 'PATH_CASE_CONFLICT'].includes(cause.code))
        throw new Refusal('PATCH_RECEIPT_UNCONFIRMED', 'The published tree differs from the requested patch.')
      throw cause
    }
    return patchReceipt(binding, request.revision, revision, operation, plan.changes)
  }
  async function verifyDestinations(lookup: TreeLookup, tree: string, plan: Plan) {
    for (const d of plan.delta)
      if (d.after) {
        const found = await lookup(tree, d.path, true)
        if (found?.id !== d.after.id || found.mode !== d.after.mode)
          throw new Refusal(
            'PROPOSAL_DELTA_MISMATCH',
            'The staged destination does not match ' + JSON.stringify(d.path) + '.',
          )
      }
  }
  return {
    async observe(args: Args, ctx: ToolContext) {
      return observe(patchRequest(args), operationId(binding, ctx), ctx.signal)
    },
    async apply(args: Args, ctx: ToolContext) {
      const request = patchRequest(args),
        operation = operationId(binding, ctx)
      const current = await head(ctx.signal),
        already = await observe(request, operation, ctx.signal)
      if (already) return result(already)
      if (request.revision !== current.revision) return stale()
      const lookup = proposalTrees(command, ctx.signal)
      const prepared = await withProposalIndex(async (_temp, index) => {
        // Keep small edits for publication; larger patches can be reconstructed from their immutable inputs.
        const buffered = new Map<string, Buffer>(),
          written = new Set<string>()
        let resident = 0,
          overflow = false
        const plan = await planPatch(request, command, lookup, ctx.signal, (id, bytes) => {
          if (buffered.has(id)) return
          if (resident + bytes.length > 8 * 1024 * 1024) {
            overflow = true
            return
          }
          resident += bytes.length
          buffered.set(id, bytes)
        })
        const write = async (id: string, bytes: Buffer) => {
          if (written.has(id)) return
          const actual = (
            await command(['hash-object', '-w', '--stdin', '--no-filters'], {
              input: bytes,
              signal: ctx.signal,
            })
          )
            .toString('ascii')
            .trimEnd()
          if (actual !== id) throw Error('Prepared Git blob identity mismatch')
          written.add(id)
        }
        const pending = [...buffered]
        for (let i = 0; i < pending.length; i += 4) {
          const group = await Promise.allSettled(
            pending.slice(i, i + 4).map(([id, bytes]) => write(id, bytes)),
          )
          for (const outcome of group) if (outcome.status === 'rejected') throw outcome.reason
        }
        if (overflow) {
          buffered.clear()
          pending.length = 0
          await planPatch(request, command, lookup, ctx.signal, write)
        }
        const tree = await stageProposalDelta(command, current.revision, index, plan.delta, ctx.signal)
        await verifyDestinations(lookup, tree, plan)
        await verifyDelta(command, current.revision, tree, plan.delta, ctx.signal)
        return { tree, plan }
      })
      if (prepared.cleanup)
        throw new Refusal(
          prepared.cleanup,
          'The temporary Git index could not be cleaned up before publication.',
        )
      ctx.signal.throwIfAborted()
      const { tree, plan } = prepared
      try {
        const done = await publishProposal(
          command,
          binding,
          head,
          current,
          tree,
          'Apply proposal patch',
          ctx,
          request.digest,
        )
        return result(patchReceipt(binding, request.revision, done.revision, operation, plan.changes))
      } catch (cause) {
        if (ctx.signal.aborted && cause === ctx.signal.reason) throw cause
        let competing = false
        try {
          const recovered = await observe(request, operation, new AbortController().signal, plan)
          if (recovered) return result(recovered)
          competing = (await head()).expected !== current.expected
        } catch (readback) {
          if (readback instanceof Refusal && readback.code === 'PATCH_ID_CONFLICT') throw readback
          throw Object.assign(
            new AggregateError([cause, readback], 'Patch publication could not be reconciled', { cause }),
            { code: 'PROPOSAL_PUBLICATION_UNCONFIRMED' },
          )
        }
        if (competing) return stale()
        throw cause
      }
    },
  }
}

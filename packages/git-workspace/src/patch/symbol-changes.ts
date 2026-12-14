import { createHash } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import type { ToolContext } from '@ih-neo/contracts'
import type { ProposalBinding, ProposalCommand } from '../index.ts'
import { readBlobBatch } from '../blob-batch.ts'
import { MAX_FILE, oid, Refusal, regular, stale } from '../git-values.ts'
import { proposalTrees, type Delta } from './plan.ts'
import { operationId, publishedOperation, publishProposal, textEditTitle, verifyDelta } from './publish.ts'
import { applySourceTextChanges, type SourceEditEvidence, type SourceTextChange } from './source-edits.ts'
import { stageProposalDelta, withProposalIndex } from './transaction.ts'

export type ProposalTextEditRequest = {
  revision: string
  files: readonly { path: string; version: string; edits: readonly SourceTextChange[] }[]
}

export type ProposalTextEditPreview = {
  digest: string
  revision: string
  files: { path: string; before: string; after: string; mode: string; edits: SourceEditEvidence[] }[]
  totalEdits: number
}

export type ProposalTextEditReceipt = {
  base: string
  revision: string
  operation: string
  digest: string
  changes: { path: string; before: string; after: string; count: number }[]
}

type Request = ProposalTextEditRequest & { digest: string }
type ReadHead = (signal?: AbortSignal) => Promise<{ revision: string; expected: string }>
type Source = ProposalTextEditRequest['files'][number] & { id: string; mode: string; size: number }

function textEditRequest(binding: ProposalBinding, request: ProposalTextEditRequest): Request {
  const invalid = () =>
    new Refusal(
      'INVALID_TEXT_EDIT_REQUEST',
      'Supply a revision and nonempty lists of files and valid source spans.',
    )
  if (!request || !oid(request.revision) || !Array.isArray(request.files) || !request.files.length)
    throw invalid()
  const revision = request.revision
  const seen = new Set<string>()
  // Copy the accepted fields before any asynchronous work and hash them in their original order.
  const files = Array.from(request.files, (file: ProposalTextEditRequest['files'][number]) => {
    if (!file || !Array.isArray(file.edits) || !file.edits.length) throw invalid()
    const { path, version } = file
    // Git paths are slash-delimited UTF-8. NUL framing in the Git commands preserves tabs and newlines.
    if (
      typeof path !== 'string' ||
      Buffer.from(path).toString('utf8') !== path ||
      /[\0\\]/.test(path) ||
      path.split('/').some((part) => !part || part === '.' || part === '..' || /^\.git$/i.test(part))
    )
      throw new Refusal('INVALID_TEXT_EDIT_PATH', 'Supply the exact relative path of a tracked Git file.')
    if (seen.has(path))
      throw new Refusal('TEXT_EDIT_PATH_CONFLICT', 'The request repeats ' + JSON.stringify(path) + '.')
    seen.add(path)
    if (!oid(version) || version.length !== revision.length)
      throw new Refusal(
        'INVALID_TEXT_EDIT_VERSION',
        'Supply the full original blob ID for ' + JSON.stringify(path) + '.',
      )
    const edits = Array.from(file.edits, (edit: SourceTextChange): SourceTextChange => {
      if (!edit) throw invalid()
      const { line, column, endLine, endColumn, oldText, newText } = edit
      if (
        [line, column, endLine, endColumn].some((value) => !Number.isSafeInteger(value) || value < 1) ||
        typeof oldText !== 'string' ||
        typeof newText !== 'string' ||
        /[\0\uD800-\uDFFF]/u.test(oldText) ||
        /[\0\uD800-\uDFFF]/u.test(newText)
      )
        throw invalid()
      return { line, column, endLine, endColumn, oldText, newText }
    })
    return { path, version, edits }
  })
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'git-proposal-text-edits-v1',
        binding.repositoryId,
        binding.ref,
        binding.base,
        revision,
        files,
      ]),
    )
    .digest('hex')
  return { revision, files, digest }
}

async function resolveSources(command: ProposalCommand, request: Request, signal: AbortSignal) {
  const lookup = proposalTrees(command, signal, true)
  const sources: Source[] = []
  for (const file of request.files) {
    signal.throwIfAborted()
    const blob = await lookup(request.revision, file.path, true)
    const name = JSON.stringify(file.path)
    if (!blob) throw new Refusal('FILE_NOT_FOUND', 'The proposal revision does not contain ' + name + '.')
    if (!regular(blob))
      throw new Refusal('NOT_A_FILE', 'The proposed source is not a regular Git blob: ' + name + '.')
    if (blob.id !== file.version)
      throw new Refusal('TEXT_EDIT_VERSION_MISMATCH', 'The original blob ID differs for ' + name + '.')
    if (blob.size > MAX_FILE)
      throw new Refusal('FILE_TOO_LARGE', 'The original source exceeds 2 MiB: ' + name + '.')
    sources.push({ ...file, id: blob.id, mode: blob.mode, size: blob.size })
  }
  return sources
}

async function* editedFiles(command: ProposalCommand, sources: Source[], signal: AbortSignal) {
  for (let next = 0; next < sources.length; ) {
    const batch: Source[] = []
    let weight = 0
    while (next < sources.length && batch.length < 64) {
      const source = sources[next]!
      if (weight + source.size > 8 * 1024 * 1024) break
      weight += source.size
      batch.push(source)
      next++
    }
    const data: Buffer[] = []
    let original: Buffer, offset: number
    try {
      await readBlobBatch(
        command,
        batch.map((source) => ({ ...source, name: source.path })),
        signal,
        {
          done: () => false,
          begin(_path, _version, size) {
            original = Buffer.allocUnsafe(size)
            offset = 0
          },
          data(chunk) {
            offset += chunk.copy(original, offset)
          },
          end() {
            data.push(original)
          },
        },
      )
    } catch (cause) {
      signal.throwIfAborted()
      throw Object.assign(
        new Refusal('TEXT_EDIT_SOURCE_UNVERIFIED', 'The original Git blobs could not be verified.'),
        { cause },
      )
    }
    for (const [i, source] of batch.entries()) {
      await scheduler.yield()
      signal.throwIfAborted()
      let edited: ReturnType<typeof applySourceTextChanges>
      try {
        edited = applySourceTextChanges(data[i]!, source.edits)
      } catch (cause) {
        const code =
          cause instanceof RangeError
            ? 'TEXT_EDIT_RANGE_CONFLICT'
            : cause instanceof TypeError
              ? 'NOT_A_TEXT_FILE'
              : 'TEXT_EDIT_SOURCE_MISMATCH'
        const detail = cause instanceof Error ? cause.message : 'The source span could not be verified.'
        throw Object.assign(new Refusal(code, JSON.stringify(source.path) + '. ' + detail), { cause })
      }
      const bytes = Buffer.from(edited.bytes.buffer, edited.bytes.byteOffset, edited.bytes.byteLength)
      if (bytes.length > MAX_FILE)
        throw new Refusal(
          'FILE_TOO_LARGE',
          'The edited source exceeds 2 MiB: ' + JSON.stringify(source.path) + '.',
        )
      const after = createHash(source.id.length === 64 ? 'sha256' : 'sha1')
        .update('blob ' + bytes.length + '\0')
        .update(bytes)
        .digest('hex')
      yield { source, after, bytes, edits: edited.edits }
    }
  }
}

async function planTextEdits(
  command: ProposalCommand,
  request: Request,
  sources: Source[],
  signal: AbortSignal,
) {
  const files: ProposalTextEditPreview['files'] = []
  const delta: Delta[] = []
  let totalEdits = 0
  for await (const { source, after, bytes, edits } of editedFiles(command, sources, signal)) {
    const { path, mode, id, size } = source
    files.push({ path, mode, before: id, after, edits })
    totalEdits += edits.length
    if (id !== after)
      delta.push({ path, before: { id, mode, size }, after: { id: after, mode, size: bytes.length } })
  }
  if (!delta.length) throw new Refusal('NO_CHANGE', 'The text edits produce no tree changes.')
  const preview: ProposalTextEditPreview = {
    digest: request.digest,
    revision: request.revision,
    files,
    totalEdits,
  }
  return { preview, delta }
}

function requireDigest(request: Request, expected: string) {
  if (expected !== request.digest)
    throw new Refusal('TEXT_EDIT_DIGEST_MISMATCH', 'The request differs from the approved text-edit preview.')
}

export function atomicTextEdits(command: ProposalCommand, binding: ProposalBinding, head: ReadHead) {
  type Plan = Awaited<ReturnType<typeof planTextEdits>>
  async function observe(
    request: Request,
    expectedDigest: string,
    operation: string,
    signal: AbortSignal,
    prepared?: Plan,
  ): Promise<ProposalTextEditReceipt | undefined> {
    const unconfirmed = (cause: unknown) =>
      Object.assign(
        new Refusal(
          'TEXT_EDIT_RECEIPT_UNCONFIRMED',
          'The recorded text-edit publication could not be verified.',
        ),
        { cause },
      )
    let revision: string | undefined
    try {
      revision = await publishedOperation(command, binding, head, operation, request, signal, 'text edits')
    } catch (cause) {
      signal.throwIfAborted()
      if (cause instanceof Refusal && cause.code === 'TEXT_EDIT_ID_CONFLICT') throw cause
      throw unconfirmed(cause)
    }
    requireDigest(request, expectedDigest)
    if (!revision) return
    try {
      const plan =
        prepared ??
        (await planTextEdits(command, request, await resolveSources(command, request, signal), signal))
      await verifyDelta(command, request.revision, revision, plan.delta, signal)
      return {
        base: request.revision,
        revision,
        operation,
        digest: request.digest,
        changes: plan.preview.files.map(({ path, before, after, edits }) => ({
          path,
          before,
          after,
          count: edits.length,
        })),
      }
    } catch (cause) {
      signal.throwIfAborted()
      throw unconfirmed(cause)
    }
  }

  const textEdits = {
    async preview(raw: ProposalTextEditRequest, signal: AbortSignal): Promise<ProposalTextEditPreview> {
      const request = textEditRequest(binding, raw)
      const current = await head(signal)
      if (current.revision !== request.revision) return stale()
      const sources = await resolveSources(command, request, signal)
      const { preview } = await planTextEdits(command, request, sources, signal)
      if ((await head(signal)).expected !== current.expected) return stale()
      return preview
    },
    async observe(raw: ProposalTextEditRequest, expectedDigest: string, ctx: ToolContext) {
      return observe(textEditRequest(binding, raw), expectedDigest, operationId(binding, ctx), ctx.signal)
    },
    async apply(
      raw: ProposalTextEditRequest,
      expectedDigest: string,
      ctx: ToolContext,
    ): Promise<ProposalTextEditReceipt> {
      return (await textEdits.publish(raw, expectedDigest, ctx)).receipt
    },
    async publish(
      raw: ProposalTextEditRequest,
      expectedDigest: string,
      ctx: ToolContext,
    ): Promise<{ receipt: ProposalTextEditReceipt; created: boolean }> {
      const request = textEditRequest(binding, raw)
      const operation = operationId(binding, ctx)
      const current = await head(ctx.signal)
      const already = await observe(request, expectedDigest, operation, ctx.signal)
      if (already) return { receipt: already, created: false }
      if (current.revision !== request.revision) return stale()
      const sources = await resolveSources(command, request, ctx.signal)
      const plan = await planTextEdits(command, request, sources, ctx.signal)
      const { tree, cleanup } = await withProposalIndex(async (_temp, index) => {
        const expected = new Map(plan.delta.map((change) => [change.path, change.after!.id]))
        const written = new Set<string>()
        // Recompute from the verified originals after the whole request passes validation, keeping blob memory bounded.
        for await (const { source, after, bytes } of editedFiles(command, sources, ctx.signal)) {
          if (after === source.id) continue
          if (expected.get(source.path) !== after)
            throw new Refusal('PROPOSAL_DELTA_MISMATCH', 'The prepared replacement differs from the preview.')
          if (written.has(after)) continue
          const actual = await command(['hash-object', '-w', '--stdin', '--no-filters'], {
            input: bytes,
            signal: ctx.signal,
          })
          if (actual.toString('ascii').trimEnd() !== after)
            throw new Refusal(
              'PROPOSAL_DELTA_MISMATCH',
              'Git returned an unexpected replacement blob identity.',
            )
          written.add(after)
        }
        const tree = await stageProposalDelta(command, request.revision, index, plan.delta, ctx.signal, true)
        await verifyDelta(command, request.revision, tree, plan.delta, ctx.signal)
        return { tree }
      })
      if (cleanup)
        throw new Refusal(cleanup, 'The private Git index could not be cleaned up before publication.')
      ctx.signal.throwIfAborted()
      let publication: Awaited<ReturnType<typeof publishProposal>> | undefined
      let failure: unknown
      try {
        publication = await publishProposal(
          command,
          binding,
          head,
          current,
          tree,
          textEditTitle,
          ctx,
          request.digest,
        )
      } catch (cause) {
        if (ctx.signal.aborted && cause === ctx.signal.reason) throw cause
        failure = cause
      }
      // A ref transaction may finish just before cancellation or a lost acknowledgement.
      const readback = new AbortController().signal
      let receipt = await observe(request, expectedDigest, operation, readback, plan)
      if (!publication && !receipt && (await head(readback)).expected !== current.expected) {
        // The tip may have advanced since the operation lookup. Check the marker again before declaring a race lost.
        receipt = (await observe(request, expectedDigest, operation, readback, plan)) ?? stale()
      }
      // Readback alone cannot tell which caller won the ref transaction.
      if (receipt && (!publication || receipt.revision === publication.revision))
        return { receipt, created: publication !== undefined }
      throw Object.assign(
        new Refusal(
          'TEXT_EDIT_PUBLICATION_UNCONFIRMED',
          'The text-edit ref transaction could not be confirmed.',
        ),
        { cause: failure },
      )
    },
  }
  return textEdits
}

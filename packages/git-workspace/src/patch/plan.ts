import { createHash } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import type { ProposalCommand } from '../index.ts'
import { readBlobBatch } from '../blob-batch.ts'
import {
  gitPath,
  invalid,
  keys,
  MAX_FILE,
  oid,
  Refusal,
  regular,
  textBytes,
  type Args,
  type TreeEntry,
} from '../git-values.ts'
import { parsePatch, PatchParseError } from './parse.ts'
import type { PatchOperation } from './types.ts'
import { updateText } from './text.ts'

export type BlobState = { mode: string; id: string; size: number }
export type PatchChange = {
  kind: 'create' | 'edit' | 'delete' | 'move'
  path: string
  to?: string
  before?: BlobState
  after?: BlobState
}
export type Delta = { path: string; before?: BlobState; after?: BlobState }
export type PatchRequest = {
  revision: string
  operations: PatchOperation[]
  versions: Map<string, string>
  digest: string
}
const problem = (code: string, op: PatchOperation, message: string) =>
  new Refusal(code, 'Patch line ' + op.lineNumber + ' (' + op.path + '). ' + message)
const fold = (name: string) => name.normalize('NFC').toLowerCase()

export function patchRequest(args: Args): PatchRequest {
  keys(args, ['revision', 'input', 'versions'])
  const { revision, input, versions } = args
  if (
    !oid(revision) ||
    typeof input !== 'string' ||
    !input.length ||
    input.includes('\0') ||
    Buffer.from(input).toString('utf8') !== input
  )
    return invalid()
  if (versions !== undefined && (!versions || typeof versions !== 'object' || Array.isArray(versions)))
    return invalid()
  const expected = new Map<string, string>()
  for (const [file, version] of Object.entries(versions ?? {}).sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  )) {
    if (!oid(version)) return invalid()
    expected.set(gitPath(file), version)
  }
  let operations
  try {
    operations = parsePatch(input)
  } catch (e) {
    if (e instanceof PatchParseError) throw new Refusal('INVALID_PATCH', e.message)
    throw e
  }
  if (!operations.length) throw new Refusal('NO_CHANGE', 'The patch contains no operations.')
  const sources = new Set<string>(),
    destinations = new Map<string, { path: string; leaf: boolean }>()
  for (const op of operations) {
    gitPath(op.path)
    if (op.kind !== 'add') {
      if (sources.has(op.path))
        throw problem('PATCH_PATH_CONFLICT', op, 'Combine changes to one source in a single update.')
      sources.add(op.path)
    }
    if (op.kind !== 'delete') {
      const to = op.kind === 'update' && op.moveTo !== undefined ? gitPath(op.moveTo) : op.path
      const parts = to.split('/')
      let prefix = ''
      for (const [i, part] of parts.entries()) {
        prefix = prefix ? prefix + '/' + part : part
        const key = fold(prefix),
          leaf = i === parts.length - 1,
          prior = destinations.get(key)
        if (prior && prior.path !== prefix)
          throw problem(
            'PATH_CASE_CONFLICT',
            op,
            'Two destinations use equivalent spellings of ' + JSON.stringify(prefix) + '.',
          )
        if (prior && (prior.leaf || leaf))
          throw problem(
            'PATCH_PATH_CONFLICT',
            op,
            'The declared destinations conflict at ' + JSON.stringify(prefix) + '.',
          )
        destinations.set(key, { path: prefix, leaf })
      }
    }
  }
  for (const file of expected.keys())
    if (!sources.has(file))
      throw new Refusal('INVALID_PATCH', 'A blob precondition has no corresponding source: ' + file)
  const digest = createHash('sha256')
    .update(JSON.stringify([revision, input, [...expected]]))
    .digest('hex')
  return { revision, operations, versions: expected, digest }
}

type TreeMember = TreeEntry & { size: number }
type Directory = { entries: Map<string, TreeMember>; spellings: Map<string, string | null> }
/** Cache only directories traversed by this change. NUL framing permits arbitrary UTF-8 path components. */
export function proposalTrees(command: ProposalCommand, signal: AbortSignal, ignoreNonUtf8Names = false) {
  const cache = new Map<string, Directory>()
  async function directory(tree: string) {
    const prior = cache.get(tree)
    if (prior) return prior
    const entries = new Map<string, TreeMember>(),
      spellings = new Map<string, string | null>()
    let partial = Buffer.alloc(0)
    const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
    await command(['ls-tree', '-z', '-l', tree], {
      signal,
      consume(chunk) {
        const data = partial.length ? Buffer.concat([partial, chunk]) : chunk
        let at = 0,
          lf
        while ((lf = data.indexOf(0, at)) !== -1) {
          const raw = data.subarray(at, lf)
          at = lf + 1
          const tab = raw.indexOf(9),
            m = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]+) +(-|\d+)$/.exec(raw.toString('ascii', 0, tab))
          if (tab < 0 || !m || !oid(m[3])) throw Error('Invalid Git directory member')
          let name
          try {
            name = decoder.decode(raw.subarray(tab + 1))
          } catch {
            // Exact UTF-8 paths cannot select these raw names. Leave them in the tree.
            if (ignoreNonUtf8Names) continue
            throw new Refusal('GIT_NAME_ENCODING', 'A touched directory contains a non-UTF-8 filename.')
          }
          const size = m[4] === '-' ? 0 : Number(m[4])
          if (!Number.isSafeInteger(size) || size < 0) throw Error('Invalid Git object size')
          entries.set(name, { name, mode: m[1]!, type: m[2]!, id: m[3], size })
          const key = fold(name)
          spellings.set(key, spellings.has(key) ? null : name)
        }
        partial = Buffer.from(data.subarray(at))
      },
    })
    if (partial.length) throw Error('Incomplete Git directory listing')
    const result = { entries, spellings }
    cache.set(tree, result)
    return result
  }
  return async function lookup(
    tree: string,
    file: string,
    checkSpelling = false,
    vacated?: ReadonlySet<string>,
  ) {
    const parts = file.split('/')
    for (const [i, name] of parts.entries()) {
      const dir = await directory(tree),
        member = dir.entries.get(name)
      if (checkSpelling && dir.spellings.has(fold(name)) && dir.spellings.get(fold(name)) !== name)
        throw new Refusal(
          'PATH_CASE_CONFLICT',
          'A path with equivalent spelling already exists at ' +
            JSON.stringify(parts.slice(0, i + 1).join('/')) +
            '.',
        )
      if (i === parts.length - 1 || !member) return member
      if (member.type !== 'tree') {
        if (vacated && !vacated.has(parts.slice(0, i + 1).join('/')))
          throw new Refusal(
            'PATH_CONFLICT',
            'An existing file blocks the destination ' + JSON.stringify(file) + '.',
          )
        return
      }
      tree = member.id
    }
  }
}
export type TreeLookup = ReturnType<typeof proposalTrees>
function stateOf(entry: TreeMember): BlobState {
  return { mode: entry.mode, id: entry.id, size: entry.size }
}
function target(op: PatchOperation) {
  return op.kind === 'update' ? (op.moveTo ?? op.path) : op.path
}
export function deltaOf(changes: PatchChange[]) {
  const map = new Map<string, Delta>()
  const get = (file: string) => {
    let d = map.get(file)
    if (!d) {
      d = { path: file }
      map.set(file, d)
    }
    return d
  }
  for (const c of changes) {
    if (c.before) get(c.path).before = c.before
    if (c.after) get(c.to ?? c.path).after = c.after
  }
  return [...map.values()].filter((d) => d.before?.id !== d.after?.id || d.before?.mode !== d.after?.mode)
}
type StageBlob = (id: string, bytes: Buffer) => void | Promise<void>
export async function planPatch(
  request: PatchRequest,
  command: ProposalCommand,
  lookup: TreeLookup,
  signal: AbortSignal,
  onBlob?: StageBlob,
) {
  const { operations, revision, versions } = request
  const changes: PatchChange[] = []
  const vacated = new Set(
    operations
      .filter((op) => op.kind === 'delete' || (op.kind === 'update' && target(op) !== op.path))
      .map((op) => op.path),
  )
  const original = new Map<string, TreeMember>(),
    indices = new Map<string, number>()
  async function stage(bytes: Buffer, mode: string) {
    const id = createHash(revision.length === 64 ? 'sha256' : 'sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex')
    await onBlob?.(id, bytes)
    return { id, mode, size: bytes.length }
  }
  for (const [i, op] of operations.entries()) {
    signal.throwIfAborted()
    const dest = target(op)
    const c: PatchChange = {
      kind:
        op.kind === 'add' ? 'create' : op.kind === 'delete' ? 'delete' : dest !== op.path ? 'move' : 'edit',
      path: op.path,
      ...(dest !== op.path && { to: dest }),
    }
    if (op.kind !== 'add') {
      const old = await lookup(revision, op.path)
      if (!old) throw problem('FILE_NOT_FOUND', op, 'The source does not exist at the requested revision.')
      if (!regular(old)) throw problem('NOT_A_FILE', op, 'Only regular UTF-8 files can be changed.')
      if (old.size > MAX_FILE)
        throw problem('FILE_TOO_LARGE', op, 'The source exceeds the proposal edit size.')
      if (versions.has(op.path) && versions.get(op.path) !== old.id)
        throw problem('STALE_PROPOSAL', op, 'The source blob differs from the supplied version.')
      original.set(op.path, old)
      indices.set(op.path, i)
      c.before = stateOf(old)
    }
    if (c.kind === 'create' || c.kind === 'move') {
      const old = await lookup(revision, dest, false, vacated)
      if (old && old.type !== 'tree' && !vacated.has(dest))
        throw problem('FILE_EXISTS', op, 'The destination already exists: ' + dest)
    }
    if (op.kind === 'add') c.after = await stage(textBytes(op.content), '100644')
    changes.push(c)
  }
  const names = [...original.keys()]
  for (let first = 0; first < names.length; ) {
    const batch: { name: string; id: string; size: number }[] = []
    let weight = 0
    while (first < names.length && batch.length < 64) {
      const name = names[first]!,
        entry = original.get(name)!
      if (batch.length && weight + entry.size > 8 * 1024 * 1024) break
      batch.push({ name, id: entry.id, size: entry.size })
      weight += entry.size
      first++
    }
    const data: Buffer[] = []
    let buffer: Buffer,
      offset = 0
    await readBlobBatch(command, batch, signal, {
      done: () => false,
      begin(_name, _id, size) {
        buffer = Buffer.allocUnsafe(size)
        offset = 0
      },
      data(chunk) {
        chunk.copy(buffer, offset)
        offset += chunk.length
      },
      end() {
        data.push(buffer)
      },
    })
    for (const [j, item] of batch.entries()) {
      await scheduler.yield()
      signal.throwIfAborted()
      const i = indices.get(item.name)!,
        op = operations[i]!,
        c = changes[i]!,
        bytes = data[j]!
      if (bytes.includes(0)) throw problem('NOT_A_TEXT_FILE', op, 'Select a regular UTF-8 text file.')
      let before
      try {
        before = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
      } catch {
        throw problem('NOT_A_TEXT_FILE', op, 'Select a regular UTF-8 text file.')
      }
      if (op.kind === 'update') {
        const after = op.hunks.length ? await updateText(before, op.hunks, op.path, signal) : before
        if (after === before && c.kind !== 'move')
          throw problem('NO_CHANGE', op, 'The update does not change this file.')
        c.after = after === before ? c.before : await stage(textBytes(after), c.before!.mode)
      }
    }
  }
  const delta = deltaOf(changes)
  if (!delta.length) throw new Refusal('NO_CHANGE', 'The patch produces no tree changes.')
  return { changes, delta }
}

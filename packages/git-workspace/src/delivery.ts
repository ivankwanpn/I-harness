import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { publishWorkspaceFile, workspaceConflictDiff } from '@ih-neo/workspace-tools'
import {
  deliveryError,
  diskFile,
  imageOf,
  replacementMetadata,
  sameImage,
  sha256,
  textFile,
  type DiskFile,
  type FileImage,
} from './delivery-files.ts'

type Options = {
  input?: string | Buffer
  signal?: AbortSignal
  maximum?: number
  finishIssued?: boolean
  readCheckoutSettings?: boolean
  consume?: (data: Buffer) => void
}
type Command = (args: string[], options?: Options) => Promise<Buffer>
type GitBlob = { mode: string; content: Buffer }
type Context = {
  workspace: string
  repositoryId: string
  ref: string
  base: string
  maximum: number
  command: Command
  git: (cwd: string, args: string[], options?: Options) => Promise<Buffer>
  checkPath: (file: string) => string
  head: (signal?: AbortSignal) => Promise<{ revision: string }>
  review: (
    version: string,
    signal?: AbortSignal,
  ) => Promise<{
    version: string
    revision: string
    files?: { path: string; status: string }[]
    skippedNames?: number
  }>
  blob: (revision: string, file: string, signal?: AbortSignal) => Promise<GitBlob | undefined>
}
export type DeliverySelection = { version: string; paths?: string[]; all?: boolean }
export type DeliveryFile = {
  path: string
  action: 'create' | 'modify' | 'delete'
  state: 'ready' | 'matching' | 'conflict'
  before?: FileImage | null
  after?: FileImage | null
  merged?: boolean
  code?: string
  message?: string
}
type PreparedFile = { info: DeliveryFile; disk?: DiskFile; after?: Buffer | null }
const exitCode = (e: unknown) => (e as { exitCode?: number })?.exitCode
const changed = (diff?: string) =>
  deliveryError('DELIVERY_TARGET_CHANGED', '檢閱後工作區、暫存內容或提案已變更，請重新預覽。' + (diff ? '\n' + diff : ''))
const refuse = (code: string, message: string): never => {
  throw deliveryError(code, message)
}
async function closeAfterFailure(cause: unknown, close: () => Promise<void>): Promise<never> {
  try {
    await close()
  } catch (cleanup) {
    throw new AggregateError([cause, cleanup], 'Preparation and cleanup failed', { cause })
  }
  throw cause
}
async function optional(command: Command, args: string[], signal?: AbortSignal) {
  try {
    return (await command(args, { signal, readCheckoutSettings: args[0] === 'config' }))
      .toString('utf8')
      .trimEnd()
  } catch (e) {
    if (exitCode(e) === 1) return ''
    throw e
  }
}
async function workspaceContext(src: Context, paths: string[], signal?: AbortSignal) {
  const selected = new Set(paths),
    wanted = new Set<string>(),
    index = new Map<string, string[]>(),
    blocked = new Set<string>()
  for (const file of paths) {
    const parts = file.split('/')
    for (let i = 1; i <= parts.length; i++) wanted.add(parts.slice(0, i).join('/'))
  }
  let tail = Buffer.alloc(0)
  function consume(chunk: Buffer) {
    const data = tail.length ? Buffer.concat([tail, chunk]) : chunk
    let start = 0,
      end
    while ((end = data.indexOf(0, start)) >= 0) {
      const tab = data.indexOf(9, start)
      if (tab < start || tab > end) throw deliveryError('DELIVERY_INDEX_INVALID', '無法核對 Git 暫存項目。')
      const filename = data.toString('utf8', tab + 1, end),
        fields = data.toString('ascii', start, tab)
      if (wanted.has(filename)) {
        const entries = index.get(filename) ?? []
        entries.push(fields)
        index.set(filename, entries)
        if (!selected.has(filename) || !/^H 100(?:644|755) [0-9a-f]+ 0$/.test(fields)) blocked.add(filename)
      }
      let slash = filename.indexOf('/')
      while (slash >= 0) {
        const parent = filename.slice(0, slash)
        if (selected.has(parent)) blocked.add(parent)
        slash = filename.indexOf('/', slash + 1)
      }
      start = end + 1
    }
    tail = Buffer.from(data.subarray(start))
  }
  const [branch, head, auto, eol, attrBytes] = await Promise.all([
    optional(src.command, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal),
    src
      .command(['rev-parse', '--verify', 'HEAD^{commit}'], { signal })
      .then((x) => x.toString('ascii').trim()),
    optional(src.command, ['config', '--get', 'core.autocrlf'], signal),
    optional(src.command, ['config', '--get', 'core.eol'], signal),
    src.command(['check-attr', '-z', '--stdin', 'filter', 'working-tree-encoding', 'ident', 'text', 'eol'], {
      input: paths.join('\0') + '\0',
      readCheckoutSettings: true,
      signal,
      maximum: Math.max(
        65536,
        paths.reduce((n, p) => n + Buffer.byteLength(p) * 5 + 4096, 0),
      ),
    }),
    src.command(['ls-files', '--stage', '-v', '-z'], { signal, consume }),
  ])
  if (tail.length) throw deliveryError('DELIVERY_INDEX_INVALID', 'Git 暫存清單不完整。')
  const attrs = new Map<string, Record<string, string>>()
  const fields = attrBytes.toString('utf8').split('\0')
  if (fields.pop() !== '' || fields.length !== paths.length * 15)
    throw deliveryError('DELIVERY_ATTRIBUTES_INVALID', '無法核對檔案的 Git 轉換設定。')
  for (let i = 0; i < fields.length; i += 3) {
    const file = fields[i]!,
      values = attrs.get(file) ?? Object.create(null)
    values[fields[i + 1]!] = fields[i + 2]!
    attrs.set(file, values)
  }
  const indexFingerprint = sha256(JSON.stringify([[...index].sort(), [...blocked].sort()]))
  const signature = sha256(JSON.stringify([branch, head, auto, eol, indexFingerprint, [...attrs]]))
  return { branch, head, attrs, auto, eol, index, blocked, indexFingerprint, signature }
}
function checkout(content: Buffer, style: string) {
  if (!style) return content
  const lf = textFile(content).replace(/\r\n/g, '\n')
  return Buffer.from(style === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf)
}
function workStyle(
  attrs: Record<string, string>,
  disk: Buffer | null,
  base: Buffer | undefined,
  auto: string,
  eol: string,
) {
  if (attrs.text === 'unset') return ''
  if (attrs.eol === 'crlf' || attrs.eol === 'lf') return attrs.eol
  if (disk) {
    const s = textFile(disk)
    if (base && !base.includes(13) && s.includes('\r\n') && !/(?:^|[^\r])\n/u.test(s)) return 'crlf'
    return ''
  }
  if (auto === 'true') return 'crlf'
  return attrs.text !== 'unspecified' && eol === 'crlf' ? 'crlf' : ''
}
async function scratch(src: Context) {
  let parent = ''
  for (const candidate of [os.tmpdir(), os.homedir()]) {
    const resolved = await realpath(candidate),
      relative = path.relative(src.workspace, resolved)
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
      parent = resolved
      break
    }
  }
  if (!parent) refuse('DELIVERY_SCRATCH_UNAVAILABLE', '找不到工作區外的私人預覽目錄。')
  const dir = await mkdtemp(path.join(parent, 'ih-neo-delivery-'))
  const original = await lstat(dir, { bigint: true }),
    gitdir = path.join(dir, 'repo.git')
  async function close() {
    const actual = await lstat(dir, { bigint: true })
    if (
      !actual.isDirectory() ||
      actual.isSymbolicLink() ||
      actual.dev !== original.dev ||
      actual.ino !== original.ino ||
      path.dirname(dir) !== parent ||
      path.relative(dir, await realpath(dir))
    )
      throw deliveryError('DELIVERY_CLEANUP_UNCONFIRMED', '無法確認暫存目錄的身分。')
    await rm(dir, { recursive: true, force: false })
  }
  try {
    await src.git(dir, [
      'init',
      '--bare',
      '--template=',
      '--object-format=' + (src.base.length === 64 ? 'sha256' : 'sha1'),
      '-q',
      gitdir,
    ])
    await mkdir(path.join(gitdir, 'info'), { recursive: true })
    // Highest-priority attributes for this private Git repository. Patch exact working bytes.
    await writeFile(
      path.join(gitdir, 'info', 'attributes'),
      '* -diff -text !filter -ident !working-tree-encoding !eol !crlf !merge\n',
      { flag: 'wx', mode: 0o600 },
    )
    const run = (cwd: string, args: string[], options?: Options) =>
      src.git(
        cwd,
        [
          '--git-dir=' + gitdir,
          '--work-tree=' + cwd,
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.attributesFile=/dev/null',
          '-c',
          'core.quotePath=false',
          ...args,
        ],
        options,
      )
    const git: Command = (args, options) => run(dir, args, options)
    return { dir, git, atWorktree: run, close }
  } catch (e) {
    return closeAfterFailure(e, close)
  }
}
type Scratch = Awaited<ReturnType<typeof scratch>>
async function merge(
  temp: Scratch,
  ours: Buffer,
  base: Buffer,
  theirs: Buffer,
  maximum: number,
  signal?: AbortSignal,
) {
  const files = ['ours', 'base', 'theirs'].map((n) => path.join(temp.dir, n))
  await Promise.all([ours, base, theirs].map((bytes, i) => writeFile(files[i]!, bytes, { mode: 0o600 })))
  try {
    return await temp.git(['merge-file', '-p', '--', ...files], {
      signal,
      maximum: Math.max(maximum, ours.length + base.length + theirs.length + 512),
    })
  } catch (e) {
    const rc = exitCode(e)
    if (rc && rc > 0 && rc < 128) refuse('DELIVERY_MERGE_CONFLICT', '本機與提案修改重疊。請先處理這個檔案。')
    throw e
  }
}
async function trees(temp: Scratch, files: PreparedFile[], signal?: AbortSignal) {
  const objects = new Map<string, string>()
  async function tree(side: 'before' | 'after') {
    await temp.git(['read-tree', '--empty'], { signal })
    let input = ''
    for (const f of files) {
      if (f.info.state !== 'ready') continue
      const meta = f.info[side],
        content = side === 'before' ? f.disk!.content : f.after
      if (!meta || !content) continue
      let blob = objects.get(meta.sha256)
      if (!blob) {
        blob = (await temp.git(['hash-object', '-w', '--stdin', '--no-filters'], { input: content, signal }))
          .toString('ascii')
          .trim()
        objects.set(meta.sha256, blob)
      }
      input += meta.mode + ' ' + blob + '\t' + f.info.path + '\0'
    }
    if (input) await temp.git(['update-index', '-z', '--index-info'], { input, signal })
    return (await temp.git(['write-tree'], { signal })).toString('ascii').trim()
  }
  return [await tree('before'), await tree('after')]
}
export async function observeDelivery(
  workspace: string,
  files: readonly DeliveryFile[],
  maximum: number,
  checkPath: (p: string) => string,
) {
  const rows = []
  for (const file of files) {
    try {
      const disk = await diskFile(workspace, checkPath(file.path), maximum)
      rows.push({
        path: file.path,
        state: sameImage(disk.image, file.after ?? null)
          ? 'matches-result'
          : sameImage(disk.image, file.before ?? null)
            ? 'original'
            : 'different',
        current: disk.image,
        observedAt: new Date().toISOString(),
      })
    } catch (e) {
      rows.push({
        path: file.path,
        state: 'unavailable',
        code: (e as NodeJS.ErrnoException).code ?? 'DELIVERY_READ_FAILED',
      })
    }
  }
  return rows
}
export async function prepareDelivery(src: Context, selection: DeliverySelection, signal?: AbortSignal) {
  if (
    !selection ||
    !/^[a-f0-9]{64}$/.test(selection.version) ||
    (selection.all === true
      ? selection.paths !== undefined
      : !Array.isArray(selection.paths) || !selection.paths.length)
  )
    refuse('INVALID_DELIVERY_SELECTION', '請從這一版提案選擇要套用的檔案。')
  const review = await src.review(selection.version, signal),
    changes = new Map(review.files?.map((f) => [f.path, f.status]))
  if (selection.all && review.skippedNames)
    refuse('DELIVERY_NAME_UNSUPPORTED', '提案含有無法顯示的檔名，請明確選擇可檢閱的檔案。')
  const paths = (selection.all ? [...changes.keys()] : [...selection.paths!])
    .map((p) => src.checkPath(p))
    .sort()
  if (
    !paths.length ||
    new Set(paths.map((p) => p.normalize('NFC').toLowerCase())).size !== paths.length ||
    paths.some((p) => !changes.has(p))
  )
    refuse('INVALID_DELIVERY_SELECTION', '檔案必須出現在這份檢閱清單且各自有唯一名稱。')
  const ctx = await workspaceContext(src, paths, signal),
    temp = await scratch(src)
  try {
    const files: PreparedFile[] = []
    for (const file of paths) {
      signal?.throwIfAborted()
      const status = changes.get(file)!,
        action = status === 'A' ? 'create' : status === 'D' ? 'delete' : 'modify'
      let disk: DiskFile | undefined
      try {
        if (process.platform === 'win32' && /[<>?"*|]/.test(file))
          refuse('DELIVERY_PATH_UNSUPPORTED', '此 Git 檔名無法在 Windows 工作區建立。')
        if (
          !['A', 'D', 'M'].includes(status) ||
          [...ctx.blocked].some((p) => p === file || file.startsWith(p + '/'))
        )
          refuse('DELIVERY_INDEX_CONFLICT', '此路徑有未合併、特殊或跨儲存庫的 Git 項目。')
        const attrs = ctx.attrs.get(file)!
        if (
          ['filter', 'working-tree-encoding', 'ident'].some(
            (k) => !['unset', 'unspecified'].includes(attrs[k]!),
          )
        )
          refuse('DELIVERY_CONVERSION_UNSUPPORTED', '此路徑使用自訂 Git 內容轉換。')
        disk = await diskFile(src.workspace, file, src.maximum, signal)
        const [base, tip] = await Promise.all([
          src.blob(src.base, file, signal),
          src.blob(review.revision, file, signal),
        ])
        if (base) textFile(base.content)
        if (tip) textFile(tip.content)
        if (disk.content) textFile(disk.content)
        if (
          (base?.mode !== tip?.mode && base && tip) ||
          (process.platform === 'win32' && !base && tip?.mode === '100755')
        )
          refuse('DELIVERY_MODE_UNSUPPORTED', '此檔案需要額外的 Git 模式變更。')
        const style = workStyle(attrs, disk.content, base?.content, ctx.auto, ctx.eol)
        const left = base && checkout(base.content, style),
          right = tip && checkout(tip.content, style)
        let after: Buffer | null = right ?? null,
          merged = false
        if (!base && right) {
          if (disk.content && !disk.content.equals(right))
            refuse('DELIVERY_FILE_EXISTS', '新增位置已有不同的本機檔案。')
          if (!disk.content && ctx.index.has(file))
            refuse('DELIVERY_LOCAL_DELETION', '這個已暫存的檔案目前在工作區已刪除。')
        } else if (left && !tip) {
          if (disk.content && !disk.content.equals(left))
            refuse('DELIVERY_MERGE_CONFLICT', '會刪除已有本機修改的檔案。')
        } else if (left && right) {
          if (!disk.content) refuse('DELIVERY_LOCAL_DELETION', '工作檔已刪除，請先處理刪除與修改的差異。')
          const ours = disk.content!
          if (!ours.equals(left) && !ours.equals(right)) {
            after = await merge(temp, ours, left, right, src.maximum, signal)
            merged = true
          }
        } else refuse('DELIVERY_DELTA_INVALID', '無法核對提案檔案的基準與目標。')
        if (after && after.length > src.maximum)
          refuse('DELIVERY_FILE_TOO_LARGE', '合併結果超過文字檔大小預算。')
        const image = after ? imageOf(after, disk.image?.mode ?? tip!.mode) : null
        files.push({
          disk,
          after,
          info: {
            path: file,
            action,
            before: disk.image,
            after: image,
            state: sameImage(disk.image, image) ? 'matching' : 'ready',
            ...(merged && { merged }),
          },
        })
      } catch (e) {
        signal?.throwIfAborted()
        const err = e as Error & { code?: string; publicMessage?: string }
        if (!err.publicMessage || !err.code) throw e
        files.push({
          disk,
          info: {
            path: file,
            action,
            state: 'conflict',
            code: err.code,
            message: err.publicMessage,
            ...(disk && { before: disk.image }),
          },
        })
      }
    }
    const replacing = files.filter((f) => f.info.state === 'ready' && f.disk?.image).map((f) => f.info.path)
    const special = await replacementMetadata(src.workspace, replacing, signal)
    for (const f of files)
      if (special.has(f.info.path)) {
        f.info = {
          ...f.info,
          state: 'conflict',
          code: 'DELIVERY_FILE_METADATA',
          message: '此檔案有無法由 Git 保留的權限或額外資料。',
        }
      }
    const infos = files.map((f) => f.info)
    const id = sha256(
      JSON.stringify([
        'worktree-delivery-v1',
        src.repositoryId,
        src.ref,
        src.base,
        review.revision,
        ctx.signature,
        files.map((f) => [f.info, f.disk?.identity]),
      ]),
    )
    const summary = {
      id,
      workspace: src.workspace,
      base: src.base,
      ref: src.ref,
      revision: review.revision,
      version: review.version,
      branch: ctx.branch || null,
      head: ctx.head,
      indexFingerprint: ctx.indexFingerprint,
      files: infos,
      canApply: infos.some((f) => f.state === 'ready') && infos.every((f) => f.state !== 'conflict'),
    }
    if ((await src.head(signal)).revision !== review.revision) throw changed()
    const range = await trees(temp, files, signal)
    const flags = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--full-index', '--no-color']
    const maxPatch = files.reduce(
      (n, f) => n + 3 * ((f.info.before?.bytes ?? 0) + (f.info.after?.bytes ?? 0)) + 4096,
      65536,
    )
    async function validate(cancel?: AbortSignal) {
      if (
        (await src.head(cancel)).revision !== review.revision ||
        (await workspaceContext(src, paths, cancel)).signature !== ctx.signature
      )
        throw changed()
      for (const f of files) {
        const actual = await diskFile(src.workspace, f.info.path, src.maximum, cancel)
        if (actual.identity !== f.disk?.identity || !sameImage(actual.image, f.info.before ?? null))
          throw changed(workspaceConflictDiff(f.disk?.content ?? null, actual.content))
      }
    }
    return {
      // Renderer data and the backup callback must never own the files that
      // the publication closure has already verified and pinned.
      summary: structuredClone(summary),
      close: temp.close,
      async diff(file: string, cancel?: AbortSignal) {
        const item = infos.find((f) => f.path === file)
        if (!item) refuse('INVALID_DELIVERY_SELECTION', '請選擇預覽清單中的檔案。')
        if (item!.state !== 'ready') return ''
        return (
          await temp.git([...flags, '--text', ...range, '--', file], {
            maximum: 3 * ((item!.before?.bytes ?? 0) + (item!.after?.bytes ?? 0)) + 65536,
            signal: cancel,
          })
        ).toString('utf8')
      },
      async publish(
        record: (originals: { path: string; bytes: Buffer }[]) => Promise<void>,
        cancel?: AbortSignal,
      ) {
        if (!summary.canApply) refuse('DELIVERY_NOT_READY', '這份預覽仍有衝突或已經相符。')
        await validate(cancel)
        const batches: { cwd: string; strip: number; patch: Buffer }[] = []
        const patchOptions = { maximum: maxPatch, signal: cancel }
        if (files.some((f) => f.info.state === 'ready' && f.info.action !== 'delete')) {
          const patch = await temp.git(
            [...flags, '--binary', '--diff-filter=AM', ...range, '--'],
            patchOptions,
          )
          batches.push({ cwd: src.workspace, strip: 1, patch })
        }
        // Check deletions relative to their physical parent. The publisher
        // removes only the selected file and never prunes user-owned directories.
        for (const f of files.filter((f) => f.info.state === 'ready' && f.info.action === 'delete')) {
          const patch = await temp.git([...flags, '--binary', ...range, '--', f.info.path], patchOptions)
          batches.push({
            cwd: path.dirname(path.join(src.workspace, f.info.path)),
            strip: f.info.path.split('/').length,
            patch,
          })
        }
        if (!batches.length || batches.some((b) => !b.patch.length))
          refuse('DELIVERY_DELTA_INVALID', '找不到預覽所對應的變更。')
        const apply = (strip: number) => ['apply', '--binary', '--whitespace=nowarn', '-p' + strip]
        try {
          for (const b of batches)
            await temp.atWorktree(b.cwd, [...apply(b.strip), '--check', '-'], {
              input: b.patch,
              signal: cancel,
            })
        } catch (cause) {
          cancel?.throwIfAborted()
          // If a concurrent save invalidated Git's preflight, report that
          // version conflict instead of presenting it as a generic Git error.
          await validate(cancel)
          throw Object.assign(
            deliveryError(
              'DELIVERY_WORKTREE_CHECK_FAILED',
              'Git 未能核對所有選取檔案的原始內容。請重新預覽。',
            ),
            { cause },
          )
        }
        await record(
          files
            .filter((f) => f.info.state === 'ready' && f.disk?.content)
            .map((f) => ({ path: f.info.path, bytes: Buffer.from(f.disk!.content!) })),
        )
        let code: string | undefined,
          nativeExit: number | undefined,
          attempted = false,
          uncertain = false,
          recoveryPath: string | undefined,
          contextPreserved = true
        try {
          if ((await replacementMetadata(src.workspace, replacing, cancel)).size) throw changed()
          await validate(cancel)
          // Git's --check validates the entire patch. A second git apply would
          // unlink later paths after checking them, losing a concurrent save.
          // Capture and compare each reviewed file, then publish without replacement.
          const active = cancel ?? new AbortController().signal
          for (const f of files) {
            if (f.info.state !== 'ready') continue
            const disk = f.disk!
            const receipt = await publishWorkspaceFile(src.workspace, {
              path: f.info.path,
              parents: disk.parents,
              before: disk.content === null ? null : { info: disk.info!, bytes: disk.content },
              after: f.after!,
              executable: f.info.after?.mode === '100755',
            }, active)
            if (receipt.errorCode) {
              uncertain = receipt.outcomeUnknown === true
              if (uncertain) {
                try {
                  recoveryPath = JSON.parse(receipt.content).recoveryPath
                } catch { /* No recoverable file location was established. */ }
              }
              if (['FILE_CHANGED', 'FILE_EXISTS', 'FILE_NOT_FOUND'].includes(receipt.errorCode)) throw changed()
              throw deliveryError(receipt.errorCode, '工作檔未能安全套用。')
            }
            attempted = true
          }
          nativeExit = 0
        } catch (e) {
          code = (e as NodeJS.ErrnoException).code ?? 'DELIVERY_APPLY_FAILED'
          nativeExit = exitCode(e)
        }
        const observations = await observeDelivery(src.workspace, infos, src.maximum, src.checkPath)
        let conflict: { path: string; diff: string } | undefined
        const different = observations.find((o) => o.state === 'different')
        if (different) {
          const before = files.find((f) => f.info.path === different.path)?.disk
          try {
            const current = await diskFile(src.workspace, different.path, src.maximum)
            if (before && sameImage(current.image, different.current ?? null)) {
              const diff = workspaceConflictDiff(before.content, current.content)
              if (diff) conflict = { path: different.path, diff }
            }
          } catch {
            // No excerpt is safer than attributing a newer change to this delivery.
          }
        }
        try {
          const current = await workspaceContext(src, paths)
          contextPreserved =
            current.branch === ctx.branch &&
            current.head === ctx.head &&
            current.indexFingerprint === ctx.indexFingerprint
        } catch {
          contextPreserved = false
        }
        if (!contextPreserved) code ??= 'DELIVERY_WORKSPACE_CHANGED_DURING_APPLY'
        const actual = observations.filter((row) => infos.find((f) => f.path === row.path)?.state === 'ready')
        const status = uncertain || (attempted && !contextPreserved)
          ? 'unconfirmed'
          : !attempted
            ? 'not-applied'
            : !code && observations.every((r) => r.state === 'matches-result')
              ? 'applied'
              : actual.every((r) => r.state === 'original')
                ? 'not-applied'
                : actual.some((r) => r.state === 'matches-result')
                  ? 'partial'
                  : 'unconfirmed'
        return {
          status, nativeExit, code, observations, contextPreserved,
          ...(conflict && { conflict }), ...(recoveryPath && { recoveryPath }),
        }
      },
    }
  } catch (e) {
    return closeAfterFailure(e, temp.close)
  }
}

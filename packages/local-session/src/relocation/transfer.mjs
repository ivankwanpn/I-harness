import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isDeepStrictEqual } from 'node:util'
import { completedInputs } from '../completed-inputs.mjs'
import { copyCommitGeneration, readTextJournal } from '@ih-neo/commit-log-journal'
import { materializeGitProposal, openGitProposal } from '@ih-neo/git-workspace'
import { rebindHistoricalSummary } from '@ih-neo/compaction'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { withResource } from '../resource.mjs'
import { inspectInputImages } from '../images.mjs'
import {
  collectSnapshot,
  digest,
  fail,
  fileHash,
  filesIn,
  hashFields,
  identity,
  usageKinds,
  usageLedgerRoot,
} from './inventory.mjs'
import { renderTransferArchive } from './archive-index.mjs'
import { receiptBindingEdits, relocatedModelJobHeader } from './receipt-bindings.mjs'

const run = promisify(execFile)
const generation = (s) => 'session.v' + s.COMMIT_LOG_GENERATION + '.jsonl'
const mkdir = (dir) => fs.mkdir(dir, { recursive: true, mode: 0o700 })
const writeOnce = (file, data) => fs.writeFile(file, data, { flag: 'wx', mode: 0o600 })
const fields = [
  'jobId',
  'originalJob',
  'owner',
  'summaryKey',
  'key',
  'sessionBirth',
  'sourceSha256',
  'sha256',
  'recordSha256',
  'inputId',
]
function disjoint(a, b) {
  const contains = (root, target) => {
    const rel = path.relative(root, target)
    return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
  }
  if (contains(a, b) || contains(b, a))
    fail('TRANSFER_PATH_OVERLAP', '快照、封存、新工作區與狀態目錄必須各自獨立。')
}
async function physicalTarget(value) {
  const requested = path.resolve(value)
  try {
    return await fs.realpath(requested)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    const parent = path.dirname(requested)
    if (parent === requested) throw e
    return path.join(await physicalTarget(parent), path.basename(requested))
  }
}
async function git(cwd, args) {
  return (
    await run(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.hooksPath=' + path.join(cwd, '.git', 'neo-transfer-empty-hooks'),
        ...args,
      ],
      { cwd, windowsHide: true, encoding: 'utf8' },
    )
  ).stdout.trim()
}
async function copyExclusive(from, to, expected) {
  await mkdir(path.dirname(to))
  await fs.copyFile(from, to, constants.COPYFILE_EXCL)
  if ((await fileHash(to)) !== expected) fail('TRANSFER_SOURCE_CHANGED', '複製的檔案未能核對。')
}
async function locateImage(data, ref, supplementalImages) {
  const native = data.blobs.find((x) => x.sum === ref.sha256)?.file
  for (const p of [native, ...(supplementalImages ?? [])].filter(Boolean)) {
    const stat = await fs.lstat(p)
    if (stat.isFile() && stat.size === ref.bytes && (await fileHash(p)) === ref.sha256) return p
  }
  fail('TRANSFER_IMAGE_MISSING', '對話引用的圖片缺少原始位元組。可用同一張原圖補足，無法核對時不發佈。')
}
function stateTarget(row, { work, id, birth, jobHeaders, summaries }) {
  const h = row.header,
    lead = path.join(work.key, work.directoryId),
    base = { ...h, birth }
  if (usageKinds.includes(h.kind))
    return { dir: usageLedgerRoot(work, h.kind), id: hashFields([id, birth]), header: base }
  switch (h.kind) {
    case 'ih-neo/model-presentation':
      return {
        dir: path.join('model-presentation', lead),
        id: hashFields([id, birth, h.inputId]),
        header: base,
      }
    case 'ih-neo/session-goal':
      return { dir: path.join('goals', lead), id: birth, header: base }
    case 'ih-neo/session-goal-v3':
      // Only the header birth binding moves with the root; canonical v3 event
      // rows name sessionId, not birth, and are copied byte-for-byte exact.
      return { dir: path.join('goals-v3', lead), id: birth, header: base }
    case 'ih-neo/summary-selection':
      return { dir: path.join('history-summaries', lead, birth), id: 'selection', header: base }
    case 'ih-neo/history-summary': {
      const sum = summaries.get(h.key)?.after,
        job = jobHeaders.get(h.firstJob)
      if (!sum || !job) fail('TRANSFER_SUMMARY_UNCONFIRMED', '無法核對原始摘要工作。')
      return {
        dir: path.join('history-summaries', lead, birth),
        id: sum.key.split('/').at(-1),
        header: { ...base, key: sum.key, firstJob: job.id },
      }
    }
    case 'ih-neo/background-job': {
      const header = jobHeaders.get(h.id)
      return {
        dir: path.join('sessions', work.key, '.jobs', work.directoryId, digest(id), 'models'),
        id: header.id,
        header,
      }
    }
    default:
      fail('TRANSFER_UNSUPPORTED_STATE', '台帳尚無搬移實作。')
  }
}
/** Move an explicitly selected, quiescent native root snapshot to a fresh workspace. This never dispatches a model, a tool, or an old goal. */
export async function relocateNativeSession({
  sourceHome,
  sourceWorkspace,
  sessionId,
  destinationWorkspace,
  destinationHome,
  archiveRoot,
  runtime,
  storage: injectedStorage,
  supplementalImages = [],
  signal = new AbortController().signal,
}) {
  // `runtime` remains accepted for existing callers; commit storage is the Neo-owned package.
  void runtime
  if (
    ![sourceHome, sourceWorkspace, destinationWorkspace, destinationHome, archiveRoot].every(
      (v) => typeof v === 'string' && path.isAbsolute(v),
    ) ||
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId === '.' ||
    sessionId === '..' ||
    /[\\/\0]/.test(sessionId) ||
    path.win32.parse(sessionId).root
  )
    fail('TRANSFER_INVALID_INPUT', '請提供本機絕對路徑與指定的根會話。')
  sourceHome = await fs.realpath(sourceHome)
  sourceWorkspace = await fs.realpath(sourceWorkspace)
  ;[destinationWorkspace, destinationHome, archiveRoot] = await Promise.all(
    [destinationWorkspace, destinationHome, archiveRoot].map(physicalTarget),
  )
  const roots = [sourceHome, sourceWorkspace, destinationWorkspace, destinationHome, archiveRoot]
  for (let i = 0; i < roots.length; i++) for (const other of roots.slice(i + 1)) disjoint(roots[i], other)
  for (const p of [destinationWorkspace, archiveRoot]) {
    try {
      await fs.lstat(p)
      fail('TRANSFER_TARGET_EXISTS', '目的工作區或封存已存在，沒有覆蓋任何資料。')
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }
  await mkdir(destinationHome)
  const stage = await fs.mkdtemp(path.join(destinationHome, '.transfer-')),
    sourceLock = path.join(stage, 'read-locks'),
    imageFiles = new Map(),
    storage = injectedStorage ?? neoCommitLog
  await mkdir(sourceLock)
  try {
    const oldWork = await identity(sourceWorkspace)
    const data = await collectSnapshot({
      storage,
      home: sourceHome,
      work: oldWork,
      sessionId,
      lockRoot: sourceLock,
    })
    for (const ref of data.refs.values()) {
      const file = await locateImage(data, ref, supplementalImages)
      const checked = await inspectInputImages(
        undefined,
        [
          {
            name: ref.name,
            mediaType: ref.mediaType,
            dataBase64: (await fs.readFile(file)).toString('base64'),
          },
        ],
        signal,
      )
      if (!isDeepStrictEqual(checked[0].ref, ref))
        fail('TRANSFER_IMAGE_MISMATCH', '原圖尺寸或內容與引用不符。')
      imageFiles.set(ref.sha256, file)
    }
    await mkdir(path.dirname(archiveRoot))
    await fs.mkdir(archiveRoot, { mode: 0o700 })
    const sourceRows = [data.main, ...data.rows],
      archiveEntries = []
    for (const row of sourceRows) {
      signal.throwIfAborted()
      await copyExclusive(row.file, path.join(archiveRoot, 'original', row.rel), row.sha256)
      archiveEntries.push({
        path: row.rel.split(path.sep).join('/'),
        sha256: row.sha256,
        kind: row.header.kind,
        records: row.records.length,
      })
    }
    for (const [sum, file] of imageFiles) {
      const rel = path.join(
        'sessions',
        oldWork.key,
        '.images',
        oldWork.directoryId,
        digest(sessionId),
        sum + '.bin',
      )
      await copyExclusive(file, path.join(archiveRoot, 'original', rel), sum)
      archiveEntries.push({ path: rel.split(path.sep).join('/'), sha256: sum, kind: 'image' })
    }
    await writeOnce(
      path.join(archiveRoot, 'original-manifest.json'),
      JSON.stringify(
        { kind: 'ih-neo/original-snapshot', birth: data.birth, head: data.head, files: archiveEntries },
        null,
        2,
      ),
    )
    // From here on, even a late source change cannot change the captured inputs.
    const original = await openGitProposal(sourceWorkspace, data.main.header.proposal),
      tip = (await original.status()).revision
    const head = await git(sourceWorkspace, ['rev-parse', 'HEAD^{commit}']),
      format = await git(sourceWorkspace, ['rev-parse', '--show-object-format'])
    await mkdir(path.dirname(destinationWorkspace))
    await fs.mkdir(destinationWorkspace, { mode: 0o700 })
    await git(destinationWorkspace, ['init', '-q', '--template=', '--object-format=' + format])
    const proposal = await materializeGitProposal({
      sourceWorkspace,
      destinationWorkspace,
      binding: data.main.header.proposal,
      expectedTip: tip,
      expectedHead: head,
    })
    const work = await identity(destinationWorkspace),
      stageState = path.join(stage, 'state')
    const copied = [],
      mappedJobs = new Map(),
      jobHeaders = new Map(),
      summaries = new Map()
    async function copy(row, dst, bindings) {
      const physical = path.join(archiveRoot, 'original', row.rel),
        root = path.dirname(path.dirname(physical))
      const options = { root, sessionId: row.id, lockRoot: sourceLock }
      const targetRoot = path.join(stageState, dst.dir)
      await mkdir(targetRoot)
      const result = await withResource(await storage.openCommitLog(options, 'read'), (reader) =>
        copyCommitGeneration(storage, {
          stagingRoot: stage,
          source: { root, reader, lockRoot: sourceLock },
          target: { root: targetRoot, sessionId: dst.id, header: dst.header },
          ...(bindings && {
            explicitDerivedFields: fields,
            ...(row.header.kind === 'ih-neo/background-job' && { verifiedJobIds: bindings.jobIds }),
            transformOps: ({ ops }) =>
              receiptBindingEdits({
                ...bindings,
                jobKind: row.header.origin?.kind,
                kind: row.header.kind,
                ops,
              }),
          }),
        }),
      )
      const locator = { root: targetRoot, sessionId: dst.id, lockRoot: sourceLock },
        relative = path.join(dst.dir, dst.id, generation(storage))
      copied.push({
        sourcePath: row.rel,
        targetPath: relative,
        kind: row.header.kind,
        sourceFile: row.sha256,
        ...result,
      })
      return { locator, relative }
    }
    const main = await copy(data.main, {
      dir: path.join('sessions', work.key),
      id: sessionId,
      header: {
        ...data.main.header,
        workspace: work.name,
        directoryId: work.directoryId,
        proposal: proposal.binding,
      },
    })
    const newRoot = await withResource(await storage.openCommitLog(main.locator, 'read'), (log) => ({
      birth: log.records()[0].digest,
      turns: completedInputs(readTextJournal(log)),
    }))
    const oldBirth = data.birth,
      newBirth = newRoot.birth
    for (const row of data.rows.filter((r) => r.header.kind === 'ih-neo/history-summary')) {
      const v = row.records.at(-1).ops[0]?.patch
      if (v?.phase !== 'published') fail('TRANSFER_UNCONFIRMED_SUMMARY', '有未結束的摘要，沒有發佈目標會話。')
      const migrated = rebindHistoricalSummary({
        record: v.record,
        sessionId,
        oldBirth,
        newBirth,
        originalTurns: data.turns,
        relocatedTurns: newRoot.turns,
      })
      if (!migrated) fail('TRANSFER_SUMMARY_MISMATCH', '摘要與完整原文投影不符。')
      summaries.set(row.header.key, { before: v.record, after: migrated.summary })
    }
    for (const row of data.rows.filter((r) => r.header.kind === 'ih-neo/background-job')) {
      const header = relocatedModelJobHeader({
        header: row.header,
        status: row.records.at(-1).ops[0].patch.neoJob.status,
        oldBirth,
        newBirth,
        summaries,
      })
      mappedJobs.set(row.header.id, header.id)
      jobHeaders.set(row.header.id, header)
    }
    const archivedRuns = [],
      archivedAutomaticPolicies = []
    for (const row of data.rows) {
      signal.throwIfAborted()
      if (row.header.kind === 'ih-neo/auto-summary-control') {
        archivedAutomaticPolicies.push({ file: row.rel, sha256: row.sha256, records: row.records.length })
        continue // Preserve historical permission, never authorize a paid run in a new workspace.
      }
      if (row.header.kind === 'ih-neo/goal-run') {
        // Round input IDs and tool evidence refer to the original birth and original record digests.
        // Keep the completed run as exact read-only evidence. A new workspace cannot resume it.
        archivedRuns.push({
          file: row.rel,
          sha256: row.sha256,
          phase: row.records.at(-1).ops[0].patch.goalRun.phase,
          records: row.records.length,
        })
        continue
      }
      await copy(row, stateTarget(row, { work, id: sessionId, birth: newBirth, jobHeaders, summaries }), {
        oldBirth,
        newBirth,
        jobIds: mappedJobs,
        summaries,
      })
    }
    for (const [sum] of imageFiles) {
      const from = path.join(
        archiveRoot,
        'original',
        'sessions',
        oldWork.key,
        '.images',
        oldWork.directoryId,
        digest(sessionId),
        sum + '.bin',
      )
      await copyExclusive(
        from,
        path.join(
          stageState,
          'sessions',
          work.key,
          '.images',
          work.directoryId,
          digest(sessionId),
          sum + '.bin',
        ),
        sum,
      )
    }
    if (!isDeepStrictEqual(data.descriptors, (await filesIn(sourceHome)).toSorted()))
      fail('TRANSFER_SOURCE_CHANGED', '來源檔案清單在搬移期間已變更。')
    for (const row of sourceRows)
      if ((await fileHash(row.file)) !== row.sha256)
        fail('TRANSFER_SOURCE_CHANGED', '封存以後來源有新內容。沒有發佈新會話。')
    if (
      (await original.status()).revision !== tip ||
      (await git(sourceWorkspace, ['rev-parse', 'HEAD^{commit}'])) !== head
    )
      fail('TRANSFER_SOURCE_CHANGED', '來源 Git 提交已變更。')
    const receipt = {
      schema: 1,
      kind: 'ih-neo/root-relocation',
      sessionId,
      source: { workspace: sourceWorkspace, birth: oldBirth, head: data.head },
      target: { workspace: work.folder, home: destinationHome, birth: newBirth },
      records: data.main.records.length,
      inputs: data.inputs,
      commit: proposal.head,
      tip: proposal.tip,
      sourceBinding: data.main.header.proposal,
      targetBinding: proposal.binding,
      images: [...data.refs.keys()],
      archive: archiveRoot,
      archivedRuns,
      ...(archivedAutomaticPolicies.length && { archivedAutomaticPolicies }),
      archiveEntries,
      copied,
      jobIds: Object.fromEntries(mappedJobs),
      summaryKeys: Object.fromEntries([...summaries].map(([k, v]) => [k, v.after.key])),
    }
    // Keep a durable transfer receipt in private Neo state for this one birth, away from the model's workspace.
    const receiptRel = path.join('transfers', work.key, work.directoryId, digest(sessionId), 'receipt.json')
    await mkdir(path.dirname(path.join(stageState, receiptRel)))
    await writeOnce(path.join(stageState, receiptRel), JSON.stringify(receipt, null, 2))
    const files = await filesIn(stageState)
    for (const name of new Set(files.map((f) => f.split(path.sep)[0]))) {
      const at = path.join(destinationHome, name, work.key)
      await mkdir(path.dirname(at))
      await fs.mkdir(at, { mode: 0o700 })
    }
    for (const f of [...files.filter((f) => f !== main.relative), main.relative]) {
      signal.throwIfAborted()
      const to = path.join(destinationHome, f)
      await mkdir(path.dirname(to))
      await fs.link(path.join(stageState, f), to)
    }
    await withResource(
      await storage.openCommitLog(
        { root: path.join(destinationHome, 'sessions', work.key), sessionId, lockRoot: sourceLock },
        'read',
      ),
      (final) => {
        if (
          final.header().workspace !== work.name ||
          final.header().directoryId !== work.directoryId ||
          final.records()[0].digest !== newBirth ||
          final.records().at(-1).digest !== copied[0].target.head.split('.')[1]
        )
          fail('TRANSFER_PUBLICATION_UNKNOWN', '新會話已發佈，但還無法核對完整提交。請保留原始封存。')
      },
    )
    await writeOnce(path.join(archiveRoot, 'transfer.json'), JSON.stringify(receipt, null, 2))
    await writeOnce(path.join(archiveRoot, 'index.html'), renderTransferArchive(receipt))
    return receipt
  } finally {
    // stage is freshly allocated by mkdtemp directly under the selected state directory.
    if (path.dirname(stage) === destinationHome && path.basename(stage).startsWith('.transfer-'))
      await fs.rm(stage, { recursive: true, force: true })
  }
}

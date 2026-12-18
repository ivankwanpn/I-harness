import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { openGitProposal } from '@ih-neo/git-workspace'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { withResource } from '../resource.mjs'
import {
  digest,
  fail,
  fileHash,
  hashFields,
  hex,
  identity,
  matchesUsageLedgers,
  usageKinds,
  usageLedgerRoot,
} from './inventory.mjs'
import { linkedJobUsage, matchesJobUsage } from './receipt-bindings.mjs'

const refused = () => fail('TRANSFER_VERIFICATION_FAILED', '無法核對搬移時的原檔、目標會話或 Git 提案。')
async function child(root, rel) {
  if (
    typeof rel !== 'string' ||
    path.isAbsolute(rel) ||
    path.win32.parse(rel).root ||
    rel.split(/[\\/]/).some((s) => !s || s === '.' || s === '..' || s.includes('\0'))
  )
    refused()
  const p = path.join(root, ...rel.split(/[\\/]/)),
    resolved = await fs.realpath(p)
  if (path.relative(p, resolved)) refused()
  return p
}
/** Offline verification is also valid after more turns have been appended. Never opens a writer or resolves a provider. */
export async function verifyNativeRelocation({
  destinationWorkspace,
  destinationHome,
  sessionId,
  archiveRoot,
  runtime,
  storage: injectedStorage,
}) {
  // `runtime` remains accepted for existing callers; commit storage is the Neo-owned package.
  void runtime
  const ws = await identity(destinationWorkspace),
    home = await fs.realpath(destinationHome),
    archive = await fs.realpath(archiveRoot)
  const transfer = await child(
    home,
    path.join('transfers', ws.key, ws.directoryId, digest(sessionId), 'receipt.json'),
  )
  const r = JSON.parse(await fs.readFile(transfer, 'utf8'))
  if (
    r.kind !== 'ih-neo/root-relocation' ||
    r.schema !== 1 ||
    r.sessionId !== sessionId ||
    path.relative(r.target.workspace, ws.folder) ||
    path.relative(r.target.home, home) ||
    path.relative(r.archive, archive) ||
    !hex(r.source.birth) ||
    !hex(r.target.birth)
  )
    refused()
  const archivedReceipt = JSON.parse(await fs.readFile(await child(archive, 'transfer.json'), 'utf8'))
  if (!isDeepStrictEqual(r, archivedReceipt)) refused()
  const locks = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-verify-move-'))
  const storage = injectedStorage ?? neoCommitLog
  try {
    for (const e of r.archiveEntries) {
      if ((await fileHash(await child(archive, 'original/' + e.path))) !== e.sha256) refused()
    }
    const read = async (file) => {
      if (path.basename(file) !== 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl') refused()
      return withResource(
        await storage.openCommitLog(
          {
            root: path.dirname(path.dirname(file)),
            sessionId: path.basename(path.dirname(file)),
            lockRoot: locks,
          },
          'read',
        ),
        (log) => ({
          header: log.header(),
          records: log.records(),
          ...(log.header().kind === 'ih-neo/text-session' && { facts: readTextJournal(log) }),
        }),
      )
    }
    const anchor = (row) => row.seq - 1 + '.' + row.digest
    const sourceJobs = [],
      targetJobs = []
    const sourceUsage = new Map(),
      targetUsage = new Map()
    let currentRecords = 0
    for (const c of r.copied) {
      const targetFile = await child(home, c.targetPath)
      const source = await read(await child(archive, 'original/' + c.sourcePath)),
        target = await read(targetFile)
      const n = c.records
      if (
        source.header.kind !== c.kind ||
        target.header.kind !== c.kind ||
        source.records.length !== n ||
        target.records.length < n ||
        anchor(source.records[0]) !== c.source.birth ||
        anchor(target.records[0]) !== c.target.birth ||
        anchor(source.records[n - 1]) !== c.source.head ||
        anchor(target.records[n - 1]) !== c.target.head
      )
        refused()
      if (usageKinds.includes(c.kind)) {
        const targetRoot = path.join(
          home,
          usageLedgerRoot(ws, c.kind),
          hashFields([sessionId, r.target.birth]),
        )
        if (path.dirname(targetFile) !== targetRoot || sourceUsage.has(c.kind)) refused()
        sourceUsage.set(c.kind, source)
        targetUsage.set(c.kind, { ...target, records: target.records.slice(0, n) })
        for (let i = 1; i < n; i++) {
          if (
            source.records[i].at !== target.records[i].at ||
            !isDeepStrictEqual(source.records[i].ops, target.records[i].ops)
          )
            refused()
        }
      } else if (c.kind === 'ih-neo/session-goal-v3') {
        if (
          !isDeepStrictEqual(source.header, {
            kind: c.kind,
            schema: 1,
            sessionId,
            birth: r.source.birth,
          }) ||
          !isDeepStrictEqual(target.header, {
            kind: c.kind,
            schema: 1,
            sessionId,
            birth: r.target.birth,
          }) ||
          path.dirname(targetFile) !==
            path.join(home, 'goals-v3', ws.key, ws.directoryId, r.target.birth)
        )
          refused()
        for (let i = 0; i < n; i++) {
          if (
            source.records[i].at !== target.records[i].at ||
            !isDeepStrictEqual(source.records[i].entries, target.records[i].entries) ||
            !isDeepStrictEqual(
              i === 0 ? source.records[i].ops.slice(1) : source.records[i].ops,
              i === 0 ? target.records[i].ops.slice(1) : target.records[i].ops,
            )
          )
            refused()
        }
      } else if (c.kind === 'ih-neo/background-job') {
        if (
          r.jobIds[source.header.id] !== target.header.id ||
          source.header.origin?.sessionId !== sessionId ||
          target.header.origin?.sessionId !== sessionId ||
          source.header.origin.birth !== r.source.birth ||
          target.header.origin.birth !== r.target.birth ||
          !matchesJobUsage(source) ||
          !matchesJobUsage({ ...target, records: target.records.slice(0, n) })
        )
          refused()
        sourceJobs.push(source)
        targetJobs.push({ ...target, records: target.records.slice(0, n) })
        for (let i = 1; i < n; i++) {
          const previous = source.records[i].ops[0].patch.neoJob?.receipt?.inputComparison?.previous
          const relocated = target.records[i].ops[0].patch.neoJob?.receipt?.inputComparison?.previous
          if (!isDeepStrictEqual(relocated, previous && { ...previous, inputId: r.jobIds[previous.inputId] }))
            refused()
        }
      } else if (c.kind === 'ih-neo/text-session') {
        if (
          !isDeepStrictEqual(target.header.proposal, r.targetBinding) ||
          target.header.workspace !== ws.name ||
          target.header.directoryId !== ws.directoryId ||
          target.records[0].digest !== r.target.birth ||
          source.records[0].digest !== r.source.birth ||
          n !== r.records ||
          !isDeepStrictEqual(source.facts, target.facts.slice(0, source.facts.length))
        )
          refused()
        for (let i = 0; i < n; i++)
          if (
            source.records[i].at !== target.records[i].at ||
            !isDeepStrictEqual(source.records[i].entries, target.records[i].entries) ||
            (i && !isDeepStrictEqual(source.records[i].ops, target.records[i].ops))
          )
            refused()
        currentRecords = target.records.length
      }
    }
    if (
      !currentRecords ||
      !linkedJobUsage(sourceJobs) ||
      !linkedJobUsage(targetJobs) ||
      !matchesUsageLedgers(sourceUsage, sessionId, r.source.birth) ||
      !matchesUsageLedgers(targetUsage, sessionId, r.target.birth)
    )
      refused()
    for (const sha of r.images) {
      if (
        !hex(sha) ||
        (await fileHash(
          await child(
            home,
            path.join('sessions', ws.key, '.images', ws.directoryId, digest(sessionId), sha + '.bin'),
          ),
        )) !== sha
      )
        refused()
    }
    const proposal = await openGitProposal(ws.folder, r.targetBinding)
    if ((await proposal.contentSource(new AbortController().signal, r.tip)).revision !== r.tip) refused()
    return {
      verified: true,
      sessionId,
      transferredRecords: r.records,
      currentRecords,
      inputsAtTransfer: r.inputs,
      images: r.images.length,
      historicalJobs: Object.keys(r.jobIds).length,
      archivedTerminalRuns: r.archivedRuns.length,
      verifiedOriginalFiles: r.archiveEntries.length,
      verifiedNativeGenerations: r.copied.length,
      originalProposalTip: r.tip,
    }
  } finally {
    await fs.rm(locks, { recursive: true, force: true })
  }
}

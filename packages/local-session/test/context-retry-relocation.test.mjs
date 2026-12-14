import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { localWorkspace } from '@ih-neo/local-session'
import { usageId } from '@ih-neo/model-usage'
import { modelUsageStore } from '../src/usage-store.mjs'
import { relocateNativeSession } from '../src/relocation/transfer.mjs'
import { verifyNativeRelocation } from '../src/relocation/verify.mjs'
import { hashFields, identity } from '../src/relocation/inventory.mjs'
import { withResource } from '../src/resource.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY ?? process.env.IH_NEO_RUNTIME
const sessionId = 'recovery'
const ordinary = {
  version: 1,
  sessionId,
  inputId: 'first',
  start: 2,
  step: 2,
  purpose: 'turn',
  outcome: 'failed',
  attempts: [{}],
}
const retry = {
  ...ordinary,
  contextRetry: 1,
  outcome: 'end',
  attempts: [{ inputTokens: 45, outputTokens: 12, inputTokenSemantics: 'includes-cache' }],
  inputComparison: {
    version: 1,
    messages: 1,
    tools: 0,
    previousMessages: 2,
    commonMessages: 0,
    previous: { inputId: 'first', start: 2, step: 2 },
    instructionsChanged: false,
    toolsChanged: false,
    route: 'same',
  },
}

async function fixture(t, writeUsage) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-recovery-transfer-'))
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const args = {
    sessionId,
    runtime,
    sourceWorkspace: path.join(directory, 'source'),
    sourceHome: path.join(directory, 'old-state'),
    destinationWorkspace: path.join(directory, 'target'),
    destinationHome: path.join(directory, 'new-state'),
    archiveRoot: path.join(directory, 'archive'),
  }
  await mkdir(args.sourceWorkspace)
  const git = (...command) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@invalid',
        '-c',
        'core.hooksPath=' + path.join(directory, 'no-hooks'),
        ...command,
      ],
      { cwd: args.sourceWorkspace, windowsHide: true },
    )
  git('init', '--quiet', '--template=')
  await writeFile(path.join(args.sourceWorkspace, 'fixture.txt'), 'Cold relocation fixture\n')
  git('add', 'fixture.txt')
  git('commit', '--quiet', '-m', 'Fixture')
  const source = await identity(args.sourceWorkspace)
  const usageRoot = path.join(args.sourceHome, 'usage', source.key, source.directoryId)
  let birth
  await withResource(
    await localWorkspace(args.sourceWorkspace, { home: args.sourceHome, runtime }),
    async (ws) => {
      const storage = await ws.load('session-commit-log')
      await withResource(await ws.location(sessionId, { propose: true }).writer(false), async (log) => {
        birth = log.records()[0].digest
        for (const fact of [
          { type: 'input/admitted', inputId: 'first', text: 'Fixture.' },
          { type: 'turn/start', inputId: 'first' },
          { type: 'turn/end', inputId: 'first', start: 2, answer: 'Recovered.' },
        ])
          await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
        await writeUsage({ storage, usageRoot, birth, authorize: () => expect(log.open).toBe(true) })
      })
    },
  )
  return { args, birth }
}

it.skipIf(!runtime)(
  'archives both native usage ledgers and rebinds recovery to the target birth without changing receipt coordinates',
  async (t) => {
    const { args, birth } = await fixture(t, ({ storage, usageRoot, birth, authorize }) =>
      withResource(modelUsageStore(storage, usageRoot, sessionId, birth, authorize), async (ledger) => {
        await ledger.record(ordinary)
        await ledger.record(retry)
      }),
    )
    const proof = await relocateNativeSession(args)
    expect(proof.target.birth).not.toBe(birth)
    const copies = proof.copied.filter((c) => c.kind.startsWith('ih-neo/model-usage'))
    expect(copies.map((c) => c.kind).sort()).toEqual(['ih-neo/model-usage', 'ih-neo/model-usage-recovery'])
    const recovery = copies.find((c) => c.kind === 'ih-neo/model-usage-recovery')
    expect(recovery.sourcePath.split(path.sep)).toContain('.context-recovery')
    expect(path.basename(path.dirname(recovery.sourcePath))).toBe(hashFields([sessionId, birth]))
    expect(recovery.targetPath.split(path.sep)).toContain('.context-recovery')
    expect(path.basename(path.dirname(recovery.targetPath))).toBe(hashFields([sessionId, proof.target.birth]))
    expect(await readFile(path.join(args.archiveRoot, 'original', recovery.sourcePath))).toEqual(
      await readFile(path.join(args.sourceHome, recovery.sourcePath)),
    )
    expect(await verifyNativeRelocation(args)).toMatchObject({ verified: true, verifiedNativeGenerations: 3 })
    const target = await identity(args.destinationWorkspace)
    const usageRoot = path.join(args.destinationHome, 'usage', target.key, target.directoryId)
    await withResource(
      await localWorkspace(args.destinationWorkspace, { home: args.destinationHome, runtime }),
      async (ws) => {
        const storage = await ws.load('session-commit-log')
        const receipts = []
        const sum = await modelUsageStore(storage, usageRoot, sessionId, proof.target.birth).read((r) =>
          receipts.push(r),
        )
        expect(sum).toMatchObject({
          steps: 2,
          attempts: 2,
          reportedAttempts: 1,
          knownInputTokens: 45,
          outputTokens: 12,
        })
        expect(receipts).toEqual([ordinary, retry])
        expect(receipts.map(usageId)).toEqual([usageId(ordinary), usageId(retry)])
      },
    )
  },
  30000,
)

it.skipIf(!runtime)(
  'refuses an ordinary receipt in a recovery ledger before publishing a relocation',
  async (t) => {
    const { args } = await fixture(t, async ({ storage, usageRoot, birth }) => {
      const root = path.join(usageRoot, '.context-recovery')
      await mkdir(root, { recursive: true })
      const options = { root, sessionId: hashFields([sessionId, birth]) }
      const header = { kind: 'ih-neo/model-usage-recovery', schema: 1, sessionId, birth }
      await withResource(await storage.createCommitLog(options, { header }), (log) =>
        log.append({ ops: [{ kind: 'meta', patch: { modelUsage: ordinary } }] }),
      )
    })
    await expect(relocateNativeSession(args)).rejects.toMatchObject({ code: 'TRANSFER_STATE_MISMATCH' })
    await expect(stat(args.destinationWorkspace)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(args.archiveRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  },
  30000,
)

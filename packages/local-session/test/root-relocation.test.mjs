import { expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import {
  localWorkspace,
  relocateNativeSession,
  verifyNativeRelocation,
  withResource,
} from '@ih-neo/local-session'
import { openGitProposal } from '@ih-neo/git-workspace'
import { readTextJournal } from '@ih-neo/commit-log-journal'
const runtime = process.env.IH_AUDIT_GATEWAY
const hash = (v) => createHash('sha256').update(v).digest('hex')
async function fixture(t, openTurn = false) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-reloc-'))
  t.onTestFinished(() => fs.rm(base, { recursive: true, force: true }))
  const sourceWorkspace = path.join(base, 'old-work'),
    sourceHome = path.join(base, 'old-state')
  const destinationWorkspace = path.join(base, 'new-work'),
    destinationHome = path.join(base, 'new-state'),
    archiveRoot = path.join(base, 'archive'),
    sessionId = 'discussion'
  await fs.mkdir(sourceWorkspace)
  const git = (...cmd) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=local@invalid',
        '-c',
        'core.hooksPath=' + path.join(base, 'no-hooks'),
        '-c',
        'commit.gpgSign=false',
        ...cmd,
      ],
      { cwd: sourceWorkspace, windowsHide: true, encoding: 'utf8' },
    ).trim()
  git('init', '-q', '--template=')
  git('config', 'core.autocrlf', 'false')
  await fs.writeFile(path.join(sourceWorkspace, 'price.mjs'), 'export const price = 3\n')
  git('add', '.')
  git('commit', '-qm', 'price')
  let old, oldBinding
  await withResource(await localWorkspace(sourceWorkspace, { home: sourceHome, runtime }), async (ws) =>
    withResource(await ws.location(sessionId, { propose: true }).writer(false), async (log) => {
      oldBinding = log.header().proposal
      for (const f of [
        {
          type: 'input/admitted',
          inputId: 'first',
          text: 'Please keep this literal owner and SHA unchanged.',
        },
        { type: 'turn/start', inputId: 'first' },
        ...(openTurn ? [] : [{ type: 'turn/end', inputId: 'first', start: 2, answer: 'The price is 3.' }]),
      ]) {
        await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: f } }] })
      }
      old = log.records()
    }),
  )
  return {
    args: {
      sourceWorkspace,
      sourceHome,
      destinationWorkspace,
      destinationHome,
      archiveRoot,
      sessionId,
      runtime,
    },
    old,
    oldBinding,
  }
}
it.skipIf(!runtime)(
  'creates a native root that can continue without its source or old Git binding',
  async (t) => {
    const { args: o, old, oldBinding } = await fixture(t)
    const proof = await relocateNativeSession(o)
    expect(proof).toMatchObject({ records: 4, inputs: 1, sessionId: o.sessionId })
    expect(proof.source.birth).not.toBe(proof.target.birth)
    const raw = await fs.readFile(path.join(o.archiveRoot, 'original', proof.archiveEntries[0].path))
    expect(hash(raw)).toBe(proof.archiveEntries[0].sha256)
    expect(await fs.readFile(path.join(o.sourceHome, proof.archiveEntries[0].path))).toEqual(raw)
    await fs.rename(o.sourceHome, o.sourceHome + '-offline')
    await fs.rename(o.sourceWorkspace, o.sourceWorkspace + '-offline')
    await expect(openGitProposal(o.destinationWorkspace, oldBinding)).rejects.toBeTruthy()
    await withResource(
      await localWorkspace(o.destinationWorkspace, { home: o.destinationHome, runtime }),
      async (ws) =>
        withResource(await ws.location(o.sessionId).writer(true), async (log) => {
          expect(
            log
              .records()
              .slice(1)
              .map((r) => [r.at, r.entries, r.ops]),
          ).toEqual(old.slice(1).map((r) => [r.at, r.entries, r.ops]))
          expect(
            (await (await openGitProposal(o.destinationWorkspace, log.header().proposal)).status()).revision,
          ).toBe(proof.tip)
          await log.append({
            ops: [
              {
                kind: 'meta',
                patch: { neoTextFact: { type: 'input/admitted', inputId: 'next', text: 'Continue here.' } },
              },
            ],
          })
          expect(readTextJournal(log).at(-1).fact.inputId).toBe('next')
        }),
    )
    expect(await fs.readFile(path.join(o.archiveRoot, 'original', proof.archiveEntries[0].path))).toEqual(raw)
    expect(await verifyNativeRelocation(o)).toMatchObject({
      verified: true,
      transferredRecords: 4,
      currentRecords: 5,
    })
  },
  30000,
)
it.skipIf(!runtime)(
  'refuses pending inputs before publishing or creating a destination workspace',
  async (t) => {
    const { args } = await fixture(t, true)
    await expect(relocateNativeSession(args)).rejects.toMatchObject({ code: 'TRANSFER_ACTIVE_SESSION' })
    await expect(fs.stat(args.destinationWorkspace)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(args.archiveRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  },
)
it.skipIf(!runtime)('keeps pre-existing destinations and source permissions intact', async (t) => {
  const { args } = await fixture(t)
  await fs.mkdir(args.destinationWorkspace)
  const marker = path.join(args.destinationWorkspace, 'keep')
  await fs.writeFile(marker, 'user data')
  await expect(relocateNativeSession(args)).rejects.toMatchObject({ code: 'TRANSFER_TARGET_EXISTS' })
  expect(await fs.readFile(marker, 'utf8')).toBe('user data')
  await expect(
    relocateNativeSession({ ...args, destinationWorkspace: path.join(args.sourceWorkspace, 'nested') }),
  ).rejects.toMatchObject({ code: 'TRANSFER_PATH_OVERLAP' })
})

it.skipIf(!runtime)(
  'archives the original automatic-summary policy without transferring permission to charge the destination',
  async (t) => {
    const { args } = await fixture(t)
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_MODEL', 'test')
    vi.stubEnv('IH_NEO_BASE_URL', 'http://127.0.0.1:9/v1')
    vi.stubEnv('IH_NEO_API_KEY', 'fixture')
    t.onTestFinished(() => vi.unstubAllEnvs())
    await withResource(
      await localWorkspace(args.sourceWorkspace, { home: args.sourceHome, runtime }),
      async (ws) => {
        const selected = await ws.autoSummary.configure(
          args.sessionId,
          0,
          { profile: null, model: 'test' },
          new AbortController().signal,
        )
        expect(selected.enabled).toBe(true)
      },
    )
    const proof = await relocateNativeSession(args)
    expect(proof.archivedAutomaticPolicies).toHaveLength(1)
    const p = proof.archivedAutomaticPolicies[0]
    expect(hash(await fs.readFile(path.join(args.archiveRoot, 'original', p.file)))).toBe(p.sha256)
    await withResource(
      await localWorkspace(args.destinationWorkspace, { home: args.destinationHome, runtime }),
      async (ws) => {
        expect(await ws.autoSummary.status(args.sessionId)).toMatchObject({
          enabled: false,
          policyVersion: 0,
        })
      },
    )
  },
  30000,
)

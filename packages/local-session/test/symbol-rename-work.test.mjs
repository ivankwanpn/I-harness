import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { openGitProposal } from '@ih-neo/git-workspace'
import { localWorkspace, withResource } from '@ih-neo/local-session'

const installed = path.join(
  process.env.ProgramFiles || 'C:/Program Files',
  'I-harness Desktop',
  'resources',
  'gateway',
)
const runtime =
  process.env.IH_AUDIT_GATEWAY ||
  process.env.IH_NEO_RUNTIME ||
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const cliEntry = fileURLToPath(new URL('../../../apps/cli/src/cli.mjs', import.meta.url))
const session = 'freight-proposal'
const declaration = 'export function freightRate(kg: number) { return kg * 3 }\n'
const consumer = [
  'import { freightRate } from "./freight"',
  'export const quote = freightRate(4)',
  'export const label = "freightRate"',
  'export function localQuote(freightRate: number) { return freightRate + 1 }',
  '',
].join('\n')
const renamedDeclaration = 'export function parcelRate(kg: number) { return kg * 3 }\n'
const renamedConsumer = [
  'import { parcelRate } from "./freight"',
  'export const quote = parcelRate(4)',
  'export const label = "freightRate"',
  'export function localQuote(freightRate: number) { return freightRate + 1 }',
  '',
].join('\n')

async function fixture(onTestFinished) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-rename-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const work = path.join(root, 'repo')
  const home = path.join(root, 'state')
  await mkdir(work)
  const put = (name, content) => writeFile(path.join(work, name), content)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Rename Fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=' + path.join(root, 'no-hooks'),
        ...args,
      ],
      { cwd: work, encoding: 'utf8', windowsHide: true },
    )
  git('init', '--quiet', '--template=', '--object-format=sha1', '--initial-branch=fixture')
  git('config', 'core.autocrlf', 'false')
  await put('README.md', 'Freight quotes\n')
  git('add', 'README.md')
  git('commit', '--quiet', '-m', 'Add project description')
  const earlier = git('rev-parse', 'HEAD').trim()
  await Promise.all([
    put('freight.ts', declaration),
    put('quote.ts', consumer),
    put(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2022', module: 'CommonJS' },
        files: ['freight.ts', 'quote.ts'],
      }),
    ),
  ])
  git('add', '.')
  git('commit', '--quiet', '-m', 'Seed freight calculation')
  const base = git('rev-parse', 'HEAD').trim()
  const blob = (name, rev = base) => git('rev-parse', `${rev}:${name}`).trim()
  // The checked-out and staged versions deliberately differ from the committed TypeScript program.
  await put('freight.ts', 'export const staged = 11\n')
  git('add', 'freight.ts')
  await put('freight.ts', 'export const unstaged = 12\n')
  await put('scratch.ts', 'export const untracked = 13\n')
  const query = {
    path: 'freight.ts',
    project: 'tsconfig.json',
    line: 1,
    column: 17,
    revision: base,
    version: blob('freight.ts'),
    newName: 'parcelRate',
  }
  async function physicalState() {
    const files = ['README.md', 'freight.ts', 'quote.ts', 'tsconfig.json', 'scratch.ts']
    return {
      head: git('symbolic-ref', 'HEAD'),
      revision: git('rev-parse', 'HEAD').trim(),
      index: await readFile(path.join(work, '.git', 'index')),
      status: git('--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'),
      files: await Promise.all(files.map((file) => readFile(path.join(work, file)))),
    }
  }
  const refs = () => git('for-each-ref', '--format=%(refname) %(objectname)')
  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [
        '--no-experimental-sqlite',
        cliEntry,
        'rename',
        ...args,
        '--workspace',
        work,
        '--session',
        session,
        '--json',
      ],
      {
        cwd: work,
        encoding: 'utf8',
        timeout: 45_000,
        windowsHide: true,
        env: { ...process.env, IH_NEO_HOME: home, IH_NEO_RUNTIME: runtime },
      },
    )
  return {
    work,
    git,
    earlier,
    base,
    blob,
    query,
    physicalState,
    refs,
    cli,
    open: () => localWorkspace(work, { home, runtime }),
  }
}

function cliResult(child) {
  expect(child.error).toBeUndefined()
  expect(child.status, child.stderr).toBe(0)
  return JSON.parse(child.stdout)
}

async function proposalSession(ws, id = session) {
  return withResource(await ws.location(id, { propose: true }).writer(false), (log) => log.header().proposal)
}

async function preview(ws, jobs, query) {
  const job = await ws.renames.start(session, 'preview-freight', query, jobs)
  const receipt = await jobs.join(session, job.id)
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ status: 'completed' })
  return ws.renames.page(session, { id: job.id }, jobs)
}

it.skipIf(!runtime)(
  'previews without writing Git state, then publishes exactly once across API and CLI reopen',
  async ({ onTestFinished }) => {
    const f = await fixture(onTestFinished)
    const physical = await f.physicalState()
    const refsBefore = f.refs()
    const { page, proof, binding } = await withResource(await f.open(), (ws) =>
      withResource(ws.backgroundJobs(), async (jobs) => {
        const binding = await proposalSession(ws)
        await proposalSession(ws, 'other-proposal')
        const page = await preview(ws, jobs, f.query)
        expect(page).toMatchObject({
          status: 'completed',
          revision: f.base,
          oldName: 'freightRate',
          newName: 'parcelRate',
          query: { path: 'freight.ts', version: f.query.version, project: 'tsconfig.json' },
          total: 3,
          fileCount: 2,
          nextCursor: null,
        })
        expect(page.digest).toMatch(/^[a-f0-9]{64}$/)
        const locations = page.rows.map(({ path, line, column, oldText, newText, version }) => [
          path,
          line,
          column,
          oldText,
          newText,
          version,
        ])
        expect(locations).toEqual([
          ['freight.ts', 1, 17, 'freightRate', 'parcelRate', f.blob('freight.ts')],
          ['quote.ts', 1, 10, 'freightRate', 'parcelRate', f.blob('quote.ts')],
          ['quote.ts', 2, 22, 'freightRate', 'parcelRate', f.blob('quote.ts')],
        ])
        const proof = { id: page.id, revision: f.base, digest: page.digest }
        expect(await ws.renames.observe(session, proof, jobs)).toMatchObject({
          status: 'not-published',
          base: f.base,
          current: f.base,
        })
        expect(await f.physicalState()).toEqual(physical)
        expect(f.refs()).toBe(refsBefore)

        await expect(ws.renames.apply('other-proposal', proof, jobs)).rejects.toMatchObject({
          code: 'RENAME_PREVIEW_UNAVAILABLE',
        })
        await expect(
          ws.renames.apply(session, { ...proof, revision: f.earlier }, jobs),
        ).rejects.toMatchObject({ code: 'RENAME_CONFIRMATION_MISMATCH' })
        const wrongDigest = (proof.digest.startsWith('0') ? '1' : '0') + proof.digest.slice(1)
        await expect(
          ws.renames.apply(session, { ...proof, digest: wrongDigest }, jobs),
        ).rejects.toMatchObject({ code: 'RENAME_CONFIRMATION_MISMATCH' })
        expect(await ws.renames.observe(session, proof, jobs)).toMatchObject({
          status: 'not-published',
          base: f.base,
          current: f.base,
        })
        expect(f.refs()).toBe(refsBefore)
        expect(await f.physicalState()).toEqual(physical)
        return { page, proof, binding }
      }),
    )

    expect(cliResult(f.cli('show', '--job', proof.id))).toEqual(page)
    const apply = () =>
      cliResult(f.cli('apply', '--job', proof.id, '--confirm', proof.digest, '--revision', f.base))
    const published = apply()
    expect(published).toMatchObject({
      status: 'published',
      sessionId: session,
      id: proof.id,
      base: f.base,
      digest: proof.digest,
      total: 3,
      fileCount: 2,
    })
    expect(f.git('rev-parse', binding.ref).trim()).toBe(published.revision)
    expect(f.git('rev-list', `${f.base}..${binding.ref}`).trim()).toBe(published.revision)
    expect(f.git('rev-parse', `${published.revision}^`).trim()).toBe(f.base)
    expect(
      f.git('diff-tree', '--no-commit-id', '--name-only', '-r', published.revision).trim().split(/\r?\n/),
    ).toEqual(['freight.ts', 'quote.ts'])
    expect(f.git('show', `${published.revision}:freight.ts`)).toBe(renamedDeclaration)
    expect(f.git('show', `${published.revision}:quote.ts`)).toBe(renamedConsumer)
    for (const row of page.rows) expect(row.afterVersion).toBe(f.blob(row.path, published.revision))

    const refsAfter = f.refs()
    expect(cliResult(f.cli('status', '--job', proof.id))).toEqual(published)
    expect(apply()).toEqual(published)
    await withResource(await f.open(), (ws) =>
      withResource(ws.backgroundJobs(), async (jobs) => {
        const { sessionId, ...receipt } = published
        expect(await ws.renames.observe(sessionId, proof, jobs)).toEqual(receipt)
        expect(await ws.renames.apply(sessionId, proof, jobs)).toEqual(receipt)
      }),
    )
    expect(f.refs()).toBe(refsAfter)
    expect(await f.physicalState()).toEqual(physical)
  },
  120_000,
)

it.skipIf(!runtime)(
  'rejects a different blob version and refuses an unpublished preview after its proposal advances',
  async ({ onTestFinished }) => {
    const f = await fixture(onTestFinished)
    await withResource(await f.open(), (ws) =>
      withResource(ws.backgroundJobs(), async (jobs) => {
        const binding = await proposalSession(ws)
        const physical = await f.physicalState()
        const refsBefore = f.refs()
        const cliPreview = (version, operationId) =>
          f.cli(
            'preview',
            '--file',
            f.query.path,
            '--line',
            String(f.query.line),
            '--column',
            String(f.query.column),
            '--to',
            f.query.newName,
            '--tsconfig',
            f.query.project,
            '--revision',
            f.base,
            '--version',
            version,
            '--operation-id',
            operationId,
          )
        const failed = cliPreview(f.blob('quote.ts'), 'wrong-blob')
        expect(failed.error).toBeUndefined()
        expect(failed.status, failed.stderr).toBe(1)
        const failedPreview = JSON.parse(failed.stdout)
        expect(failedPreview).toMatchObject({ status: 'failed', code: 'STALE_PROPOSAL' })
        expect(f.refs()).toBe(refsBefore)
        expect(await f.physicalState()).toEqual(physical)

        const page = cliResult(cliPreview(f.query.version, 'before-advance'))
        expect(page).toMatchObject({ status: 'completed', revision: f.base, total: 3 })
        const proof = { id: page.id, revision: f.base, digest: page.digest }
        await expect(
          ws.renames.apply(session, { ...proof, id: failedPreview.id }, jobs),
        ).rejects.toMatchObject({ code: 'RENAME_PREVIEW_UNAVAILABLE' })
        expect(f.refs()).toBe(refsBefore)

        const proposal = await openGitProposal(f.work, binding)
        const edit = proposal.tools(true).find((tool) => tool.definition.name === 'edit_file')
        const editResult = await edit.execute(
          {
            path: 'README.md',
            revision: f.base,
            version: f.blob('README.md'),
            oldText: 'Freight quotes',
            newText: 'Freight quotes for the warehouse',
          },
          {
            sessionId: session,
            inputId: 'advance-proposal',
            start: 1,
            request: 1,
            callId: 'edit',
            signal: ws.load.signal,
          },
        )
        expect(editResult.errorCode, editResult.content).toBeUndefined()
        const advanced = (await proposal.status()).revision
        expect(advanced).not.toBe(f.base)
        const refsAdvanced = f.refs()

        expect(await ws.renames.observe(session, proof, jobs)).toMatchObject({
          status: 'stale',
          base: f.base,
          current: advanced,
        })
        await expect(ws.renames.apply(session, proof, jobs)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
        expect(await ws.renames.observe(session, proof, jobs)).toMatchObject({
          status: 'stale',
          base: f.base,
          current: advanced,
        })
        expect(f.refs()).toBe(refsAdvanced)
        expect(f.git('show', `${advanced}:freight.ts`)).toBe(declaration)
        expect(f.git('show', `${advanced}:quote.ts`)).toBe(consumer)
        expect(await f.physicalState()).toEqual(physical)
      }),
    )
  },
  90_000,
)

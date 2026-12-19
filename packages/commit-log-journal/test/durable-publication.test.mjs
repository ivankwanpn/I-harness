import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const publication = vi.hoisted(() => ({ calls: [], intercept: undefined, interceptAt: undefined }))
vi.mock('@ih-neo/fs-lock', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    async durablePublish(existing, next, options) {
      publication.calls.push({ existing, next, options })
      if (publication.intercept && next === publication.interceptAt)
        return publication.intercept(actual.durablePublish, existing, next, options)
      return actual.durablePublish(existing, next, options)
    },
  }
})

import * as storage from '@ih-neo/session-commit-log'
import { copyCommitGeneration, toolContextJournalHeader } from '@ih-neo/commit-log-journal'

afterEach(() => {
  publication.calls = []
  publication.intercept = undefined
  publication.interceptAt = undefined
})

const finalPublicationCalls = (targetFile) =>
  publication.calls.filter((call) => call.next === targetFile)

const sourceId = 'source'
const targetId = 'destination'
const fileName = storage.generationFileName(storage.COMMIT_FORMAT_VERSION)
const t0 = '2025-04-17T00:50:30.007Z'
const t1 = '2024-02-29T10:44:20.123Z'
const t2 = '2025-04-17T00:50:31.008Z'

async function fixture(onTestFinished) {
  const dir = await mkdtemp(join(tmpdir(), 'neo-durable-copy-'))
  const sourceRoot = join(dir, 'source-root')
  const stagingRoot = join(dir, 'private-stage')
  const targetRoot = join(dir, 'target-root')
  await mkdir(sourceRoot)
  await mkdir(stagingRoot)
  const sourceLocation = { root: sourceRoot, sessionId: sourceId }
  const target = { root: targetRoot, sessionId: targetId, header: toolContextJournalHeader(targetId) }
  let now = t0
  const writer = await storage.createCommitLog({ ...sourceLocation, now: () => new Date(now) }, {
    header: toolContextJournalHeader(sourceId),
  })
  try {
    now = t1
    await writer.append({
      ops: [{ kind: 'meta', patch: { neoTextFact: { type: 'input/admitted', inputId: 'input', text: 'source\r\n原文 🦊\n ' } } }],
    })
    now = t2
    await writer.append({
      ops: [{ kind: 'meta', patch: { neoTextFact: { type: 'turn/end', inputId: 'input', start: 2, answer: 'source 🧾\n原樣' } } }],
    })
  } finally {
    await writer.close()
  }
  const reader = await storage.openCommitLog(sourceLocation, 'read')
  onTestFinished(async () => {
    try {
      await reader.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  return {
    options: { source: { root: sourceRoot, reader }, target, stagingRoot },
    sourceFile: join(sourceRoot, sourceId, fileName),
    targetRoot,
    targetDir: join(targetRoot, targetId),
    targetFile: join(targetRoot, targetId, fileName),
    stagingRoot,
  }
}

it('publishes the exact canonical generation through fs-lock durability and never replaces it', async ({ onTestFinished }) => {
  expect(process.versions.node.split('.')[0]).toBe('24')
  const { options, sourceFile, targetRoot, targetDir, targetFile, stagingRoot } = await fixture(onTestFinished)
  const sourceBytes = await readFile(sourceFile)
  const receipt = await copyCommitGeneration(storage, options)

  const calls = finalPublicationCalls(targetFile)
  expect(calls).toHaveLength(1)
  expect(calls[0].options).toEqual({ replace: false })
  expect(calls[0].existing.startsWith(stagingRoot)).toBe(true)

  const target = await storage.openCommitLog(options.target, 'read')
  let expected
  let rows
  try {
    rows = target.records()
  } finally {
    await target.close()
  }
  expected = rows.map(({ digest: _digest, ...payload }) => storage.encodeCommit(payload)).join('\n') + '\n'
  const published = await readFile(targetFile)
  expect(published.toString('utf8')).toBe(expected)
  expect(published.equals(sourceBytes)).toBe(false)
  expect(receipt.records).toBe(rows.length)
  expect(receipt.target.head).toBe(`${rows.at(-1).seq - 1}.${rows.at(-1).digest}`)
  expect(await readdir(targetDir)).toEqual([fileName])
  expect(await readdir(stagingRoot)).toEqual([])
  expect(await readFile(sourceFile)).toEqual(sourceBytes)
  expect(options.source.reader.open).toBe(true)

  await expect(copyCommitGeneration(storage, options)).rejects.toMatchObject({ code: 'COPY_TARGET_EXISTS' })
  expect(finalPublicationCalls(targetFile)).toHaveLength(1)
  expect(await readFile(targetFile)).toEqual(published)
  expect(await readdir(targetDir)).toEqual([fileName])
  expect((await readdir(targetRoot)).filter((name) => name !== '.i-harness-locks')).toEqual([targetId])
  expect(await readdir(stagingRoot)).toEqual([])
})

it('keeps a foreign generation intact when exclusive publication loses the race', async ({
  onTestFinished,
}) => {
  const { options, targetDir, targetFile, stagingRoot } = await fixture(onTestFinished)
  const foreign = '{"another":"writer won before publication"}\n'
  publication.intercept = async (actual, existing, next, options) => {
    expect(options).toEqual({ replace: false })
    await writeFile(next, foreign)
    return actual(existing, next, options)
  }
  publication.interceptAt = targetFile
  await expect(copyCommitGeneration(storage, options)).rejects.toMatchObject({ code: 'COPY_TARGET_EXISTS' })
  expect(finalPublicationCalls(targetFile)).toHaveLength(1)
  expect(await readFile(targetFile, 'utf8')).toBe(foreign)
  expect(await readdir(targetDir)).toEqual([fileName])
  expect(await readdir(stagingRoot)).toEqual([])
})

it('reports the durability failure and leaves no target directory when publication cannot install a name', async ({
  onTestFinished,
}) => {
  const { options, targetRoot, targetFile, stagingRoot } = await fixture(onTestFinished)
  const error = Object.assign(new Error('injected write-through failure'), { code: 'EIO' })
  publication.intercept = async () => {
    throw error
  }
  publication.interceptAt = targetFile
  await expect(copyCommitGeneration(storage, options)).rejects.toBe(error)
  const calls = finalPublicationCalls(targetFile)
  expect(calls).toHaveLength(1)
  expect(calls[0].options).toEqual({ replace: false })
  await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(targetRoot)).toEqual([])
  expect(await readdir(stagingRoot)).toEqual([])
  expect(options.source.reader.open).toBe(true)
})

it('removes its own unconfirmed hard link after a durability failure, like POSIX dir fsync errors', async ({
  onTestFinished,
}) => {
  const { options, targetRoot, targetFile, stagingRoot } = await fixture(onTestFinished)
  const error = Object.assign(new Error('injected directory fsync failure after link'), { code: 'EIO' })
  publication.intercept = async (_durablePublish, existing, next, options) => {
    expect(options).toEqual({ replace: false })
    await link(existing, next)
    throw error
  }
  publication.interceptAt = targetFile
  await expect(copyCommitGeneration(storage, options)).rejects.toBe(error)
  expect(finalPublicationCalls(targetFile)).toHaveLength(1)
  await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(targetRoot)).toEqual([])
  expect(await readdir(stagingRoot)).toEqual([])
})

it('does not remove a final generation another writer already replaced after a failed barrier', async ({
  onTestFinished,
}) => {
  const { options, targetDir, targetFile, stagingRoot } = await fixture(onTestFinished)
  const foreign = '{"another":"writer owns this generation"}\n'
  const error = Object.assign(new Error('injected durability failure with a racing writer'), { code: 'EIO' })
  publication.intercept = async (_durablePublish, _existing, next) => {
    await writeFile(next, foreign)
    throw error
  }
  publication.interceptAt = targetFile
  await expect(copyCommitGeneration(storage, options)).rejects.toBe(error)
  expect(finalPublicationCalls(targetFile)).toHaveLength(1)
  expect(await readFile(targetFile, 'utf8')).toBe(foreign)
  expect(await readdir(targetDir)).toEqual([fileName])
  expect(await readdir(stagingRoot)).toEqual([])
})

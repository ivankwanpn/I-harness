import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { LeaseRetirement, SessionLockConflictError } from '@ih-neo/fs-lock'
import { acquireCommitLease, acquireCommitSnapshotLease, CommitLogCleanupError, isAlreadyExists, isNotFound } from '../src/index.ts'
import { CommitLogResources } from '../src/resources.ts'

function fakeLease(events = []) {
  const lease = {
    held: true,
    calls: 0,
    async release() {
      lease.calls++
      events.push('lease')
      lease.held = false
    },
  }
  return lease
}

function fakeHandle(events = [], { failClose = 0, clearFdOnFailure = false } = {}) {
  return {
    fd: 7,
    closeCalls: 0,
    async close() {
      this.closeCalls++
      events.push('file')
      if (this.closeCalls <= failClose) {
        if (clearFdOnFailure) this.fd = -1
        throw new Error('injected close failure')
      }
      this.fd = -1
    },
  }
}

const cleanup = { async close() {} }

describe('CommitLogCleanupError', () => {
  it('carries aggregate errors, code, cause and the original cleanup capability', () => {
    const first = new Error('first failure')
    const second = new Error('second failure')
    const error = new CommitLogCleanupError([first, null, 'text', new Proxy({}, {})], cleanup)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.name).toBe('CommitLogCleanupError')
    expect(error.code).toBe('COMMIT_LOG_CLEANUP_REQUIRED')
    expect(error.errors).toHaveLength(4)
    expect(error.errors[0]).toBe(first)
    expect(error.cause).toBe(first)
    expect(error.message).toBe('Commit log resource cleanup is unresolved (first failure)')
    expect(error.cleanup).toBe(cleanup)

    const single = new CommitLogCleanupError([new Error('Commit log resource cleanup failed')], cleanup)
    expect(single.message).toBe('Commit log resource cleanup failed')
    expect(new CommitLogCleanupError([], cleanup).message).toBe('Commit log resource cleanup is unresolved')
  })
})

describe('CommitLogResources', () => {
  it('closes later file handles before the leases that admitted them, idempotently', async () => {
    const events = []
    const resources = new CommitLogResources()
    const lease = resources.retain(new LeaseRetirement(fakeLease(events)))
    const handle = fakeHandle(events)
    const file = resources.file(handle)
    expect(lease.held).toBe(true)
    expect(file.held).toBe(true)
    await resources.close()
    expect(events).toEqual(['file', 'lease'])
    expect(handle.fd).toBe(-1)
    expect(lease.held).toBe(false)
    await expect(resources.release(file)).resolves.toBeUndefined()
    await resources.close()
    expect(events).toEqual(['file', 'lease'])
    resources.assertHealthy()
  })

  it('closes a withFile handle on success and on work failure, keeping the primary error', async () => {
    const events = []
    const resources = new CommitLogResources()
    const value = await resources.withFile(fakeHandle(events), async () => 'value')
    expect(value).toBe('value')
    expect(events).toEqual(['file'])
    const primary = new Error('work failed')
    const handle = fakeHandle(events)
    await expect(resources.withFile(handle, async () => { throw primary })).rejects.toBe(primary)
    expect(handle.fd).toBe(-1)
    expect(events).toEqual(['file', 'file'])
    resources.assertHealthy()
  })

  it('retains a failed close and exposes a retryable cleanup capability', async () => {
    const events = []
    const resources = new CommitLogResources()
    const handle = fakeHandle(events, { failClose: 1 })
    const file = resources.file(handle)
    const failure = await resources.close().catch((error) => error)
    expect(failure).toBeInstanceOf(CommitLogCleanupError)
    expect(failure.code).toBe('COMMIT_LOG_CLEANUP_REQUIRED')
    expect(failure.errors[0]).toBeInstanceOf(CommitLogCleanupError)
    expect(file.failed).toBe(true)
    expect(file.held).toBe(true)
    expect(() => resources.assertHealthy()).toThrow(CommitLogCleanupError)
    await failure.cleanup.close()
    expect(handle.closeCalls).toBe(2)
    expect(handle.fd).toBe(-1)
    expect(file.held).toBe(false)
    expect(file.failed).toBe(false)
    expect(() => resources.assertHealthy()).not.toThrow()
    await resources.close()
  })

  it('aggregates a work error and a cleanup error while preserving the original resource', async () => {
    const events = []
    const resources = new CommitLogResources()
    const handle = fakeHandle(events, { failClose: 1 })
    const primary = new Error('primary work failure')
    const failure = await resources.withFile(handle, async () => { throw primary }).catch((error) => error)
    expect(failure).toBeInstanceOf(CommitLogCleanupError)
    expect(failure.errors[0]).toBe(primary)
    expect(failure.errors[1]).toBeInstanceOf(CommitLogCleanupError)
    expect(failure.cause).toBe(primary)
    await failure.cleanup.close()
    expect(handle.fd).toBe(-1)
    resources.assertHealthy()
  })

  it('does not retry an uncertain original held state after a failed release', async () => {
    const events = []
    const resources = new CommitLogResources()
    const handle = fakeHandle(events, { failClose: 1, clearFdOnFailure: true })
    const file = resources.file(handle)
    const failure = await resources.close().catch((error) => error)
    expect(failure).toBeInstanceOf(CommitLogCleanupError)
    expect(file.failed).toBe(true)
    expect(file.held).toBe(false)
    const retry = await resources.release(file).catch((error) => error)
    expect(retry).toBeInstanceOf(CommitLogCleanupError)
    expect(handle.closeCalls).toBe(1)
    expect(file.failed).toBe(true)
  })
})

describe('IO helpers and lease namespaces', () => {
  it('classifies filesystem error codes used by the store', () => {
    expect(isNotFound(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe(true)
    expect(isNotFound(Object.assign(new Error('other'), { code: 'EACCES' }))).toBe(false)
    expect(isNotFound(null)).toBe(false)
    expect(isAlreadyExists(Object.assign(new Error('exists'), { code: 'EEXIST' }))).toBe(true)
    expect(isAlreadyExists(Object.assign(new Error('other'), { code: 'ENOENT' }))).toBe(false)
    expect(isAlreadyExists(undefined)).toBe(false)
  })

  it('separates writer and snapshot namespaces and honors shared/exclusive modes publicly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'neo-commit-lease-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const writer = await acquireCommitLease('s', { lockRoot: dir, retryMs: 5, deadlineMs: 40 })
    try {
      expect(writer.held).toBe(true)
      await expect(acquireCommitLease('s', { lockRoot: dir, retryMs: 5, deadlineMs: 40 })).rejects.toBeInstanceOf(SessionLockConflictError)
      const other = await acquireCommitLease('other', { lockRoot: dir, retryMs: 5, deadlineMs: 40 })
      await other.release()
      const readerA = await acquireCommitSnapshotLease('s', { lockRoot: dir, retryMs: 5, deadlineMs: 40 }, 'shared')
      const readerB = await acquireCommitSnapshotLease('s', { lockRoot: dir, retryMs: 5, deadlineMs: 40 }, 'shared')
      try {
        expect(readerA.held).toBe(true)
        expect(readerB.held).toBe(true)
        await expect(acquireCommitSnapshotLease('s', { lockRoot: dir, retryMs: 5, deadlineMs: 40 }, 'exclusive')).rejects.toBeInstanceOf(SessionLockConflictError)
      } finally {
        await readerA.release()
        await readerB.release()
      }
      const exclusive = await acquireCommitSnapshotLease('s', { lockRoot: dir, retryMs: 5, deadlineMs: 40 }, 'exclusive')
      await exclusive.release()
    } finally {
      await writer.release()
    }
    writer.assertSettled()
  })
})

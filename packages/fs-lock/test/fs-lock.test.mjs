import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { access, mkdtempDisposable } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { beforeAll, expect, it, onTestFinished } from 'vitest'
import {
  acquireSessionLock,
  LeaseRetirement,
  lockPathFor,
  SessionLockConflictError,
  SessionLockUnsupportedError,
} from '@ih-neo/fs-lock'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const holderPath = fileURLToPath(new URL('./helpers/lock-holder.mjs', import.meta.url))
const native = process.platform === 'win32' || process.platform === 'linux'
const nativeIt = native ? it : it.skip
const require = createRequire(import.meta.url)

beforeAll(() => {
  const tsc = require.resolve('typescript/lib/tsc.js')
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
}, 30000)

async function scratchLock(name = 'session.lock') {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'neo-fs-lock-'))
  onTestFinished(() => scratch.remove())
  return { root: scratch.path, lockPath: join(scratch.path, '.locks', name) }
}

function startHolder(lockPath) {
  const child = spawn(process.execPath, [holderPath, lockPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const exited = new Promise((resolve, reject) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
    child.once('error', reject)
  })
  exited.catch(() => {})
  return {
    child,
    exited,
    async command(text) {
      child.stdin.write(text + '\n')
      const next = await lines.next()
      if (next.done) throw new Error(`Lock holder exited before replying (${stderr})`)
      return JSON.parse(next.value)
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.stdin.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500)
      try {
        await exited
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

it('computes the legacy-compatible deterministic lock path from the store root and session id', () => {
  const first = lockPathFor('/store/root', 'session-one')
  expect(first).toBe(join('/store/root', '.i-harness-locks', 'd93472bc657326043d080509.lock'))
  expect(lockPathFor('/store/root', 'session-one')).toBe(first)
  expect(first).toBe(
    join(
      '/store/root',
      '.i-harness-locks',
      createHash('sha256').update('session-one').digest('hex').slice(0, 24) + '.lock',
    ),
  )
  expect(lockPathFor('/store/root', '../unsafe/🦊 id')).toBe(
    join('/store/root', '.i-harness-locks', '919320e73622338eeb4458f4.lock'),
  )
  expect(lockPathFor('/store/root', 'session-two')).not.toBe(first)
  expect(lockPathFor('/other/root', 'session-one')).not.toBe(first)
})

it('rejects invalid modes, malformed paths and missing options before creating a lock directory', async () => {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'neo-fs-lock-invalid-'))
  onTestFinished(() => scratch.remove())
  const parent = join(scratch.path, 'never-created')
  const lockPath = join(parent, '.locks', 'session.lock')
  const cases = [
    { lockPath, mode: 'write' },
    { lockPath: '', mode: 'exclusive' },
    { lockPath: '   ', mode: 'exclusive' },
    { lockPath: join(parent, 'bad\0name.lock') },
    { lockPath: 42 },
    null,
    undefined,
  ]
  for (const options of cases) {
    await expect(acquireSessionLock(options)).rejects.toBeInstanceOf(TypeError)
  }
  await expect(access(parent)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('fails closed on platforms without native lock bindings and never creates a lock path', async () => {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'neo-fs-lock-platform-'))
  onTestFinished(() => scratch.remove())
  const lockPath = join(scratch.path, 'unsupported', '.locks', 'session.lock')
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  let error
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    error = await acquireSessionLock({ lockPath }).catch((failure) => failure)
  } finally {
    if (original) Object.defineProperty(process, 'platform', original)
  }
  expect(error).toBeInstanceOf(SessionLockUnsupportedError)
  expect(error.name).toBe('SessionLockUnsupportedError')
  expect(error.message).toContain('unsupported on darwin')
  await expect(access(dirname(lockPath))).rejects.toMatchObject({ code: 'ENOENT' })
})

nativeIt(
  'acquires an exclusive lease, reports held state, releases idempotently and reacquires',
  async () => {
    const { lockPath } = await scratchLock()
    const lease = await acquireSessionLock({ lockPath })
    try {
      expect(lease.held).toBe(true)
      const descriptor = Object.getOwnPropertyDescriptor(lease, 'held')
      expect(typeof descriptor?.get).toBe('function')
      expect(descriptor?.set).toBeUndefined()
      expect(() => {
        lease.held = false
      }).toThrow(TypeError)
      expect(lease.held).toBe(true)
      await lease.release()
      expect(lease.held).toBe(false)
      await lease.release()
      expect(lease.held).toBe(false)
      const again = await acquireSessionLock({ lockPath, deadlineMs: 250 })
      try {
        expect(again.held).toBe(true)
        expect(again).not.toBe(lease)
      } finally {
        await again.release()
      }
    } finally {
      await lease.release()
    }
  },
  15000,
)

nativeIt(
  'fails closed with SessionLockConflictError for a second exclusive holder past the deadline',
  async () => {
    const { lockPath } = await scratchLock()
    const owner = await acquireSessionLock({ lockPath })
    try {
      const error = await acquireSessionLock({
        lockPath,
        deadlineMs: 40,
        retryMs: 5,
        retryMaxMs: 10,
      }).catch((failure) => failure)
      expect(error).toBeInstanceOf(SessionLockConflictError)
      expect(error.name).toBe('SessionLockConflictError')
      expect(error.message).toContain(lockPath)
      expect(owner.held).toBe(true)
    } finally {
      await owner.release()
    }
    const reacquired = await acquireSessionLock({ lockPath, deadlineMs: 500, retryMs: 5, retryMaxMs: 15 })
    try {
      expect(reacquired.held).toBe(true)
    } finally {
      await reacquired.release()
    }
  },
  15000,
)

nativeIt(
  'allows shared holders to coexist while exclusive conflicts with shared and vice versa',
  async () => {
    const { lockPath } = await scratchLock('shared.lock')
    const short = { lockPath, deadlineMs: 40, retryMs: 5, retryMaxMs: 10 }
    const sharedA = await acquireSessionLock({ lockPath, mode: 'shared' })
    const sharedB = await acquireSessionLock({ lockPath, mode: 'shared' })
    try {
      expect(sharedA.held).toBe(true)
      expect(sharedB.held).toBe(true)
      await expect(acquireSessionLock({ ...short, mode: 'exclusive' })).rejects.toBeInstanceOf(
        SessionLockConflictError,
      )
      await sharedA.release()
      expect(sharedA.held).toBe(false)
      await expect(acquireSessionLock({ ...short, mode: 'exclusive' })).rejects.toBeInstanceOf(
        SessionLockConflictError,
      )
      await sharedB.release()
    } finally {
      await sharedA.release()
      await sharedB.release()
    }

    const exclusive = await acquireSessionLock({ lockPath, mode: 'exclusive' })
    try {
      expect(exclusive.held).toBe(true)
      await expect(acquireSessionLock({ ...short, mode: 'shared' })).rejects.toBeInstanceOf(
        SessionLockConflictError,
      )
      await expect(acquireSessionLock({ ...short, mode: 'exclusive' })).rejects.toBeInstanceOf(
        SessionLockConflictError,
      )
    } finally {
      await exclusive.release()
    }
    const sharedAfter = await acquireSessionLock({ lockPath, mode: 'shared', deadlineMs: 500 })
    try {
      expect(sharedAfter.held).toBe(true)
    } finally {
      await sharedAfter.release()
    }
  },
  15000,
)

nativeIt(
  'arbitrates a lease across processes and hands ownership both ways on explicit release',
  async () => {
    const { lockPath } = await scratchLock('handoff.lock')
    const holder = startHolder(lockPath)
    const conflict = { lockPath, deadlineMs: 60, retryMs: 5, retryMaxMs: 15 }
    try {
      expect(await holder.command('acquire exclusive 0')).toMatchObject({
        ok: true,
        event: 'acquired',
        held: true,
      })
      await expect(acquireSessionLock(conflict)).rejects.toBeInstanceOf(SessionLockConflictError)

      expect(await holder.command('release')).toMatchObject({
        ok: true,
        event: 'released',
        held: false,
      })
      const parent = await acquireSessionLock({ lockPath, deadlineMs: 500 })
      try {
        expect(parent.held).toBe(true)
        expect(await holder.command('acquire exclusive 0')).toMatchObject({
          ok: false,
          event: 'error',
          name: 'SessionLockConflictError',
        })
      } finally {
        await parent.release()
      }
      expect(parent.held).toBe(false)
      expect(await holder.command('acquire exclusive 1000')).toMatchObject({
        ok: true,
        event: 'acquired',
        held: true,
      })
      await expect(acquireSessionLock(conflict)).rejects.toBeInstanceOf(SessionLockConflictError)
      expect(await holder.command('release')).toMatchObject({
        ok: true,
        event: 'released',
        held: false,
      })
      const after = await acquireSessionLock({ lockPath, deadlineMs: 1000, retryMs: 5, retryMaxMs: 20 })
      try {
        expect(after.held).toBe(true)
      } finally {
        await after.release()
      }
    } finally {
      await holder.stop()
    }
  },
  20000,
)

nativeIt(
  'auto-releases a child process lease when the child exits gracefully or is killed',
  async () => {
    const { lockPath } = await scratchLock('death.lock')
    const acquireParent = () =>
      acquireSessionLock({ lockPath, deadlineMs: 2000, retryMs: 5, retryMaxMs: 20 })
    const conflict = { lockPath, deadlineMs: 50, retryMs: 5, retryMaxMs: 10 }

    const graceful = startHolder(lockPath)
    try {
      expect(await graceful.command('acquire exclusive 0')).toMatchObject({ ok: true, event: 'acquired' })
      await expect(acquireSessionLock(conflict)).rejects.toBeInstanceOf(SessionLockConflictError)
      graceful.child.stdin.write('exit\n')
      expect(await graceful.exited).toMatchObject({ code: 0 })
    } finally {
      await graceful.stop()
    }
    const afterExit = await acquireParent()
    try {
      expect(afterExit.held).toBe(true)
    } finally {
      await afterExit.release()
    }

    const killed = startHolder(lockPath)
    try {
      expect(await killed.command('acquire exclusive 0')).toMatchObject({ ok: true, event: 'acquired' })
      await expect(acquireSessionLock(conflict)).rejects.toBeInstanceOf(SessionLockConflictError)
      killed.child.kill('SIGKILL')
      const exit = await killed.exited
      expect(exit.code !== 0 || exit.signal !== null).toBe(true)
    } finally {
      await killed.stop()
    }
    const afterKill = await acquireParent()
    try {
      expect(afterKill.held).toBe(true)
    } finally {
      await afterKill.release()
    }
  },
  25000,
)

it('loads the built dist entry with the public API and working native leases', async () => {
  const built = await import(pathToFileURL(join(packageRoot, 'dist', 'index.js')).href)
  expect(Object.keys(built).sort()).toEqual(
    [
      'DurablePublishUnsupportedError',
      'LeaseRetirement',
      'SessionLockConflictError',
      'SessionLockUnsupportedError',
      'acquireSessionLock',
      'durablePublish',
      'lockPathFor',
    ].sort(),
  )
  expect(built.lockPathFor('/store/root', 'session-one')).toBe(lockPathFor('/store/root', 'session-one'))
  const { lockPath } = await scratchLock('dist.lock')
  if (!native) {
    const unsupported = await built.acquireSessionLock({ lockPath }).catch((failure) => failure)
    expect(unsupported).toBeInstanceOf(built.SessionLockUnsupportedError)
    return
  }
  const lease = await built.acquireSessionLock({ lockPath })
  try {
    expect(lease.held).toBe(true)
    const error = await built
      .acquireSessionLock({ lockPath, deadlineMs: 40, retryMs: 5, retryMaxMs: 10 })
      .catch((failure) => failure)
    expect(error).toBeInstanceOf(built.SessionLockConflictError)
  } finally {
    await lease.release()
  }
  expect(lease.held).toBe(false)
  const retirement = new built.LeaseRetirement(await built.acquireSessionLock({ lockPath }))
  expect(retirement.held).toBe(true)
  await retirement.release()
  retirement.assertSettled()
  expect(retirement.held).toBe(false)
}, 20000)

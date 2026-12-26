import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, rmSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
const { test } =
  process.env.VITEST === 'true' && process.env.VITEST_WORKER_ID !== undefined
    ? await import('vitest')
    : await import('node:test')
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { createWorkspaceWatch } from '@ih-neo/workspace-watch'
import { eventName, targetParts } from '../src/paths.mjs'
import { bindWorkspace } from '../src/workspace.mjs'

const windows = process.platform === 'win32'
const file = (name) => ({ kind: 'file', path: name })
const listing = (name) => ({ kind: 'directory', path: name })

async function fixture(t) {
  const scratch = await mkdtemp(
    path.join(process.env.WORKSPACE_WATCH_TEST_TMP ?? tmpdir(), 'workspace-watch-'),
  )
  const root = path.join(scratch, 'workspace')
  await mkdir(path.join(root, 'src'), { recursive: true })
  await writeFile(path.join(root, 'src', 'view.txt'), 'initial')
  const bound = []
  ;(t.after ?? t.onTestFinished).call(t, async () => {
    for (const watcher of bound) watcher.close()
    await rm(scratch, { recursive: true, force: true })
  })
  return {
    root,
    scratch,
    async bind(options, backend) {
      const watcher = await (backend
        ? bindWorkspace(root, options, backend)
        : createWorkspaceWatch(root, options))
      bound.push(watcher)
      return watcher
    },
  }
}

function fakeWatch(stat = lstat) {
  const opened = []
  const backend = {
    lstat: stat,
    watch(absolute, options, listener) {
      assert.equal(options.recursive, false)
      const handle = new EventEmitter()
      const entry = { absolute, closes: 0, emit: listener, handle }
      handle.close = () => {
        entry.closes++
        handle.emit('close')
      }
      opened.push(entry)
      return handle
    },
  }
  return { opened, backend, at: (absolute) => opened.findLast((entry) => entry.absolute === absolute) }
}

async function nativeEvent(lease, cursor, assertEvent) {
  const event = await lease.next(cursor)
  assert.ok(event)
  assertEvent(event)
  return event
}

test(
  'real nonrecursive watches survive atomic replace, rename, unlink and recreate of an open file',
  { timeout: 12000 },
  async (t) => {
    const f = await fixture(t)
    const watcher = await f.bind()
    const view = await watcher.subscribe(file('src/view.txt'))
    const directory = await watcher.subscribe(listing('src'))
    const parent = path.join(f.root, 'src')
    const destination = path.join(parent, 'view.txt')
    const moved = path.join(parent, 'moved.txt')
    let cursor = view.cursor
    let previous = -1n
    const expectChange = (event) => {
      assert.equal(event.type, 'change')
      assert.ok(event.revision > previous)
      assert.deepEqual(Object.keys(event).sort(), ['cursor', 'revision', 'type'])
      previous = event.revision
    }

    for (const mutate of [
      async () => {
        const swap = path.join(parent, '.swap')
        await writeFile(swap, 'saved')
        await rename(swap, destination)
      },
      () => rename(destination, moved),
      () => rename(moved, destination),
      () => unlink(destination),
      () => writeFile(destination, 'recreated'),
      () => writeFile(destination, 'updated'),
    ]) {
      // A save can emit duplicates. A fresh lease starts after the previous operation's hints.
      const fresh = await watcher.subscribe(listing('src'))
      const event = nativeEvent(view, cursor, expectChange)
      const directoryEvent = nativeEvent(fresh, fresh.cursor, (hint) => assert.equal(hint.type, 'change'))
      await mutate()
      cursor = (await event).cursor
      await directoryEvent
      fresh.close()
    }
    assert.ok(await directory.next(directory.cursor))
    view.close()
    assert.equal(await view.next(cursor), null)
  },
)

test(
  'deduplicates native handles, scopes names and releases each lease independently',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t)
    const fake = fakeWatch()
    const watcher = await f.bind(undefined, fake.backend)
    const controller = new AbortController()
    const [first, second, directory] = await Promise.all([
      watcher.subscribe(file('src/view.txt'), { signal: controller.signal }),
      watcher.subscribe(file(windows ? 'src\\view.txt' : 'src/view.txt')),
      watcher.subscribe(listing('src')),
    ])
    const src = fake.at(path.join(f.root, 'src'))
    assert.equal(new Set(fake.opened.map(({ absolute }) => absolute)).size, fake.opened.length)
    const waiting = first.next(first.cursor)
    const sibling = directory.next(directory.cursor)
    src.emit('rename', Buffer.from('unrelated-secret.txt'))
    const directoryEvent = await sibling
    assert.equal(directoryEvent.type, 'change')
    assert.ok(
      !JSON.stringify(directoryEvent, (_, value) =>
        typeof value === 'bigint' ? String(value) : value,
      ).includes('secret'),
    )
    assert.equal(await Promise.race([waiting, delay(40, 'pending')]), 'pending')
    const next = second.next(second.cursor)
    src.emit('change', Buffer.from('view.txt'))
    assert.equal((await waiting).type, 'change')
    assert.equal((await next).type, 'change')

    const pending = first.next((await waiting).cursor)
    controller.abort()
    assert.equal(await pending, null)
    assert.equal(src.closes, 0)
    second.close()
    assert.equal(src.closes, 0)
    directory.close()
    assert.ok(fake.opened.every(({ closes }) => closes === 1))

    const replacement = await watcher.subscribe(file('src/view.txt'))
    const replacementSrc = fake.at(path.join(f.root, 'src'))
    assert.notEqual(replacementSrc, src)
    src.emit('change', Buffer.from('view.txt'))
    src.handle.emit('error', new Error('late callback'))
    replacementSrc.emit('change', null)
    assert.equal((await replacement.next(replacement.cursor)).reason, 'ambiguous-event')
    watcher.close()
    assert.ok(fake.opened.every(({ closes }) => closes === 1))
  },
)

test('replays retained hints and signals lost or foreign history', { timeout: 5000 }, async (t) => {
  const f = await fixture(t)
  const fake = fakeWatch()
  const watcher = await f.bind({ historyLimit: 2 }, fake.backend)
  const lease = await watcher.subscribe(file('src/view.txt'))
  const peer = await watcher.subscribe(file('src/view.txt'))
  const src = fake.at(path.join(f.root, 'src'))
  const foreign = await lease.next(peer.cursor)
  assert.equal(foreign.reason, 'history-gap')
  assert.equal(foreign.cursor, lease.cursor)

  const events = []
  let cursor = lease.cursor
  for (const hint of [Buffer.from('view.txt'), Buffer.from([0xff]), Buffer.from('view.txt')]) {
    const next = lease.next(cursor)
    await assert.rejects(lease.next(cursor), /one pending/)
    src.emit('change', hint)
    const event = await next
    events.push(event)
    cursor = event.cursor
  }
  const [one, two, three] = events
  assert.equal(two.reason, 'ambiguous-event')
  assert.equal(two.terminal, false)
  assert.ok(one.revision < two.revision && two.revision < three.revision)
  assert.deepEqual(await lease.next(one.cursor), two)
  assert.deepEqual(await lease.next(two.cursor), three)
  const gap = await lease.next(lease.cursor)
  assert.equal(gap.reason, 'history-gap')
  assert.equal(gap.cursor, three.cursor)
})

test(
  'explicitly invalidates on observed overflow, error and unexpected close',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t)
    const fake = fakeWatch()
    const watcher = await f.bind(undefined, fake.backend)
    const rootLease = await watcher.subscribe(listing('.'))
    const rootHandle = fake.at(f.root)
    for (const [reason, nativeEvent, argument] of [
      ['overflow', 'error', Object.assign(new Error('private native message'), { code: 'ENOBUFS' })],
      ['watcher-error', 'error', new Error('private native message')],
      ['watcher-closed', 'close', undefined],
    ]) {
      const lease = await watcher.subscribe(file('src/view.txt'))
      const src = fake.at(path.join(f.root, 'src'))
      src.handle.emit(nativeEvent, argument)
      const hint = await lease.next(lease.cursor)
      assert.equal(hint.type, 'rescan-required')
      assert.equal(hint.reason, reason)
      assert.equal(hint.terminal, true)
      assert.equal(await lease.next(hint.cursor), null)
      assert.equal(src.closes, 1)
      assert.equal(rootHandle.closes, 0)
    }
    const next = rootLease.next(rootLease.cursor)
    rootLease.close()
    assert.equal(await next, null)
  },
)

test(
  'real root replacement terminates file and listing leases and prevents reuse of the binding',
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t)
    const watcher = await f.bind()
    const view = await watcher.subscribe(file('src/view.txt'))
    const dir = await watcher.subscribe(listing('.'))
    const expectInvalidation = (hint) => {
      assert.equal(hint.type, 'rescan-required')
      assert.equal(hint.terminal, true)
      assert.ok(['root-changed', 'watcher-error'].includes(hint.reason))
    }
    const replaceRoot = async () => {
      if (windows) {
        // Open handles can block rename. Finish the replacement before watch
        // callbacks can observe just the removal of src under the old root.
        rmSync(f.root, { recursive: true })
        mkdirSync(f.root)
      } else {
        await rename(f.root, path.join(f.scratch, 'moved'))
        await mkdir(f.root)
      }
    }
    const [fileResult, directoryResult] = await Promise.all([
      nativeEvent(view, view.cursor, expectInvalidation),
      nativeEvent(dir, dir.cursor, expectInvalidation),
      replaceRoot(),
    ])
    assert.equal(await view.next(fileResult.cursor), null)
    assert.equal(await dir.next(directoryResult.cursor), null)
    await assert.rejects(watcher.subscribe(listing('.')), /root-changed|no longer available/)
  },
)

test(
  'closing a real lease settles a pending next without interrupting a peer',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t)
    const watcher = await f.bind()
    const view = await watcher.subscribe(file('src/view.txt'))
    const peer = await watcher.subscribe(file('src/view.txt'))
    const pending = view.next(view.cursor)
    const peerResult = peer.next(peer.cursor)
    view.close()
    assert.equal(await pending, null)
    await writeFile(path.join(f.root, 'src', 'view.txt'), 'peer update')
    assert.equal((await peerResult).type, 'change')
    const latest = (await peerResult).cursor
    const pendingPeer = peer.next(latest)
    watcher.close()
    const event = await pendingPeer
    if (event) assert.equal(await peer.next(event.cursor), null)
  },
)

test(
  'rejects escaping symlinks and junctions and invalidates a substituted file or ancestor',
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t)
    const outside = path.join(f.scratch, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'view.txt'), 'outside')
    await symlink(outside, path.join(f.root, 'link'), windows ? 'junction' : 'dir')
    const fake = fakeWatch()
    const watcher = await f.bind(undefined, fake.backend)
    await assert.rejects(watcher.subscribe(file('link/view.txt')), /real directories/)
    await assert.rejects(watcher.subscribe(listing('link')), /real directories/)
    await assert.rejects(createWorkspaceWatch(path.join(f.root, 'link')), /real directories/)
    assert.ok(!fake.opened.some(({ absolute }) => absolute === path.join(f.root, 'link')))
    const view = await watcher.subscribe(file('src/view.txt'))
    const directory = await watcher.subscribe(listing('src'))
    const next = view.next(view.cursor)
    const src = path.join(f.root, 'src')
    await rename(src, path.join(f.root, 'old'))
    await symlink(outside, src, windows ? 'junction' : 'dir')
    fake.at(f.root).emit('rename', Buffer.from('src'))
    assert.equal((await next).reason, 'directory-changed')
    assert.equal((await directory.next(directory.cursor)).reason, 'directory-changed')

    const old = await watcher.subscribe(file('old/view.txt'))
    const oldResult = old.next(old.cursor)
    const oldPath = path.join(f.root, 'old', 'view.txt')
    await unlink(oldPath)
    // A directory link at the file name works without Windows file-symlink privileges.
    await symlink(outside, oldPath, windows ? 'junction' : 'dir')
    fake.at(path.dirname(oldPath)).emit('rename', Buffer.from('view.txt'))
    assert.equal((await oldResult).reason, 'target-changed')
    await assert.rejects(watcher.subscribe(file('old/view.txt')), /regular file/)
  },
)

test(
  'closes partial setup immediately and suppresses callbacks after abort or shutdown',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t)
    for (const cancel of ['abort', 'shutdown']) {
      const barrier = new EventEmitter()
      const resume = Promise.withResolvers()
      const leaf = path.join(f.root, 'src', 'view.txt')
      let pauseLeaf = true
      const fake = fakeWatch(async (absolute, options) => {
        if (pauseLeaf && absolute === leaf) {
          barrier.emit('paused')
          await resume.promise
        }
        return lstat(absolute, options)
      })
      const watcher = await f.bind(undefined, fake.backend)
      const controller = new AbortController()
      const reached = once(barrier, 'paused')
      const subscribing = watcher.subscribe(file('src/view.txt'), { signal: controller.signal })
      await reached
      if (cancel === 'abort') controller.abort()
      else watcher.close()
      assert.ok(fake.opened.length > 0 && fake.opened.every(({ closes }) => closes === 1))
      for (const entry of fake.opened) entry.emit('change', null)
      pauseLeaf = false
      resume.resolve()
      await assert.rejects(subscribing, cancel === 'abort' ? { name: 'AbortError' } : /closed/)
      if (cancel === 'abort')
        await assert.rejects(watcher.subscribe(file('src/view.txt'), { signal: controller.signal }), {
          name: 'AbortError',
        })
      await setImmediate()
      assert.ok(fake.opened.every(({ closes }) => closes === 1))
    }
  },
)

test('a native setup failure releases partial handles and preserves a peer', { timeout: 5000 }, async (t) => {
  const f = await fixture(t)
  const secondDir = path.join(f.root, 'other')
  await mkdir(secondDir)
  const fake = fakeWatch()
  const { watch } = fake.backend
  fake.backend.watch = (...args) => {
    if (args[0] === secondDir) throw new Error('native setup failed')
    return watch(...args)
  }
  const watcher = await f.bind(undefined, fake.backend)
  const peer = await watcher.subscribe(listing('.'))
  const baseline = fake.opened.length
  await assert.rejects(watcher.subscribe(listing('other')), /native setup failed/)
  assert.equal(fake.opened.length, baseline)
  assert.ok(fake.opened.every(({ closes }) => closes === 0))
  const pending = peer.next(peer.cursor)
  fake.at(f.root).emit('change', Buffer.from('src'))
  assert.equal((await pending).type, 'change')
  peer.close()
  assert.ok(fake.opened.every(({ closes }) => closes === 1))
})

test('rejects traversal, foreign roots and Windows path aliases while preserving POSIX spelling', () => {
  for (const windowsMode of [true, false]) {
    for (const raw of [
      '',
      '.',
      '../a',
      'a/../b',
      'a//b',
      '/a',
      'C:a',
      'C:/a',
      '\\\\host\\share\\a',
      'a\0b',
    ]) {
      assert.throws(() => targetParts(file(raw), windowsMode), TypeError, raw)
    }
    assert.deepEqual(targetParts(listing('.'), windowsMode), [])
    assert.equal(eventName(Buffer.from('../escape'), windowsMode), null)
    assert.equal(eventName(Buffer.from([0xff]), windowsMode), null)
  }
  for (const raw of ['src\\..\\a', 'src\\a:stream', 'a.', 'a ', 'COM1.log', 'LPT².txt']) {
    assert.throws(() => targetParts(file(raw), true), TypeError, raw)
  }
  assert.deepEqual(targetParts(file('src\\a/b'), true), ['src', 'a', 'b'])
  assert.deepEqual(targetParts(file('src/a\\b '), false), ['src', 'a\\b '])
  assert.equal(eventName(Buffer.from('a\\b '), false), 'a\\b ')
  assert.equal(eventName(Buffer.from('a\\b'), true), null)
})

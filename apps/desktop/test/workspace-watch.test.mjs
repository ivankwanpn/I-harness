import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createDesktopHost } from '../src/host.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'observes a real file replacement and directory listing without changing a pinned version or creating a chat',
  async () => {
    const d = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? os.tmpdir(), 'watched-view-')),
      workspace = path.join(d, 'workspace'),
      home = path.join(d, 'state'),
      sessionId = 'reader'
    await fs.mkdir(workspace)
    await fs.writeFile(path.join(workspace, 'bill.md'), 'first')
    const events = [],
      listeners = new Set(),
      host = await createDesktopHost({ workspace, home, runtime }, (e) => {
        if (e.type === 'workspace/file-hint') {
          events.push(e)
          for (const fn of listeners) fn(e)
        }
      })
    const op = (k, p = {}) => host.request(k, { sessionId, ...p })
    function next(id) {
      return new Promise((ok, no) => {
        const f = (e) => {
            if (e.watchId === id) {
              clearTimeout(timer)
              listeners.delete(f)
              ok(e)
            }
          },
          timer = setTimeout(() => {
            listeners.delete(f)
            no(Error('No file event'))
          }, 6000)
        listeners.add(f)
      })
    }
    try {
      await op('open')
      const fid = randomUUID(),
        dirId = randomUUID()
      expect(await op('files/watch', { watchId: fid, kind: 'file', path: 'bill.md' })).toEqual({
        available: true,
      })
      expect(await op('files/watch', { watchId: dirId, kind: 'directory', path: '.' })).toEqual({
        available: true,
      })
      const before = await op('previewFile', { path: 'bill.md' })
      expect(before.content).toBe('first')
      const first = next(fid),
        listing = next(dirId)
      await fs.writeFile(path.join(workspace, 'swap.tmp'), 'second')
      await fs.rename(path.join(workspace, 'swap.tmp'), path.join(workspace, 'bill.md'))
      expect((await first).terminal).toBe(false)
      await listing
      expect((await op('previewFile', { path: 'bill.md' })).content).toBe('second')
      await expect(op('previewFile', { path: 'bill.md', version: before.version })).rejects.toMatchObject({
        code: 'FILE_CHANGED',
      })
      await op('files/unwatch', { watchId: fid })
      const after = events.length,
        another = next(dirId)
      await fs.writeFile(path.join(workspace, 'different.md'), 'x')
      await another
      expect(
        events.slice(after).every((e) => e.watchId !== fid && !JSON.stringify(e).includes('different.md')),
      ).toBe(true)
      await op('files/unwatch', { watchId: dirId })
      expect(
        await fs.stat(path.join(home, 'sessions')).then(
          () => true,
          () => false,
        ),
      ).toBe(false)
    } finally {
      await host.close()
    }
  },
  20000,
)

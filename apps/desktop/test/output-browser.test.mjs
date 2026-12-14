import { it, expect, vi } from 'vitest'
import { outputBrowser } from '../src/output-browser.mjs'
it('shares the mounted snapshot, and discards only the view that was actually closed', async () => {
  const opened = [],
    ws = {
      outputs: {
        open: vi.fn(async (_id, options, signal) => {
          const s = {
            options,
            signal,
            dispose: vi.fn(),
            page: vi.fn(async () => ({ kind: 'list', rows: [], nextCursor: null })),
          }
          opened.push(s)
          return s
        }),
      },
    },
    service = outputBrowser(ws),
    view = { id: 'session', birth: 'b'.repeat(64), fileReads: new AbortController() }
  const query = { birth: view.birth, readerId: 'first', query: { kind: 'list' } }
  await service.page(view, 'session', query)
  await service.page(view, 'session', query)
  expect(opened.length).toBe(1)
  await service.page(view, 'session', { ...query, readerId: 'second' })
  service.close(view, 'first')
  expect(opened[0].dispose).toHaveBeenCalledOnce()
  expect(opened[1].signal.aborted).toBe(false)
  expect(await service.page(view, 'other', query)).toEqual({ kind: 'unavailable', reason: 'unavailable' })
  view.fileReads.abort()
  await Promise.resolve()
  expect(opened[1].dispose).toHaveBeenCalledOnce()
  expect(opened[1].signal.aborted).toBe(true)
})

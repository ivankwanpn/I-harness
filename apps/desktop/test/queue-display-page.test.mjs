import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'
import { applyNotice, composerPending, earlierPage, initialView, timelineRows } from '../src/view.mjs'
import { loadedPrompts } from '../src/composer-history.mjs'
import { promptRecordAt } from '../src/prompt-admission.mjs'

const project = view => timelineRows(view.records, view.steering, false, undefined, undefined, [], undefined, view.pending)

it.each(['start', 'withdraw'])('carries an earlier queued admission across a real 64-event page on %s', async mode => {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-queue-display-'))
  const workspace = join(root.path, 'project'), home = join(root.path, 'state'), config = join(root.path, 'config')
  await mkdir(workspace)
  await mkdir(config)
  await writeFile(join(workspace, 'fixture.txt'), '0123456789'.repeat(10))
  const next = Promise.withResolvers(), finish = Promise.withResolvers(), notices = []
  let count = 0, host
  const peer = await startLocalModels({
    async handleTool() {
      const n = ++count
      if (n === 1) await next.promise
      if (n <= 34) return { tool: 'read_file', id: 'inspect-' + n, args: { path: 'fixture.txt', offset: n } }
      if (n === 35) await finish.promise
      return { text: n === 35 ? 'First reply' : 'Second reply' }
    },
  })
  onTestFinished(async () => {
    next.resolve()
    finish.resolve()
    await host?.close()
    await peer.close()
    vi.unstubAllEnvs()
    await root.remove()
  })
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const open = () => createDesktopHost({ workspace, home, maxToolCalls: 50,
    openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }) }, notice => notices.push(notice))
  host = await open()
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => host.request(kind, { sessionId, ...params })
  const wait = condition => vi.waitFor(condition, { timeout: 18000, interval: 20 })
  await rpc('open')
  await rpc('submit', { inputId: 'A', text: 'First', mode: 'workspace' })
  await wait(() => expect(count).toBe(1))
  const reference = { kind: 'file', id: 'invoice', name: 'invoice.csv', content: 'not part of the display copy' }
  const queued = await rpc('submit', { inputId: 'B', text: 'Second', mode: 'workspace',
    ...(mode === 'withdraw' && { references: [reference] }) })
  expect(queued).toMatchObject({ status: 'queued', admitted: 3 })
  next.resolve()
  await wait(() => expect(count).toBe(35))
  await host.request('open', { sessionId: 'another' })
  const returned = await rpc('open')
  expect(returned.events).toHaveLength(64)
  expect(returned.events[0].revision).toBe(8)
  expect(returned.pending).toContainEqual(expect.objectContaining({ inputId: 'B', status: 'queued' }))
  let view = initialView(returned)
  const pair = mode === 'start' ? 'turn/start' : 'input/cancelled'
  const has = (type, id) => notices.some(n => n.record?.fact.type === type && n.record.fact.inputId === id)
  if (mode === 'withdraw') await rpc('cancelQueued', { birth: returned.birth, inputId: 'B', admitted: 3 })
  finish.resolve()
  await wait(() => expect(has('turn/end', mode === 'start' ? 'B' : 'A')).toBe(true))
  for (const notice of notices) {
    view = applyNotice(view, notice)
    if (notice.record?.fact.type === pair && notice.record.fact.inputId === 'B') {
      expect(composerPending(view).queued.some(i => i.inputId === 'B')).toBe(false)
      if (mode === 'start') expect(view.live).toMatchObject({ inputId: 'B', start: notice.record.revision })
      expect(project(view).find(row => row.seqs?.includes(3))).toBeTruthy()
    }
  }
  expect(view.gap).not.toBe(true)
  expect(count).toBe(mode === 'start' ? 36 : 35)
  await host.close()
  host = undefined
  const admission = await withResource(await localWorkspace(workspace, { home }), async ws =>
    withResource(await ws.location(sessionId).read(), log => {
      const history = openTextEventHistory(log)
      const tail = history.page({ limit: 64 })
      expect(tail.events.some(record => record.revision === 3 || record.promptAdmission)).toBe(false)
      return history.entryAt(3)
    }))
  host = await open()
  const cold = initialView(await rpc('open'))
  const full = earlierPage(cold, await rpc('older', { before: cold.nextBefore }))
  const source = { revision: 3, historyAnchor: admission.anchor, fact: {
    type: 'input/admitted', inputId: 'B', text: 'Second', origin: { kind: 'human' },
    ...(mode === 'withdraw' && { references: [{ name: reference.name }] }),
  } }
  for (const page of [view, cold, full]) {
    const rows = project(page)
    expect(rows.filter(row => row.seqs?.includes(3))).toHaveLength(1)
    const shown = rows.find(row => row.seqs?.includes(3))
    expect(promptRecordAt(page.records, 3)).toMatchObject(source)
    if (page !== full) expect(promptRecordAt(page.records, 3)).toEqual(source)
    if (mode === 'start') {
      expect(shown).toMatchObject({ id: 'message:3', role: 'user', text: 'Second' })
      expect(rows.slice(-3).map(row => row.text)).toEqual(['First reply', 'Second', 'Second reply'])
      expect(loadedPrompts(page.records)[0]).toMatchObject({ text: 'Second' })
    } else {
      expect(shown).toMatchObject({ kind: 'other', label: 'input/cancelled', detail: '引用「invoice.csv」\nSecond' })
      expect(JSON.stringify(rows)).not.toContain(reference.content)
      expect(loadedPrompts(page.records).some(p => p.text === 'Second')).toBe(false)
    }
  }
  expect(promptRecordAt(full.records, 3)).toBe(full.records[2])
  expect(full.records.filter(r => r.promptAdmission)).toHaveLength(1)
  const passage = await rpc('history/window', { anchor: admission.anchor, direction: 'around' })
  expect(passage.events.some(r => r.promptAdmission)).toBe(false)
  expect(timelineRows(passage.events, [], true).find(r => r.id === 'message:3')).toMatchObject({
    role: 'user', seqs: [3], text: mode === 'withdraw' ? '引用「invoice.csv」\nSecond' : 'Second',
  })
}, 45000)

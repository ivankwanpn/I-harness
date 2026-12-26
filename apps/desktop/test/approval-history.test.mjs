import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { approvalHistory } from '../src/approval-history.mjs'
import { createDesktopHost } from '../src/host.mjs'
import { timelineRows } from '../src/view.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const sessionId = 'services'
const approvals = (records) => records.filter((r) => r.fact.type === 'tool/approval')
const titles = (rows) => rows.filter((row) => row.label === '核準').map((row) => row.title)

it('drops a withdrawn reviewer attribution before a human decision, preserving other calls and revisions', () => {
  const history = approvalHistory()
  const call = { inputId: 'entry', start: 2, request: 3, callId: 'operation' }
  const review = { ...call, kind: 'delegated-decision', policyRevision: 4 }
  const withdrawal = { ...review, kind: 'delegated-withdrawn' }
  const denied = { ...call, type: 'tool/approval', decision: 'deny' }
  history.add(review)
  history.add({ ...review, callId: 'second' })
  history.add({ ...withdrawal, policyRevision: 2 })
  expect(history.take(denied, false, 4)).toBe('delegate')
  history.add(withdrawal)
  expect(history.take(denied, false, 4)).toBeUndefined()
  expect(history.take({ ...denied, decision: 'allow' }, false, 4)).toBeUndefined()
  expect(history.take({ ...denied, callId: 'second' }, false, 4)).toBe('delegate')
  history.add({ ...review, kind: 'host-attested-decision' })
  history.add(withdrawal)
  expect(history.take(denied, false, 4)).toBe('host')
})

async function fixture() {
  const root = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-approval-history-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await root.remove()
  })
  const workspace = path.join(root.path, 'workspace')
  const settings = path.join(root.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  await writeFile(path.join(workspace, 'services.txt'), 'first service')
  await writeFile(path.join(workspace, 'other.txt'), 'other service')

  // Reuse a call ID across turns so that a lookup by call ID alone cannot pass.
  let file
  const peer = await startLocalModels({
    handleTool({ result }) {
      return result ? { text: 'Done.' } : { tool: 'read_file', id: 'lookup', args: { path: file } }
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  const config = { runtime, workspace, home: path.join(root.path, 'state') }

  return async function openWindow() {
    const live = []
    const bus = new EventEmitter()
    const steps = on(bus, 'step', { signal: AbortSignal.timeout(20000) })
    const host = await createDesktopHost(config, (event) => {
      if (event.type === 'fault' || (event.type === 'approval/pending' && event.item)) bus.emit('step', event)
      if (event.type !== 'committed') return
      live.push(structuredClone(event.record))
      const { fact } = event.record
      if (['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'].includes(fact.type))
        bus.emit('step', fact)
    })
    onTestFinished(async () => {
      await steps.return()
      await host.close()
    })
    const request = (kind, params) => host.request(kind, { sessionId, ...params })
    const opened = await request('open')
    async function next(type) {
      const [event] = (await steps.next()).value
      expect(event.type, event.code).toBe(type)
      return event
    }
    async function submit(inputId, name = 'services.txt') {
      file = name
      await request('submit', { inputId, text: 'Read ' + name, mode: 'read', approval: 'ask-all' })
    }
    async function card(inputId, name = 'services.txt') {
      await submit(inputId, name)
      const { item } = await next('approval/pending')
      expect(item).toMatchObject({
        inputId,
        tool: 'read_file',
        repeatable: true,
        source: { policy: 'ask-all' },
      })
      expect(JSON.parse(item.argumentsJson)).toEqual({ path: name })
      return item.token
    }
    const allow = (token, repeat) => request('approval/decide', { token, decision: 'allow', repeat })
    async function done(inputId) {
      expect(await next('turn/end')).toMatchObject({ inputId })
      const results = live.filter((r) => r.fact.type === 'tool/result' && r.fact.inputId === inputId)
      expect(results).toHaveLength(1)
      expect(results[0].fact.errorCode).toBeUndefined()
      expect(JSON.parse(results[0].fact.outputPreview)).toMatchObject({ path: file })
      return results[0].source.anchor
    }
    return { live, opened, request, next, submit, card, allow, done }
  }
}

it.skipIf(!runtime)(
  'shows session approval and reuse live and in history while keeping the grant local to its window',
  async () => {
    const openWindow = await fixture()
    const first = await openWindow()
    const token = await first.card('grant')
    const receipt = await first.allow(token, 'session')
    await first.done('grant')
    const grants = await first.request('approval/grants')
    expect(grants).toMatchObject([{ id: expect.any(String), tool: 'read_file', remaining: null }])

    // The next event must be completion. A second prompt would fail immediately.
    await first.submit('reuse')
    const anchor = await first.done('reuse')
    await first.allow(await first.card('changed', 'other.txt'), 'once')
    await first.done('changed')
    expect(await first.request('approval/grants')).toEqual(grants)

    const second = await openWindow()
    expect(await second.request('approval/grants')).toEqual([])
    const passage = await second.request('history/window', { anchor, direction: 'around' })
    for (const [source, records] of [
      ['committed', first.live],
      ['open', second.opened.events],
      ['history/window', passage.events],
    ]) {
      const decisions = approvals(records)
      expect(decisions, source).toMatchObject([
        {
          revision: receipt.revision,
          approvalOrigin: 'session',
          fact: { inputId: 'grant', decision: 'allow' },
        },
        { approvalOrigin: 'remembered', fact: { inputId: 'reuse', decision: 'allow' } },
        { fact: { inputId: 'changed', decision: 'allow' } },
      ])
      expect(records.filter((r) => 'approvalOrigin' in r), source).toEqual(decisions.slice(0, 2))
      const rows = timelineRows(records, [], source === 'history/window')
      expect(titles(rows), source).toEqual([
        '已允許此視窗內的相同操作 · read_file',
        '沿用先前核准 · read_file',
        '已核准 · read_file',
      ])
      const display = JSON.stringify([records, rows])
      expect(display, source).not.toContain(grants[0].id)
      expect(display, source).not.toContain(token)
      expect(JSON.stringify([decisions, rows]), source).not.toMatch(
        /已允許一次|fingerprint|creating-grant|consuming-grant|"grant(Id)?"\s*:|"scope"\s*:|sha256:/i,
      )
    }

    const newToken = await second.card('new-window')
    await second.request('approval/decide', { token: newToken, decision: 'deny' })
    await second.next('turn/end')
    expect(approvals(second.live)).toMatchObject([{ fact: { inputId: 'new-window', decision: 'deny' } }])
    expect(approvals(second.live)[0]).not.toHaveProperty('approvalOrigin')
    expect(titles(timelineRows(second.live))).toEqual(['已拒絕 · read_file'])
  },
  30000,
)

it.skipIf(!runtime)(
  'discards an uncommitted session decision on cancellation and asks again after a one-time approval',
  async () => {
    const openWindow = await fixture()
    const window = await openWindow()
    const token = await window.card('cancelled')
    // Cancel in the same turn of the event loop, before the decision receipt is committed.
    const decision = window.allow(token, 'session')
    await Promise.all([
      expect(decision).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' }),
      window.request('cancel', { inputId: 'cancelled' }),
    ])
    expect(await window.next('turn/stopped')).toMatchObject({ inputId: 'cancelled' })
    expect(await window.request('approval/grants')).toEqual([])
    await window.allow(await window.card('once'), 'once')
    await window.done('once')
    expect(await window.request('approval/grants')).toEqual([])
    await window.card('again')
    await window.request('cancel', { inputId: 'again' })
    await window.next('turn/stopped')
    for (const records of [window.live, (await window.request('open')).events]) {
      expect(approvals(records)).toMatchObject([{ fact: { inputId: 'once', decision: 'allow' } }])
      expect(approvals(records)[0]).not.toHaveProperty('approvalOrigin')
      expect(records.filter((r) => r.fact.type === 'tool/result')).toMatchObject([
        { fact: { inputId: 'once' } },
      ])
      expect(titles(timelineRows(records))).toEqual(['已核准 · read_file'])
    }
  },
  30000,
)

it('uses only a generic approval for legacy history without decision metadata', () => {
  const turn = { inputId: 'legacy', start: 2 }
  const records = [
    { revision: 3, fact: { type: 'tool/request', ...turn, calls: [{ id: 'lookup', name: 'read_file' }] } },
    {
      revision: 4,
      fact: { type: 'tool/approval', ...turn, request: 3, callId: 'lookup', decision: 'allow' },
    },
  ]
  expect(titles(timelineRows(records, [], true))).toEqual(['已核准 · read_file'])
  expect(titles(timelineRows(records, [], true, undefined, name => name === 'read_file' ? '讀取檔案' : name)))
    .toEqual(['已核准 · 讀取檔案'])
})

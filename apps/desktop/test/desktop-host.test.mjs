import { expect, it, vi, afterEach } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'
import { initialView, applyNotice } from '../src/view.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
const runtime = process.env.IH_AUDIT_GATEWAY
afterEach(() => vi.unstubAllEnvs())
async function fixture(modelOptions, hostOptions = {}) {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-desktop-'))
  const workspace = path.join(root, 'project'),
    home = path.join(root, 'state')
  await mkdir(workspace)
  const peer = await startLocalModels(modelOptions)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const config = { ...hostOptions, workspace, home, runtime }
  const notices = [],
    listeners = new Set()
  const host = await createDesktopHost(config, (n) => {
    notices.push(n)
    for (const f of [...listeners]) f(n)
  })
  function wait(match) {
    const prior = notices.find(match)
    if (prior) return Promise.resolve(prior)
    return new Promise((resolve) => {
      const fn = (n) => {
        if (match(n)) {
          listeners.delete(fn)
          resolve(n)
        }
      }
      listeners.add(fn)
    })
  }
  return { host, peer, config, notices, wait, home }
}
const ask = { sessionId: 'main', inputId: 'turn-1', text: 'Inspect the workspace.' }
const is = (type, inputId) => (n) =>
  n.type === 'committed' && n.record.fact.type === type && n.record.fact.inputId === inputId
async function journalHash(home) {
  const base = path.join(home, 'sessions'),
    files = await readdir(base, { recursive: true }),
    name = files.find((f) => f.endsWith('.jsonl'))
  return createHash('sha256')
    .update(await readFile(path.join(base, name)))
    .digest('hex')
}
it.skipIf(!runtime)(
  'reads passively, joins a live preview with its journal, and reconciles an admitted draft after losing the window reply',
  async () => {
    const { host, peer, config, wait, home } = await fixture(),
      gate = peer.holdNextEnd()
    let cold
    try {
      expect(await host.request('list')).toEqual([])
      const initial = await host.request('open', { sessionId: 'main' })
      expect(initial.headRevision).toBe(0)
      await expect(readdir(home)).rejects.toMatchObject({ code: 'ENOENT' })
      const result = await host.request('submit', ask)
      expect(result.inputId).toBe(ask.inputId)
      await wait((n) => n.type === 'assistant/chunk')
      const inFlight = await host.request('open', { sessionId: 'main', draft: ask })
      expect(inFlight.live.text).toBe('adapter-ok')
      expect(inFlight.live.phase).toBe('answering')
      expect(inFlight.draftReceipt).toEqual({ inputId: ask.inputId, matched: true })
      expect(inFlight.events.map((r) => r.fact.type)).toEqual(['input/admitted', 'turn/start'])
      expect(inFlight.unconfirmed).toBeNull()
      await host.request('submit', ask)
      gate.release()
      await wait(is('turn/end', ask.inputId))
      const settled = await host.request('open', { sessionId: 'main', draft: ask })
      expect(settled.live).toBeNull()
      expect(settled.pending).toEqual([])
      expect(settled.events.at(-1).fact.answer).toBe('adapter-ok')
      await host.close()
      const bytes = await journalHash(home)
      vi.stubEnv('IH_NEO_MODEL', '')
      vi.stubEnv('IH_NEO_BASE_URL', '')
      cold = await createDesktopHost(config, () => {
        throw Error('A passive reader dispatched')
      })
      expect((await cold.request('open', { sessionId: 'main', draft: ask })).draftReceipt.matched).toBe(true)
      expect(
        (await cold.request('open', { sessionId: 'main', draft: { ...ask, text: 'conflict' } })).draftReceipt
          .matched,
      ).toBe(false)
      await expect(cold.request('submit', { ...ask, text: 'conflict' })).rejects.toMatchObject({
        code: 'INPUT_ID_CONFLICT',
      })
      expect((await cold.request('submit', ask)).status).toBe('completed')
      expect(await journalHash(home)).toBe(bytes)
      expect(peer.calls).toEqual(['chat'])
    } finally {
      gate.release()
      await host.close()
      await cold?.close()
      await peer.close()
    }
  },
  30000,
)
it.skipIf(!runtime)(
  'stops the selected live request and cancels a queued input without sending it',
  async () => {
    const { host, peer, wait, notices } = await fixture(),
      gate = peer.holdNextEnd()
    try {
      await host.request('submit', ask)
      await wait((n) => n.type === 'assistant/chunk')
      await host.request('submit', { ...ask, inputId: 'later', text: 'a separate queued input' })
      expect((await host.request('cancel', { sessionId: 'main', inputId: 'later' })).status).toBe('cancelled')
      const ended = await host.request('cancel', { sessionId: 'main', inputId: ask.inputId })
      expect(ended.status).toBe('stopped')
      expect(notices.some(is('turn/stopped', ask.inputId))).toBe(true)
      expect(peer.calls).toEqual(['chat'])
      expect((await host.request('open', { sessionId: 'main' })).pending).toEqual([])
    } finally {
      gate.release()
      await host.close()
      await peer.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'reconnects to a live large-result excerpt, stops its final request and preserves the full result offline',
  async () => {
    const full = 'log '.repeat(10500) + 'EXACT-EXIT-23'
    const f = await fixture({
      handleTool({ result }) {
        if (!result) return { tool: 'read_file', id: 'report', args: { path: 'report.txt', maxBytes: 65536 } }
        const data = JSON.parse(result.content)
        if (result.id === 'report') {
          return { tool: data.reader, id: 'passage', args: { revision: data.revision, find: 'EXACT-EXIT' } }
        }
        return { text: data.text }
      },
    })
    const gate = f.peer.holdNextEnd()
    let cold
    try {
      await writeFile(path.join(f.config.workspace, 'report.txt'), full)
      await f.host.request('submit', ask)
      await f.wait((n) => n.type === 'assistant/chunk')
      const live = await f.host.request('open', { sessionId: 'main' })
      expect(live.live.text).toContain('EXACT-EXIT-23')
      expect(live.modelSize.toolResultExcerpts).toBe(1)
      const stopped = await f.host.request('cancel', { sessionId: 'main', inputId: ask.inputId })
      expect(stopped.status).toBe('stopped')
      await f.host.close()
      const before = await journalHash(f.home)
      vi.stubEnv('IH_NEO_BASE_URL', '')
      vi.stubEnv('IH_NEO_MODEL', '')
      cold = await createDesktopHost(f.config, () => {})
      const reopened = await cold.request('open', { sessionId: 'main' })
      expect(reopened.events.at(-1).fact.type).toBe('turn/stopped')
      const saved = reopened.events.filter((r) => r.fact.type === 'tool/result')
      expect(saved.map((r) => r.fact.truncated)).toEqual([true, false])
      const ws = await localWorkspace(f.config.workspace, f.config)
      await withResource(await ws.location('main').read(), (log) => {
        const result = log
          .records()
          .flatMap((r) => r.ops)
          .map((op) => op.patch?.neoTextFact)
          .find((fact) => fact?.type === 'tool/result' && fact.callId === 'report')
        expect(JSON.parse(result.content).content).toBe(full)
      })
      expect(await journalHash(f.home)).toBe(before)
      expect(f.peer.calls).toEqual(['chat', 'chat', 'chat'])
    } finally {
      gate.release()
      await cold?.close()
      await f.host.close()
      await f.peer.close()
    }
  },
  30000,
)
it.skipIf(!runtime)(
  'a graceful host exit fences its live effect; reopening an interrupted turn never resends it',
  async () => {
    const { host, peer, config, wait } = await fixture(),
      gate = peer.holdNextEnd()
    let replacement
    try {
      await host.request('submit', ask)
      await wait((n) => n.type === 'assistant/chunk')
      await host.close()
      replacement = await createDesktopHost(config, () => {})
      const opened = await replacement.request('open', { sessionId: 'main' })
      expect(opened.unconfirmed).toMatchObject({ inputId: ask.inputId, start: 2 })
      expect(opened.live).toBeNull()
      expect(
        (await replacement.request('acknowledge', { sessionId: 'main', inputId: ask.inputId, start: 2 }))
          .status,
      ).toBe('interrupted')
      expect((await replacement.request('open', { sessionId: 'main' })).pending).toEqual([])
      expect(peer.calls).toEqual(['chat'])
    } finally {
      gate.release()
      await host.close()
      await replacement?.close()
      await peer.close()
    }
  },
  20000,
)

it.skipIf(!runtime)(
  'keeps a lost admission reply passive across windows and allows recovery after its original host exits',
  async () => {
    const { host, peer, config, wait, home } = await fixture()
    const gate = peer.holdNextEnd()
    let reader
    try {
      await host.request('submit', ask)
      await wait((n) => n.type === 'assistant/chunk')
      const queued = { sessionId: 'main', inputId: 'next', text: 'Keep this queued input.' }
      await host.request('submit', queued)
      reader = await createDesktopHost(config, () => {})
      const before = await journalHash(home)
      const state = await reader.request('open', { sessionId: 'main' })
      const claim = state.unconfirmed.start
      const receipt = await reader.request('submit', ask)
      expect(receipt).toMatchObject({ inputId: ask.inputId, status: 'started', start: claim })
      expect(await reader.request('submit', queued)).toMatchObject({ inputId: 'next', status: 'queued' })
      await expect(reader.request('submit', { ...ask, text: 'different' })).rejects.toMatchObject({
        code: 'INPUT_ID_CONFLICT',
      })
      expect(await journalHash(home)).toBe(before)
      await host.close()
      gate.release()
      vi.stubEnv('IH_NEO_MODEL', '')
      vi.stubEnv('IH_NEO_BASE_URL', '')
      expect(await reader.request('submit', ask)).toEqual(receipt)
      expect(await reader.request('submit', queued)).toMatchObject({ status: 'queued' })
      expect(await journalHash(home)).toBe(before)
      expect(
        await reader.request('acknowledge', {
          sessionId: 'main',
          inputId: ask.inputId,
          start: claim,
        }),
      ).toMatchObject({ status: 'interrupted' })
      expect((await reader.request('open', { sessionId: 'main' })).pending.map((i) => i.inputId)).toEqual([
        'next',
      ])
      expect(peer.calls).toEqual(['chat'])
    } finally {
      gate.release()
      await reader?.close()
      await host.close()
      await peer.close()
    }
  },
  20000,
)

it.skipIf(!runtime)(
  'resumes the original queued inputs in order after an explicit click, without admitting a new prompt',
  async () => {
    const f = await fixture()
    const gate = f.peer.holdNextEnd()
    let resumed
    try {
      await f.host.request('submit', ask)
      await f.wait((n) => n.type === 'assistant/chunk')
      for (const inputId of ['next', 'last']) {
        await f.host.request('submit', { sessionId: 'main', inputId, text: inputId })
      }
      await f.host.close()
      gate.release()
      const notices = []
      let finish
      const done = new Promise((resolve) => {
        finish = resolve
      })
      resumed = await createDesktopHost(f.config, (n) => {
        notices.push(n)
        if (is('turn/end', 'last')(n)) finish()
      })
      const opened = await resumed.request('open', { sessionId: 'main' })
      const [first, last] = opened.pending.filter((i) => i.status === 'queued')
      const resume = (row) =>
        resumed.request('resumeQueue', {
          sessionId: 'main',
          inputId: row.inputId,
          admitted: row.admitted,
        })
      expect(opened.dormantQueue).toBe(false)
      await expect(resume(first)).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
      await resumed.request('acknowledge', {
        sessionId: 'main',
        inputId: ask.inputId,
        start: opened.unconfirmed.start,
      })
      expect((await resumed.request('open', { sessionId: 'main' })).dormantQueue).toBe(true)
      await expect(resume(last)).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
      await expect(resume({ ...first, admitted: 1 })).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
      expect(f.peer.calls).toEqual(['chat'])
      await Promise.all([resume(first), resume(first)])
      await done
      expect(await resume(first)).toMatchObject({ status: 'completed', inputId: 'next' })
      const after = await resumed.request('open', { sessionId: 'main' })
      expect(after.dormantQueue).toBe(false)
      expect(after.inputCount).toBe(3)
      expect(after.completedCount).toBe(2)
      expect(
        notices.filter((n) => n.record?.fact.type === 'turn/start').map((n) => n.record.fact.inputId),
      ).toEqual(['next', 'last'])
      expect(f.peer.calls).toEqual(['chat', 'chat', 'chat'])
    } finally {
      gate.release()
      await resumed?.close()
      await f.host.close()
      await f.peer.close()
    }
  },
  20000,
)

it.skipIf(!runtime)(
  'cancels only the selected cold queue entry without starting a model or claiming another writer',
  async () => {
    const { host, peer, config } = await fixture()
    const ws = await localWorkspace(config.workspace, config),
      loc = ws.location('pending')
    const writer = await loc.writer(false)
    try {
      await withResource(writer, async (log) => {
        for (const inputId of ['one', 'two'])
          await log.append({
            ops: [
              { kind: 'meta', patch: { neoTextFact: { type: 'input/admitted', inputId, text: inputId } } },
            ],
          })
        await expect(host.request('cancel', { sessionId: 'pending', inputId: 'one' })).rejects.toThrow()
      })
      expect((await host.request('cancel', { sessionId: 'pending', inputId: 'one' })).status).toBe(
        'cancelled',
      )
      expect((await host.request('open', { sessionId: 'pending' })).pending.map((i) => i.inputId)).toEqual([
        'two',
      ])
      expect(peer.calls).toEqual([])
    } finally {
      await host.close()
      await peer.close()
    }
  },
)

it.skipIf(!runtime)(
  'opens the first committed output of a new conversation while the original reply is still running',
  async () => {
    const finishing = Promise.withResolvers(),
      seen = Promise.withResolvers()
    const f = await fixture({
      async handleTool({ result }) {
        if (!result) return { tool: 'read_file', id: 'native-read', args: { path: 'receipt.txt' } }
        seen.resolve()
        await finishing.promise
        return { text: 'done' }
      },
    })
    const id = 'main',
      inputId = 'source-read'
    try {
      await writeFile(path.join(f.config.workspace, 'receipt.txt'), 'saved before edit')
      const original = await f.host.request('open', { sessionId: id })
      expect(original.birth).toBeUndefined()
      await f.host.request('submit', { sessionId: id, inputId, text: 'Read the receipt.' })
      const event = await f.wait(is('tool/result', inputId))
      await seen.promise
      const view = f.notices.filter((n) => n.sessionId === id).reduce(applyNotice, initialView(original))
      expect(view.birth).toMatch(/^[0-9a-f]{64}$/)
      expect(event.record.outputRef).toMatch(/^ro1./)
      await writeFile(path.join(f.config.workspace, 'receipt.txt'), 'changed after capture')
      const before = f.peer.calls.length
      const saved = await f.host.request('outputs/page', {
        sessionId: id,
        birth: view.birth,
        readerId: 'viewer',
        query: { kind: 'read', ref: event.record.outputRef },
      })
      expect(saved.kind).toBe('read')
      expect(saved.record.callId).toBe('native-read')
      expect(JSON.parse(saved.text).content).toBe('saved before edit')
      expect(f.peer.calls.length).toBe(before)
      expect(f.notices.some(is('turn/end', inputId))).toBe(false)
      finishing.resolve()
      await f.wait(is('turn/end', inputId))
    } finally {
      finishing.resolve()
      await f.host.close()
      await f.peer.close()
    }
  },
  30000,
)

it.skipIf(!runtime)(
  'lets the operator inspect the uncertain write and acknowledge twice without replaying it or starting the queue',
  async () => {
    const blocker = Promise.withResolvers(),
      started = Promise.withResolvers()
    let serviceCalls = 0,
      requests = 0
    const f = await fixture(
      {
        handleTool() {
          if (++requests === 1)
            return {
              tool: 'held_change',
              id: 'change-7',
              args: { path: 'entry.ts', baseRevision: 'recorded-v1' },
            }
          return { text: 'Separate queued input completed.' }
        },
      },
      {
        propose: true,
        toolPackages: [
          {
            id: 'held-fixture',
            tools: [
              {
                effect: 'write',
                confirmEachCall: true,
                definition: {
                  name: 'held_change',
                  description: 'Record a synthetic change',
                  inputSchema: {
                    type: 'object',
                    properties: { path: { type: 'string' }, baseRevision: { type: 'string' } },
                  },
                },
              },
            ],
            mount() {
              return {
                execute() {
                  serviceCalls++
                  started.resolve()
                  return blocker.promise
                },
              }
            },
          },
        ],
      },
    )
    try {
      const root = f.config.workspace
      const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'ignore' })
      git('init', '-q')
      await writeFile(path.join(root, 'entry.ts'), 'export const kept = 1\n')
      git('add', '.')
      git('-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'commit', '-qm', 'Original')
      await f.host.request('open', { sessionId: 'main' })
      await f.host.request('submit', {
        sessionId: 'main',
        inputId: 'write',
        text: 'Request the change.',
        approval: 'ask-all',
      })
      const permission = await f.wait((n) => n.type === 'approval/pending' && n.item?.tool === 'held_change')
      const queued = await f.host.request('submit', {
        sessionId: 'main',
        inputId: 'later',
        text: 'A separate question.',
      })
      await f.host.request('approval/decide', {
        sessionId: 'main',
        token: permission.item.token,
        decision: 'allow',
      })
      await started.promise
      blocker.resolve({
        content: JSON.stringify({ status: 'outcome-unknown', cleanup: 'unconfirmed' }),
        errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN',
        outcomeUnknown: true,
      })
      const result = await f.wait(is('tool/result', 'write'))
      expect(result.record.fact.errorCode).toBe('TOOL_TIMEOUT_OUTCOME_UNKNOWN')
      await f.wait((n) => n.type === 'invalidated' && n.sequence > result.sequence)
      const v = await f.host.request('open', { sessionId: 'main' })
      expect(v.live).toBeNull()
      expect(v.unconfirmed.tool).toMatchObject({
        name: 'held_change',
        callId: 'change-7',
        target: 'entry.ts',
        version: 'recorded-v1',
        ref: expect.stringMatching(/^ro1\./),
      })
      const receipt = await f.host.request('outputs/page', {
        sessionId: 'main',
        birth: v.birth,
        readerId: 'recovery',
        query: { kind: 'read', ref: v.unconfirmed.tool.ref },
      })
      expect(receipt.record.callId).toBe('change-7')
      expect(JSON.parse(receipt.text).status).toBe('outcome-unknown')
      expect(requests).toBe(1)
      expect(serviceCalls).toBe(1)
      blocker.resolve({ content: 'late callback' })
      const ack = { sessionId: 'main', inputId: 'write', start: v.unconfirmed.start }
      expect((await f.host.request('acknowledge', ack)).status).toBe('interrupted')
      expect((await f.host.request('acknowledge', ack)).status).toBe('interrupted')
      const after = await f.host.request('open', { sessionId: 'main' })
      expect(after.unconfirmed).toBeNull()
      expect(after.dormantQueue).toBe(true)
      expect(after.pending).toEqual([expect.objectContaining({ inputId: 'later', status: 'queued' })])
      expect(requests).toBe(1)
      expect(serviceCalls).toBe(1)
      await f.host.request('resumeQueue', { sessionId: 'main', inputId: 'later', admitted: queued.admitted })
      await f.wait(is('turn/end', 'later'))
      expect(requests).toBe(2)
      expect(serviceCalls).toBe(1)
    } finally {
      blocker.resolve({ content: 'released fixture' })
      await f.host.close()
      await f.peer.close()
    }
  },
  30000,
)

it.skipIf(!runtime)(
  'preserves a draft anchored to another generation even when its text and input ID match',
  async () => {
    const f = await fixture()
    try {
      await f.host.request('submit', ask)
      await f.wait(is('turn/end', ask.inputId))
      const v = await f.host.request('open', { sessionId: 'main' })
      const different = createHash('sha256').update('fixture prior generation').digest('hex')
      const before = f.peer.calls.length
      const draft = { inputId: ask.inputId, text: ask.text, attemptBirth: different }
      const snapshot = await f.host.request('open', { sessionId: 'main', draft })
      expect(snapshot.draftReceipt).toMatchObject({
        inputId: ask.inputId,
        matched: false,
        reason: 'different-generation',
      })
      await expect(f.host.request('submit', { ...ask, attemptBirth: different })).rejects.toMatchObject({
        code: 'DRAFT_SESSION_CHANGED',
      })
      await expect(
        f.host.request('controlReceipt', {
          sessionId: 'main',
          kind: 'steer',
          id: 'same-control',
          attemptBirth: different,
        }),
      ).rejects.toMatchObject({ code: 'DRAFT_SESSION_CHANGED' })
      for (const [kind, id] of [
        ['aside', 'asideId'],
        ['steer', 'steerId'],
      ])
        await expect(
          f.host.request(kind, {
            sessionId: 'main',
            [id]: 'same-control',
            text: 'new',
            attemptBirth: different,
          }),
        ).rejects.toMatchObject({ code: 'DRAFT_SESSION_CHANGED' })
      await expect(
        f.host.request('submit', { ...ask, sessionId: 'missing', attemptBirth: v.birth }),
      ).rejects.toMatchObject({ code: 'DRAFT_SESSION_CHANGED' })
      expect(
        (await f.host.request('open', { sessionId: 'main', draft: { ...draft, attemptBirth: v.birth } }))
          .draftReceipt.matched,
      ).toBe(true)
      expect((await f.host.request('submit', { ...ask, attemptBirth: v.birth })).status).toBe('completed')
      expect((await f.host.request('open', { sessionId: 'missing' })).birth).toBeUndefined()
      expect(f.peer.calls).toHaveLength(before)
    } finally {
      await f.host.close()
      await f.peer.close()
    }
  },
)

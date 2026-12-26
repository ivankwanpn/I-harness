import { afterEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, writeFile, readdir } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'

const runtime = process.env.IH_AUDIT_GATEWAY
afterEach(() => vi.unstubAllEnvs())
it.skipIf(!runtime)(
  'applies per-call approval to content search and allows it under the changes-only policy',
  async () => {
    const base = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-search-approval-'),
    )
    const workspace = path.join(base, 'repo')
    await mkdir(workspace)
    await writeFile(path.join(workspace, 'only-in-file.ts'), 'const uniqueSearchTerm = 74\n')
    const receipts = []
    const peer = await startLocalModels({
      handleTool({ result }) {
        if (!result) return { tool: 'search_text', id: 'lookup', args: { pattern: 'uniqueSearchTerm' } }
        receipts.push(result.content)
        return { text: 'Done' }
      },
    })
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    const approval = Promise.withResolvers(),
      requests = [],
      completed = new Map(['denied', 'permitted'].map((id) => [id, Promise.withResolvers()]))
    const host = await createDesktopHost({ workspace, home: path.join(base, 'state'), runtime }, (e) => {
      if (e.type === 'approval/pending' && e.item) {
        requests.push(e.item)
        approval.resolve(e.item)
      }
      if (e.type === 'committed' && e.record.fact.type === 'turn/end')
        completed.get(e.record.fact.inputId)?.resolve()
    })
    try {
      await host.request('open', { sessionId: 'main' })
      await host.request('submit', {
        sessionId: 'main',
        inputId: 'denied',
        text: 'Find the symbol.',
        approval: 'ask-all',
      })
      const item = await approval.promise
      expect(item).toMatchObject({ tool: 'search_text', effect: 'read' })
      expect(receipts).toEqual([])
      await host.request('approval/decide', { sessionId: 'main', token: item.token, decision: 'deny' })
      await completed.get('denied').promise
      expect(receipts[0]).not.toContain('only-in-file.ts')
      await host.request('submit', {
        sessionId: 'main',
        inputId: 'permitted',
        text: 'Look up the symbol now.',
        approval: 'ask-changes',
      })
      await completed.get('permitted').promise
      expect(JSON.parse(receipts[1]).matches[0]).toMatchObject({ path: 'only-in-file.ts', line: 1 })
      expect(requests).toHaveLength(1)
    } finally {
      await host.close()
      await peer.close()
    }
  },
  30000,
)
it.skipIf(!runtime).each(['chat', 'responses', 'messages'])(
  'gates real Git proposal writes across switches, stop and reopen on %s',
  async (protocol) => {
    const base = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-approvals-'))
    const workspace = path.join(base, 'repo')
    await mkdir(workspace)
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=test@localhost',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgSign=false',
          ...args,
        ],
        { cwd: workspace, encoding: 'utf8', windowsHide: true },
      ).trim()
    git('init', '-q')
    await writeFile(path.join(workspace, 'base.txt'), 'original')
    git('add', 'base.txt')
    git('commit', '-qm', 'Original')
    const original = git('rev-parse', 'HEAD')
    let name = 'declined.txt'
    const peer = await startLocalModels({
      handleTool({ result }) {
        return result
          ? { text: 'settled' }
          : {
              tool: 'create_file',
              id: 'reused',
              args: { path: name, revision: original, content: 'proposal only' },
            }
      },
    })
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_PROTOCOL', protocol)
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    const cfg = { workspace, home: path.join(base, 'state'), runtime, propose: true }
    const events = new EventEmitter(),
      messages = []
    const emit = (e) => {
      messages.push(e)
      events.emit('notice', e)
    }
    async function wait(match) {
      const signal = AbortSignal.timeout(8000)
      try {
        while (!messages.some(match)) await once(events, 'notice', { signal })
      } catch (cause) {
        throw Error(
          'Approval events: ' +
            messages
              .map((e) =>
                [e.type, e.record?.fact.type, e.record?.fact.code || e.code, e.record?.fact.errorCode]
                  .filter(Boolean)
                  .join('/'),
              )
              .join(', '),
          { cause },
        )
      }
      return messages.find(match)
    }
    const ask = (id) =>
      wait((e) => e.type === 'approval/pending' && e.item?.inputId === id).then((e) => e.item)
    const end = (id) =>
      wait(
        (e) =>
          e.type === 'committed' &&
          e.record.fact.inputId === id &&
          ['turn/end', 'turn/stopped'].includes(e.record.fact.type),
      )
    let host = await createDesktopHost(cfg, emit)
    const req = (op, p = {}) => host.request(op, { sessionId: 'main', ...p })
    const submit = (inputId) => req('submit', {
      inputId, text: inputId === 'stop' ? 'Propose a change I can cancel.' : inputId, approval: 'ask-changes',
    })
    try {
      await req('open')
      await submit('refuse')
      const pending = await ask('refuse')
      expect(pending).toMatchObject({
        sessionId: 'main',
        effect: 'write',
        tool: 'create_file',
        callId: 'reused',
      })
      expect(JSON.parse(pending.argumentsJson)).toMatchObject({ path: 'declined.txt', revision: original })
      await req('open', { sessionId: 'another' })
      await expect(req('approval/decide', { token: pending.token, decision: 'allow' })).rejects.toMatchObject(
        { code: 'VIEW_REPLACED' },
      )
      expect(await req('approval/sessions')).toEqual(['main'])
      expect((await req('open')).approval.token).toBe(pending.token)
      const refuse = { token: pending.token, decision: 'deny' }
      const receipt = await req('approval/decide', refuse)
      expect(await req('approval/decide', refuse)).toEqual(receipt)
      await end('refuse')
      expect((await req('review')).files).toEqual([])
      // A literal stop/status request must not let an unsolicited write reach approval.
      await req('submit', { inputId: 'hold', text: '先不要動代碼', approval: 'ask-changes' })
      await end('hold')
      expect(messages.some(e => e.type === 'approval/pending' && e.item?.inputId === 'hold')).toBe(false)
      expect(messages.some(e => e.record?.fact.inputId === 'hold' &&
        e.record.fact.type === 'tool/result' && e.record.fact.errorCode === 'TOOL_EFFECT_UNRESOLVED')).toBe(true)
      expect((await req('review')).files).toEqual([])
      name = 'stopped.txt'
      await submit('stop')
      const stopped = await ask('stop')
      await req('cancel', { inputId: 'stop' })
      await end('stop')
      await expect(req('approval/decide', { token: stopped.token, decision: 'allow' })).rejects.toMatchObject(
        { code: 'APPROVAL_CLOSED' },
      )
      name = 'approved.txt'
      await submit('accept')
      const active = await ask('accept')
      expect(active.token).not.toBe(stopped.token)
      await req('approval/decide', { token: active.token, decision: 'allow' })
      await end('accept')
      expect((await req('review')).files.map((f) => f.path)).toEqual(['approved.txt'])
      expect(await readdir(workspace)).not.toContain('approved.txt')
      expect(git('rev-parse', 'HEAD')).toBe(original)
      const calls = peer.calls.length
      await host.close()
      host = await createDesktopHost({ ...cfg, propose: false }, emit)
      const history = await req('open')
      expect(history.approval).toBeNull()
      expect(
        history.events.filter((e) => e.fact.type === 'tool/approval').map((e) => e.fact.decision),
      ).toEqual(['deny', 'allow'])
      await expect(
        req('submit', { inputId: 'accept', text: 'accept', approval: 'scoped' }),
      ).rejects.toMatchObject({ code: 'INPUT_ID_CONFLICT' })
      expect(peer.calls.length).toBe(calls)
    } finally {
      await host.close()
      await peer.close()
    }
  },
  30000,
)

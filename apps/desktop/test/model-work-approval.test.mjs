import { it, expect, vi } from 'vitest'
import path from 'node:path'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'dispatches the exact review source and route displayed for one committed approval',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-review-approval-'),
    )
    const workspace = path.join(root, 'project'),
      home = path.join(root, 'state')
    await mkdir(workspace)
    const git = (...a) =>
      execFileSync('git', a, { cwd: workspace, windowsHide: true, encoding: 'utf8' }).trim()
    const commit = (msg) =>
      git('-c', 'user.name=Neo Test', '-c', 'user.email=neo@invalid.test', 'commit', '-qm', msg)
    git('init', '-q')
    await writeFile(path.join(workspace, 'balance.txt'), 'Ledger version APRIL\n')
    git('add', '.')
    commit('initial statement')
    const revision = git('rev-parse', 'HEAD'),
      events = [],
      subs = new Set(),
      children = []
    const notice = (e) => {
      events.push(e)
      for (const f of [...subs]) f(e)
    }
    const observe = (p) => {
      const previous = events.find(p)
      if (previous) return Promise.resolve(previous)
      return new Promise((resolve) => {
        const cb = (e) => {
          if (p(e)) {
            subs.delete(cb)
            resolve(e)
          }
        }
        subs.add(cb)
      })
    }
    const peer = await startLocalModels({
      usage: () => ({
        prompt_tokens: 120,
        prompt_tokens_details: { cached_tokens: 90 },
        completion_tokens: 12,
      }),
      handleTool({ body, result, offered }) {
        if (body.model === 'economy') {
          children.push({ body, offered })
          return { text: 'The approved ledger is for April.' }
        }
        if (!result) return { tool: 'tool_search', id: 'discover', args: { names: ['start_readonly_review'] } }
        if (result.id === 'discover' && JSON.parse(result.content).items.length)
          return {
            tool: 'start_readonly_review',
            id: 'review-april',
            args: {
              selection: { profile: null, model: 'economy' },
              brief: 'Check the approved month.',
              files: ['balance.txt'],
            },
          }
        return { text: 'Finished the parent turn.' }
      },
    })
    vi.stubEnv('IH_NEO_API_KEY', 'fixture')
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'primary')
    let host
    try {
      host = await createDesktopHost({ runtime: process.env.IH_AUDIT_GATEWAY, workspace, home }, notice)
      const { sessionId } = await host.request('create', { mode: 'proposal' })
      const req = (kind, p = {}) => host.request(kind, { sessionId, ...p })
      await req('open')
      const end = (id) => observe((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === id)
      for (const [id, policy, decision] of [
        ['scope', 'scoped'],
        ['decline', 'ask-changes', 'deny'],
        ['allow', 'ask-changes', 'allow'],
      ]) {
        await req('submit', {
          inputId: id,
          text: 'Consider review ' + id,
          mode: 'proposal',
          approval: policy,
        })
        if (decision) {
          const { item } = await observe((e) => e.type === 'approval/pending' && e.item?.inputId === id)
          expect(item.source.modelWork).toMatchObject({
            model: 'economy',
            profile: null,
            kind: 'review',
            revision,
            files: [{ path: 'balance.txt', bytes: 21 }],
          })
          expect(JSON.parse(item.argumentsJson).brief).toBe('Check the approved month.')
          expect(children).toHaveLength(0)
          if (decision === 'allow') {
            await writeFile(path.join(workspace, 'balance.txt'), 'Unapproved version MAY\n')
            git('add', '.')
            commit('new statement')
            const old = git('for-each-ref', '--format=%(objectname)', item.source.proposalRef)
            git(
              'update-ref',
              item.source.proposalRef,
              git('rev-parse', 'HEAD'),
              old || '0'.repeat(revision.length),
            )
            expect(git('show', item.source.proposalRef + ':balance.txt')).toBe('Unapproved version MAY')
            vi.stubEnv('IH_NEO_BASE_URL', 'http://127.0.0.1:1')
          }
          await req('approval/decide', { token: item.token, decision })
        }
        await end(id)
        if (id !== 'allow') expect(children).toHaveLength(0)
      }
      const job = (
        await observe((e) => e.type === 'job' && e.job.status === 'completed' && e.job.kind === 'review')
      ).job
      expect(job).toMatchObject({
        trigger: 'approved-tool',
        revision,
        sourceCount: 1,
        parentCall: { inputId: 'allow', callId: 'review-april' },
      })
      const full = await req('job', { id: job.id })
      expect(full.usageReceipt).toMatchObject({
        model: 'economy',
        purpose: 'review',
        attempts: [{ inputTokens: 120 }],
      })
      expect(children).toHaveLength(1)
      expect(children[0].offered).toEqual([])
      const sent = JSON.stringify(children[0].body)
      expect(sent).toContain('Ledger version APRIL')
      expect(sent).not.toContain('Unapproved version MAY')
      expect(sent).not.toContain('Consider review')
      expect(
        events.flatMap((e) => (e.record?.fact.type === 'tool/approval' ? [e.record.fact.decision] : [])),
      ).toEqual(['deny', 'allow'])
      expect(events.some((e) => e.type === 'approval/pending' && e.item?.inputId === 'scope')).toBe(false)
    } finally {
      await host?.close()
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)

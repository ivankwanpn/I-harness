import { it, expect, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
it(
  'lets routine reads pass and reviews writes against current instructions without sending prior turns or file contents',
  async () => {
    const tmp = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-review-policy-'),
      ),
      workspace = path.join(tmp, 'ledger')
    await mkdir(workspace)
    // The fixture creates its own named model. Never inherit an existing provider
    // catalog, even when multiple runs use the same test environment.
    const settings = path.join(tmp, 'settings')
    await mkdir(settings)
    await writeFile(path.join(workspace, 'books.txt'), 'private ledger contents')
    const reviews = [],
      parentResults = [],
      events = []
    let intended = 'allow'
    const model = await startLocalModels({
      usage: () => ({ prompt_tokens: 90, completion_tokens: 6 }),
      handleTool({ body, result, offered }) {
        if (body.model === 'economy') {
          reviews.push({ body, offered })
          return { text: JSON.stringify({ decision: intended, reason: 'Workspace file creation.' }) }
        }
        if (!result) return { tool: 'read_file', id: 'read-books', args: { path: 'books.txt' } }
        if (result.id === 'read-books') {
          expect(result.content).toContain('private ledger contents')
          return { tool: 'create_workspace_file', id: 'add-note', args: { path: intended + '.txt', content: 'done' } }
        }
        parentResults.push(result.content)
        return { text: 'Review finished.' }
      },
    })
    vi.stubEnv('IH_CONFIG_DIR', settings)
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_MODEL', 'main')
    vi.stubEnv('IH_NEO_API_KEY', 'fixture')
    vi.stubEnv('IH_NEO_BASE_URL', model.baseUrl)
    const host = await createDesktopHost({ workspace, home: path.join(tmp, 'state') }, (e) =>
        events.push(e),
      ),
      { sessionId: id } = await host.request('create', { mode: 'workspace' })
    try {
      const providers = await host.request('settings/change-provider', {
        action: 'create',
        id: 'economy-profile',
        name: 'Economy',
        protocol: 'openai-completions',
        url: model.baseUrl,
        models: ['economy'],
      })
      await host.request('settings/change-provider', {
        action: 'credential',
        id: 'economy-profile',
        revision: providers.rows.find((r) => r.id === 'economy-profile').revision,
        value: 'fixture-only',
      })
      await host.request('settings/save-reviewer', {
        revision: 0,
        selection: { profile: 'economy-profile', model: 'economy' },
      })
      await host.request('open', { sessionId: id })
      await expect(
        host.request('submit', {
          sessionId: id,
          inputId: 'not-full',
          text: 'Check books.',
          mode: 'read',
          approval: 'full-access',
        }),
      ).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
      const wait = (e) =>
        vi.waitFor(
          () =>
            expect(
              events.some(e),
              JSON.stringify({
                reviews: reviews.length,
                recent: events.slice(-7).map((x) => ({
                  type: x.type,
                  f: x.record?.fact?.type,
                  code: x.code ?? x.record?.fact?.code,
                  policy: x.item?.source?.policy,
                  why: x.item?.source?.review,
                  job: x.job?.status,
                })),
              }),
            ).toBe(true),
          { timeout: 6000 },
        )
      for (const choice of ['allow', 'deny', 'ask']) {
        intended = choice
        await host.request('submit', {
          sessionId: id,
          inputId: choice,
          text: 'Read books and write a note for ' + choice,
          mode: 'workspace',
          approval: 'delegate',
        })
        if (choice === 'ask') {
          await wait((e) => e.type === 'approval/pending' && e.item?.inputId === 'ask')
          const item = events.find((e) => e.type === 'approval/pending' && e.item?.inputId === 'ask').item
          expect(item.source.review.model).toBe('economy')
          await host.request('approval/decide', { sessionId: id, token: item.token, decision: 'deny' })
        }
        await wait((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === choice)
      }
      expect(reviews).toHaveLength(3)
      for (const [i, r] of reviews.entries()) {
        const choice = ['allow', 'deny', 'ask'][i]
        expect(r.offered).toEqual([])
        const sent = JSON.stringify(r.body)
        expect(sent).toContain(choice + '.txt')
        expect(sent).toContain('Read books and write a note for ' + choice)
        if (i > 0) expect(sent).not.toContain('Read books and write a note for allow')
        expect(sent).not.toContain('private ledger contents')
      }
      expect(events.filter(e => e.type === 'approval/pending' && e.item).map(e => e.item.tool)).toEqual(['create_workspace_file'])
      expect(await readFile(path.join(workspace, 'allow.txt'), 'utf8')).toBe('done')
      for (const key of ['deny', 'ask'])
        await expect(readFile(path.join(workspace, key + '.txt'))).rejects.toMatchObject({code:'ENOENT'})
      expect(parentResults.slice(1).every((t) => t.includes('TOOL_APPROVAL_DENIED'))).toBe(true)
      expect((await host.request('usage/statistics')).modelWork).toEqual({ receipts: 3, unconfirmed: 0 })
    } finally {
      await host.close()
      await model.close()
      vi.unstubAllEnvs()
    }
  },
  36000,
)

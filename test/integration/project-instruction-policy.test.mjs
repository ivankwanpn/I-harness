import { it, expect } from 'vitest'
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { toolJournalHeader, readTextJournal } from '@ih-neo/commit-log-journal'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'publishes one approved project edit and delivers the path rules without another approval or a forced model step',
  async () => {
    const root = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-scope-approval-'),
      ),
      work = path.join(root, 'work')
    await mkdir(path.join(work, 'src'), { recursive: true })
    await writeFile(path.join(work, 'src/AGENTS.md'), 'Scoped fixture rule.')
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Guide fixture',
          '-c',
          'user.email=dev@invalid.test',
          ...args,
        ],
        { cwd: work, windowsHide: true, encoding: 'utf8' },
      )
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'source')
    const revision = git('rev-parse', 'HEAD').trim()
    const seen = [],
      approvals = []
    const model = {
      async generate(req, emit) {
        seen.push(req.messages)
        if (seen.length === 1)
          return {
            type: 'tools',
            calls: [
              {
                id: 'create',
                name: 'create_file',
                argumentsJson: JSON.stringify({
                  path: 'src/new.ts',
                  revision,
                  content: 'export const done = true\n',
                }),
              },
            ],
          }
        emit('created')
        return { type: 'end' }
      },
    }
    await withResource(
      await localWorkspace(work, { home: path.join(root, 'state'), runtime }),
      async (ws) => {
        const loc = ws.location('proposal', { propose: true })
        await withResource(await loc.writer(false), async (log) => {
          await withResource(
            await loc.execute(log, model, {
              requestApproval: async (call, ctx, effect) => {
                approvals.push([call.name, effect])
                return 'allow'
              },
            }),
            async (active) => {
              await active.submit(
                'input',
                'Create the new file.',
                model,
                true,
                undefined,
                undefined,
                'ask-changes',
              )
              expect((await active.session.settled('input')).status).toBe('completed')
            },
          )
          const events = readTextJournal(log).map((e) => e.fact)
          expect(events.filter((f) => f.type === 'tool/approval')).toHaveLength(1)
          expect(events.filter((f) => f.type === 'tool/result')).toHaveLength(1)
          expect(events.find((f) => f.type === 'tool/result').errorCode).toBeUndefined()
        })
        expect(seen).toHaveLength(2)
        expect(approvals).toEqual([['create_file', 'write']])
        expect(JSON.parse(seen[1].at(-1).content).modelContext.files[0].text).toBe('Scoped fixture rule.')
        expect(git('rev-parse', 'HEAD').trim()).toBe(revision)
      },
    )
  },
  20000,
)
it.skipIf(!runtime)(
  'keeps schema-2 rows readable by their original contract and delivers the supplementary context live',
  async () => {
    const root = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-scope-legacy-'),
      ),
      work = path.join(root, 'work')
    await mkdir(path.join(work, 'code'), { recursive: true })
    await writeFile(path.join(work, 'code/AGENTS.md'), 'legacy fixture policy')
    await writeFile(path.join(work, 'code/a.txt'), 'plain file')
    const inputs = []
    const model = {
      async generate(req, emit) {
        inputs.push(req.messages)
        if (inputs.length === 1)
          return {
            type: 'tools',
            calls: [{ id: 'old-read', name: 'read_file', argumentsJson: '{"path":"code/a.txt"}' }],
          }
        emit('done')
        return { type: 'end' }
      },
    }
    await withResource(
      await localWorkspace(work, { home: path.join(root, 'state'), runtime }),
      async (ws) => {
        const native = await ws.load('session-commit-log')
        await mkdir(ws.root, { recursive: true })
        const header = {
          ...toolJournalHeader('old'),
          workspace: process.platform === 'win32' ? ws.workspace.toLowerCase() : ws.workspace,
          directoryId: ws.directoryId,
        }
        await withResource(
          await native.createCommitLog({ root: ws.root, sessionId: 'old' }, { header }),
          () => {},
        )
        const loc = ws.location('old')
        await withResource(await loc.writer(true), async (log) =>
          withResource(await loc.execute(log, model), async (active) => {
            await active.submit('q', 'Read the file')
            await active.session.settled('q')
          }),
        )
        expect(JSON.parse(inputs[1].at(-1).content).modelContext.files[0].text).toBe('legacy fixture policy')
        await withResource(await loc.read(), (log) => {
          expect(log.header().schema).toBe(2)
          const receipt = readTextJournal(log).find((r) => r.fact.type === 'tool/result').fact
          expect(receipt).not.toHaveProperty('modelContext')
          expect(JSON.parse(receipt.content).content).toBe('plain file')
        })
        const raw = await readFile(
          path.join(ws.root, 'old', 'session.v' + native.COMMIT_LOG_GENERATION + '.jsonl'),
          'utf8',
        )
        expect(raw).not.toContain('legacy fixture policy')
      },
    )
  },
  12000,
)

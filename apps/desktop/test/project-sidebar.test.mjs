import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { openTextSession } from '@ih-neo/core'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { commitLogJournal } from '@ih-neo/commit-log-journal'
import { startLocalModels } from '@ih-neo/test-support'
import { buildDesktop } from '../scripts/build.mjs'

it.skipIf(process.platform !== 'win32' || !process.env.IH_AUDIT_GATEWAY)(
  'opens projects, search, settings and conversations from the collapsed native workbench',
  async () => {
    const base = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-nav-ui-'))
    const folderA = path.join(base, 'folder-a'),
      folderB = path.join(base, 'folder-b'),
      result = path.join(base, 'result.json')
    await Promise.all([mkdir(folderA), mkdir(folderB)])
    const pack = process.env.IH_NEO_PANE_PORTABLE
    if (!pack) await buildDesktop()
    const env = {
      ...process.env,
      IH_NEO_HOME: path.join(base, 'state'),
      IH_NEO_DESKTOP_HOME: path.join(base, 'desktop'),
      IH_NEO_NAV_FOLDER: folderB,
      IH_NEO_NAV_PROBE: result,
      IH_NEO_NAV_MAIN: pack
        ? path.join(pack, 'resources/app/src/main.cjs')
        : fileURLToPath(new URL('../src/main.cjs', import.meta.url)),
      IH_NEO_NODE: pack ? path.join(pack, 'resources/node/node.exe') : process.execPath,
      IH_NEO_RUNTIME: pack ? path.join(pack, 'resources/gateway') : process.env.IH_AUDIT_GATEWAY,
    }
    delete env.ELECTRON_RUN_AS_NODE
    const peer = await startLocalModels({
      handleTool: ({ body }) => ({
        text: JSON.stringify(body).includes('第二工作區')
          ? '真實 CLI 回覆：索引[跨區]🧪，這是第一個回合。'
          : '第一工作區的 CLI 回覆',
      }),
    })
    env.IH_NEO_BASE_URL = peer.baseUrl
    env.IH_NEO_MODEL = 'fixture'
    env.IH_NEO_PROTOCOL = 'chat'
    env.IH_NEO_API_KEY = 'synthetic'
    const cli = pack
      ? path.join(pack, 'resources/app/cli.mjs')
      : fileURLToPath(new URL('../../cli/src/cli.mjs', import.meta.url))
    try {
      for (const [directory, question] of [
        [folderA, '第一工作區題目'],
        [folderB, '第二工作區題目'],
      ]) {
        await promisify(execFile)(
          env.IH_NEO_NODE,
          [
            '--no-experimental-sqlite',
            cli,
            'ask',
            '--workspace',
            directory,
            '--session',
            'reference',
            '--input-id',
            'first',
            '--json',
            question,
          ],
          { env, cwd: base, windowsHide: true },
        )
      }
      expect(peer.calls).toEqual(['chat', 'chat'])
    } finally {
      await peer.close()
    }
    const target = await localWorkspace(folderB, { home: env.IH_NEO_HOME, runtime: env.IH_NEO_RUNTIME })
    await withResource(await target.location('reference').writer(true), async (log) => {
      const session = await openTextSession(commitLogJournal(log), {
        async generate(r, emit) {
          emit('稍後的紀錄 ' + r.inputId)
          return { type: 'end' }
        },
      })
      await withResource(session, async (s) => {
        for (let i = 0; i < 38; i++) {
          const id = 'later-' + i
          await s.submit(id, '後續回合 ' + i)
          await s.settled(id)
        }
      })
    })
    const generation = path.join(
      target.root,
      'reference',
      'session.v' + target.storage.COMMIT_LOG_GENERATION + '.jsonl',
    )
    const original = await readFile(generation)
    const program = createRequire(import.meta.url)('electron')
    await promisify(execFile)(
      program,
      [
        fileURLToPath(new URL('../../../audit/probe-project-navigation.cjs', import.meta.url)),
        '--workspace',
        folderA,
        '--session',
        'reference',
      ],
      // Includes live turns, a second-root approval, drag and draft round trips.
      { env, cwd: base, windowsHide: true, timeout: 130000 },
    )
    const error = await readFile(result + '.error', 'utf8').catch(() => null)
    if (error) throw Error(error + '\n' + (await readFile(result + '.steps', 'utf8')))
    expect(await readFile(generation)).toEqual(original)
    expect(JSON.parse(await readFile(result, 'utf8'))).toMatchObject({
      railWidth: 48,
      groupedFolders: 2,
      switchedPrimary: true,
      archivedAndRestored: true,
      pending: { question: true, approval: true, newChatAtPrimary: true, unsentDraft: false },
      draftRestored: true,
      references: { chat: true, localFile: true, relativePath: true, isolated: true, noDispatch: true },
      sameWindow: true,
      historicalHit: 3,
      singleRenderer: true,
      simultaneousWorkspaces: true,
    })
  },
  150000,
)

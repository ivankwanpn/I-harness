import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { buildDesktop } from '../scripts/build.mjs'

it.skipIf(process.platform !== 'win32' || !process.env.IH_AUDIT_GATEWAY)(
  'opens authentic CLI sources from historical, grouped and reopened native timeline views',
  async () => {
    const base = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-source-links-'),
    )
    const workspace = path.join(base, 'workspace'),
      home = path.join(base, 'state'),
      evidence = path.join(base, 'result.json')
    await fs.mkdir(workspace)
    const rates =
      Array.from({ length: 60 }, (_, i) => '  const cost' + i + ' = "costMark🦊"').join('\r\n') + '\n'
    await fs.writeFile(path.join(workspace, 'rates.ts'), rates)
    await fs.writeFile(path.join(workspace, 'z-old.ts'), 'export const note = "captured original only"\n')
    const pack = process.env.IH_NEO_PANE_PORTABLE
    if (!pack) await buildDesktop()
    const env = {
      ...process.env,
      IH_NEO_HOME: home,
      IH_NEO_DESKTOP_HOME: path.join(base, 'profile'),
      IH_NEO_NODE: pack ? path.join(pack, 'resources/node/node.exe') : process.execPath,
      IH_NEO_RUNTIME: pack ? path.join(pack, 'resources/gateway') : process.env.IH_AUDIT_GATEWAY,
      IH_NEO_SOURCE_MAIN: pack
        ? path.join(pack, 'resources/app/src/main.cjs')
        : fileURLToPath(new URL('../src/main.cjs', import.meta.url)),
      IH_NEO_SOURCE_FLOW: evidence,
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_MODEL: 'fixture',
      IH_NEO_API_KEY: 'synthetic',
    }
    delete env.ELECTRON_RUN_AS_NODE
    let step = 0
    const peer = await startLocalModels({
      handleTool({ result }) {
        step++
        if (step === 1)
          return { tool: 'search_text', id: 'search', args: { pattern: 'costMark', limit: 100 } }
        if (step === 2) {
          const hit = JSON.parse(result.content).matches[41]
          return {
            tool: 'read_file',
            id: 'reuse',
            args: { path: hit.path, offset: hit.lineOffset, version: hit.version, maxBytes: 80 },
          }
        }
        if (step === 3) return { tool: 'read_file', id: 'reuse', args: { path: 'z-old.ts' } }
        return { text: '已核對封存費率與來源。' }
      },
    })
    env.IH_NEO_BASE_URL = peer.baseUrl
    const cli = pack
      ? path.join(pack, 'resources/app/cli.mjs')
      : fileURLToPath(new URL('../../cli/src/cli.mjs', import.meta.url))
    try {
      const run = await promisify(execFile)(
        env.IH_NEO_NODE,
        [
          '--no-experimental-sqlite',
          cli,
          'ask',
          '--workspace',
          workspace,
          '--session',
          'case',
          '--input-id',
          'locate',
          '--json',
          '請找出費率來源',
        ],
        { env, cwd: base, windowsHide: true },
      )
      expect(run.stdout).toContain('已核對封存費率與來源。')
      expect(peer.calls.length).toBe(4)
    } finally {
      await peer.close()
    }
    const ws = await localWorkspace(workspace, { home, runtime: env.IH_NEO_RUNTIME }),
      loc = ws.location('case')
    await withResource(await loc.writer(true), async (log) => {
      const s = await openTextSession(commitLogJournal(log), {
        async generate(request, emit) {
          emit('後續對話 ' + request.inputId)
          return { type: 'end' }
        },
      })
      await withResource(s, async (actor) => {
        for (let i = 0; i < 32; i++) {
          const id = 'later-' + i
          await actor.submit(id, '接續 ' + i)
          await actor.settled(id)
        }
      })
    })
    const gen = path.join(
      ws.root,
      'case',
      'session.v' + (await ws.load('session-commit-log')).COMMIT_LOG_GENERATION + '.jsonl',
    )
    const original = await fs.readFile(gen)
    await fs.writeFile(path.join(workspace, 'z-old.ts'), 'replacement outside the recorded read\n')
    const program = createRequire(import.meta.url)('electron'),
      probe = fileURLToPath(new URL('../../../audit/probe-recorded-sources.cjs', import.meta.url))
    try {
      await promisify(execFile)(program, [probe, '--workspace', workspace, '--session', 'case'], {
        env,
        cwd: base,
        windowsHide: true,
        timeout: 70000,
      })
    } catch (e) {
      throw Error(
        (await fs.readFile(evidence + '.steps', 'utf8').catch(() => '')).slice(-1500) +
          '\n' +
          (e.stderr ?? '').slice(-900),
        { cause: e },
      )
    }
    const failure = await fs.readFile(evidence + '.error', 'utf8').catch(() => null)
    if (failure) throw Error(failure)
    expect(await fs.readFile(gen)).toEqual(original)
    const receipt = JSON.parse(await fs.readFile(evidence, 'utf8'))
    expect(receipt).toMatchObject({
      historicalAnswer: true,
      groupedReads: 2,
      recordedLine: 42,
      reloadedSameLocation: true,
      archivePreserved: true,
      composerCleared: true,
    })
  },
  90000,
)

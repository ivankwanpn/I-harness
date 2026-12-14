import { it, expect } from 'vitest'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs/promises'
import path from 'node:path'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { fixture, patch } from '../../../audit/atomic-patch-fixture.mjs'
import { buildDesktop } from '../scripts/build.mjs'

it.skipIf(process.platform !== 'win32' || !process.env.IH_AUDIT_GATEWAY)(
  'selects an approval policy in the native composer and gates a complete patch with one decision',
  async () => {
    const base = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-approval-menu-'),
    )
    const f = await fixture(base),
      original = await f.localState()
    const pack = process.env.IH_NEO_PANE_PORTABLE,
      receipt = path.join(base, 'menu.json')
    if (!pack) await buildDesktop()
    const decisions = []
    const peer = await startLocalModels({
      handleTool({ offered, result }) {
        if (!result) return { tool: 'read_file', id: 'read', args: { path: 'rate.mjs' } }
        if (result.id === 'read') {
          const file = JSON.parse(result.content)
          expect(offered).toContain('apply_patch')
          return {
            tool: 'apply_patch',
            id: 'batch',
            args: { revision: file.revision, input: patch, versions: { 'rate.mjs': file.version } },
          }
        }
        const declined = result.content.includes('declined')
        decisions.push(declined ? 'deny' : 'allow')
        if (!declined) expect(JSON.parse(result.content).changes).toHaveLength(4)
        return { text: declined ? 'Fixture declined.' : 'Fixture accepted.' }
      },
    })
    const env = {
      ...process.env,
      IH_NEO_HOME: path.join(base, 'state'),
      IH_NEO_DESKTOP_HOME: path.join(base, 'profile'),
      IH_NEO_NODE: pack ? path.join(pack, 'resources/node/node.exe') : process.execPath,
      IH_NEO_RUNTIME: pack ? path.join(pack, 'resources/gateway') : process.env.IH_AUDIT_GATEWAY,
      IH_NEO_APPROVAL_MAIN: pack
        ? path.join(pack, 'resources/app/src/main.cjs')
        : fileURLToPath(new URL('../src/main.cjs', import.meta.url)),
      IH_NEO_APPROVAL_FLOW: receipt,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_API_KEY: 'synthetic',
      IH_NEO_MODEL: 'fixture',
    }
    delete env.ELECTRON_RUN_AS_NODE
    const exec = promisify(execFile)
    try {
      const probe = fileURLToPath(new URL('../../../audit/probe-approval-menu.cjs', import.meta.url))
      try {
        await exec(
          createRequire(import.meta.url)('electron'),
          [probe, '--workspace', f.repo, '--session', 'approval', '--propose'],
          { env, cwd: base, timeout: 65000, windowsHide: true },
        )
      } catch (error) {
        throw Error(
          (await fs.readFile(receipt + '.error', 'utf8').catch(() => '')) + '\n' + (error.stderr ?? ''),
          { cause: error },
        )
      }
      const problem = await fs.readFile(receipt + '.error', 'utf8').catch(() => null)
      if (problem) throw Error(problem)
      expect(decisions).toEqual(['deny', 'allow'])
      expect(peer.calls).toHaveLength(6)
      const result = JSON.parse(await fs.readFile(receipt, 'utf8'))
      const cli = pack
        ? path.join(pack, 'resources/app/cli.mjs')
        : fileURLToPath(new URL('../../cli/src/cli.mjs', import.meta.url))
      for (const choice of result.decisions) {
        let out,
          rc = 0
        try {
          out = (
            await exec(
              env.IH_NEO_NODE,
              [
                '--no-experimental-sqlite',
                cli,
                'patch-status',
                '--workspace',
                f.repo,
                '--session',
                'approval',
                '--request',
                String(choice.request),
                '--call-id',
                choice.callId,
                '--json',
              ],
              { env, windowsHide: true },
            )
          ).stdout
        } catch (error) {
          rc = error.code
          out = error.stdout
        }
        const status = JSON.parse(out)
        expect(status).toMatchObject({
          turnStatus: 'completed',
          resultRecorded: true,
          publication: choice.decision === 'deny' ? 'rejected' : 'confirmed',
        })
        expect(rc).toBe(choice.decision === 'deny' ? 1 : 0)
        if (choice.decision === 'deny') expect(status.code).toBe('TOOL_APPROVAL_DENIED')
        else {
          expect(status.receipt.changes).toHaveLength(4)
          expect(f.git('rev-list', '--count', f.head + '..' + status.receipt.ref)).toBe('1')
        }
      }
      expect(await f.localState()).toEqual(original)
    } finally {
      await peer.close()
    }
  },
  85000,
)

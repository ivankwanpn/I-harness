import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { buildDesktop } from '../scripts/build.mjs'

const code = '  const result = "中文 🧪"  \r\n\t// e\u0301\r\n\r\n'
const reply = '原文\n\n~~~js\r\n' + code + '~~~\n\n結尾  \n'

it('allows the same native text copy for a login URL on Home, without enabling workspace tools', () => {
  const { desktopRequestKinds, homeRequestKinds } = createRequire(import.meta.url)('../src/desktop-requests.cjs')
  expect(homeRequestKinds.filter(kind => kind === 'window/copy-text')).toHaveLength(1)
  // Native main handles it before the workspace-worker allowlist.
  expect(desktopRequestKinds).not.toContain('window/copy-text')
  expect(homeRequestKinds).not.toContain('submit')
  expect(homeRequestKinds).not.toContain('approval/native-full')
})

it('exposes only text writes and propagates the main process clipboard result', async () => {
  const invoke = vi.fn()
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false, error: { code: 'CLIPBOARD_WRITE_FAILED' } })
  const world = {}
  const contextBridge = { exposeInMainWorld: (key, value) => (world[key] = value) }
  runInNewContext(await readFile(new URL('../src/preload.cjs', import.meta.url), 'utf8'), {
    process: { argv: [] },
    require: () => ({ contextBridge, ipcRenderer: { invoke } }),
  })
  const { clipboard } = world.neo
  expect(Object.keys(clipboard)).toEqual(['writeText'])
  await expect(clipboard.writeText(code)).resolves.toBeUndefined()
  await expect(clipboard.writeText(reply)).rejects.toMatchObject({ code: 'CLIPBOARD_WRITE_FAILED' })
  expect(invoke.mock.calls).toEqual([
    ['neo:request', 'window/copy-text', { text: code }],
    ['neo:request', 'window/copy-text', { text: reply }],
  ])
})

it.skipIf(process.platform !== 'win32')(
  'copies the entire code capture and original Markdown through the isolated desktop window',
  async () => {
    const pack = process.env.IH_NEO_PANE_PORTABLE
    if (!pack) await buildDesktop()
    const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-clipboard-'))
    onTestFinished(() => scratch.remove())
    const workspace = path.join(scratch.path, 'workspace')
    const home = path.join(scratch.path, 'state')
    const result = path.join(scratch.path, 'result.json')
    const capture = '// ' + 'x'.repeat(4000) + '\r\n' + code
    const text = reply.replace(code, capture)
    await mkdir(workspace)
    await withResource(await localWorkspace(workspace, { home }), async (ws) => {
      const location = ws.location('copy', { workspaceEdits: true })
      const model = {
        async generate(_request, emit) {
          emit(text)
          return { type: 'end' }
        },
      }
      await withResource(await location.writer(false), async (writer) =>
        withResource(await location.execute(writer, model), async ({ session }) => {
          await session.submit('sample', '程式碼')
          expect((await session.settled('sample')).status).toBe('completed')
        }),
      )
    })
    const env = {
      ...process.env,
      IH_NEO_HOME: home,
      IH_NEO_DESKTOP_HOME: path.join(scratch.path, 'profile'),
      IH_CONFIG_DIR: path.join(scratch.path, 'settings'),
      IH_NEO_MODEL: '',
      IH_NEO_PROTOCOL: '',
      IH_NEO_BASE_URL: '',
      IH_NEO_API_KEY: '',
      IH_NEO_NODE: pack ? path.join(pack, 'resources/node/node.exe') : process.execPath,
      IH_NEO_COPY_MAIN: pack
        ? path.join(pack, 'resources/app/src/main.cjs')
        : fileURLToPath(new URL('../src/main.cjs', import.meta.url)),
      IH_NEO_COPY_RESULT: result,
    }
    delete env.ELECTRON_RUN_AS_NODE
    await mkdir(env.IH_CONFIG_DIR)
    const probe = fileURLToPath(new URL('../../../audit/probe-timeline-clipboard.cjs', import.meta.url))
    await promisify(execFile)(createRequire(import.meta.url)('electron'), [
      probe, '--workspace', workspace, '--session', 'copy',
    ], { cwd: scratch.path, env, windowsHide: true, timeout: 45000 })
    const report = JSON.parse(await readFile(result, 'utf8'))
    if (report.error) throw Error(report.error)
    expect(report).toEqual({ browserWrites: 0, writes: [capture, text] })
  },
  90000,
)

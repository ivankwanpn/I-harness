import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { buildDesktop } from '../scripts/build.mjs'

const exec = promisify(execFile)
it.skipIf(process.platform !== 'win32' || !process.env.IH_AUDIT_GATEWAY)(
  'launches all four tools through real Electron, keeps live surfaces scoped and verifies the pane geometry',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-pane-workbench-'),
    )
    const workspace = path.join(root, 'workspace'),
      result = path.join(root, 'user-flow.json')
    await mkdir(workspace)
    const git = (...args) =>
      exec(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@localhost',
          '-c',
          'commit.gpgSign=false',
          ...args,
        ],
        { cwd: workspace, windowsHide: true },
      )
    await git('init', '-q')
    await writeFile(path.join(workspace, 'panel.txt'), 'BASE\n')
    await git('add', 'panel.txt')
    await git('commit', '-qm', 'Fixture')
    await writeFile(path.join(workspace, 'panel.txt'), 'STAGED_REVIEW_MARK\n')
    await git('add', 'panel.txt')
    await writeFile(path.join(workspace, 'panel.txt'), 'UNSTAGED_LOCAL_MARK\n')
    const pack = process.env.IH_NEO_PANE_PORTABLE
    if (!pack) await buildDesktop()
    const program = createRequire(import.meta.url)('electron')
    const target = pack
      ? path.join(pack, 'resources/app/src/main.cjs')
      : fileURLToPath(new URL('../src/main.cjs', import.meta.url))
    const env = {
      ...process.env,
      IH_NEO_DESKTOP_HOME: path.join(root, 'profile'),
      IH_NEO_HOME: path.join(root, 'sessions'),
      IH_NEO_PANE_MAIN: target,
      IH_NEO_RUNTIME: pack ? path.join(pack, 'resources/gateway') : process.env.IH_AUDIT_GATEWAY,
      IH_NEO_NODE: pack ? path.join(pack, 'resources/node/node.exe') : process.execPath,
      IH_NEO_PANE_PROBE: result,
    }
    delete env.ELECTRON_RUN_AS_NODE
    const probe = fileURLToPath(new URL('../../../audit/probe-workbench-panes.cjs', import.meta.url))
    const childRun = exec(program, [probe, '--workspace', workspace, '--session', 'reference'], {
      env,
      cwd: workspace,
      windowsHide: true,
      timeout: 85000,
      maxBuffer: 1024 * 1024,
    })
    const processState = { pid: childRun.child.pid, started: Date.now() }
    childRun.child.once('exit', (code, signal) => {
      processState.exit = { at: Date.now(), code, signal }
    })
    childRun.child.once('close', (code, signal) => {
      processState.close = { at: Date.now(), code, signal }
    })
    const { stderr } = await childRun
      .catch(async (cause) => {
        const steps = await readFile(result + '.steps', 'utf8').catch(() => 'No probe steps')
        throw Error('Electron UI: ' + steps.slice(-1400) + '\n' + (cause.stderr ?? '').slice(-1100), {
          cause,
        })
      })
      .finally(() => writeFile(result + '.process', JSON.stringify(processState)))
    expect(processState).toMatchObject({ exit: { code: 0, signal: null }, close: { code: 0, signal: null } })
    const verified = JSON.parse(
      await readFile(result, 'utf8').catch(() => {
        throw Error('Missing UI receipt: ' + stderr.slice(-2000))
      }),
    )
    expect(verified).toMatchObject({
      sameTerminalPid: true,
      retainedBrowser: true,
      filesFromWorkspace: true,
      guestHadNoWorkbenchBridge: true,
    })
    expect(JSON.parse(await readFile(result + '.shutdown', 'utf8'))).toMatchObject({
      workerAlive: false,
      workerCode: 0,
      workerSignal: null,
      remainingWebContents: [],
      repeatedQuit: true,
    })
    console.log('NEO_MANUAL_PANELS ' + result)
  },
  100000,
)

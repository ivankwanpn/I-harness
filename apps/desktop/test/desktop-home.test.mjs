import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
  copyFile,
  rename,
  realpath,
  lstat,
} from 'node:fs/promises'
import { buildDesktop } from '../scripts/build.mjs'
import { preparePortableProbe } from '../../../audit/portable-probe.mjs'

it.skipIf(process.platform !== 'win32' || !process.env.IH_AUDIT_GATEWAY)(
  'enters the desktop before the first folder, keeps settings and Cancel usable, and reopens a verified bookmark',
  async () => {
    const parent = await realpath(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT)
    const stage = await mkdtempDisposable(path.join(parent, 'ih-home-'))
    const before = await lstat(stage.path, { bigint: true })
    const probe = fileURLToPath(new URL('../../../audit/probe-desktop-home.cjs', import.meta.url))
    const pack = process.env.IH_NEO_PANE_PORTABLE
    const capture = process.env.IH_HOME_CAPTURE || undefined
    const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    try {
      let exe, app, main
      if (pack) {
        const target = await preparePortableProbe(pack, stage.path, 'home-probe.cjs')
        await copyFile(probe, path.join(target.app, 'home-probe.cjs'))
        exe = path.join(target.root, 'I-Harness.exe')
        app = target.root
        main = path.join(target.app, 'src/main.cjs')
      } else {
        await buildDesktop()
        exe = createRequire(import.meta.url)('electron')
        main = fileURLToPath(new URL('../src/main.cjs', import.meta.url))
      }
      const launch = async (language, key, { direct, saved, changed, session } = {}) => {
        const base = path.join(stage.path, key === 'deferred' ? key : language)
        const workspace = path.join(base, 'Demo 專案')
        const result = path.join(base, key + '.json')
        const open = { en: 'Open workspace', 'zh-Hans': '打开工作区', 'zh-Hant': '開啟工作區' }[language]
        const env = {
          ...process.env,
          IH_NEO_HOME: path.join(base, 'state'),
          IH_NEO_DESKTOP_HOME: path.join(base, 'desktop'),
          IH_CONFIG_DIR: path.join(base, 'settings'),
          IH_NEO_MODEL: '',
          IH_NEO_BASE_URL: '',
          IH_NEO_API_KEY: '',
          IH_NEO_PROTOCOL: '',
          IH_NEO_SEARCH_ENDPOINT: '',
          IH_NEO_NODE: process.execPath,
          IH_NEO_RUNTIME: process.env.IH_AUDIT_GATEWAY,
          IH_HOME_PROBE: JSON.stringify({
            language,
            open,
            capture,
            version,
            main,
            workspace,
            result,
            direct,
            saved,
            changed,
            session,
          }),
        }
        delete env.ELECTRON_RUN_AS_NODE
        if (changed) await rename(workspace, path.join(base, 'moved'))
        await mkdir(workspace, { recursive: true })
        await mkdir(env.IH_CONFIG_DIR, { recursive: true })
        const args = pack ? [] : [probe]
        if (direct) args.push('--workspace', workspace)
        if (session) args.push('--session', session, '--propose')
        await promisify(execFile)(exe, args, { cwd: base, env, windowsHide: true, timeout: 40000 })
        const report = JSON.parse(await readFile(result, 'utf8'))
        if (report.error) throw Error(report.error)
        expect(report.complete).toBe(true)
        if (changed) expect(report.changed).toBe(true)
        else expect(report).toMatchObject({ workspace: true, samePage: true, windows: 1 })
        if (!direct) {
          expect(report.mode).toBe(pack ? 'portable' : 'dev')
          expect(report.installed).toBe(language !== 'zh-Hant')
          if (!saved) expect(report.cancel).toBe(true)
        }
      }
      await launch('zh-Hant', 'fresh')
      await launch('zh-Hant', 'returning', { saved: true })
      await launch('zh-Hant', 'replaced', { saved: true, changed: true })
      await launch('zh-Hant', 'explicit', { direct: true, session: 'explicit' })
      if (pack) {
        for (const language of ['en', 'zh-Hans']) {
          // Only the private probe root receives an installation language marker.
          await writeFile(
            path.join(app, '.ih-neo-install.ini'),
            '[Install]\r\nOwner=I-Harness.Neo.User.v1\r\nLanguage=' + language + '\r\n',
            { flag: language === 'en' ? 'wx' : 'w' },
          )
          await launch(language, 'fresh', { session: 'deferred' })
        }
      } else await launch('zh-Hant', 'deferred', { session: 'deferred' })
    } finally {
      const after = await lstat(stage.path, { bigint: true })
      if (
        !after.isDirectory() ||
        before.ino !== after.ino ||
        before.dev !== after.dev ||
        path.dirname(await realpath(stage.path)) !== parent
      )
        throw Error('Test root changed')
      await stage.remove()
    }
  },
  160000,
)

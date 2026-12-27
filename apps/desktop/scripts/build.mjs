import path from 'node:path'
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { rendererLanguage } from './renderer-language.mjs'
import { languages, label } from '@ih-neo/ui-language'

const app = fileURLToPath(new URL('../', import.meta.url)),
  out = path.join(app, 'build')
// Workbench code can copy text through preload. Browser views keep the
// default permission denial and the bridge never exposes clipboard reads.
const copyBridge = { 'navigator.clipboard': 'window.neo.clipboard' }
const retained = fileURLToPath(new URL('../../../baseline/packages/desktop/src/renderer/', import.meta.url))
export const rendererAssets = Object.freeze([
  'native-labels.json',
  'index.html',
  'workbench.js',
  'workbench.css',
  'retained.css',
  'Inter.ttf',
  'source.json',
])
export async function buildDesktop() {
  const { version } = JSON.parse(await readFile(path.join(app, 'package.json'), 'utf8'))
  if (typeof version !== 'string' || !version.trim()) throw Error('Missing desktop package version.')
  await mkdir(out, { recursive: true })
  const accessMarkup = await readFile(path.join(app, 'src', 'access-dialog.html'), 'utf8')
  const dialogLabels = [
    ...Array.from(accessMarkup.matchAll(/ data-label>([^<]+)</g), (match) => match[1].trim()),
    '新增工作區',
    '新增資料夾',
    '選擇設定資料夾',
    '取消',
    '啟用完整存取權？',
    '儲存會話診斷',
    '儲存',
    '剪貼簿不可用',
    '選擇工作區外的 Linux Node 執行檔',
    '選擇已安裝 Linux 測試依賴的專案根目錄',
    '另存套用前的原檔',
    '開啟工作區',
    '開啟主視窗',
    '結束程式',
    '等待你回覆',
    '工作進行中',
    '已在背景執行。點一下系統匣圖示可返回，右鍵選擇「結束程式」可退出。',
    '有工作在等你回覆。點一下系統匣圖示可返回。',
    '無法儲存視窗設定，已保留原本的選擇。',
  ]
  const nativeLabels = Object.fromEntries(
    languages.map(({ id }) => [id, Object.fromEntries(dialogLabels.map((key) => [key, label(id, key)]))]),
  )
  await writeFile(path.join(out, 'native-labels.json'), JSON.stringify(nativeLabels) + '\n')
  await build({
    entryPoints: [path.join(app, 'src/fork-client.mjs'), path.join(app, 'src/diagnostics-main.mjs')],
    outdir: out,
    outExtension: { '.js': '.cjs' },
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    bundle: true,
    logLevel: 'warning',
  })
  // Retain source, styling and third-party attribution in baseline. Only these presentation entries cross into Neo.
  const composed = await build({
    absWorkingDir: retained,
    stdin: {
      resolveDir: retained,
      contents: [
        "export { Timeline } from './session/Timeline.tsx'",
        "export { groupActivities } from './session/activity-groups.ts'",
        "export { TitleBar } from './shell/TitleBar.tsx'",
        "export { NavigationRail } from './shell/NavigationRail.tsx'",
        "export { SettingsDialog } from './settings/SettingsDialog.tsx'",
        "export { LightweightDiffPreview } from './vendor/zcode/LightweightDiffPreview.tsx'",
        "export { parseUnifiedDiff } from './review/unified-diff.ts'",
        "export { ComposerSurface } from './vendor/zcode/ComposerSurface.tsx'",
        "export { SearchInput } from './vendor/zcode/SearchInput.tsx'",
        "export { listenForegroundEscape } from './design/foreground-escape.ts'",
        "import './design/tokens.css'",
        "import './design/controls.css'",
        "import './session/Composer.css'",
      ].join('\n'),
    },
    outfile: path.join(out, 'retained.mjs'),
    define: copyBridge,
    // Supply only the row renderer. Keep the retained timeline's virtual
    // measurements, paging, scroll anchors and disclosure state unchanged.
    plugins: [
      {
        name: 'neo-recorded-activity',
        setup(builder) {
          // Use the same parser for retained timeline replies and Team
          // reports. The adapter's own remark-gfm import must stay external.
          builder.onResolve({ filter: /^remark-gfm$/ }, (args) => {
            if (path.relative(path.join(retained, 'session', 'Timeline.tsx'), args.importer) !== '') return
            return { path: path.join(app, 'src', 'message-markdown.mjs') }
          })
          builder.onResolve({ filter: /\/i18n(?:\.ts)?$/ }, (args) => {
            if (
              path.relative(
                path.join(retained, 'design', 'i18n'),
                path.resolve(args.resolveDir, args.path).replace(/\.ts$/, ''),
              ) === ''
            ) {
              return { path: '../src/retained-language.mjs', external: true }
            }
          })
          builder.onResolve({ filter: /^\.\/ToolActivity\.tsx$/ }, (args) => {
            if (
              !['Timeline.tsx', 'ActivityGroup.tsx'].some(
                (file) => path.relative(path.join(retained, 'session', file), args.importer) === '',
              )
            )
              return
            return { path: path.join(app, 'src', 'RecordedTool.jsx') }
          })
          // The row renderer lives in Neo, so its localization adapter must
          // resolve like the retained components' own adapter.
          builder.onResolve({ filter: /^\.\/retained-language\.mjs$/ }, (args) => {
            if (path.relative(path.join(app, 'src', 'RecordedTool.jsx'), args.importer) !== '') return
            return { path: '../src/retained-language.mjs', external: true }
          })
        },
      },
    ],
    bundle: true,
    packages: 'external',
    jsx: 'automatic',
    platform: 'browser',
    format: 'esm',
    metafile: true,
    logLevel: 'silent',
  })
  const allowed = new Set([
    '../src/retained-language.mjs',
    'react',
    'react-dom',
    'react/jsx-runtime',
    '@tanstack/react-virtual',
    'lucide-react',
    'react-markdown',
    'remark-cjk-friendly/parseOnly',
    'remark-gfm',
    'zustand',
  ])
  for (const chunk of Object.values(composed.metafile.outputs))
    for (const dep of chunk.imports)
      if (dep.external && !allowed.has(dep.path))
        throw Error('Unqualified retained UI dependency: ' + dep.path)
  const missingLabels = new Set()
  const renderer = await build({
    absWorkingDir: app,
    plugins: [rendererLanguage(app, missingLabels)],
    entryPoints: ['src/renderer.jsx'],
    outfile: path.join(out, 'workbench.js'),
    loader: { '.ttf': 'file' },
    assetNames: '[name]',
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    format: 'esm',
    target: 'chrome130',
    metafile: true,
    define: { ...copyBridge, 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning',
  })
  await copyFile(path.join(app, 'src', 'index.html'), path.join(out, 'index.html'))
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: app,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  let commit = null,
    dirty = null
  try {
    if (path.relative(path.resolve(app, '../..'), git('rev-parse', '--show-toplevel')) === '') {
      const sourcePaths = [
        ':(top)apps',
        ':(top)packages',
        ':(top)scripts',
        ':(top)baseline',
        ':(top)patches',
        ':(top)pnpm-lock.yaml',
        ':(top)pnpm-workspace.yaml',
        ':(top)package.json',
        ':(top)tsconfig.json',
        ':(top)LICENSE',
        ':(top)THIRD_PARTY_NOTICES',
      ]
      commit = git('log', '-1', '--format=%H', '--', ...sourcePaths)
      dirty = Boolean(git('status', '--porcelain=v1', '--untracked-files=all', '--', ...sourcePaths))
    }
  } catch {
    /* An exported source tree can still report its artifact hashes. */
  }
  const source = { commit, dirty, version }
  await writeFile(path.join(out, 'source.json'), JSON.stringify(source) + '\n')
  return {
    out,
    missingLabels: [...missingLabels],
    assets: rendererAssets,
    rendererInputs: Object.keys(renderer.metafile.inputs).map((p) => path.resolve(app, p)),
    source,
  }
}

// Run the real renderer in a new sandboxed application profile using synthetic loopback models.
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { preparePortableProbe } from './portable-probe.mjs'
import { buildDesktop } from '../apps/desktop/scripts/build.mjs'
const exec = promisify(execFile),
  repo = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const requested = args.at(-1)?.startsWith('--only=') ? args.pop().slice(7).split(',') : undefined
const [output, runtime, portable] = args
if (!output || !runtime)
  throw Error(
    'Usage: node audit/check-workbench-ui.mjs QA_OUTPUT INSTALLED_GATEWAY [PORTABLE_FOLDER] [--only=CASE[,CASE...]]',
  )
const stage = await fs.mkdtemp(path.join(await fs.realpath(output), 'neo-workbench-ui-')),
  project = path.join(stage, 'books')
async function initializeBooks(folder) {
  await fs.mkdir(folder)
  await exec('git', ['init', '-q'], { cwd: folder, windowsHide: true })
  await fs.writeFile(
    path.join(folder, 'README.md'),
    'Monthly ledger\nApril closes on day 30.\nEnd of the recorded note.\n',
  )
}
async function commitBooks(folder) {
  const git = (...args) => exec('git', args, { cwd: folder, windowsHide: true })
  await git('add', '.')
  await git('-c', 'user.name=I-Harness QA', '-c', 'user.email=qa@invalid.test',
    'commit', '-qm', 'Synthetic monthly ledger')
}
await initializeBooks(project)
const testPlugins = !!process.env.IH_NEO_QUALIFY_NODE && (!requested || requested.includes('settings'))
if (testPlugins) {
  const root = path.join(project, 'tools/ledger')
  await fs.mkdir(path.join(root, '.claude-plugin'), { recursive: true })
  await fs.mkdir(path.join(root, 'skills/audit/scripts'), { recursive: true })
  await fs.writeFile(
    path.join(root, '.claude-plugin/plugin.json'),
    JSON.stringify({ name: 'ledger-check', version: '1.4.0', skills: './skills' }),
  )
  await fs.writeFile(
    path.join(root, 'skills/audit/SKILL.md'),
    '---\nname: audit\ndescription: Check dates\n---\nVerify dates.',
  )
  await fs.writeFile(path.join(root, 'skills/audit/scripts/check.mjs'), 'console.log("Report complete.")\n')
}
await commitBooks(project)
const available = [
    ...(process.platform === 'win32' ? ['background-native.cjs'] : []),
    'interaction-native.cjs',
    'ux-queue-native.cjs',
    'ux-navigation-native.cjs',
    'ux-history-native.cjs',
    'ux-browser-native.cjs',
    'ux-menus-native.cjs',
    'ux-documents-native.cjs',
    'ux-reading-native.cjs',
    'ux-review-native.cjs',
    'ux-terminal-native.cjs',
    'ux-visit-native.cjs',
    'access-native.cjs',
    'sources-native.cjs',
    'delivery-native.cjs',
    'side-native.cjs',
    'agents-native.cjs',
    'video-native.cjs',
    'images-native.cjs',
    'team-native.cjs',
    'proposal-team-native.cjs',
    'role-native.cjs',
    'delegate-native.cjs',
    'locale-native.cjs',
    'settings-native.cjs',
    'goal-native.cjs',
    'goal-strip-native.cjs',
    'ptc-native.cjs',
    'ux-program-native.cjs',
    'usage-native.cjs',
    'usage-profiles-native.cjs',
    'retry-usage-native.cjs',
    'recovery-native.cjs',
    'request-prices-native.cjs',
    'cache-continuity-native.cjs',
    'repeat-native.cjs',
  ],
  scripts = path.join(repo, 'audit/workbench-ui')
const names = requested === undefined ? available : [...new Set(requested.flatMap(name => {
  if (name === 'ux') return available.filter(file => file.startsWith('ux-'))
  if (!available.includes(name + '-native.cjs')) throw Error('Unknown workbench test ' + name)
  return [name + '-native.cjs']
}))]
// The acceptance harness drives the renderer, never the user's keyboard.
// Keep the same window behaviour for the development and packaged fixtures.
const quietWindows = `
require('electron').app.on('browser-window-created', (_, win) => {
  win.setSkipTaskbar(true)
  const reading = process.env.IH_NEO_UI_PROBE === 'ux-reading-native.cjs'
  if (!reading || !['cover', 'restore'].includes(process.env.IH_NEO_QA_READING_WINDOW))
    win.webContents.setBackgroundThrottling(false)
  win.show = () => win.showInactive()
  if (process.env.IH_NEO_UI_PROBE === 'background-native.cjs') win.setFocusable(false)
})
`
let clone
if (portable) {
  const probe = await preparePortableProbe(portable, stage, 'neo-ui-probe.cjs')
  clone = probe.root
  const { app } = probe
  console.error('Portable test payloads: ' + probe.linked + ' linked, ' + probe.copied + ' copied')
  await fs.writeFile(
    path.join(app, 'neo-ui-probe.cjs'),
    quietWindows + 'const kind=process.env.IH_NEO_UI_PROBE; if(!' +
      JSON.stringify(names) +
      ".includes(kind))throw Error('Unknown probe');require('./'+kind)",
    { flag: 'wx' },
  )
  for (const f of names)
    await fs.copyFile(path.join(scripts, f), path.join(app, f), fs.constants.COPYFILE_EXCL)
}
await buildDesktop()
const electron = createRequire(path.join(repo, 'apps/desktop/package.json'))('electron'),
  report = []
for (const mode of portable ? ['dev', 'portable'] : ['dev'])
  for (const file of names) {
    const folder = await fs.mkdtemp(path.join(stage, mode + '-' +
      (file.startsWith('ux-') ? file.slice(0, -'-native.cjs'.length) : file.split('-')[0]) + '-')),
      cfg = path.join(folder, 'settings'),
      mixed = file === 'usage-profiles-native.cjs',
      pricing = file === 'request-prices-native.cjs',
      continuity = file === 'cache-continuity-native.cjs',
      delivery = file === 'delivery-native.cjs',
      conversation = file === 'interaction-native.cjs',
      sid = {
        'ux-queue-native.cjs': 'ux-queue',
        'ux-navigation-native.cjs': 'navigation',
        'ux-history-native.cjs': 'ux-long',
        'ux-browser-native.cjs': 'ux-browser',
        'ux-menus-native.cjs': 'ux-menus',
        'ux-documents-native.cjs': 'ux-documents',
        'ux-reading-native.cjs': 'ux-reading',
        'ux-review-native.cjs': 'ux-review',
        'ux-terminal-native.cjs': 'ux-terminal',
        'ux-visit-native.cjs': 'ux-visit',
        'background-native.cjs': 'tray-work',
        'request-prices-native.cjs': 'price-book',
        'cache-continuity-native.cjs': 'cache-book',
        'settings-native.cjs': 'settings-ui',
        'goal-native.cjs': 'goal-ui',
        'goal-strip-native.cjs': 'strip-ui',
        'ptc-native.cjs': 'ptc-ui',
        'ux-program-native.cjs': 'program-activity',
        'usage-native.cjs': 'usage-ui',
        'usage-profiles-native.cjs': 'routes-ui',
        'retry-usage-native.cjs': 'retry-ui',
      'recovery-native.cjs': 'recover-ui',
        'repeat-native.cjs': 'repeat-ui',
        'delivery-native.cjs': 'delivery',
        'side-native.cjs': 'main-chat',
        'agents-native.cjs': 'agents',
        'video-native.cjs': 'movie-ui',
        'images-native.cjs': 'images-ui',
        'team-native.cjs': 'team-ui',
        'proposal-team-native.cjs': 'proposal-team-ui',
        'role-native.cjs': 'role-ui',
        'delegate-native.cjs': 'delegate-ui',
        'locale-native.cjs': 'locale-ui',
        'interaction-native.cjs': 'cards',
        'access-native.cjs': 'access-ui',
        'sources-native.cjs': 'sources-ui',
      }[file]
    const env = {
      ...process.env,
      IH_NEO_QA_MODE: mode,
      IH_NEO_UI_PROBE: file,
      IH_NEO_QA_FOLDER: folder,
      IH_NEO_QA_SOURCE: repo,
      IH_NEO_HOME: path.join(folder, 'state'),
      IH_NEO_DESKTOP_HOME: path.join(folder, 'profile'),
      IH_CONFIG_DIR: cfg,
      IH_NEO_RUNTIME: mode === 'dev' ? runtime : path.join(folder, 'no-external-runtime'),
      IH_NEO_NODE: mode === 'dev' ? process.execPath : path.join(folder, 'no-external-node.exe'),
      IH_NEO_MODEL: '',
      IH_NEO_PROTOCOL: '',
      IH_NEO_BASE_URL: '',
    }
    delete env.ELECTRON_RUN_AS_NODE
    if (file === 'ptc-native.cjs' || file === 'ux-program-native.cjs')
      delete env.IH_NEO_DESKTOP_PTC_WRITE_TOOLS
    // Keep synthetic edits, the manual PTY and the workspace picker in
    // their own tiny fixture directories in both modes.
    const review = file === 'ux-review-native.cjs'
    const history = file === 'ux-history-native.cjs'
      ? (await import('./workbench-ui/ux-history-fixture.mjs')).longHistory : null
    const ownBooks = review || history || ['ux-terminal-native.cjs', 'ux-visit-native.cjs',
      'ux-menus-native.cjs', 'ux-documents-native.cjs', 'ux-program-native.cjs'].includes(file)
    const workspace = ownBooks ? path.join(folder, 'books') : project
    if (ownBooks) {
      await initializeBooks(workspace)
      await commitBooks(workspace)
    }
    const before = history && await history(workspace, env.IH_NEO_HOME, sid)
    const args = [
      '--workspace',
      workspace,
      '--session',
      sid,
      '--ih-profile',
      mixed ? 'local-a' : delivery ? 'main' : conversation ? 'ledger' : 'control',
      '--model',
      file === 'video-native.cjs' ? 'gpt-6.3-astra' : mixed ? 'cedar' : pricing ? 'deepseek-flash' : delivery ? 'qa' : conversation ? 'fixture' : 'book',
      // The completed legacy Goal belongs to the proposal UI. Ordinary
      // workspace goals are covered by goal-strip-native.cjs.
      ...(review || conversation || delivery || file === 'settings-native.cjs' ||
        file === 'proposal-team-native.cjs' || file === 'goal-native.cjs' ? ['--propose'] : []),
      ...(file === 'settings-native.cjs' && testPlugins
        ? ['--verify-node', process.env.IH_NEO_QUALIFY_NODE]
        : []),
    ]
    const access = file === 'access-native.cjs'
    const side = file === 'side-native.cjs'
    const phases = continuity ? ['seed', 'restore', 'inspect'] :
      access ? ['verified', 'reopened', 'revoked'] :
      (side || file === 'ux-navigation-native.cjs' || file === 'ux-documents-native.cjs') ? ['verified', 'reopened'] : ['verified']
    const devEntry = path.join(folder, 'dev-probe.cjs')
    if (mode === 'dev')
      await fs.writeFile(devEntry, quietWindows + 'require(' + JSON.stringify(path.join(scripts, file)) + ')\n', { flag: 'wx' })
    for (const phase of phases) {
      if (phases.length > 1) env.IH_NEO_QA_PHASE = phase
      await exec(
        mode === 'dev' ? electron : path.join(clone, 'I-Harness.exe'),
        mode === 'dev' ? [devEntry, ...args] : args,
        { env, cwd: folder, windowsHide: true, timeout: 150000, maxBuffer: 8000000 },
      )
      const errorFile = path.join(folder, continuity ? phase + '-error.txt' : 'error.txt')
      const error = await fs.readFile(errorFile, 'utf8').catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      assert(!error, errorFile + '\n' + error)
      const proof = JSON.parse(await fs.readFile(path.join(folder, phase + '.json'), 'utf8'))
      if (file === 'background-native.cjs') {
        const exited = JSON.parse(await fs.readFile(path.join(folder, 'exited.json'), 'utf8'))
        assert.deepEqual(exited, { trayDisposed: true, windowClosed: true })
        Object.assign(proof, exited)
      }
      if (history) {
        const after = await history(workspace, env.IH_NEO_HOME, sid, true)
        assert.deepEqual(after, before, 'Opening and reading the long conversation changed its history')
        assert.equal(proof.ok, true, proof.error)
        Object.assign(proof, { before, after })
      }
      report.push({ mode, file, folder, phase, proof })
    }
  }
await fs.writeFile(path.join(stage, 'report.json'), JSON.stringify(report, null, 2) + '\n')
if (portable) {
  for (const file of names) {
    const rows = (mode) => report.filter((entry) => entry.mode === mode && entry.file === file)
    const dev = rows('dev')
    const packaged = rows('portable')
    assert(dev.length > 0)
    assert.deepEqual(dev.map((x) => x.phase), packaged.map((x) => x.phase))
    if (file === 'ptc-native.cjs' || file === 'ux-program-native.cjs' || file === 'images-native.cjs')
      assert.deepEqual(dev[0].proof, packaged[0].proof)
    if (file === 'ux-history-native.cjs') {
      for (const key of ['pages', 'steps', 'receipts', 'requests', 'changes', 'titles'])
        assert.deepEqual(dev[0].proof[key], packaged[0].proof[key])
    }
    if (file === 'goal-strip-native.cjs') {
      const { mode: a, ...before } = dev[0].proof
      const { mode: b, ...after } = packaged[0].proof
      assert.deepEqual([a, b], ['dev', 'portable'])
      assert.deepEqual(before, after)
    }
    if (file === 'delegate-native.cjs') {
      const { mode: a, packaged: b, ...before } = dev[0].proof.build
      const { mode: c, packaged: d, ...after } = packaged[0].proof.build
      assert.deepEqual([a, b, c, d], ['dev', false, 'portable', true])
      assert(before.source?.commit && before.source.dirty === false)
      assert.deepEqual(before, after)
    }
    if (file === 'settings-native.cjs' && testPlugins) {
      for (const { proof } of [...dev, ...packaged]) assert(proof.plugin?.removed)
    }
    if (['team-native.cjs', 'proposal-team-native.cjs', 'role-native.cjs', 'delegate-native.cjs'].includes(file)) {
      // The individual probes check the dependency order. Two independent
      // readers and the parent acknowledgement can race in either build.
      assert.deepEqual(dev[0].proof.order.toSorted(), packaged[0].proof.order.toSorted(), file + ' operations')
      for (const field of ['requests', 'sameOriginalJobs', 'revoked', 'integrations', 'preferences']) {
        if (field in dev[0].proof) assert.deepEqual(dev[0].proof[field], packaged[0].proof[field], file + ' ' + field)
      }
    }
  }
}
console.log(stage)

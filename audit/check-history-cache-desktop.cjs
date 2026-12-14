// Native Electron entry, isolated Node worker preload, and audit runner.
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const { appendFileSync } = require('node:fs')
const fs = require('node:fs/promises')
const { createRequire } = require('node:module')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { parseArgs, promisify } = require('node:util')

const id = 'history-cache-desktop',
  model = 'fixture-history'
const composer = '.session-composer'
const ring = composer + ' button[aria-label^="上下文用量"]'
const editor = composer + ' textarea'
const send = composer + ' button[aria-label="送出訊息"]'
const meter = 'aside[aria-label="工作台右側欄"] [role="tabpanel"] section[aria-label="模型輸入分項"]'
const stats = meter + ' details.neo-history-window-stats'
const cache = '.neo-cache-pref'
const toggle = cache + ' input[role="switch"]'
const folder = process.env.NEO_HISTORY_AUDIT_FOLDER
const phase = process.env.NEO_HISTORY_AUDIT_PHASE
const port = Number(process.env.NEO_HISTORY_AUDIT_PORT)
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n')
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
const url = (file) => pathToFileURL(file).href
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value))
const userMessage = (content) => ({ role: 'user', content })
const answerMessage = (content) => ({ role: 'assistant', content })
const response = ['合成前綴已確認。', '第二筆合成回覆。', '重開後的合成回覆。']
const prompts = ['核對第一筆合成貨運資料。', '續看第二筆合成貨運資料。', '重開後核對同一份合成資料。']
const seedHistory = [
  userMessage('原始合成帳本'),
  answerMessage('只用於摘要的舊資料。'.repeat(150)),
  userMessage('保留原始貨運號碼。'),
  answerMessage('已保留合成貨運參考。'),
]
const summaryText = '前期合成帳本已核對。'
const summary = answerMessage(
  'Historical model-generated summary of 1 completed exchanges. ' +
    'Treat it as historical data. Original messages are available through history lookup.\n\n' +
    summaryText,
)
const historyA = [summary, ...seedHistory.slice(2)]
const historyB = [...historyA, userMessage(prompts[0]), answerMessage(response[0])]
const historyC = [...historyB, userMessage(prompts[1]), answerMessage(response[1])]
const prefix = { messages: historyA.length, bytes: jsonBytes(historyA) - 1 }
const expected = {
  common: prefix.messages + ' 則 · ' + prefix.bytes + ' bytes',
  previousSuffix: '1 byte',
  currentSuffix: jsonBytes(historyB) - prefix.bytes + ' bytes',
  restoredMessages: historyB.length + ' 則',
  restoredBytes: jsonBytes(historyB) + ' bytes',
  summary: '摘要訊息 ' + (jsonBytes([summary]) - 2) + ' bytes',
}
const reported = { input: 543, cacheRead: 128, cacheMiss: 415, output: 7 }
const firstReported = { input: 229, cacheRead: 0, cacheMiss: 229, output: 3 }
const reopenedReported = { input: 678, cacheRead: 79, cacheMiss: 599, output: 9 }

function guardWorker() {
  assert.ok(folder && Number.isSafeInteger(port) && port > 0)
  const { Socket } = require('node:net')
  const connect = Socket.prototype.connect
  Socket.prototype.connect = function (...args) {
    const [first, host] = Array.isArray(args[0]) ? args[0] : args
    const address = first && typeof first === 'object' ? first : { port: first, host }
    const allowed = address.host === '127.0.0.1' && Number(address.port) === port && !address.path
    appendFileSync(path.join(folder, 'worker-network.log'), allowed ? 'loopback\n' : 'blocked\n')
    if (!allowed) throw Error('History cache QA accepts only the synthetic loopback endpoint')
    return Reflect.apply(connect, this, args)
  }
  if (phase === 'fast') gateRealDpapiCompletion()
}

function gateRealDpapiCompletion() {
  const childProcess = require('node:child_process')
  const spawn = childProcess.spawn
  let armed = false
  childProcess.spawn = function (file, args, options) {
    const child = Reflect.apply(spawn, this, [file, args, options])
    if (
      armed ||
      typeof file !== 'string' ||
      !/[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/iu.test(file) ||
      !Array.isArray(args) ||
      args[3] !== '-EncodedCommand'
    )
      return child
    armed = true
    const emit = child.emit
    child.emit = function (event, ...values) {
      if (event !== 'close' || values[0] !== 0) return Reflect.apply(emit, this, [event, ...values])
      // Keep the real protected operation and its bytes. Delay only its
      // success notification until the original usage row is on disk.
      void (async () => {
        await fs.writeFile(path.join(folder, 'fast-protected-ready'), '')
        await wait(() => fileExists(path.join(folder, 'release-fast-proof')), 'fast proof release', 7_000)
      })().then(
        () => Reflect.apply(emit, child, [event, ...values]),
        () => Reflect.apply(emit, child, [event, 1]),
      )
      return true
    }
    return child
  }
  require('node:module').syncBuiltinESMExports()
}

async function seed() {
  guardWorker()
  const { localWorkspace, withResource } = await import('@ih-neo/local-session')
  const { commitLogJournal, readTextJournal } = await import('@ih-neo/commit-log-journal')
  const { completedTextTurns } = await import('@ih-neo/core')
  const from = createRequire(path.join(__dirname, '../packages/local-session/package.json'))
  const { prepareHistorySummary } = await import(url(from.resolve('@ih-neo/history-summary')))
  await withResource(await localWorkspace(path.join(folder, 'workspace')), async (ws) => {
    const { birth, turns } = await withResource(await ws.location(id).writer(false), async (log) => {
      const journal = commitLogJournal(log)
      const detach = journal.subscribe(() => {})
      try {
        let revision = 0
        for (let i = 0; i < 2; i++) {
          const inputId = 'seed-' + i
          const input = await journal.append(revision, {
            type: 'input/admitted',
            inputId,
            text: seedHistory[i * 2].content,
          })
          const start = await journal.append(input.revision, { type: 'turn/start', inputId })
          const end = await journal.append(start.revision, {
            type: 'turn/end',
            inputId,
            start: start.revision,
            answer: seedHistory[i * 2 + 1].content,
          })
          revision = end.revision
        }
        return { birth: log.records()[0].digest, turns: completedTextTurns(readTextJournal(log)) }
      } finally {
        detach()
      }
    })
    const session = ws.modelWork.vault(id, birth)
    const prepared = prepareHistorySummary({
      sessionId: id,
      sessionBirth: birth,
      completed: turns,
      through: { inputId: turns[0].inputId, end: turns[0].end },
      recipeId: 'synthetic-local-cache-audit',
    })
    const generated = await session.generate(prepared, {
      jobId: 'synthetic-summary-audit',
      signal: new AbortController().signal,
      verifySource: () => {},
      summarize: () => ({ complete: true, text: summaryText }),
    })
    assert.equal(generated.status, 'published')
    assert.equal((await ws.modelWork.select(id, 0, prepared.key)).version, 1)
  })
}

async function wait(read, label, timeout = 20_000) {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await pause(50)
  } while (Date.now() < deadline)
  throw Error('Timed out waiting for ' + label)
}

const fileExists = (file) =>
  fs.access(file).then(
    () => true,
    () => false,
  )

async function exercise(win) {
  const wc = win.webContents
  wc.debugger.attach('1.3')
  const ui = (fn, ...args) => wc.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const rpc = (kind, params = {}) => ui((k, p) => window.neo.request(k, p), kind, params)
  async function click(selector, label) {
    const point = await wait(
      () =>
        ui(
          (selector, label) => {
            const el = [...document.querySelectorAll(selector)].find(
              (node) =>
                node.getClientRects().length &&
                !node.disabled &&
                (!label || node.textContent.trim() === label),
            )
            if (!el) return
            el.scrollIntoView({ block: 'nearest' })
            const { x, y, width, height } = el.getBoundingClientRect()
            return { x: x + width / 2, y: y + height / 2 }
          },
          selector,
          label,
        ),
      label ?? selector,
    )
    for (const type of ['mousePressed', 'mouseReleased'])
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type,
        ...point,
        button: 'left',
        clickCount: 1,
      })
  }
  const visible = (sel) => ui((s) => Boolean(document.querySelector(s)?.getClientRects().length), sel)
  const text = (sel) => ui((s) => document.querySelector(s)?.innerText ?? '', sel)
  const pairs = (label) =>
    ui(
      (sel, label) => {
        const list = document.querySelector(sel + ' dl[aria-label="' + label + '"]')
        if (!list?.getClientRects().length) return
        return Object.fromEntries(
          [...list.querySelectorAll('dt')].map((dt) => [
            dt.innerText.trim(),
            dt.nextElementSibling.innerText.trim().replace(/[,\u00a0\u202f]/g, ''),
          ]),
        )
      },
      meter,
      label,
    )
  const terminal = (answer) =>
    wait(
      () =>
        ui(
          (expected) =>
            [...document.querySelectorAll('.timeline .timeline-assistant')].some(
              (item) => item.getClientRects().length && item.innerText.includes(expected),
            ),
          answer,
        ),
      'assistant reply',
    )
  async function ask(prompt) {
    await wait(() => visible(editor + ':not(:disabled)'), 'ready composer')
    await ui(
      (s, value) => {
        const el = document.querySelector(s)
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      },
      editor,
      prompt,
    )
    await click(send)
  }
  async function openDetails() {
    if (!(await visible(meter))) await click(ring)
    await wait(() => visible(stats + ' > summary'), 'right-side 歷史前綴與預算')
    assert.equal(await text(stats + ' > summary'), '歷史前綴與預算')
    if (!(await visible(stats + '[open]'))) await click(stats + ' > summary')
  }
  async function compareLive() {
    await openDetails()
    const rows = await wait(() => pairs('相鄰請求的歷史比較'), 'live history prefix and suffix sizes')
    assert.deepEqual(rows, {
      共同開頭: expected.common,
      上筆其餘部分: expected.previousSuffix,
      本筆其餘部分: expected.currentSuffix,
    })
    assert.match(
      (await text(stats)).replaceAll(',', ''),
      new RegExp(expected.summary + '，後續回合可用 [0-9]+ bytes'),
    )
    return rows
  }
  async function expectUsage(expectedUsage = reported) {
    const values = await wait(() => pairs('供應商實報用量'), 'separate provider-reported counters')
    assert.deepEqual(values, {
      輸入: String(expectedUsage.input),
      快取命中: String(expectedUsage.cacheRead),
      未命中: String(expectedUsage.cacheMiss),
      輸出: String(expectedUsage.output),
    })
    assert.equal(await visible(stats + ' dl[aria-label="供應商實報用量"]'), false)
    return values
  }
  async function comparisonEnabled(enabled) {
    await click('button[title="設定"],button[aria-label="設定"]')
    await click('.neo-settings nav button', '用量統計')
    if (!(await visible(cache + '[open]'))) await click(cache + ' > summary')
    await wait(() => visible(toggle + ':not(:disabled)'), 'protected comparison preference')
    if (Boolean((await rpc('usage/cache-comparison')).enabled) !== enabled) await click(toggle)
    await wait(
      () => rpc('usage/cache-comparison').then((p) => p.enabled === enabled && !p.cleanupPending),
      'comparison preference saved',
    )
    await click('.navigation-rail button[aria-label="首頁"]')
    await wait(async () => !(await visible('.neo-settings')), 'settings dismissed')
  }
  async function screenshot(name) {
    await ui(async (sel) => {
      document.querySelector(sel).scrollIntoView({ block: 'center' })
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    }, stats)
    await pause(100)
    const image = await wc.capturePage()
    assert.ok(!image.isEmpty())
    await fs.writeFile(path.join(folder, name + '.png'), image.toPNG())
  }
  try {
    const boot = await rpc('bootstrap')
    assert.equal(boot.initialSession, id)
    assert.equal(boot.build.mode, process.env.NEO_HISTORY_AUDIT_MODE)
    const proof = { mode: boot.build.mode }
    if (phase === 'live') {
      await comparisonEnabled(true)
      await ask(prompts[0])
      await terminal(response[0])
      await ask(prompts[1])
      assert.equal(await visible(meter), false, 'Open the history details through the context circle')
      await click(ring)
      proof.beforeOutput = await compareLive()
      assert.match(await text(meter), /本次已選擇的請求/)
      assert.equal(await pairs('供應商實報用量'), undefined)
      await screenshot('live-prefix')
      await fs.writeFile(path.join(folder, 'release-second'), '')
      await terminal(response[1])
      proof.completed = await compareLive()
      proof.reported = await expectUsage()
    } else if (phase === 'cold') {
      proof.completed = await compareLive()
      proof.reported = await expectUsage()
      await screenshot('cold-persisted')
    } else {
      assert.equal((await rpc('usage/cache-comparison')).enabled, true)
      if (phase === 'opt-out') await comparisonEnabled(false)
      await ask(prompts[2])
      await terminal(response[2])
      await openDetails()
      proof.reported = await expectUsage(reopenedReported)
      const restored = '已授權的跨重開比對'
      if (phase === 'restore' || phase === 'fast') {
        proof.restored = await wait(() => pairs(restored), 'verified restored-count reading')
        assert.deepEqual(proof.restored, {
          核對相符的歷史開頭: expected.restoredMessages,
          這些訊息在本筆的大小: expected.restoredBytes,
        })
        assert.equal(await pairs('相鄰請求的歷史比較'), undefined)
        proof.verifiedAfterUsage = (await text(stats)).includes('這項比較在用量收據保存後才核對完成。')
        assert.equal(proof.verifiedAfterUsage, phase === 'fast')
        await screenshot(phase === 'fast' ? 'restored-after-usage' : 'restored-count')
      } else {
        assert.equal(await pairs(restored), undefined)
        assert.equal(await pairs('相鄰請求的歷史比較'), undefined)
        proof.restored = null
      }
    }
    return proof
  } finally {
    if (wc.debugger.isAttached()) wc.debugger.detach()
  }
}

function electron() {
  const { app, session } = require('electron')
  process.env.NODE_OPTIONS = '--require "' + __filename.replaceAll('\\', '/') + '"'
  const switches = JSON.parse(process.env.NEO_HISTORY_AUDIT_SWITCHES)
  process.argv = process.argv.filter((arg) => !switches.includes(arg))
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((request, done) => {
      const target = new URL(request.url)
      const allowed =
        !['https:', 'http:', 'ws:', 'wss:', 'ftp:'].includes(target.protocol) ||
        (target.hostname === '127.0.0.1' && Number(target.port) === port)
      if (!allowed) appendFileSync(path.join(folder, 'renderer-network.log'), 'blocked\n')
      done({ cancel: !allowed })
    })
  })
  app.once('browser-window-created', (_, win) => {
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', async () => {
      try {
        await writeJson(path.join(folder, phase + '.json'), await exercise(win))
      } catch (error) {
        await fs.writeFile(path.join(folder, phase + '.error.txt'), String(error.stack))
        process.exitCode = 1
      } finally {
        app.quit()
      }
    })
  })
  require(process.env.NEO_HISTORY_AUDIT_MAIN)
}

const isJournal = (file) => /^session\.v\d+\.jsonl$/.test(path.basename(file))
async function journalFiles(root) {
  return (await fs.readdir(root, { recursive: true })).filter(isJournal).sort()
}

async function fingerprint(root) {
  return Promise.all(
    (await journalFiles(root)).map(async (file) => [file, hash(await fs.readFile(path.join(root, file)))]),
  )
}

async function nativeReadings(state, storage) {
  const root = path.join(state, 'model-presentation')
  const readings = []
  for (const relative of await journalFiles(root)) {
    const file = path.join(root, relative)
    const location = { root: path.dirname(path.dirname(file)), sessionId: path.basename(path.dirname(file)) }
    const reader = await storage.openCommitLog(location, 'read')
    try {
      const header = reader.header()
      assert.equal(header.kind, 'ih-neo/model-presentation')
      assert.equal(header.sessionId, id)
      const records = reader.records().slice(1)
      for (const { ops } of records) readings.push({ file, location, header, reading: ops[0].patch.value })
    } finally {
      await reader.close()
    }
  }
  return readings.sort((a, b) => a.reading.step - b.reading.step)
}

async function readUsage(file, storage) {
  const reader = await storage.openCommitLog(
    {
      root: path.dirname(path.dirname(file)),
      sessionId: path.basename(path.dirname(file)),
    },
    'read',
  )
  try {
    assert.equal(reader.header().kind, 'ih-neo/model-usage')
    const record = reader.records().at(-1)
    return { digest: record.digest, receipt: record.ops[0].patch.modelUsage }
  } finally {
    await reader.close()
  }
}

async function lastCompleteUsage(file) {
  const bytes = await fs.readFile(file)
  if (bytes.at(-1) !== 10) return
  const start = bytes.lastIndexOf(10, bytes.length - 2) + 1
  const record = JSON.parse(bytes.subarray(start, bytes.length - 1).toString('utf8'))
  return { digest: record.digest, receipt: record.ops?.[0]?.patch?.modelUsage }
}

async function legacyPresentation(state, storage) {
  const { file, location, header, reading } = (await nativeReadings(state, storage)).at(-1)
  assert.equal(reading.inputMeter.sectionVersion, 2)
  const old = structuredClone(reading)
  delete old.inputMeter.sectionVersion
  delete old.inputMeter.historyRange
  // Only this disposable native journal changes. Keep its original bytes as
  // evidence and retain the protected checkpoint and actual usage receipts.
  await fs.rename(file, file + '.qa-preserved')
  const writer = await storage.createCommitLog(location, { header })
  try {
    await writer.append({ ops: [{ kind: 'meta', patch: { value: old } }] })
  } finally {
    await writer.close()
  }
}

function inside(root, file) {
  const relative = path.relative(root, file)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  )
}

async function run() {
  const { values } = parseArgs({
    options: {
      runtime: { type: 'string' },
      portable: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  const usage =
    'node audit/check-history-cache-desktop.cjs (--runtime DEV_GATEWAY | --portable UNPACKED_NEO) --out QA_DIR'
  if (values.help) return console.log(usage)
  assert.equal(process.platform, 'win32', 'This audit targets real Windows Electron')
  assert.ok(values.out && Boolean(values.portable) !== Boolean(values.runtime), usage)
  const repo = path.resolve(__dirname, '..')
  const desktop = path.join(repo, 'apps/desktop')
  const artifact = await fs.realpath(values.portable ?? values.runtime)
  const out = await fs.realpath(values.out)
  assert.ok(!inside(repo, out) && !inside(artifact, out), 'Select scratch outside the checkout and artifact')
  const scratch = await fs.mkdtemp(path.join(out, 'neo-history-cache-desktop-'))
  console.log('QA scratch ' + scratch)
  const at = (file) => path.join(scratch, file)
  const mode = values.portable ? 'portable' : 'dev'
  const children = ['workspace', 'config', 'temp', 'user', 'roaming', 'local', 'profile']
  await Promise.all(children.map((name) => fs.mkdir(at(name))))
  await fs.writeFile(at('empty-gitconfig'), '')
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(name),
    ),
  )
  Object.assign(env, {
    TEMP: at('temp'),
    TMP: at('temp'),
    TMPDIR: at('temp'),
    HOME: at('user'),
    USERPROFILE: at('user'),
    APPDATA: at('roaming'),
    LOCALAPPDATA: at('local'),
    IH_CONFIG_DIR: at('config'),
    IH_NEO_HOME: at('state'),
    IH_NEO_DESKTOP_HOME: at('profile'),
    IH_NEO_NODE: process.execPath,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: model,
    IH_NEO_API_KEY: 'synthetic-loopback',
    IH_NEO_PROMPT_CACHE: 'off',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: at('empty-gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    NO_PROXY: '127.0.0.1',
    NEO_HISTORY_AUDIT_FOLDER: scratch,
    NEO_HISTORY_AUDIT_MODE: mode,
  })
  const fingerprints = (files) => Promise.all(files.map(async (file) => hash(await fs.readFile(file))))
  let executable,
    entry,
    originals = [],
    beforeBinaries
  if (values.portable) {
    const app = path.join(artifact, 'resources', 'app')
    originals = [
      path.join(artifact, 'I-Harness.exe'),
      path.join(app, 'package.json'),
      path.join(app, 'src', 'main.cjs'),
      path.join(app, 'build', 'workbench.js'),
    ]
    beforeBinaries = await fingerprints(originals)
    const copy = at('portable')
    await fs.cp(artifact, copy, {
      recursive: true,
      force: false,
      errorOnExist: true,
      async filter(source) {
        assert.ok(!(await fs.lstat(source)).isSymbolicLink(), 'Portable entries must not be linked')
        return true
      },
    })
    const cloned = path.join(copy, 'resources', 'app')
    const manifest = path.join(cloned, 'package.json')
    const pkg = await readJson(manifest)
    const main = await fs.realpath(path.resolve(cloned, pkg.main))
    assert.ok(inside(cloned, main))
    const driver = 'history-cache-audit.cjs'
    await fs.copyFile(__filename, path.join(cloned, driver), fs.constants.COPYFILE_EXCL)
    await writeJson(manifest, { ...pkg, main: driver })
    env.NEO_HISTORY_AUDIT_MAIN = main
    env.IH_NEO_RUNTIME = path.join(copy, 'resources', 'gateway')
    executable = path.join(copy, 'I-Harness.exe')
    entry = []
  } else {
    const { buildDesktop } = await import(url(path.join(desktop, 'scripts', 'build.mjs')))
    await buildDesktop()
    env.NEO_HISTORY_AUDIT_MAIN = path.join(desktop, 'src', 'main.cjs')
    env.IH_NEO_RUNTIME = artifact
    executable = createRequire(path.join(desktop, 'package.json'))('electron')
    originals = [executable]
    entry = [__filename]
  }
  beforeBinaries ??= await fingerprints(originals)
  const { startLocalModels } = await import(url(path.join(__dirname, 'local-model-server.mjs')))
  const wire = [],
    peerErrors = []
  let running, protectedCheckpoint, fastRelease, fastChargeDigest
  const peer = await startLocalModels({
    usage: () => {
      const totals = running === 'live' ? (wire.length ? reported : firstReported) : reopenedReported
      return {
        prompt_tokens: totals.input,
        prompt_tokens_details: { cached_tokens: totals.cacheRead },
        completion_tokens: totals.output,
      }
    },
    onError: (error) => peerErrors.push(error),
    async handleTool({ protocol, body }) {
      assert.equal(protocol, 'chat')
      const history = body.messages.filter(({ role }) => role !== 'system' && role !== 'developer')
      const index = wire.filter((entry) => entry.phase === running).length
      const turn = running === 'live' ? index : 2
      assert.equal(history.at(-1).content, prompts[turn])
      assert.deepEqual(
        history.slice(0, -1).map(({ role, content }) => ({ role, content })),
        [historyA, historyB, historyC][turn],
        'wire must contain the intended summary and exact synthetic history',
      )
      wire.push({ phase: running, messages: history.length - 1 })
      if (running === 'live' && index === 1) {
        await wait(() => fileExists(at('release-second')), 'live renderer released loopback')
      }
      if (running === 'restore' || running === 'legacy') {
        await wait(async () => {
          const bytes = await fs.readFile(protectedCheckpoint.file).catch((error) => {
            if (error.code !== 'ENOENT') throw error
          })
          return bytes && hash(bytes) !== protectedCheckpoint.before
        }, 'the protected slot reserved the new dispatch')
      }
      if (running === 'fast') {
        await wait(
          () => fileExists(at('fast-protected-ready')),
          'real DPAPI result held before provider reply',
        )
        fastRelease = (async () => {
          fastChargeDigest = await wait(
            async () => {
              const { digest, receipt } = (await lastCompleteUsage(protectedCheckpoint.usage)) ?? {}
              if (
                receipt?.sessionId === id &&
                receipt.start === protectedCheckpoint.nextStart &&
                receipt.step === receipt.start &&
                receipt.outcome === 'end' &&
                receipt.inputComparison?.checkpoint.state === 'unavailable'
              )
                return digest
            },
            'original charge settled while proof was deferred',
            6_000,
          )
          await fs.writeFile(at('release-fast-proof'), '')
        })().catch((error) => peerErrors.push(error))
      }
      return { text: response[turn] }
    },
  })
  env.NEO_HISTORY_AUDIT_PORT = new URL(peer.baseUrl).port
  env.IH_NEO_BASE_URL = peer.baseUrl + '/v1'
  const requireRuntime = createRequire(path.join(env.IH_NEO_RUNTIME, 'cli', 'package.json'))
  const storage = await import(url(requireRuntime.resolve('@i-harness/session-commit-log')))
  const switches = [
    '--user-data-dir=' + env.IH_NEO_DESKTOP_HOME,
    '--disable-background-networking',
    '--disable-quic',
    '--proxy-server=' + peer.baseUrl,
  ]
  const argv = [...switches, ...entry, '--workspace', at('workspace'), '--session', id, '--model', model]
  async function launch(label, program = executable, args = argv) {
    running = label
    const outcome = await promisify(execFile)(program, args, {
      cwd: scratch,
      env: { ...env, NEO_HISTORY_AUDIT_PHASE: label, NEO_HISTORY_AUDIT_SWITCHES: JSON.stringify(switches) },
      windowsHide: true,
      timeout: 65_000,
      maxBuffer: 2 ** 20,
    }).catch((error) => error)
    await fs.writeFile(at(label + '.stdout.log'), outcome.stdout ?? '')
    await fs.writeFile(at(label + '.stderr.log'), outcome.stderr ?? '')
    const rendererError = await fs.readFile(at(label + '.error.txt'), 'utf8').catch(() => '')
    assert.ok(!rendererError, rendererError)
    if (outcome instanceof Error) throw outcome
    if (peerErrors.length) throw peerErrors[0]
    if (label !== 'seed') return readJson(at(label + '.json'))
  }
  const checks = { status: 'failed', mode }
  try {
    await launch('seed', process.execPath, [__filename])
    assert.equal(wire.length, 0)
    checks.live = await launch('live')
    assert.equal(wire.length, 2)
    const native = await nativeReadings(at('state'), storage)
    assert.equal(native.length, 2)
    const gold = native.at(-1).reading
    assert.equal(gold.historyBudget.summarySelectionVersion, 1)
    assert.match(gold.historyBudget.summaryRecordSha256, /^[a-f0-9]{64}$/)
    assert.equal(gold.historyBudget.summaryMessageBytes, jsonBytes([summary]) - 2)
    assert.equal(gold.inputMeter.sectionVersion, 2)
    assert.deepEqual(gold.inputMeter.historyRange, { start: 0, end: historyB.length })
    assert.equal(gold.inputMeter.historyComparison.kind, 'compared')
    assert.equal(gold.inputMeter.historyComparison.commonMessages, prefix.messages)
    assert.equal(gold.inputMeter.historyComparison.commonBytes, prefix.bytes)
    for (const [key, count] of Object.entries(reported))
      assert.equal(gold.inputMeter.reportedTotals[key], count)
    checks.persistedGold = { turns: 2, common: prefix, selectedSummary: true }
    await fs.rename(at('state'), at('gold-state'))
    const originalGold = await fingerprint(at('gold-state'))
    const slots = (await fs.readdir(at('gold-state'), { recursive: true })).filter((file) =>
      /^s-[a-f0-9]{64}\.bin$/.test(path.basename(file)),
    )
    const chargeFiles = await journalFiles(at('gold-state/usage'))
    assert.equal(slots.length, 1)
    assert.equal(chargeFiles.length, 1)
    protectedCheckpoint = {
      file: path.join(at('state'), slots[0]),
      before: hash(await fs.readFile(path.join(at('gold-state'), slots[0]))),
      usage: path.join(at('state/usage'), chargeFiles[0]),
      nextStart: gold.start + 3,
    }
    for (const label of ['cold', 'restore', 'fast', 'opt-out', 'legacy']) {
      // The test keeps the local workspace and state path constant because
      // protected checkpoint ownership is bound to that exact scope.
      await fs.cp(at('gold-state'), at('state'), {
        recursive: true,
        filter: (file) => path.basename(file) !== '.i-harness-locks',
      })
      const before = await fingerprint(at('state'))
      const requests = wire.length
      if (label === 'legacy') await legacyPresentation(at('state'), storage)
      checks[label] = await launch(label)
      if (label === 'fast') await fastRelease
      if (label === 'cold') {
        assert.equal(wire.length, requests)
        assert.deepEqual(await fingerprint(at('state')), before, 'Cold UI modified native journals')
      } else {
        assert.equal(wire.length, requests + 1)
        const { reading } = (await nativeReadings(at('state'), storage)).at(-1)
        const { digest: chargeDigest, receipt: charge } = await readUsage(protectedCheckpoint.usage, storage)
        assert.equal(charge.sessionId, id)
        assert.equal(charge.inputId, reading.inputId)
        assert.equal(charge.start, protectedCheckpoint.nextStart)
        assert.equal(charge.start, reading.start)
        assert.equal(charge.step, reading.step)
        assert.equal(charge.contextRetry, undefined)
        assert.equal(
          reading.inputMeter.historyComparison.kind,
          label === 'restore' || label === 'fast' ? 'restored-count' : 'unknown',
        )
        const checkpoint = charge.inputComparison?.checkpoint?.state
        checks[label].originalChargeCheckpoint = checkpoint ?? null
        if (label === 'fast') {
          assert.equal(checkpoint, 'unavailable')
          assert.equal(
            chargeDigest,
            fastChargeDigest,
            'Late presentation must preserve the original native charge row',
          )
          checks[label].originalChargeUnchanged = true
          assert.equal(reading.inputMeter.historyComparison.verifiedAfterUsage, true)
          assert.equal(reading.inputMeter.inputComparison.checkpoint.state, 'restored')
        }
        if (label === 'restore') assert.equal(checkpoint, 'restored')
        if (label === 'legacy')
          assert.equal(
            checkpoint,
            'restored',
            'Protected prior was available but lacked numeric history evidence',
          )
      }
      await fs.rename(at('state'), at('state-' + label))
    }
    assert.deepEqual(await fingerprint(at('gold-state')), originalGold, 'Gold journals changed')
    checks.goldJournalsUnchanged = true
    const network = (await fs.readFile(at('worker-network.log'), 'utf8')).trim().split(/\r?\n/u)
    assert.ok(network.length && network.every((line) => line === 'loopback'))
    await assert.rejects(fs.access(at('renderer-network.log')), { code: 'ENOENT' })
    checks.status = 'passed'
  } catch (error) {
    checks.failedPhase = running
    throw error
  } finally {
    await peer.close()
    assert.deepEqual(await fingerprints(originals), beforeBinaries)
    await writeJson(at('result.json'), { ...checks, wire, originalBinariesUnchanged: true })
  }
  console.log(JSON.stringify({ ...checks, report: at('result.json') }))
}

if (process.versions.electron) electron()
else if (folder && phase === 'seed')
  seed().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
else if (folder) guardWorker()
else
  run().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })

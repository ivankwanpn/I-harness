// check-workbench-ui.mjs supplies a fresh profile, state, settings and synthetic workspace.
const { app } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { parseArgs } = require('node:util')
const {
  IH_NEO_QA_FOLDER: folder,
  IH_NEO_QA_SOURCE: root,
  IH_NEO_QA_MODE: mode,
  IH_CONFIG_DIR: cfg,
  IH_NEO_DESKTOP_HOME: profile,
  IH_NEO_HOME: home,
} = process.env

const sessionId = 'team-ui'
const brief = '唯讀核對 README 的月結規則與測試依據。'
const opening = { question: '月結前要先確認什麼？', answer: '請先確認結帳日期與記錄的來源。' }
const followup = { question: '等待分析時，我可以先整理什麼？', answer: '可以先整理本月的對帳清單。' }
const members = [
  {
    id: 'architect', label: '架構分析', profile: 'control', provider: '對帳組',
    model: 'book', protocol: 'openai-compatible', wire: 'chat',
    answer: '來源 A17：README 記錄四月於 30 日結帳。',
  },
  {
    id: 'test_engineer', label: '測試檢視', profile: 'checks', provider: '測試組',
    model: 'book', protocol: 'openai-responses', wire: 'responses',
    answer: '檢查 T29：以四月 30 日為預期值，排除 29 日。',
  },
  {
    id: 'reviewer', label: '獨立複核', profile: 'audit', provider: '複核組',
    model: 'judge', protocol: 'openai-responses', wire: 'responses',
  },
]
const readers = members.slice(0, 2)
const route = (member) => member.provider + ' · ' + member.model
const screenshots = ['team-plan.png', 'team-preview.png', 'team-result.png']
const peers = []
const holds = []

// Only fixed check labels may cross the fixture boundary, including on failure.
class CheckFailed extends Error {}
function check(ok, label) {
  if (!ok) throw new CheckFailed(label)
}
const safeError = (error) => error instanceof CheckFailed ? error.message : 'Unexpected fixture error'
const messageText = (content) =>
  typeof content === 'string' ? content : content.map((part) => part.text).join('')

function scenario(readme) {
  const calls = []
  const allowed = new Set()
  let fault, evidence, verdict
  function accept(kind) {
    check(allowed.delete(kind) && !calls.includes(kind), 'Premature or repeated model request')
    calls.push(kind)
  }
  function reply(member, { body, protocol, offered }) {
    check(protocol === member.wire && body.model === member.model, 'Wrong model or protocol')
    const messages = body.messages ?? body.input
    const text = messageText(messages.findLast((m) => m.role === 'user').content)
    if (member.profile === 'control' && (text === opening.question || text === followup.question)) {
      const first = text === opening.question
      accept(first ? 'opening' : 'followup')
      return { text: first ? opening.answer : followup.answer }
    }

    accept(member.id)
    const data = JSON.parse(text)
    const instructions = [
      body.instructions,
      ...messages.filter((m) => ['system', 'developer'].includes(m.role)).map((m) => messageText(m.content)),
    ].join('\n')
    const lines = instructions.split(/\r?\n/)
    check(members.every((m) => lines.includes(m.id) === (m === member)), 'Wrong role on selected profile')
    check(!offered.length && data.brief === brief && data.source === 'workspace', 'Read-only task scope')
    check(
      data.files.length === 1 && data.files[0].path === 'README.md' && data.files[0].content === readme,
      'Selected file did not reach the model intact',
    )
    const deps = data.handoff.dependencies
    check(Array.isArray(deps), 'Missing handoff')
    if (member.id !== 'reviewer') {
      check(deps.length === 0, 'Analyst received a prior result')
      return { text: member.answer }
    }

    check(deps.length === 2, 'Review needs both results')
    evidence = readers.map(({ id, answer }, i) => {
      const entry = deps[i]
      check(entry.id === id && entry.text === answer, 'Mismatched review dependency')
      check(typeof entry.evidence === 'string' && entry.evidence.trim(), 'Missing evidence ID')
      check(!instructions.includes(entry.evidence) && !instructions.includes(answer), 'Handoff in instructions')
      return entry.evidence
    })
    check(evidence[0] !== evidence[1], 'Duplicate evidence ID')
    verdict = JSON.stringify({
      verdict: 'approve',
      summary: '兩份結果均與 README 的四月結帳日相符。',
      evidence,
    })
    return { text: verdict }
  }
  return {
    calls,
    allow(...kinds) {
      for (const kind of kinds) allowed.add(kind)
    },
    respond(member, packet) {
      try {
        return reply(member, packet)
      } catch (error) {
        fault ??= new CheckFailed(safeError(error))
        throw fault
      }
    },
    healthy() {
      if (fault) throw fault
      check(!holds.some((h) => h.expired()), 'A held response timed out')
    },
    count(expected) {
      this.healthy()
      const total = peers.reduce((sum, p) => sum + p.calls.length, 0)
      check(total === expected && calls.length === expected && !allowed.size, 'Unexpected model request count')
      return total
    },
    get evidence() { return evidence },
    get verdict() { return verdict },
  }
}

async function configure(test) {
  const { startLocalModels } = await import(pathToFileURL(path.join(root, 'audit/local-model-server.mjs')))
  const providers = {}
  for (const member of members) {
    const peer = await startLocalModels({
      usage: (protocol) =>
        protocol === 'chat' ? { prompt_tokens: 31, completion_tokens: 8 } : { input_tokens: 42, output_tokens: 9 },
      handleTool: (packet) => test.respond(member, packet),
    })
    peers.push(peer)
    check(new URL(peer.baseUrl).hostname === '127.0.0.1', 'Loopback required')
    providers[member.profile] = {
      displayName: member.provider,
      protocol: member.wire === 'chat' ? 'openai-completions' : member.protocol,
      baseURL: peer.baseUrl,
      apiKeyEnv: 'QA_TEAM_FIXTURE',
      models: [{ id: member.model, name: member.model, contextWindow: 32768 }],
    }
  }
  await fs.mkdir(cfg, { recursive: true })
  const llm = { providers, defaultModel: { provider: 'control', model: 'book' } }
  await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { QA_TEAM_FIXTURE: 'synthetic-team-only' } }),
    { flag: 'wx' },
  )
}

function renderer(win, test) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  async function wait(read, label) {
    const end = Date.now() + 20000
    do {
      test.healthy()
      const value = await read()
      if (value) return value
      await pause(60)
    } while (Date.now() < end)
    throw new CheckFailed('Timed out waiting for ' + label)
  }
  const tap = (selector, label = null) =>
    wait(() => ui((selector, label) => {
      const button = [...document.querySelectorAll(selector)].find((el) =>
        !el.disabled && el.getClientRects().length &&
        (label === null || (el.querySelector('strong') ?? el).textContent.trim() === label),
      )
      if (!button) return false
      button.scrollIntoView({ block: 'nearest' })
      button.click()
      return true
    }, selector, label), label ?? selector)
  const fill = (selector, value) =>
    wait(() => ui((selector, value) => {
      const input = document.querySelector(selector)
      if (!input?.getClientRects().length || input.disabled) return false
      input.focus()
      const type = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
      Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }, selector, value), selector)
  async function capture(name, selector) {
    await ui(async (selector) => {
      document.querySelector(selector).scrollIntoView({ block: 'center' })
      await document.fonts.ready
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))
    }, selector)
    await pause(100)
    const image = await win.webContents.capturePage()
    check(!image.isEmpty(), 'Empty workbench screenshot')
    await fs.writeFile(path.join(folder, name), image.toPNG(), { flag: 'wx' })
  }
  const composer = '.session-composer .composer-input'
  const ready = () => wait(() => ui((selector) =>
    !!document.querySelector(selector + ':not(:disabled)'), composer), 'conversation composer')
  const answered = (turn) => wait(() => ui(({ question, answer }) => {
    const visible = (selector, text) => [...document.querySelectorAll('.timeline ' + selector)]
      .some((el) => el.getClientRects().length && el.textContent.includes(text))
    return visible('.timeline-user', question) && visible('.timeline-assistant', answer) &&
      document.querySelector('.session-composer .composer-input:not(:disabled)')?.value === '' &&
      !!document.querySelector('.session-composer [aria-label="送出訊息"]')
  }, turn), 'foreground conversation')
  async function send(turn, kind) {
    await fill(composer, turn.question)
    test.allow(kind)
    // Register before clicking. A partial stream followed by a failure must not count as a reply.
    const outcome = await wait(() => ui((sessionId) => {
      const send = document.querySelector('.session-composer button[aria-label="送出訊息"]:enabled')
      if (!send?.getClientRects().length) return false
      return new Promise((resolve) => {
        function finish(result) {
          clearTimeout(timer)
          off()
          resolve(result)
        }
        const timer = setTimeout(() => finish('timeout'), 20000)
        const off = window.neo.onEvent((event) => {
          if (event.type !== 'committed' || event.sessionId !== sessionId) return
          const type = event.record.fact.type
          if (['turn/end', 'turn/failed', 'turn/interrupted', 'turn/stopped'].includes(type)) finish(type)
        })
        send.click()
      })
    }, sessionId), 'foreground send button')
    test.healthy()
    check(outcome === 'turn/end', 'Unfinished foreground turn ' + kind)
    await answered(turn)
    return outcome
  }
  async function openTeam() {
    await tap('button[aria-label="工作台工具"]')
    await tap('.neo-tools-menu [role=menuitem]', '子會話與歷史摘要')
    await tap('.neo-model-work [aria-label="工作類型"] button', '團隊協作')
    await wait(() => ui(() => !!document.querySelector('.neo-team textarea')), 'team in existing session')
  }
  return { ui, wait, tap, fill, capture, ready, answered, send, openTeam }
}

async function plan(page, test, bytes, proof) {
  const { ui, wait, tap, fill, capture } = page
  await page.openTeam()
  check(await ui(() => document.querySelector('.neo-team-primary')?.disabled &&
    !document.querySelector('.neo-team [aria-label="協作方式"], .neo-team-history')), 'Empty read-only plan')
  await tap('.neo-manual-team > summary', '手動分工')
  await fill('.neo-team textarea', brief)
  await tap('.neo-team .neo-review-chips button', '加入檔案')
  await fill('.neo-team [aria-label="搜尋要分享的檔案"]', 'README.md')
  await tap('.neo-file-menu [role="option"][title="README.md"]', 'README.md')

  // The first reader follows the conversation. Pick the same model ID on a different provider for the second.
  for (const [index, member] of members.entries()) {
    if (index === 0) continue
    const row = '.neo-team-roles > li:nth-child(' + (index + 1) + ')'
    await tap(row + ' button[aria-label^="工作模型"]')
    await tap('.model-picker-group[aria-label="' + member.provider + '"] button[data-option]', member.model)
  }
  await wait(() => ui((members, brief) => {
    const rows = document.querySelectorAll('.neo-team-roles > li')
    return document.querySelector('.neo-team textarea')?.value === brief &&
      document.querySelectorAll('.neo-team .neo-review-chips > span').length === 1 &&
      !!document.querySelector('.neo-team [aria-label="移除 README.md"]') &&
      !!document.querySelector('.neo-team-primary:enabled') && rows.length === members.length &&
      members.every(({ label, model, provider, protocol }, index) => {
        const row = rows[index]
        return row.querySelector('header b')?.textContent === label &&
          row.querySelector('[aria-label^="工作模型"]')?.textContent.trim() === model &&
          row.querySelector(':scope > small')?.textContent === provider + ' · ' + protocol
      })
  }, members, brief), 'selected roles and file')
  await capture(screenshots[0], '.neo-team')
  proof.beforePreview = test.count(1)

  await tap('.neo-team-primary', '預覽分工')
  await wait(() => ui(() => !!document.querySelector('.neo-team-preview')), 'team preview')
  check(await ui((members, brief, bytes) => {
    const preview = document.querySelector('.neo-team-preview')
    const rows = preview.querySelectorAll('li')
    const sources = preview.querySelectorAll(':scope > div')
    return preview.querySelector('p')?.textContent === brief &&
      sources.length === 1 && sources[0].textContent === 'README.md · ' + bytes.toLocaleString() + ' B' &&
      rows.length === members.length && members.every(({ label, provider, model, protocol }, i) => {
        const row = rows[i]
        const fields = row.querySelectorAll('small')
        return row.querySelector('b')?.textContent === label &&
          fields[0]?.textContent === [provider, model, protocol].join(' · ') &&
          (i < 2 ? fields.length === 1 : fields[1]?.textContent === '接收 架構分析 · 測試檢視 的結果')
      })
  }, members, brief, bytes), 'Preview route, dependencies or file scope')
  await capture(screenshots[1], '.neo-team')
  proof.afterPreview = test.count(1)
}

async function progress(page, statuses) {
  const done = statuses.filter((s) => s === '已完成').length
  const routes = members.map((member, i) => [member.label, route(member), statuses[i]])
  await page.wait(() => page.ui((brief, routes, done) => {
    const results = document.querySelectorAll('.neo-team-result')
    const result = results[0]
    if (results.length !== 1 || result.querySelector('header strong')?.textContent !== brief) return false
    const rows = result.querySelectorAll('.neo-team-evidence')
    return result.querySelector('header span')?.textContent.trim() === '已完成 ' + done + ' / 3 項任務' &&
      result.querySelector('footer span')?.textContent === (done === 3 ? '唯讀分析完成' : '執行中') &&
      (done !== 3 || !result.querySelector('footer button')) &&
      rows.length === routes.length && routes.every(([label, recipient, status], i) => {
        const row = rows[i]
        return row.querySelector('b')?.textContent === label &&
          row.querySelector('span small')?.textContent === recipient &&
          row.querySelector(':scope > small')?.textContent === (i===2&&status==='已完成'?'複核通過':status) &&
          row.disabled === (status === '待開始')
      })
  }, brief, routes, done), 'team status ' + statuses.join(' / '))
  return statuses
}

// The UI omits receipt identifiers. Read the public ledger only after the UI shows completion.
async function completed(page, test) {
  await progress(page, ['已完成', '已完成', '已完成'])
  test.count(5)
  const rows = await page.ui((sessionId) => window.neo.request('team/list', { sessionId }), sessionId)
  check(rows.length === 1, 'Expected one team record')
  const [team] = rows
  check(!team.running && team.phase === 'completed' && team.tasks.length === 3, 'Team did not settle')
  const jobs = team.tasks.map((task, i) => {
    const member = members[i]
    const binding = team.roles[member.id]
    check(task.id === member.id && task.role === member.id && task.permission === (i === 2 ? 'review' : 'read') &&
      binding.selection.profile === member.profile && binding.selection.model === member.model &&
      binding.protocol === member.protocol, 'Wrong persisted role')
    check(task.jobId && task.attempt === 1 && task.status === 'completed' &&
      task.receipt?.status === 'completed' && task.receipt.operationId === task.operationId,
      'Missing or repeated job')
    check(i === 2 ? task.receipt.approved === true : task.receipt.evidence === test.evidence[i],
      'Review failed to cite both original receipts')
    return task.jobId
  })
  check(new Set(jobs).size === 3, 'Jobs must be distinct')
  return JSON.stringify([team.id, team.revision, jobs])
}

async function verify(win, test, bytes) {
  win.setContentSize(1440, 1020)
  const page = renderer(win, test)
  const { ui, wait, tap } = page
  const proof = {
    mode, sessionId, screenshots, file: { path: 'README.md', bytes },
    roles: members.map(({ id, profile, model, protocol }) => ({ id, profile, model, protocol })),
    foreground: {},
    requests: {},
  }
  await page.ready()
  proof.foreground.opening = await page.send(opening, 'opening')
  proof.requests.opening = test.count(1)
  await plan(page, test, bytes, proof.requests)

  // Neither stream can end until both have reached the peers and the foreground has answered.
  for (const peer of peers.slice(0, 2)) holds.push(peer.holdNextEnd(60000))
  test.allow('architect', 'test_engineer')
  await tap('.neo-team-primary', '啟動團隊')
  await wait(() => test.calls.length === 3, 'both concurrent readers')
  const active = ['執行中', '執行中', '待開始']
  proof.parallel = await progress(page, active)
  proof.requests.parallel = test.count(3)
  proof.foreground.whileHeld = await page.send(followup, 'followup')
  await progress(page, active)
  proof.requests.foregroundWhileHeld = test.count(4)

  holds[0].release()
  proof.oneReceipt = await progress(page, ['已完成', '執行中', '待開始'])
  proof.requests.oneReceipt = test.count(4)
  test.allow('reviewer')
  holds[1].release()
  const identity = await completed(page, test)
  proof.requests.completed = test.count(5)
  proof.review = { matchedReceipts: test.evidence.length, approved: true }
  await wait(()=>ui(()=>['架構分析','測試檢視','獨立複核'].every(label=>document.querySelector('.neo-progress-stack')?.innerText.includes(label))),'team members in progress overlay')
  await page.capture(screenshots[2], '.neo-team-history')

  async function openReceipt() {
    await tap('.neo-team-result li:nth-child(3) .neo-team-evidence')
    await wait(() => ui((verdict) =>
      document.querySelector('.neo-tool-tab-body .neo-model-result')?.textContent === verdict, test.verdict),
      'review verdict in job receipt')
  }
  await openReceipt()
  await tap('.neo-side-tab[data-tool-kind="model-work"] [role="tab"]')
  await tap('.neo-model-work [aria-label="工作類型"] button', '團隊協作')
  check(await completed(page, test) === identity, 'History changed after viewing receipt')

  await tap('button[aria-label="新增會話"]')
  const fresh = await wait(() => ui((original) => {
    const id = document.querySelector('.neo-nav-sessions [aria-current=page]')?.dataset.sessionId
    const editor = document.querySelector('.session-composer .composer-input:enabled')
    return id !== original && !!document.querySelector('.neo-empty-title') &&
      !document.querySelector('.neo-picker, [aria-modal=true], .timeline-assistant, .neo-team') &&
      editor?.offsetWidth && editor === document.activeElement && editor.value === '' && id
  }, sessionId), 'focused empty conversation')
  const review = await ui((sessionId) => window.neo.request('review', { sessionId, statistics: true }), fresh)
  check(review.source === 'index', 'New chat must use the workspace index')
  test.count(5)
  if (await ui(() => !!document.querySelector('button[aria-label="首頁"][aria-expanded="false"]')))
    await tap('button[aria-label="首頁"]')
  const previous = '.neo-nav-sessions button:not([aria-current])'
  await wait(() => ui((selector) => document.querySelectorAll(selector).length === 1, previous), 'original session')
  await tap(previous)
  await page.answered(followup)
  await page.openTeam()
  check(await completed(page, test) === identity, 'History changed on session switch')
  proof.requests.switchedBack = test.count(5)

  let loaded = false
  win.webContents.once('did-finish-load', () => { loaded = true })
  win.webContents.reload()
  await wait(() => loaded, 'renderer reload')
  await page.ready()
  await page.answered(followup)
  await page.openTeam()
  check(await completed(page, test) === identity, 'History changed on renderer reload')
  await openReceipt()
  proof.requests.reopened = test.count(5)
  proof.order = test.calls
  return proof
}

async function main() {
  check(['dev', 'portable'].includes(mode) && path.isAbsolute(folder) &&
    path.resolve(cfg) === path.resolve(folder, 'settings') && path.resolve(profile) === path.resolve(folder, 'profile') &&
    path.resolve(home) === path.resolve(folder, 'state'), 'Expected isolated workbench directories')
  app.setPath('userData', profile)
  const { values } = parseArgs({
    args: process.argv.slice(process.defaultApp ? 2 : 1),
    options: {
      workspace: { type: 'string' }, session: { type: 'string' },
      'ih-profile': { type: 'string' }, model: { type: 'string' },
    },
  })
  check(values.session === sessionId && values['ih-profile'] === 'control' && values.model === 'book' &&
    !process.env.IH_NEO_BASE_URL && path.dirname(path.resolve(values.workspace)) === path.dirname(path.resolve(folder)),
    'Expected read-only team-ui fixture')
  const readme = await fs.readFile(path.join(values.workspace, 'README.md'), 'utf8')
  check(readme.trim(), 'Expected a nonempty synthetic README')
  const test = scenario(readme)
  await configure(test)
  const windowReady = new Promise((resolve) => {
    app.once('browser-window-created', (_, win) => {
      win.webContents.setBackgroundThrottling(false)
      win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))
    })
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(root, 'apps/desktop/src/main.cjs'))
  const proof = await verify(await windowReady, test, Buffer.byteLength(readme))
  await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' })
}

main()
  .catch(async (error) => {
    await fs.writeFile(path.join(folder, 'error.txt'), safeError(error), { flag: 'wx' })
  })
  .finally(async () => {
    for (const hold of holds) hold.release()
    await Promise.allSettled(peers.map((peer) => peer.close()))
    app.quit()
  })

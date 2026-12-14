// Real Electron probe for the isolated books workspace in check-workbench-ui.mjs.
// --session role-ui --ih-profile control --model book (read-only conversation).
const { app } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { isDeepStrictEqual: equal, parseArgs } = require('node:util')
const { crc32, deflateSync } = require('node:zlib')
const {
  IH_NEO_QA_FOLDER: folder,
  IH_NEO_QA_SOURCE: root,
  IH_NEO_QA_MODE: mode,
  IH_CONFIG_DIR: cfg,
  IH_NEO_DESKTOP_HOME: profile,
  IH_NEO_HOME: home,
} = process.env

const sessionId = 'role-ui'
const teamId = 'ledger-check'
const readme = 'Monthly ledger\nApril closes on day 30.\nEnd of the recorded note.\n'
const question = '請安排唯讀核對四月的月結日。'
const opening = '我會核對月結日與測試依據。'
const reason = '月結日已在核對中，保留原工作可避免重複讀取。'
const answer = '保留原模型，讓架構分析繼續完成核對。'
const tool = 'decide_role_model'
const leader = { profile: 'control', model: 'book' }
const shared = { profile: 'control', model: 'ledger' }
const original = { profile: 'analysis', model: 'reader' }
const requested = { profile: 'control', model: 'alternate' }
const providers = { control: '對帳組', analysis: '分析組' }
const protocol = 'openai-compatible'
const recipient = (route) => providers[route.profile] + ' · ' + route.model
const details = (route) => recipient(route) + ' · ' + protocol
const members = [
  {
    id: 'date', role: 'architect', label: '架構分析', selection: original, source: 'role',
    brief: '從 README 核對四月的月結日。', reply: '四月在 30 日結帳。',
  },
  {
    id: 'boundary', role: 'test_engineer', label: '測試檢視', selection: shared, source: 'shared',
    brief: '以 README 的日期列出月結邊界測試。', reply: '檢查 29 日尚未結帳，30 日完成結帳。',
  },
]
const [target, sibling] = members
const definition = {
  id: teamId, leader, policy: { concurrency: 2 },
  // No overrides. The preferences left by the settings UI must determine both job bindings.
  tasks: members.map(({ id, role, brief }) => ({ id, role, brief, files: ['README.md'], dependsOn: [] })),
}

class CheckFailed extends Error {}
function check(ok, message) {
  if (!ok) throw new CheckFailed(message)
}
// Never put a transport error, prompt, job, route fingerprint or IPC response in the report.
const safeError = (e) => e instanceof CheckFailed ? e.message : 'Unexpected role fixture error'
const messageText = ({ content }) =>
  typeof content === 'string' ? content : content.map((part) => part.text).join('')

function scenario() {
  const peers = [], calls = [], holds = new Map()
  let fault, jobId, ticket
  function hold(kind) {
    const gate = Promise.withResolvers()
    holds.set(kind, gate)
    return gate.promise
  }
  function accept(kind) {
    check(!calls.includes(kind), 'Repeated model request')
    calls.push(kind)
  }
  function respond(profile, { body, protocol, offered, result }) {
    check(protocol === 'chat', 'Unexpected model protocol')
    const text = messageText(body.messages.findLast((m) => m.role === 'user'))
    const member = members.find((m) => m.selection.profile === profile && m.selection.model === body.model)
    if (member) {
      check(calls[0] === 'opening' && !result && !offered.length, 'Unexpected worker scope')
      const data = JSON.parse(text)
      const instructions = body.messages.filter((m) => ['system', 'developer'].includes(m.role))
        .map(messageText).join('\n').split(/\r?\n/)
      check(members.every((m) => instructions.includes(m.role) === (m === member)), 'Wrong role prompt')
      check(data.brief === member.brief && data.source === 'workspace' && data.handoff.dependencies.length === 0 &&
        data.files.length === 1 && data.files[0].path === 'README.md' && data.files[0].content === readme,
        'Wrong worker assignment or file scope')
      accept(member.role)
      return hold(member.role)
    }
    check(profile === leader.profile && body.model === leader.model, 'Unapproved destination was contacted')
    if (!calls.length) {
      check(!result && text.includes(question), 'Unexpected opening turn')
      accept('opening')
      return { text: opening }
    }
    if (!result) {
      check(jobId && text.includes(tool) && offered.includes('find_tools') && !offered.includes(tool),
        'Unexpected review or premature decision tool')
      const history = body.messages.filter((m) => m.content && ['user', 'assistant'].includes(m.role)).map(messageText)
      check(history.includes(question) && history.includes(opening), 'Review left the original conversation')
      const data = JSON.parse(text.trimEnd().split('\n').at(-1))
      const [item] = data.assignments
      check(data.teamId === teamId && data.assignments.length === 1 &&
        item.task === target.id && item.role === target.role && item.jobId === jobId &&
        item.brief === target.brief && equal(item.files, ['README.md']) &&
        equal(item.current, original) && equal(item.requested, requested) &&
        item.kind === 'read' && item.status === 'running' && item.requestSent === true &&
        typeof item.requestId === 'string' && item.requestId.trim(), 'Wrong review assignment')
      ticket = item.requestId
      accept('review')
      return hold('review')
    }
    if (result.id === 'discover') {
      const { items } = JSON.parse(result.content)
      check(calls.at(-1) === 'review' && !holds.has('review') && items.length === 1 &&
        items[0].name === tool && offered.includes(tool), 'Decision tool not discovered')
      accept('discover')
      return { tool, id: 'decision', args: { teamId, requestId: ticket, decision: 'keep', reason } }
    }
    check(calls.at(-1) === 'discover' && result.id === 'decision' &&
      equal(JSON.parse(result.content), { task: target.id, status: 'continuing' }), 'Keep was not applied')
    accept('keep')
    return { text: answer }
  }
  return {
    peers, calls,
    handler(profile) {
      return (packet) => {
        try {
          return respond(profile, packet)
        } catch (e) {
          fault ??= new CheckFailed(safeError(e))
          throw fault
        }
      }
    },
    healthy() {
      if (fault) throw fault
    },
    count(expected) {
      this.healthy()
      check(calls.length === expected && peers.reduce((n, p) => n + p.calls.length, 0) === expected,
        'Unexpected number of requests')
      return calls.length
    },
    allowReview(id) { jobId = id },
    finish(kind) {
      check(holds.has(kind), 'Response was not waiting')
      holds.get(kind).resolve(kind === 'review'
        ? { tool: 'find_tools', id: 'discover', args: { names: [tool] } }
        : { text: members.find((m) => m.role === kind).reply })
      holds.delete(kind)
    },
    async close() {
      for (const gate of holds.values()) gate.resolve({ text: '結束測試。' })
      await Promise.allSettled(peers.map((p) => p.close()))
    },
  }
}

async function configure(test) {
  // The worker inherits this process's environment. Pin the fixture key before it is forked.
  Object.assign(process.env, {
    IH_NEO_API_KEY: '', IH_NEO_PROTOCOL: '', IH_NEO_MODEL: '', QA_ROLE_FIXTURE: 'synthetic-role-only',
  })
  const { startLocalModels } = await import(pathToFileURL(path.join(root, 'audit/local-model-server.mjs')))
  const llm = { providers: {}, defaultModel: { provider: leader.profile, model: leader.model } }
  for (const [id, displayName] of Object.entries(providers)) {
    const peer = await startLocalModels({ handleTool: test.handler(id) })
    test.peers.push(peer)
    check(new URL(peer.baseUrl).hostname === '127.0.0.1', 'Loopback required')
    llm.providers[id] = {
      displayName, protocol: 'openai-completions', baseURL: peer.baseUrl, apiKeyEnv: 'QA_ROLE_FIXTURE',
      models: [leader, shared, original, requested].filter((m) => m.profile === id)
        .map(({ model }) => ({ id: model, name: model, contextWindow: 32768 })),
    }
  }
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
}

// Opaque Chromium captures can be RGB. Keep the full frame and encode an explicit alpha channel.
function rgbaPng(image) {
  check(!image.isEmpty(), 'Empty workbench screenshot')
  const png = image.toPNG()
  if (png[24] === 8 && png[25] === 6) return png
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20)
  const bgra = image.toBitmap()
  check(png[24] === 8 && png[25] === 2 && bgra.length === width * height * 4, 'Unexpected capture format')
  const stride = 1 + width * 4
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4, dst = y * stride + 1 + x * 4
      pixels[dst] = bgra[src + 2]
      pixels[dst + 1] = bgra[src + 1]
      pixels[dst + 2] = bgra[src]
      pixels[dst + 3] = 255
    }
  }
  function chunk(type, data) {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length)
    out.write(type, 4)
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([png.subarray(0, 8), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}

function renderer(win, test) {
  const screenshots = []
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const request = (kind, params = {}) => ui((kind, params) => window.neo.request(kind, params), kind, params)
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
  const tap = (selector, label = null) => wait(() => ui((selector, label) => {
    const button = [...document.querySelectorAll(selector)].find((el) => !el.disabled &&
      el.getClientRects().length && (label === null || (el.querySelector('strong') ?? el).textContent.trim() === label))
    if (!button) return false
    button.scrollIntoView({ block: 'nearest' })
    button.click()
    return true
  }, selector, label), label ?? selector)
  const fill = (selector, value) => wait(() => ui((selector, value) => {
    const field = document.querySelector(selector)
    if (!field?.getClientRects().length || field.disabled) return false
    field.focus()
    const type = field instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement
    Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }, selector, value), selector)
  async function pick(parent, route) {
    await tap(parent + ' button[aria-label^="工作模型"]')
    await tap('.model-picker-group[aria-label="' + providers[route.profile] + '"] button[data-option]', route.model)
  }
  async function capture(name, selector) {
    check(await ui(async (selector) => {
      const element = document.querySelector(selector)
      element.scrollIntoView({ block: 'center' })
      await document.fonts.ready
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const box = element.getBoundingClientRect()
      return box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight
    }, selector), 'Screenshot subject outside viewport')
    await pause(100)
    const png = rgbaPng(await win.webContents.capturePage())
    await fs.writeFile(path.join(folder, name), png, { flag: 'wx' })
    screenshots.push(name)
  }
  // Observe the public event stream. A partial answer followed by a failed turn cannot pass.
  async function begin() {
    const composer = '.session-composer .composer-input'
    await fill(composer, question)
    await ui((sessionId, answers) => {
      const turns = [], tools = []
      const off = window.neo.onEvent((e) => {
        if (e.type !== 'committed' || e.sessionId !== sessionId) return
        const fact = e.record.fact
        if (fact.type === 'tool/result') tools.push(fact.errorCode ? 'failed' : fact.callId)
        if (['turn/end', 'turn/failed', 'turn/interrupted', 'turn/stopped'].includes(fact.type)) {
          turns.push(fact.type === 'turn/end' && fact.answer === answers[turns.length])
          if (turns.length === answers.length) off()
        }
      })
      window.roleProbe = { turns, tools }
      return true
    }, sessionId, [opening, answer])
    await tap('.session-composer button[aria-label="送出訊息"]')
    await answered(1, opening)
  }
  async function answered(count, text) {
    await wait(() => ui((count, text) => {
      const { turns } = window.roleProbe
      return turns.length === count && turns.every(Boolean) &&
        [...document.querySelectorAll('.timeline .timeline-assistant')]
          .some((el) => el.getClientRects().length && el.textContent.includes(text)) &&
        !!document.querySelector('.session-composer button[aria-label="送出訊息"]')
    }, count, text), 'committed answer ' + count)
    check(equal(await ui(() => window.roleProbe.tools), count === 1 ? [] : ['discover', 'decision']),
      'Wrong committed tool results')
  }
  return { ui, wait, tap, fill, pick, capture, screenshots, request, begin, answered }
}

async function settings(page) {
  const { ui, wait, tap, fill, pick, capture, request } = page
  const panel = '.neo-settings [data-settings-page="general"] .neo-role-settings'
  const row = (key) => panel + ' [data-role-key="' + key + '"]'
  const editor = panel + ' .neo-role-bottom'
  const custom = 'ledger_auditor'
  const titles = {
    '': '共用預設', [target.role]: target.label, implementer: '編輯建議',
    [sibling.role]: sibling.label, reviewer: '獨立複核', diagnostician: '問題診斷',
  }
  async function shown(expected) {
    const labels = expected.byRole[custom] ? { ...titles, [custom]: custom } : titles
    const rows = Object.entries(labels).map(([key, title]) => {
      const direct = key ? expected.byRole[key] : expected.shared
      const route = direct ?? expected.shared
      return {
        key, title, source: direct ? 'direct' : route ? 'shared' : 'leader',
        model: route?.model ?? '跟隨會話模型',
        provider: route && providers[route.profile] + ' · ' + protocol,
        effort: route && (route.reasoningEffort === 'high' ? 'High' : '預設'),
      }
    })
    // Check all rows in one frame, without scrolling individual controls into view.
    await wait(() => ui((panel, rows) => {
      const node = document.querySelector(panel)
      const add = node?.querySelector('.neo-role-add:enabled')
      if (!add ||
        node.querySelector('summary, select, input[aria-label="角色 ID"], [role="alert"]') ||
        [...node.querySelectorAll('button')].some((b) => b.textContent.trim().startsWith('儲存')) ||
        node.querySelectorAll('[data-role-key]').length !== rows.length) return false
      node.scrollIntoView({ block: 'center' })
      const viewport = node.closest('.neo-navigation-page').getBoundingClientRect()
      const visible = (el) => {
        if (!el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
        const box = el.getBoundingClientRect()
        return box.width > 0 && box.height > 0 &&
          box.left >= Math.max(0, viewport.left) && box.right <= Math.min(innerWidth, viewport.right) &&
          box.top >= Math.max(0, viewport.top) && box.bottom <= Math.min(innerHeight, viewport.bottom)
      }
      return visible(node) && visible(add) && rows.every(({ key, title, source, model, provider, effort }) => {
        const item = node.querySelector('[data-role-key="' + key + '"]')
        if (!visible(item) || item.dataset.source !== source) return false
        const name = item.querySelector('.neo-role-title')
        const button = item.querySelector('.neo-work-route button[aria-label^="工作模型"]:enabled')
        const level = item.querySelector('.neo-work-route button[aria-label^="工作思考強度"]')
        const info = item.querySelector('.neo-role-provider')
        const reset = item.querySelector('.neo-role-reset')
        return visible(name) && name.textContent.trim() === title &&
          visible(button) && button.textContent.trim() === model &&
          (provider ? visible(info) && info.textContent.trim() === provider : !info) &&
          (effort ? visible(level) && !level.disabled && level.textContent.trim() === effort : !level) &&
          (source === 'direct' ? visible(reset) && !reset.disabled : !reset)
      })
    }, panel, rows), 'visible role preferences at revision ' + expected.revision)
    check(equal(await request('settings/role-models'), expected),
      'Unexpected saved role preferences at revision ' + expected.revision)
  }
  const open = async () => {
    await tap('button[aria-label="設定"]')
    await tap('.neo-settings nav button', '一般')
  }
  await open()
  await shown({ revision: 0, byRole: {} })
  const common = { ...shared, protocol }
  await pick(row(''), shared)
  await shown({ revision: 1, shared: common, byRole: {} })
  await capture('role-shared.png', panel)

  const byRole = { [target.role]: { ...original, protocol } }
  await pick(row(target.role), original)
  await shown({ revision: 2, shared: common, byRole })

  // An effort-only edit makes the inherited model direct for just this role.
  await tap(row(sibling.role) + ' button[aria-label^="工作思考強度"]')
  await tap('.model-effort-options button[data-option]', 'High')
  await shown({
    revision: 3, shared: common, byRole: { ...byRole, [sibling.role]: { ...common, reasoningEffort: 'high' } },
  })
  await tap(row(sibling.role) + ' .neo-role-reset')
  const restored = { revision: 4, shared: common, byRole }
  await shown(restored)

  await tap(panel + ' .neo-role-add')
  await fill(editor + ' input[aria-label="角色 ID"]', 'discard_me')
  await tap(editor + ' button', '取消')
  await shown(restored)

  await tap(panel + ' .neo-role-add')
  await fill(editor + ' input[aria-label="角色 ID"]', custom)
  await pick(editor, original)
  const added = { revision: 5, shared: common, byRole: { ...byRole, [custom]: { ...original, protocol } } }
  await shown(added)
  await tap('[aria-label="返回會話"]')
  await open()
  await shown(added)
  await tap(row(custom) + ' .neo-role-reset')
  const expected = { revision: 6, shared: common, byRole }
  await shown(expected)
  await tap('[aria-label="返回會話"]')
  await open()
  await shown(expected)
  await capture('role-settings.png', panel)
  await tap('[aria-label="返回會話"]')
  return expected
}

async function startTeam(page, test) {
  const { tap, wait, ui, request } = page
  await tap('button[aria-label="工作台工具"]')
  await tap('.neo-tools-menu [role=menuitem]', '子會話與歷史摘要')
  await tap('.neo-model-work [aria-label="工作類型"] button', '團隊協作')
  await tap('.neo-manual-team > summary','手動分工')
  await wait(() => ui((members, providers, protocol) => {
    const rows = document.querySelectorAll('.neo-team-roles > li')
    return !document.querySelector('.neo-team-history, .neo-team [aria-label="協作方式"]') &&
      members.every(({ label, selection }, index) => {
        const row = rows[index]
        return row?.querySelector('header b')?.textContent === label &&
          row.querySelector('[aria-label^="工作模型"]')?.textContent.trim() === selection.model &&
          row.querySelector(':scope > small')?.textContent === providers[selection.profile] + ' · ' + protocol
      })
  }, members, providers, protocol), 'team defaults from settings')

  // Only the two independent read jobs are staged through IPC. The operator uses the UI to request review.
  await tap('.neo-manual-team > summary','手動分工')
  const plan = await request('team/preview', { sessionId, definition })
  for (const member of members) {
    const role = plan.roles[member.role]
    check(equal(role.selection, member.selection) && role.selectionSource === member.source &&
      role.protocol === protocol && plan.accessByRole[member.role] === 'read', 'Wrong inherited role selection')
  }
  test.count(1)
  await request('team/start', { sessionId, definition, digest: plan.digest })
  await wait(() => members.every((m) => test.calls.includes(m.role)), 'both worker requests')
}

// Check the visible status, durable operation and actual job at each boundary. The unrelated job
// finishes first, while the leader's HTTP response is still withheld.
async function progress(page, baseline, completed, reviewing) {
  const { ui, wait } = page
  const statuses = [completed === 2, completed >= 1]
  const rows = members.map((m, i) => [m.label, recipient(m.selection), statuses[i] ? '已完成' : '執行中'])
  await wait(() => ui((rows, completed, reviewing) => {
    const panels = document.querySelectorAll('.neo-team-result')
    const panel = panels[0]
    const tasks = panel?.querySelectorAll('ul > li')
    if (panels.length !== 1 || tasks.length !== 2 ||
      panel.querySelector('header span')?.textContent.trim() !== '已完成 ' + completed + ' / 2 項任務' ||
      panel.querySelector('footer span')?.textContent !== (completed === 2 ? '唯讀分析完成' : '執行中')) return false
    return rows.every(([label, route, status], i) => {
      const row = tasks[i]
      const evidence = row.querySelector('.neo-team-evidence')
      const change = row.querySelector('.neo-team-change')
      const pending = reviewing && i === 0
      return evidence?.getClientRects().length && evidence.querySelector('b')?.textContent === label &&
        evidence.querySelector('span small')?.textContent === route &&
        evidence.querySelector(':scope > small')?.textContent === status &&
        (status === '已完成' ? !change : pending
          ? change?.querySelector('[role="status"]')?.textContent === '主代理評估中 · 原工作繼續執行' &&
            !change.querySelector('button')
          : change?.querySelector(':scope > button:enabled')?.textContent.trim() === '更換模型')
    })
  }, rows, completed, reviewing), 'team UI with ' + completed + ' completed and review ' + reviewing)
  return inspectJobs(page, baseline, completed, reviewing)
}

async function inspectJobs({ wait, request }, baseline, completed, reviewing) {
  const team = await wait(async () => {
    const teams = await request('team/list', { sessionId })
    check(teams.length === 1 && teams[0].id === teamId, 'Unexpected team')
    return completed === 2 && teams[0].running ? false : teams[0]
  }, 'team settlement')
  check(team.running === (completed < 2) && team.phase === (completed < 2 ? 'active' : 'completed') &&
    team.tasks.length === 2, 'Unexpected team state')
  const pending = [{ operationId: team.tasks[0].operationId, requested, decided: false }]
  check(equal(team.changes ?? [], reviewing ? pending : []), 'Wrong pending review scope')
  const identities = [], jobs = []
  for (const [i, member] of members.entries()) {
    const task = team.tasks[i]
    const done = completed === 2 || (member === sibling && completed === 1)
    check(task.id === member.id && task.role === member.role && task.permission === 'read' &&
      task.status === (done ? 'completed' : 'claimed') && task.jobId && task.operationId && task.attempt === 1 &&
      task.selectionSource === member.source && equal(task.selection, member.selection), 'Role was reassigned')
    const job = await request('job', { sessionId, id: task.jobId })
    check(job.id === task.jobId && job.binding.profile === member.selection.profile &&
      job.binding.model === member.selection.model && job.protocol === protocol && !job.stopRequested &&
      job.status === (done ? 'completed' : 'running'), 'Original job was stopped or changed')
    if (done) {
      check(task.receipt?.operationId === task.operationId && task.receipt.status === 'completed' &&
        job.receipt?.sha256 && job.result?.text === member.reply, 'Missing original job result')
    }
    identities.push({ jobId: task.jobId, operationId: task.operationId })
    jobs.push({
      role: member.role, selection: member.selection, source: task.selectionSource,
      attempt: task.attempt, status: job.status, stopRequested: Boolean(job.stopRequested),
    })
  }
  check(identities[0].jobId !== identities[1].jobId &&
    identities[0].operationId !== identities[1].operationId, 'Expected two independent jobs')
  if (baseline) check(equal(identities, baseline), 'Job identity changed across review')
  return { identities, jobs }
}

async function previewChange(page) {
  const { ui, wait, pick, tap, capture } = page
  const change = '.neo-team-result ul > li:first-child .neo-team-change'
  const panel = change + ' .neo-role-transfer'
  await tap(change + ' > button', '更換模型')
  await wait(() => ui((panel, model) => {
    const node = document.querySelector(panel)
    return node?.querySelector('.neo-work-route button')?.textContent.trim() === model &&
      node.querySelector(':scope > button:disabled')?.textContent.trim() === '核對變更'
  }, panel, original.model), 'original model before choice')
  await pick(panel, requested)
  await tap(panel + ' > button', '核對變更')
  await wait(() => ui((panel, label, route, brief, bytes) => {
    const node = document.querySelector(panel)
    const tasks = node?.querySelectorAll(':scope > div')
    return node?.querySelector('header b')?.textContent === label &&
      node.querySelector(':scope > small')?.textContent === route &&
      tasks.length === 1 && tasks[0].querySelector('b')?.textContent === brief &&
      tasks[0].querySelectorAll('small').length === 1 &&
      tasks[0].querySelector('small').textContent === 'README.md · ' + bytes.toLocaleString() + ' B' &&
      node.textContent.includes('新模型會收到任務說明和上列內容') &&
      node.textContent.includes('進行中的工作交由主代理決定是否停止') &&
      node.textContent.includes('評估可能產生模型費用') &&
      node.textContent.includes('未確認停止前，原工作不會重派') &&
      node.querySelector(':scope > button:enabled')?.textContent.trim() === '請主代理評估'
  }, panel, target.label, details(original) + ' → ' + details(requested), target.brief, Buffer.byteLength(readme)),
  'operator review of destination, affected task, file and cost')
  await capture('role-change.png', panel)
  return panel + ' > button'
}

async function verify(win, test) {
  win.setContentSize(1440, 1020)
  const page = renderer(win, test)
  const requests = {}
  await page.begin()
  const preferences = await settings(page)
  requests.settings = test.count(1)
  await startTeam(page, test)
  const { identities: running } = await progress(page, null, 0, false)
  const confirm = await previewChange(page)
  await inspectJobs(page, running, 0, false)
  requests.preview = test.count(3)
  test.allowReview(running[0].jobId)
  await page.tap(confirm, '請主代理評估')
  await page.wait(() => test.calls.includes('review'), 'leader review')
  const pending = await progress(page, running, 0, true)
  requests.review = test.count(4)
  test.finish(sibling.role)
  const duringReview = await progress(page, running, 1, true)
  await page.capture('role-review.png', '.neo-team-result')
  requests.siblingCompleted = test.count(4)

  test.finish('review')
  await page.answered(2, answer)
  await progress(page, running, 1, false)
  requests.keep = test.count(6)
  test.finish(target.role)
  const completed = await progress(page, running, 2, false)
  check(equal(await page.request('settings/role-models'), preferences), 'Change request altered preferences')
  await page.capture('role-keep.png', '.neo-team-result')
  requests.completed = test.count(6)
  return {
    mode, sessionId, screenshots: page.screenshots, preferences, requests, order: test.calls,
    review: { leader, role: target.role, original, requested, decision: 'keep', status: 'continuing' },
    pending: pending.jobs,
    completedDuringReview: duringReview.jobs.filter((job) => job.status === 'completed').map((job) => job.role),
    jobs: completed.jobs, sameOriginalJobs: equal(running, completed.identities),
  }
}

const test = scenario()
let isolated = false
async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(process.defaultApp ? 2 : 1),
    options: {
      workspace: { type: 'string' }, session: { type: 'string' },
      'ih-profile': { type: 'string' }, model: { type: 'string' },
    },
  })
  check(['dev', 'portable'].includes(mode) && path.isAbsolute(folder) && path.isAbsolute(root) &&
    path.resolve(cfg) === path.resolve(folder, 'settings') && path.resolve(profile) === path.resolve(folder, 'profile') &&
    path.resolve(home) === path.resolve(folder, 'state') && path.resolve(values.workspace) === path.resolve(folder, '../books') &&
    values.session === sessionId && values['ih-profile'] === leader.profile && values.model === leader.model &&
    !process.env.IH_NEO_BASE_URL, 'Expected isolated read-only role-ui fixture')
  isolated = true
  app.setPath('userData', profile)
  check(await fs.readFile(path.join(values.workspace, 'README.md'), 'utf8') === readme, 'Expected synthetic ledger')
  await configure(test)
  const windowReady = new Promise((resolve) => {
    app.once('browser-window-created', (_, win) => {
      win.webContents.setBackgroundThrottling(false)
      win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))
    })
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(root, 'apps/desktop/src/main.cjs'))
  const proof = await verify(await windowReady, test)
  await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' })
}

main()
  .catch(async (e) => {
    if (isolated) await fs.writeFile(path.join(folder, 'error.txt'), safeError(e), { flag: 'wx' })
    else process.exitCode = 1
  })
  .finally(async () => {
    await test.close()
    app.quit()
  })

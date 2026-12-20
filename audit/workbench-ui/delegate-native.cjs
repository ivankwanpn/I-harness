// check-workbench-ui.mjs --only=delegate supplies a new profile and the synthetic books workspace.
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { isDeepStrictEqual: equal, parseArgs } = require('node:util')

const sessionId = 'delegate-ui'
const leader = { profile: 'control', model: 'book' }
const protocol = 'openai-compatible'
const readme = 'Monthly ledger\nApril closes on day 30.\nEnd of the recorded note.\n'
const file = { path: 'README.md', bytes: Buffer.byteLength(readme) }
const question = '請分兩路唯讀檢查 README.md 的四月結帳日和日期邊界，交給獨立複核後再統整給我。'
const progress = '已啟動兩項唯讀檢查，完成後會交給獨立複核。'
const synthesis = '獨立複核通過。README.md 記載四月 30 日結帳，邊界測試應排除 29 日並接受 30 日。'
const members = [
  {
    id: 'date', role: 'architect', label: '架構分析', brief: '核對四月結帳日。', dependsOn: [],
    answer: 'README.md 第二行記載四月在 30 日結帳。',
  },
  {
    id: 'boundary', role: 'test_engineer', label: '測試檢視', brief: '列出結帳日的邊界測試。', dependsOn: [],
    answer: '四月 29 日尚未結帳，30 日才符合結帳條件。',
  },
  {
    id: 'audit', role: 'reviewer', label: '獨立複核', brief: '比對原文並複核兩份結果。', dependsOn: ['date', 'boundary'],
    answer: '兩份結果均符合原文，日期和邊界判斷正確。',
  },
]
const tasks = members.map(({ id, role, brief, dependsOn }) => ({ id, role, brief, files: [file.path], dependsOn }))
const readers = members.slice(0, 2)
const screenshots = ['delegate-approval.png', 'delegate-result.png']

// Keep the report and diagnostics free of raw IPC events, paths, model messages and credentials.
class CheckFailed extends Error {}
function check(ok, message) {
  if (!ok) throw new CheckFailed(message)
}
const safeError = (e) => e instanceof CheckFailed ? e.message : '分工測試發生非預期錯誤'
const onLeader = (binding) => binding?.profile === leader.profile && binding.model === leader.model
const messageText = ({ content }) =>
  typeof content === 'string' ? content : content.map((part) => part.text).join('')

// All three roles inherit the same route. Match their actual instructions and assignments.
// The acknowledgement and either reader can reach the peer first.
function scenario() {
  const calls = []
  const held = new Map()
  let approvedVersion, fault, teamId, evidence, verdict, report, history
  function accept(kind) {
    check(!calls.includes(kind), '重複的模型請求')
    calls.push(kind)
  }
  function respond({ body, protocol: wire, offered, result }) {
    check(wire === 'chat' && body.model === leader.model, '模型或協定不符')
    const messages = body.messages
    const turns = messages.filter((m) => m.content && ['user', 'assistant'].includes(m.role)).map(messageText)
    if (!calls.length) {
      check(!result && turns.includes(question) && offered.includes('tool_search') && !offered.includes('start_team'),
        '主會話未先探索分工工具')
      accept('tool_search')
      return { tool: 'tool_search', id: 'discover', args: { names: ['start_team'] } }
    }
    if (result?.id === 'discover') {
      const { items } = JSON.parse(result.content)
      check(calls.length === 1 && equal(items.map((item) => item.name), ['start_team']) &&
        offered.includes('start_team'), '未取得分工工具')
      accept('start_team')
      return { tool: 'start_team', id: 'delegate', args: { tasks } }
    }

    check(approvedVersion, '核准前已有額外模型請求')
    if (result) {
      const accepted = JSON.parse(result.content)
      check(result.id === 'delegate' && accepted.status === 'accepted' && accepted.teamId?.trim() &&
        equal(accepted.tasks, tasks.map(({ id, role }) => ({ id, role }))), '主會話收到錯誤的受理結果')
      teamId = accepted.teamId
      accept('accepted')
      return { text: progress }
    }
    if (turns.includes(progress)) {
      check(report && turns.includes(question) && !offered.includes('start_team') &&
        equal(JSON.parse(turns.at(-1).trimEnd().split('\n').at(-1)), report), '未依複核結果回到原主會話')
      history = turns
      accept('synthesis')
      return { text: synthesis }
    }

    check(!offered.length && turns.length === 1 && !turns[0].includes(question), '子工作帶入額外工具或主會話內容')
    const data = JSON.parse(turns[0])
    const member = members.find((m) => m.brief === data.brief)
    const instructions = messages.filter((m) => ['system', 'developer'].includes(m.role)).map(messageText).join('\n')
    const lines = instructions.split(/\r?\n/)
    check(member && members.every((m) => lines.includes(m.role) === (m === member)), '角色指令與任務不符')
    check(data.source === 'workspace' && data.files.length === 1 && data.files[0].path === file.path &&
      data.files[0].bytes === file.bytes && data.files[0].version === approvedVersion &&
      data.files[0].content === readme, '子工作未收到核准版本的合成檔案')
    const deps = data.handoff.dependencies
    if (member.role === 'reviewer') {
      check(readers.every((m) => calls.includes(m.role) && !held.has(m.role)) && deps.length === 2,
        '複核未等待兩份結果')
      evidence = readers.map(({ id, answer }, i) => {
        const entry = deps[i]
        check(entry.id === id && entry.text === answer && entry.evidence?.trim() &&
          !instructions.includes(entry.evidence) && !instructions.includes(answer), '複核依據或傳送位置不符')
        return entry.evidence
      })
      check(new Set(evidence).size === 2, '複核收到重複的依據')
    } else {
      check(equal(deps, []), '平行唯讀工作收到相依結果')
    }
    accept(member.role)
    const gate = Promise.withResolvers()
    held.set(member.role, gate)
    return gate.promise
  }

  function release(role, text) {
    check(held.has(role), '找不到等待回覆的角色')
    held.get(role).resolve({ text })
    held.delete(role)
  }
  return {
    calls,
    get approvedVersion() { return approvedVersion },
    get teamId() { return teamId },
    get verdict() { return verdict },
    get evidence() { return evidence },
    fail(error) { fault ??= new CheckFailed(safeError(error)) },
    healthy() { if (fault) throw fault },
    handle(packet) {
      try {
        return respond(packet)
      } catch (error) {
        this.fail(error)
        throw fault
      }
    },
    approve(version) {
      check(!approvedVersion && version?.trim() && equal(calls, ['tool_search', 'start_team']), '核准時序錯誤')
      approvedVersion = version
    },
    finishReader(index) {
      const { role, answer } = readers[index]
      release(role, answer)
    },
    finishReview(team) {
      check(team.id === teamId && equal(evidence, team.tasks.slice(0, 2).map((t) => t.receipt.evidence)),
        '複核依據與原始收據不符')
      report = {
        teamId,
        results: members.map(({ id, role, brief, answer }, i) =>
          ({ id, role, brief, jobId: team.tasks[i].jobId, content: answer })),
      }
      verdict = JSON.stringify({ verdict: 'approve', summary: members[2].answer, evidence })
      release('reviewer', verdict)
    },
    verifyReturn(text) {
      // A second copy of the payload may lack the host's introductory instructions.
      const payload = text.trimEnd().split('\n').at(-1)
      check(equal(JSON.parse(payload), report) && history.at(-1).includes(text) &&
        history.join('\n').split(payload).length === 2, '主會話漏收或重複收到結果')
    },
    stop() {
      for (const gate of held.values()) gate.resolve({ text: '測試已結束。' })
    },
  }
}

// Install before sending. A tool receipt alone cannot tell us how many prompts the user saw.
function observe(sessionId) {
  const state = window.delegateAudit = { cards: [], clicks: 0, manual: false, records: [] }
  document.addEventListener('click', (event) => {
    if (event.target.closest('.neo-approval-request .neo-permission-allow')) state.clicks++
    if (event.target.closest('.neo-manual-team, .neo-team-primary')) state.manual = true
  }, true)
  document.addEventListener('toggle', (event) => {
    if (event.target.matches('.neo-manual-team')) state.manual = true
  }, true)
  window.neo.onEvent((event) => {
    if (event.sessionId !== sessionId) return
    if (event.type === 'approval/pending' && event.item) {
      const { tool, effect, repeatable, callId, inputId, start, request, argumentsJson, source } = event.item
      const { birth, policy, confirmEachCall, proposalRef, parentModel, modelWork } = source
      state.cards.push({ tool, effect, repeatable, callId, inputId, start, request, argumentsJson,
        birth, policy, confirmEachCall, proposalRef, parentModel, modelWork })
    }
    if (!state.clicks && ['team/changed', 'job'].includes(event.type)) state.early = true
    if (['team/report-held', 'fault'].includes(event.type)) state.failed = true
    if (event.type !== 'committed') return
    const { revision, fact } = event.record
    if (['turn/failed', 'turn/stopped', 'turn/interrupted', 'steer/admitted'].includes(fact.type))
      state.failed = true
    if (['input/admitted', 'turn/start', 'turn/end', 'tool/request', 'tool/approval', 'tool/result'].includes(fact.type))
      state.records.push({ revision, fact })
  })
  return true
}

function approvalVisible(members, file) {
  const cards = document.querySelectorAll('.neo-approval-request')
  const card = cards[0]
  const preview = card?.querySelector('.neo-team-approval')
  const rows = preview?.querySelectorAll('li')
  const allow = card?.querySelector('button.neo-permission-allow:enabled')
  return cards.length === 1 && !!preview?.getClientRects().length && !!allow?.getClientRects().length &&
    card.querySelector('h3')?.textContent === '允許這次唯讀分工嗎？' &&
    allow.textContent.trim() === '允許一次' && !card.querySelector('.neo-repeat-trigger') &&
    preview.querySelector('p')?.textContent.includes('每次模型請求可能計費') &&
    preview.querySelector(':scope > small')?.textContent === '完成後交回 control · book 整理，可能增加一次主會話請求。' &&
    rows.length === members.length && members.every(({ label, brief, dependsOn }, index) => {
      const row = rows[index]
      const fields = row.querySelectorAll('small')
      return !!row.getClientRects().length && row.querySelector('b')?.textContent === label &&
        row.querySelector('div')?.textContent === brief &&
        fields[0]?.textContent === 'control · book · openai-compatible' &&
        fields[1]?.title === file.version && fields[1].querySelector('code')?.textContent === file.version.slice(0, 12) &&
        fields[1].textContent === file.path + ' · ' + file.bytes.toLocaleString() + ' B · ' + file.version.slice(0, 12) &&
        (dependsOn.length ? fields.length === 3 && fields[2].textContent === '接收 ' + dependsOn.join(' · ') + ' 的結果'
          : fields.length === 2)
    })
}

function renderer(win, test, folder) {
  const web = win.webContents
  const ui = (fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const request = (kind, params) => ui((kind, args) => window.neo.request(kind, args), kind, { sessionId, ...params })
  async function wait(read, label) {
    const deadline = Date.now() + 20000
    do {
      test.healthy()
      const value = await read()
      if (value) return value
      await pause(60)
    } while (Date.now() < deadline)
    throw new CheckFailed('等候逾時，' + label)
  }
  const tap = (selector) => wait(() => ui((selector) => {
    const button = document.querySelector(selector)
    if (!button?.getClientRects().length || button.disabled) return false
    button.scrollIntoView({ block: 'nearest' })
    button.click()
    return true
  }, selector), selector)
  async function send() {
    await wait(() => ui(() => !!document.querySelector('.session-composer .composer-input:enabled')), '主會話輸入框')
    check(await ui(async (id) => {
      const info = await window.neo.request('bootstrap')
      return info.explicitSession && info.initialSession === id && !info.propose &&
        info.profile === 'control' && info.model === 'book' && document.documentElement.lang === 'zh-Hant' &&
        !document.querySelector('.neo-manual-team[open], .neo-approval-request')
    }, sessionId), '預期繁中唯讀主會話')
    await tap('.session-composer .neo-model')
    await wait(() => ui(() => document.querySelector('.neo-team-mode-toggle:enabled')?.getAttribute('aria-checked') === 'false'), 'Team starts off')
    await tap('.neo-team-mode-toggle')
    await wait(() => ui(() => document.querySelector('.neo-team-mode-toggle:enabled')?.getAttribute('aria-checked') === 'true'), 'Team is enabled')
    await tap('.session-composer .neo-model')
    await ui(observe, sessionId)
    await tap('.session-composer .composer-approval-trigger')
    await tap('.composer-approval-menu [role="menuitemradio"][aria-label="寫入或執行前詢問"]')
    await wait(() => ui((question) => {
      const mode = document.querySelector('.session-composer .composer-approval-trigger:enabled')
      const input = document.querySelector('.session-composer .composer-input:enabled')
      if (!input || mode?.ariaLabel !== '核準模式 · 寫入或執行前詢問') return false
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, question)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }, question), '套用 ask-changes')
    await tap('.session-composer button[aria-label="送出訊息"]')
  }
  async function state() {
    const data = await ui(() => window.delegateAudit)
    check(!data.failed && !data.early && !data.manual && data.cards.length === 1 && data.clicks <= 1,
      '核准次數、手動分工狀態或回合結果不符')
    return data
  }
  async function capture(name) {
    await ui(async () => {
      await document.fonts.ready
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))
    })
    await pause(100)
    const image = await web.capturePage()
    check(!image.isEmpty(), '工作台截圖空白')
    await fs.writeFile(path.join(folder, name), image.toPNG(), { flag: 'wx' })
  }
  return { ui, request, wait, tap, send, state, capture }
}

const recordsOf = (state, type) => state.records.filter(({ fact }) => fact.type === type)

function verifyProposal(state) {
  const [card] = state.cards
  const input = recordsOf(state, 'input/admitted')[0]?.fact
  const requests = recordsOf(state, 'tool/request')
  check(!state.clicks && !recordsOf(state, 'tool/approval').length && input?.text === question &&
    input.approval === 'ask-changes' && onLeader(input.binding), '未以指定模式從主會話提出分工')
  check(card.tool === 'start_team' && card.callId === 'delegate' && card.effect === 'execute' &&
    card.policy === 'ask-changes' && card.repeatable === false && card.confirmEachCall === true &&
    card.proposalRef === null && onLeader(card.parentModel) && equal(JSON.parse(card.argumentsJson), { tasks }),
    '核准卡的工具、範圍或權限不符')
  check(card.inputId === input.inputId && card.start === recordsOf(state, 'turn/start')[0]?.revision &&
    requests.length === 2 && card.request === requests[1].revision, '核准卡未對應原始主回合')
  const version = card.modelWork?.tasks?.[0]?.files?.[0]?.version
  check(typeof version === 'string' && version.trim(), '核准卡缺少檔案版本')
  check(equal(card.modelWork, {
    kind: 'team', ...leader,
    tasks: tasks.map((task) => ({ ...task, files: [{ ...file, version }], selection: leader, protocol })),
  }), '核准卡的模型、依賴或檔案範圍不符')
  const { inputId, start, request, callId } = card
  return { parent: { inputId, start, request, callId }, version }
}

function verifyConversation(state, parent, test) {
  const decisions = recordsOf(state, 'tool/approval')
  const sameCall = (fact) => Object.keys(parent).every((key) => parent[key] === fact[key])
  check(state.clicks === 1 && decisions.length === 1 && decisions[0].fact.decision === 'allow' &&
    sameCall(decisions[0].fact), '分工未經唯一一次允許')
  const results = recordsOf(state, 'tool/result')
  check(recordsOf(state, 'tool/request').length === 2 && results.length === 2 &&
    results[0].fact.callId === 'discover' && sameCall(results[1].fact) &&
    JSON.parse(results[1].fact.outputPreview).teamId === test.teamId, '分工與工具收據不符')
  const ids = [parent.inputId, 'team-report:' + test.teamId]
  for (const type of ['input/admitted', 'turn/start', 'turn/end'])
    check(equal(recordsOf(state, type).map(({ fact }) => fact.inputId), ids), '主會話未各完成一次受理與整合')
  const [, delivery] = recordsOf(state, 'input/admitted')
  const [first, last] = recordsOf(state, 'turn/end')
  check(delivery.revision > first.revision && delivery.fact.approval === 'ask-all' &&
    onLeader(delivery.fact.binding) && first.fact.answer === progress && last.fact.answer === synthesis,
    '主會話整合順序、模型或結果不符')
  test.verifyReturn(delivery.fact.text)
}

async function verifyJobs(request, team, parent, test) {
  const ids = team.tasks.map((task) => task.jobId)
  check(team.phase === 'completed' && !team.running && team.sourceRevision === null &&
    onLeader(team.leader) && ids.length === 3 && new Set(ids).size === 3, '應僅有三個獨立且已完成的工作')
  for (const [i, task] of team.tasks.entries()) {
    const expected = tasks[i]
    check(task.id === expected.id && task.role === expected.role && task.brief === expected.brief &&
      equal(task.files, expected.files) && equal(task.dependsOn, expected.dependsOn) &&
      task.permission === (i === 2 ? 'review' : 'read') && task.protocol === protocol && onLeader(task.selection),
      '實際角色、內容或權限不符')
    check(task.attempt === 1 && task.status === 'completed' && task.receipt?.status === 'completed' &&
      task.receipt.operationId === task.operationId &&
      (i === 2 ? task.receipt.approved === true : task.receipt.evidence === test.evidence[i]),
      '工作收據或複核結論不符')
    const job = await request('job', { id: task.jobId })
    check(job.id === task.jobId && job.birth === team.birth && job.trigger === 'approved-tool' &&
      equal(job.parentCall, parent) && job.status === 'completed' && onLeader(job.binding) &&
      job.sources.length === 1 && job.sources[0].path === file.path && job.sources[0].bytes === file.bytes &&
      job.sources[0].version === test.approvedVersion &&
      job.result.text === (i === 2 ? test.verdict : members[i].answer), '子工作不屬於本次核准或結果不符')
  }
  const usage = await request('usage/requests')
  const children = usage.rows.filter((r) => r.purpose === 'review')
  const main = usage.rows.filter((r) => r.purpose === 'turn')
  const returned = main.filter((r) => r.inputId === 'team-report:' + team.id)
  check(usage.totalRequests === 7 && usage.rows.length === 7 && usage.unconfirmedJobs === 0 &&
    usage.rows.every((r) => onLeader(r) && r.attempts.length === 1) &&
    main.filter((r) => r.inputId === parent.inputId).length === 3 &&
    returned.length === 1 && returned[0].outcome === 'end' &&
    children.length === 3 && ids.every((id) => children.some((r) => r.inputId === id && r.outcome === 'end')),
    '用量紀錄應有四次主請求與三次子請求')
  return usage.totalRequests
}

async function verify(win, test, peer, folder, mode) {
  win.setContentSize(1440, 1020)
  const page = renderer(win, test, folder)
  const { ui, wait, request } = page
  const count = (expected) => {
    test.healthy()
    check(peer.calls.length === expected && test.calls.length === expected, '模型請求總數不符')
    return expected
  }
  await page.send()
  const build = await ui(async () => {
    const { mode, electron, node, packaged, source } = (await window.neo.request('bootstrap')).build
    return { mode, electron, node, packaged, source }
  })
  check(build.mode === mode && build.packaged === (mode === 'portable'), '桌面版本與指定模式不符')
  await wait(() => ui(() => window.delegateAudit.cards.length), '分工核准通知')
  const before = await page.state()
  const { parent, version } = verifyProposal(before)
  await wait(() => ui(approvalVisible, members, { ...file, version }), '核准卡、三個角色、檔案版本與計費提示')
  await page.capture(screenshots[0])
  check(equal(await request('team/list'), []), '允許前已建立團隊')
  const early = await request('usage/requests', { purpose: 'review' })
  check(early.totalRequests === 0 && early.unconfirmedJobs === 0 && !early.rows.length, '允許前已有子工作用量')
  const requests = { beforeApproval: count(2), childrenBeforeApproval: early.totalRequests }
  await page.tap('.neo-approval-request .neo-permission-allow')
  test.approve(version)

  async function teamAt(statuses) {
    return wait(async () => {
      const teams = await request('team/list')
      const team = teams[0]
      check(teams.length === 1 && team.id === test.teamId && team.birth === before.cards[0].birth,
        '團隊與核准會話不符')
      return equal(team.tasks.map((t) => t.status), statuses) && team
    }, statuses.join(' / '))
  }

  // Keep both workers pending until the original turn ends. This exercises the idle leader return.
  await wait(async () => test.calls.length === 5 &&
    recordsOf(await page.state(), 'turn/end')[0]?.fact.answer === progress, '兩項平行工作與主回合受理')
  await teamAt(['claimed', 'claimed', 'pending'])
  requests.parallel = count(5)
  test.finishReader(0)
  await teamAt(['completed', 'claimed', 'pending'])
  requests.oneReceipt = count(5)
  test.finishReader(1)
  await wait(() => test.calls.includes('reviewer'), '獨立複核')
  const reviewing = await teamAt(['completed', 'completed', 'claimed'])
  requests.review = count(6)
  test.finishReview(reviewing)

  await wait(async () => recordsOf(await page.state(), 'turn/end').length === 2, '主會話完成整合')
  if (await ui(() => document.querySelector('.neo-progress-stack')?.hidden)) await page.tap('.neo-progress-toggle')
  await wait(() => ui((question, synthesis, members) => {
    const matches = (role, text) => [...document.querySelectorAll('.timeline .timeline-' + role)]
      .filter((el) => el.getClientRects().length && el.textContent.includes(text)).length
    const rows = [...document.querySelectorAll('.neo-progress-stack [aria-label="子代理"] > button')]
    return !document.querySelector('.neo-approval-request, .neo-manual-team[open]') &&
      matches('user', question) === 1 && matches('assistant', synthesis) === 1 &&
      rows.length === 3 && members.every(({ label }) => rows.some((row) => row.getClientRects().length &&
        row.querySelector('span')?.textContent === label + ' · book' && row.querySelector('small')?.textContent === '已完成'))
  }, question, synthesis, members), '原對話的整合回覆與三個已完成的角色')
  await page.tap('.neo-team-toggle')
  await wait(() => ui(() => {
    const panel = document.getElementById('neo-session-team')
    return panel && getComputedStyle(panel).position === 'absolute' &&
      panel.querySelectorAll('.neo-team-run .neo-member').length === 3 &&
      !panel.querySelector('form, [role=switch], .neo-team-primary, .neo-manual-team')
  }), '唯讀團隊浮窗')
  await page.tap('.neo-team-run button.neo-member')
  await wait(() => ui(() => !document.querySelector('.neo-team-float') && !!document.querySelector('.neo-agent-page .neo-member-result')), '右側分頁顯示已交回的團隊結果')
  await page.capture(screenshots[1])
  const team = await teamAt(['completed', 'completed', 'completed'])
  requests.recorded = await verifyJobs(request, team, parent, test)
  const state = await page.state()
  verifyConversation(state, parent, test)
  requests.total = count(7)
  return {
    mode, build, sessionId, leader, file: { ...file, versionMatched: true }, screenshots,
    approval: { policy: before.cards[0].policy, cards: state.cards.length, clicks: state.clicks, manual: state.manual },
    requests, order: test.calls,
    tasks: team.tasks.map(({ role, permission, status, attempt }) => ({ role, permission, status, attempt })),
    review: { matchedReceipts: test.evidence.length, approved: team.tasks[2].receipt.approved },
    integrations: test.calls.filter((kind) => kind === 'synthesis').length,
  }
}

async function run(app, folder) {
  const {
    IH_NEO_QA_MODE: mode, IH_NEO_QA_SOURCE: root, IH_CONFIG_DIR: cfg,
    IH_NEO_DESKTOP_HOME: profile, IH_NEO_HOME: home,
  } = process.env
  const { values } = parseArgs({
    args: process.argv.slice(process.defaultApp ? 2 : 1),
    options: {
      workspace: { type: 'string' }, session: { type: 'string' },
      'ih-profile': { type: 'string' }, model: { type: 'string' },
    },
  })
  check(['dev', 'portable'].includes(mode) && path.isAbsolute(folder) && path.isAbsolute(root) &&
    path.resolve(profile) === path.resolve(folder, 'profile') && path.resolve(home) === path.resolve(folder, 'state') &&
    path.resolve(cfg) === path.resolve(folder, 'settings') && path.resolve(values.workspace) === path.resolve(folder, '../books') &&
    values.session === sessionId && values['ih-profile'] === leader.profile && values.model === leader.model &&
    !process.env.IH_NEO_BASE_URL, '需要隔離的 delegate-ui 唯讀環境')
  // Refuse to reuse an existing profile, settings or session state.
  for (const dir of [profile, home, cfg]) require('node:fs').mkdirSync(dir)
  app.setPath('userData', profile)
  check(await fs.readFile(path.join(values.workspace, file.path), 'utf8') === readme, '需要合成月結資料')

  const test = scenario()
  const { startLocalModels } = await import(pathToFileURL(path.join(root, 'audit/local-model-server.mjs')))
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 31, completion_tokens: 8 }),
    handleTool: (packet) => test.handle(packet),
    onError: (error) => test.fail(error),
  })
  let proof
  try {
    const origin = new URL(peer.baseUrl)
    check(origin.protocol === 'http:' && origin.hostname === '127.0.0.1', '僅允許本機合成模型')
    const control = {
      displayName: '對帳組', protocol: 'openai-completions', baseURL: peer.baseUrl,
      apiKeyEnv: 'QA_DELEGATE_FIXTURE', models: [{ id: 'book', name: 'book', contextWindow: 32768 }],
    }
    const llm = { providers: { control }, defaultModel: leader }
    await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
    await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({
      refs: { QA_DELEGATE_FIXTURE: 'synthetic-delegate-only' },
    }), { flag: 'wx' })

    const ready = new Promise((resolve, reject) => {
      app.once('browser-window-created', (_, win) => {
        const web = win.webContents
        web.setBackgroundThrottling(false)
        web.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
          ({ url }, callback) => {
            const cancel = new URL(url).origin !== origin.origin
            if (cancel) test.fail(new CheckFailed('已阻擋非測試連線'))
            callback({ cancel })
          })
        web.once('did-fail-load', () => reject(new CheckFailed('工作台載入失敗')))
        web.once('did-finish-load', () => setImmediate(() => resolve(win)))
      })
    })
    require(mode === 'portable' ? './src/main.cjs' : path.join(root, 'apps/desktop/src/main.cjs'))
    proof = await verify(await ready, test, peer, folder, mode)
  } finally {
    test.stop()
    await peer.close()
  }
  test.healthy()
  check(peer.calls.length === proof.requests.total, '整合後仍有模型請求')
  await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' })
}

if (process.versions.electron) {
  const { app } = require('electron')
  const folder = process.env.IH_NEO_QA_FOLDER
  run(app, folder)
    .catch((error) => fs.writeFile(path.join(folder, 'error.txt'), safeError(error), { flag: 'wx' }))
    .then(() => app.quit(), () => app.exit(1))
} else if (require.main === module) {
  throw new Error('請透過 Electron 工作台稽核執行 delegate')
} else {
  // Importing under Node permits in-memory checks without starting Electron or writing a profile.
  module.exports = { scenario, approvalVisible, verifyProposal, verifyConversation, verifyJobs,
    members, tasks, file, readme, leader, protocol, question, progress, synthesis }
}

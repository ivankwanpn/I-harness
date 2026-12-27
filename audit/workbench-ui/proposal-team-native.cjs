// check-workbench-ui.mjs supplies the isolated books project and --propose session.
const { app } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { isDeepStrictEqual: equal, parseArgs } = require('node:util')
const {
  IH_NEO_QA_FOLDER: folder, IH_NEO_QA_SOURCE: root, IH_NEO_QA_MODE: mode,
  IH_CONFIG_DIR: cfg, IH_NEO_DESKTOP_HOME: profile, IH_NEO_HOME: home,
} = process.env
// The portable runner copies only the native entry. Load both fixtures from the same QA source.
const {
  file, oldText, newText, readme, bytes, question, answer, brief, members, check, safeError, scenario,
} = require(path.join(root, 'audit/workbench-ui/team-probe.cjs'))
const sessionId = 'proposal-team-ui'
const secondBrief = '再檢查一次 README 的四月結帳日寫法。'
const test = scenario()
const peers = [], screenshots = []
let isolated = false, gate

function healthy() {
  test.healthy()
  check(!gate?.expired(), 'Review hold expired')
}
function count(n) {
  healthy()
  const total = peers.reduce((sum, peer) => sum + peer.calls.length, 0)
  check(total === n && test.calls.length === n, 'Unexpected request count')
  return total
}

async function configure() {
  Object.assign(process.env, {
    IH_NEO_API_KEY: '', IH_NEO_PROTOCOL: '', IH_NEO_MODEL: '', QA_PROPOSAL_TEAM: 'synthetic-only',
  })
  const { startLocalModels } = await import(pathToFileURL(path.join(root, 'audit/local-model-server.mjs')))
  const llm = { providers: {}, defaultModel: { provider: 'control', model: 'book' } }
  for (const { profile, provider, model } of members) {
    const peer = await startLocalModels({
      handleTool: (packet) => test.reply(profile, packet),
      usage: () => ({ prompt_tokens: 31, completion_tokens: 12 }),
    })
    peers.push(peer)
    check(new URL(peer.baseUrl).hostname === '127.0.0.1', 'Loopback required')
    llm.providers[profile] = {
      displayName: provider, protocol: 'openai-completions', baseURL: peer.baseUrl,
      apiKeyEnv: 'QA_PROPOSAL_TEAM', models: [{ id: model, name: model, contextWindow: 32768 }],
    }
  }
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
}

function renderer(win) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const request = (kind, args = {}) =>
    ui((kind, params) => window.neo.request(kind, params), kind, { sessionId, ...args })
  async function wait(read, label) {
    const end = Date.now() + 20000
    do {
      healthy()
      const value = await read()
      if (value) return value
      await pause(60)
    } while (Date.now() < end)
    check(false, 'Timed out waiting for ' + label)
  }
  const tap = (selector, label = null) => wait(() => ui((selector, label) => {
    const el = [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length &&
      !el.disabled && (label === null || (el.querySelector('strong') ?? el).textContent.trim() === label))
    if (!el) return false
    el.scrollIntoView({ block: 'nearest' })
    el.click()
    return true
  }, selector, label), label ?? selector)
  const fill = (selector, value) => wait(() => ui((selector, value) => {
    const el = document.querySelector(selector)
    if (!el?.getClientRects().length || el.disabled) return false
    el.focus()
    const type = el instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement
    Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }, selector, value), selector)
  async function capture(name, selector) {
    await ui(async (selector) => {
      document.querySelector(selector).scrollIntoView({ block: 'center' })
      await document.fonts.ready
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    }, selector)
    const image = await win.webContents.capturePage()
    check(!image.isEmpty(), 'Empty screenshot')
    await fs.writeFile(path.join(folder, name), image.toPNG(), { flag: 'wx' })
    screenshots.push(name)
  }
  return { ui, request, wait, tap, fill, capture }
}

async function openTeam({ ui, tap, fill, wait, request }) {
  await fill('.session-composer .composer-input', question)
  await ui((sessionId, answer) => {
    const state = window.proposalProbe = { jobs: new Set(), turns: [] }
    state.off = window.neo.onEvent((event) => {
      if (event.sessionId !== sessionId) return
      if (event.type === 'job') state.jobs.add(event.job.id)
      if (event.type !== 'committed') return
      const fact = event.record.fact
      if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type))
        state.turns.push(fact.type === 'turn/end' && fact.answer === answer)
    })
    return true
  }, sessionId, answer)
  await tap('.session-composer button[aria-label="送出訊息"]')
  await wait(() => ui((answer) => {
    const { turns } = window.proposalProbe
    return turns.length === 1 && turns[0] &&
      document.querySelector('.timeline .timeline-assistant')?.textContent.includes(answer) &&
      !!document.querySelector('.session-composer button[aria-label="送出訊息"]')
  }, answer), 'committed opening answer')
  const parent = await request('review')
  check(parent.source === 'proposal' && parent.revision && parent.files.length === 0, 'Expected a clean Git proposal')
  await tap('.neo-team-toggle')
  await wait(() => ui(() => document.querySelector('.neo-team-float .neo-team-empty') &&
    !document.querySelector('.neo-manual-team, .neo-team-primary')), 'read-only proposal history')
  return parent.revision
}

// Seed archived proposal work via the isolated host. No dispatch, role editing,
// adoption or permission controls belong to the observational Team popup.
async function preview({ request }, revision, task) {
  const definition = {
    id: task === brief ? 'april' : 'april-again',
    leader: { profile: members[0].profile, model: members[0].model },
    overrides: { reviewer: { profile: members[1].profile, model: members[1].model } },
    accessByRole: { implementer: 'propose', reviewer: 'review' },
    policy: { concurrency: 2, requireReview: true },
    tasks: members.map((m, i) => ({
      id: m.id, role: m.id, brief: task, files: [file], dependsOn: i ? ['implementer'] : [],
    })),
  }
  const preview = await request('team/preview', { definition })
  check(preview.revision === revision && preview.tasks.length === 2 && preview.policy.requireReview &&
    preview.tasks.every((row, i) => {
      const member = members[i]
      const role = preview.roles[member.id]
      return row.brief === task && row.sources[0]?.path === file && row.sources[0]?.bytes === bytes &&
        row.permission === member.permission && role.selection.profile === member.profile &&
        role.selection.model === member.model && role.protocol === 'openai-compatible' &&
        equal(row.dependsOn, definition.tasks[i].dependsOn)
    }), 'Wrong task, file scope, review destination or source')
  return { definition, digest: preview.digest }
}

async function result({ ui, tap, wait }, parent, pending) {
  const overview = async () => {
    if (!await ui(() => Boolean(document.querySelector('.neo-team-float')))) await tap('.neo-team-toggle')
    await wait(() => ui((members, pending) => {
      const cards = document.querySelectorAll('.neo-team-run')
      const card = cards[0]
      if (cards.length !== 1 || !card.getClientRects().length || card.querySelector('form, .neo-member-result')) return false
      const rows = card.querySelectorAll('button.neo-member')
      return rows.length === 2 && card.querySelector('.neo-team-kicker span')?.textContent.trim() ===
          (pending ? '進行中 1 / 2 · 已完成 1 / 2 項任務' : '已完成 2 / 2 項任務') &&
        members.every(({ label, model }, i) => {
          const row = rows[i]
          return row.querySelector('.neo-agent-label')?.textContent === label + ' · ' + model &&
            row.querySelector('.neo-agent-state')?.textContent === (i && pending ? '執行中' : '已完成')
        })
    }, members, pending), 'read-only proposal team summary')
  }
  for (const [index, member] of members.entries()) {
    await overview()
    await tap('.neo-team-run button.neo-member:nth-of-type(' + (index + 1) + ')')
    await wait(() => ui((member, brief, parent, pending, index) => {
      const page = document.querySelector('.neo-agent-page')
      if (!page?.textContent.includes(brief) || !page.querySelector('.neo-member-route')?.textContent.includes(member.provider)) return false
      const adoption = pending ? '尚未通過複核' : '待你採納 · 父提案 ' + parent.slice(0, 10)
      return index === 0 ? page.querySelector('.neo-team-adoption')?.textContent === adoption :
        pending || page.textContent.includes('複核通過')
    }, member, brief, parent, pending, index), pending ? 'review required' : 'approved, awaiting adoption')
  }
  await overview()
}

// Check the live parent independently of the version printed on the team card.
async function unchanged({ request }, parent) {
  const current = await request('review')
  check(current.source === 'proposal' && current.revision === parent && current.files.length === 0 &&
    !current.skippedNames, 'Parent proposal changed without adoption')
}

async function inspect(page, parent, pending) {
  const { request, wait } = page
  const team = await wait(async () => {
    const list = await request('team/list')
    check(list.length === 1, 'Expected a single team')
    return !pending && list[0].running ? false : list[0]
  }, 'team settlement')
  check(team.running === pending && team.phase === (pending ? 'active' : 'completed') &&
    team.sourceRevision === parent && team.policy.requireReview && team.tasks.length === 2,
    'Unexpected team state or source')
  const [edit, review] = team.tasks
  check(edit.jobId !== review.jobId && edit.operationId !== review.operationId &&
    equal(edit.dependsOn, []) && equal(review.dependsOn, ['implementer']), 'Not an independent review')
  for (const [i, task] of team.tasks.entries()) {
    const m = members[i], active = pending && i === 1
    check(task.id === m.id && task.role === m.id && task.permission === m.permission &&
      team.roles[m.id].access === m.access && task.brief === brief && equal(task.files, [file]) &&
      task.selection.profile === m.profile && task.selection.model === m.model,
      'Wrong role, permission or scope')
    check(task.jobId && task.operationId && task.attempt === 1 && task.status === (active ? 'claimed' : 'completed') &&
      (active ? !task.receipt : task.receipt?.operationId === task.operationId && task.receipt.status === 'completed'),
      'Missing or repeated task')
    const job = await request('job', { id: task.jobId })
    check(job.id === task.jobId && job.kind === 'review' && job.trigger === 'operator' &&
      job.revision === parent && job.binding.profile === m.profile && job.binding.model === m.model &&
      job.status === (active ? 'running' : 'completed') && !job.stopRequested, 'Wrong worker receipt')
    if (i === 0) {
      const suggestion = job.result.suggestion
      check(job.purpose === 'coding' && suggestion.revision === test.review.target &&
        suggestion.count === 1 && equal(suggestion.files, [file]) && equal(task.receipt.proposedFiles, [file]) &&
        task.receipt.evidence === test.review.evidence && !task.receipt.approved, 'Unmatched child suggestion')
    } else {
      check(job.purpose !== 'coding' && !job.result?.suggestion &&
        (active || (task.receipt.approved === true && job.result.text === test.review.verdict)),
        'Reviewer edited or did not approve the original receipt')
    }
  }
  const id = edit.jobId
  const p = await request('coding/preview', { id })
  check(p.revision === parent && p.parentRevision === parent && p.target === test.review.target &&
    p.files.length === 1 && p.files[0].path === file && p.files[0].status === 'M' &&
    !p.applied && !p.stale && (pending ? p.teamReviewRequired === true : !p.teamReviewRequired) &&
    /^[a-f0-9]{64}$/.test(p.digest),
    'Unexpected adoption state')
  if (pending) {
    const detail = await request('coding/detail', { id, digest: p.digest, path: file })
    const lines = detail.diff.split(/\r?\n/)
    const hunk = lines.findIndex((line) => line.startsWith('@@ '))
    const changes = lines.slice(hunk + 1).filter((line) => /^[+-]/.test(line))
    check(detail.source === 'proposal' && detail.path === file && detail.revision === p.target &&
      hunk >= 0 && equal(changes, ['-' + oldText, '+' + newText]), 'Wrong child diff')
  }
  await unchanged(page, parent)
  return { id: team.id, revision: team.revision, tasks: team.tasks, digest: p.digest }
}

async function revoke({ tap, ui, wait, request }, preview) {
  await tap('.session-composer .composer-approval-trigger')
  await tap('.composer-approval-manage')
  const box = '.neo-chat-permissions .neo-setting-row input[type="checkbox"]'
  await wait(() => ui((box) => {
    const el = [...document.querySelectorAll(box)].find((input) =>
      input.closest('label')?.textContent.includes('允許後續訊息編輯此提案'))
    if (!el?.getClientRects().length || el.disabled || !el.checked) return false
    el.scrollIntoView({ block: 'center' })
    el.click()
    return true
  }, box), 'enabled proposal permission')
  await wait(() => ui((box) => [...document.querySelectorAll(box)].some((el) =>
    el.closest('label')?.textContent.includes('允許後續訊息編輯此提案') && !el.checked && !el.disabled &&
    [...el.closest('.neo-pref-group').querySelectorAll('.neo-pref-facts dt')].some(label =>
      label.textContent.trim() === '模型寫入範圍' && label.nextElementSibling?.textContent.trim() === '唯讀')),
    box), 'revocation')
  await tap('.neo-chat-permissions header button')
  const refused = await request('team/start', preview).then(() => false,
    (error) => error.message.includes('PROPOSAL_WRITES_DISABLED'))
  check(refused, 'Revoked proposal should no longer accept the original preview')
}

async function verify(win) {
  win.setContentSize(1440, 1020)
  const page = renderer(win)
  const parent = await openTeam(page)
  const requests = { opening: count(1) }
  const planned = await preview(page, parent, brief)
  check((await page.request('team/list')).length === 0, 'Preview dispatched work')
  requests.preview = count(1)

  gate = peers[1].holdNextEnd(60000)
  test.start(parent)
  await page.request('team/start', planned)
  await page.wait(() => test.review, 'review of the child edit')
  await result(page, parent, true)
  await page.capture('proposal-team-pending.png', '.neo-team-float')
  const held = await inspect(page, parent, true)
  requests.reviewing = count(3)
  gate.release()
  await result(page, parent, false)
  const done = await inspect(page, parent, false)
  const ids = done.tasks.map((t) => t.jobId)
  check(held.id === done.id && held.digest === done.digest && held.tasks.every((t, i) =>
    t.jobId === ids[i] && t.operationId === done.tasks[i].operationId), 'Review replaced a task or suggestion')
  await page.capture('proposal-team-approved.png', '.neo-team-float')
  requests.approved = count(3)

  const second = await preview(page, parent, secondBrief)
  requests.secondPreview = count(3)
  await revoke(page, second)
  await result(page, parent, false)
  await page.capture('proposal-team-revoked.png', '.neo-team-float')
  check(equal(await inspect(page, parent, false), done), 'Revocation changed the completed team')
  check(await page.ui((ids) => {
    const { jobs, turns, off } = window.proposalProbe
    off()
    return turns.length === 1 && turns[0] && jobs.size === 2 && ids.every((id) => jobs.has(id))
  }, ids), 'Unexpected additional work')
  requests.revoked = count(3)
  return {
    mode, sessionId, screenshots, requests, order: test.calls,
    tasks: done.tasks.map(({ role, permission, attempt, status }) => ({ role, permission, attempt, status })),
    review: { approved: done.tasks[1].receipt.approved, matchedEdits: 1, adopted: false, parentUnchanged: true },
    revoked: { rejected: 'PROPOSAL_WRITES_DISABLED', jobs: ids.length },
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(process.defaultApp ? 2 : 1),
    options: {
      workspace: { type: 'string' }, session: { type: 'string' }, propose: { type: 'boolean' },
      'ih-profile': { type: 'string' }, model: { type: 'string' },
    },
  })
  const workspace = path.resolve(values.workspace)
  check(['dev', 'portable'].includes(mode) && path.isAbsolute(root) && path.isAbsolute(folder) &&
    path.resolve(cfg) === path.resolve(folder, 'settings') && path.resolve(home) === path.resolve(folder, 'state') &&
    path.resolve(profile) === path.resolve(folder, 'profile') && workspace === path.resolve(folder, '../books') &&
    path.basename(path.dirname(folder)).startsWith('neo-workbench-ui-') &&
    values.session === sessionId && values.propose && values['ih-profile'] === 'control' && values.model === 'book' &&
    !process.env.IH_NEO_BASE_URL, 'Expected isolated proposal-team-ui fixture')
  isolated = true
  app.setPath('userData', profile)
  const source = path.join(workspace, file)
  const stat = await fs.lstat(source)
  check(stat.isFile() && stat.size === bytes && (await fs.readFile(source, 'utf8')) === readme,
    'Expected synthetic ledger')
  await configure()
  const ready = new Promise((resolve) => {
    app.once('browser-window-created', (_, win) => {
      win.webContents.setBackgroundThrottling(false)
      win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))
    })
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(root, 'apps/desktop/src/main.cjs'))
  const proof = await verify(await ready)
  check((await fs.readFile(source, 'utf8')) === readme, 'Synthetic working file changed')
  count(3)
  await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' })
}

main()
  .catch(async (error) => {
    if (isolated) await fs.writeFile(path.join(folder, 'error.txt'), safeError(error), { flag: 'wx' })
    else process.exitCode = 1
  })
  .finally(async () => {
    gate?.release()
    await Promise.allSettled(peers.map((peer) => peer.close()))
    app.quit()
  })

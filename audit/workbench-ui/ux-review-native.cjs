// Use real proposal commits, host receipts and the production renderer. The
// worktree is a disposable repository created by check-workbench-ui.mjs.
const { app } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')

const dir = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const config = process.env.IH_CONFIG_DIR
const sessionId = 'ux-review'
const workspace = path.join(dir, 'books')
const ledger = 'docs/ledger.txt'
const notes = 'docs/closing.md'
const prompts = ['建立四月月結摘要及一千一百筆對帳明細。', '更正原明細中兩筆相隔較遠的交易，保留摘要。']
const numbers = [463, 552, 651]
const query = 'apr.[4]'
const entry = n => String(n).padStart(4, '0') + '  HKD ' + (100 + n) +
  (numbers.includes(n) ? '  ' + (n === numbers[1] ? query : query.toUpperCase()) + ' 核對' : '')
const corrected = n => String(n).padStart(4, '0') + '  HKD ' + (102 + n) + '  更正後'
const firstPatch = [
  '*** Begin Patch', '*** Add File: ' + notes, '+# 四月月結', '+核對日期為四月三十日。',
  '*** Add File: ' + ledger, ...Array.from({ length: 1100 }, (_, i) => '+' + entry(i + 1)),
  '*** End Patch',
].join('\n')
const secondPatch = [
  '*** Begin Patch', '*** Update File: ' + ledger,
  ...[numbers[0], numbers[2]].flatMap(n => ['@@', '-' + entry(n), '+' + corrected(n)]),
  '*** End Patch',
].join('\n')
const packets = [], commits = [], issues = []
let server, base

function respond({ body, result, offered }) {
  const prompt = body.messages.findLast(row => row.role === 'user')?.content
  packets.push(result?.id ?? 'prompt')
  const step = packets.length
  assert.equal(prompt, prompts[step <= 3 ? 0 : 1])
  if (step === 1) {
    assert(offered.includes('read_file'))
    return { tool: 'read_file', id: 'base', args: { path: 'README.md' } }
  }
  if (step === 2) {
    assert.equal(result.id, 'base')
    const read = JSON.parse(result.content)
    assert.equal(read.path, 'README.md')
    base = read.revision
    assert.match(base, /^[a-f0-9]{40,64}$/)
    assert(offered.includes('apply_patch'))
    return { tool: 'apply_patch', id: 'patch-one', args: { revision: base, input: firstPatch } }
  }
  if (step === 4) {
    assert(!result)
    assert(offered.includes('apply_patch'))
    const first = commits[0]
    const version = first.changes.find(change => change.path === ledger).after.version
    return { tool: 'apply_patch', id: 'patch-two',
      args: { revision: first.revision, versions: { [ledger]: version }, input: secondPatch } }
  }
  assert(step === 3 || step === 5, 'Unexpected model request ' + step)
  assert.equal(result.id, step === 3 ? 'patch-one' : 'patch-two')
  const receipt = JSON.parse(result.content)
  assert.equal(receipt.parent, commits.at(-1)?.revision ?? base)
  assert.match(receipt.revision, /^[a-f0-9]{40,64}$/)
  assert.notEqual(receipt.revision, receipt.parent)
  assert.match(receipt.operation, /^[a-f0-9]{64}$/)
  assert.deepEqual(receipt.changes.map(change => change.path).sort(), step === 3 ? [notes, ledger] : [ledger])
  commits.push(receipt)
  return { text: step === 3 ? '已建立摘要及對帳明細。' : '已更正第 463 和 651 筆交易。' }
}

async function wait(label, check) {
  const end = Date.now() + 16000
  do {
    if (issues.length) throw Error(issues.join(' | '))
    const found = await check()
    if (found) return found
    await delay(60)
  } while (Date.now() < end)
  throw Error('Missing ' + label)
}

const panel = '.neo-turn-review'
const lines = panel + ' .neo-reviewed-diff .neo-review-lines'
const field = lines + ' .neo-diff-step input[type=search]'
const find = lines + ' .neo-diff-find'
const collapse = 'button[aria-label="收合右側欄"]'
const composer = '.session-composer textarea.composer-input'

async function exercise(win) {
  const web = win.webContents
  const ui = (fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const frame = () => ui(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
  const rpc = (kind, args = {}) => ui((kind, params) => window.neo.request(kind, params),
    kind, { sessionId, ...args })
  const click = async selector => {
    await wait(selector, () => ui(s => {
      const el = [...document.querySelectorAll(s)].find(node => !node.disabled && node.getClientRects().length)
      if (!el) return false
      el.scrollIntoView({ block: 'nearest' })
      el.click()
      return true
    }, selector))
    await frame()
  }
  const write = async (selector, text) => {
    await ui((s, value) => {
      const input = document.querySelector(s)
      if (!input || input.disabled) throw Error('No editable field ' + s)
      input.focus({ preventScroll: true })
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, selector, text)
    await frame()
  }
  const key = async (selector, key, modifiers = {}) => {
    const handled = await ui((s, key, args) => {
      const target = document.querySelector(s)
      if (!target) throw Error('Missing key target ' + s)
      target.focus({ preventScroll: true })
      return !target.dispatchEvent(new KeyboardEvent('keydown', {
        key, code: key === 'f' ? 'KeyF' : key, ...args, bubbles: true, cancelable: true,
      }))
    }, selector, key, modifiers)
    assert(handled, 'Unhandled ' + key)
    await frame()
  }
  const captures = []
  const capture = async name => {
    await frame()
    const image = await web.capturePage()
    assert(!image.isEmpty())
    await fs.writeFile(path.join(dir, name + '.png'), image.toPNG())
    captures.push(name + '.png')
  }
  const ready = () => wait('idle composer', () => ui(s => {
    const field = document.querySelector(s)
    return field && !field.disabled && !field.value &&
      document.querySelector('.session-composer [data-action=composer-primary]')?.ariaLabel === '送出訊息'
  }, composer))
  win.setContentSize(1280, 850)
  await ready()
  const boot = await ui(() => window.neo.request('bootstrap'))
  assert(boot.propose && boot.initialSession === sessionId)
  assert.equal(path.relative(await fs.realpath(workspace), boot.workspace), '')
  await ui(id => {
    window.reviewQA = []
    window.reviewReceipts = { admissions: [], events: [] }
    window.neo.onEvent(event => {
      if (event.sessionId !== id || event.type !== 'committed') return
      const { type } = event.record.fact
      window.reviewQA.push(type)
      if (type === 'input/admitted')
        window.reviewReceipts.admissions.push({ birth: event.birth, proposal: event.proposalRef })
      if (type === 'turn/start' || type === 'tool/result') window.reviewReceipts.events.push(event.record)
    })
  }, sessionId)
  for (const [i, prompt] of prompts.entries()) {
    await ready()
    await write(composer, prompt)
    await click('.session-composer [data-action=composer-primary][aria-label="送出訊息"]')
    await wait('committed turn ' + (i + 1), () => ui(n => {
      const facts = window.reviewQA
      if (facts.some(type => ['turn/failed', 'turn/stopped', 'turn/interrupted'].includes(type)))
        throw Error('Unexpected terminal state ' + facts.join(','))
      return facts.filter(type => type === 'turn/end').length === n
    }, i + 1))
  }
  await ready()
  assert.deepEqual(packets, ['prompt', 'base', 'patch-one', 'prompt', 'patch-two'])
  assert.equal(commits.length, 2)
  assert.equal(commits[0].ref, commits[1].ref)
  assert.notEqual(commits[0].operation, commits[1].operation)

  // Observe the existing selection. A second open would abort the renderer's
  // pending summary reads even if it selected the exact same conversation.
  const { admissions, events } = await ui(() => window.reviewReceipts)
  assert.equal(admissions.length, 2)
  const [{ birth, proposal }] = admissions
  assert.match(birth, /^[a-f0-9]{64}$/)
  assert.deepEqual(admissions[1], admissions[0])
  assert.equal(proposal, commits[0].ref)
  const cards = () => ui(() => {
    const issue = document.querySelector('.neo-turn-issue')
    if (issue) throw Error('Turn change summary failed: ' + issue.innerText)
    const stats = node => node.querySelector('.neo-diff-stat')?.textContent.replace(/[,\s]/gu, '')
    const rows = [...document.querySelectorAll('.neo-turn-changes')].map(card => ({
      title: card.querySelector('header strong').textContent,
      total: stats(card.querySelector('header')),
      files: [...card.querySelectorAll('.neo-change-file')].map(file =>
        [file.querySelector('span').textContent, stats(file)]),
    }))
    return rows.length === 2 && rows
  })
  const summaries = await wait('both committed change summaries', cards)
  assert.deepEqual(summaries, [
    { title: '已編輯 2 個檔案', total: '+1102−0', files: [[notes, '+2−0'], [ledger, '+1100−0']] },
    { title: '已編輯 1 個檔案', total: '+2−2', files: [[ledger, '+2−2']] },
  ])
  await capture('review-summaries')

  // Compare each filename link with the independent turn/changes response.
  const starts = events.filter(row => row.fact.type === 'turn/start')
  assert.equal(starts.length, 2)
  const turns = []
  for (const [i, start] of starts.entries()) {
    const { inputId } = start.fact
    const anchor = { birth, inputId, start: start.revision }
    const result = events.find(row => row.fact.type === 'tool/result' &&
      row.fact.inputId === inputId && row.toolName === 'apply_patch')
    assert(result && !result.fact.errorCode && result.fact.start === anchor.start)
    assert.deepEqual(result.editTargets.map(t => t.path).sort(), i ? [ledger] : [notes, ledger])
    const data = await rpc('turn/changes', anchor)
    assert.equal(data.parent, commits[i].parent)
    assert.equal(data.revision, commits[i].revision)
    assert.equal(data.statistics.files, i ? 1 : 2)
    assert.equal(data.statistics.insertions, i ? 2 : 1102)
    assert.equal(data.statistics.deletions, i ? 2 : 0)
    const detail = await rpc('turn/changes', { ...anchor, version: data.version, path: ledger })
    assert.equal(detail.version, data.version)
    assert.equal(detail.path, ledger)
    assert(!detail.truncated)
    turns.push({
      ...anchor, revision: data.revision, version: data.version, parent: data.parent, diff: detail.diff,
      row: 'tool:' + result.fact.request + ':' + result.fact.callId,
    })
  }
  assert.notEqual(turns[0].version, turns[1].version)
  for (const n of numbers) assert(turns[0].diff.includes('+' + entry(n)))
  assert(!turns[0].diff.includes('更正後'))
  for (const n of [numbers[0], numbers[2]]) {
    assert(turns[1].diff.includes('-' + entry(n)))
    assert(turns[1].diff.includes('+' + corrected(n)))
  }

  const openStage = async turn => {
    const stage = '.timeline [data-row-id="work:' + turn.inputId + '"] .work-stage-heading'
    await wait('work disclosure', () => ui(s => !!document.querySelector(s), stage))
    if (await ui(s => document.querySelector(s).ariaExpanded !== 'true', stage)) await click(stage)
  }
  const link = (turn, file) => '.timeline [data-row-id="' + turn.row + '"] .neo-recorded-summary ' +
    '.neo-tool-review-link[title="' + file + '"]'
  async function review(turn, file) {
    const selector = link(turn, file)
    await click(selector)
    await wait('exact change for ' + file, () => ui((panel, file, version) => {
      const section = document.querySelector(panel)
      return section?.querySelector('.neo-turn-path')?.textContent === file &&
        section.querySelector('header code')?.title === version &&
        !!section.querySelector('.neo-reviewed-diff .neo-review-lines')
    }, panel, file, turn.parent + ' → ' + turn.revision))
    assert.equal(await ui(s => document.querySelector(s)?.closest('.neo-recorded-summary')
      ?.querySelector('.neo-tool-toggle')?.ariaExpanded, selector), 'false')
  }
  const close = async () => {
    await click(collapse)
    await wait('closed review', () => ui(s => !document.querySelector(s)?.getClientRects().length, panel))
  }
  const backToPreview = async selector => {
    await key(selector, 'Escape')
    await wait('preview focus', () => ui((field, find) =>
      !document.querySelector(field) && document.activeElement === document.querySelector(find), field, find))
  }
  await openStage(turns[0])
  await wait('both verified file links', () => ui((a, b) => [a, b].every(s => {
    const link = document.querySelector(s)
    return link && !link.closest('button button') && link.textContent === link.title
  }), link(turns[0], ledger), link(turns[0], notes)))
  await capture('review-links')
  await review(turns[0], notes)
  assert(await ui(s => document.querySelector(s).textContent.includes('四月月結'), lines))
  await close()
  await review(turns[0], ledger)
  const preview = () => ui(s => {
    const block = document.querySelector(s)
    const rows = [...block.querySelectorAll('[data-lightweight-diff-preview] code')]
    return { omitted: !!block.querySelector('.diff-pagination'), rows: rows.length,
      first: rows[0]?.textContent, last: rows.at(-1)?.textContent,
      hasNeedle: rows.some(el => el.textContent.toLowerCase().includes('apr.[4]')) }
  }, lines)
  const initial = await preview()
  assert(initial.omitted && !initial.hasNeedle && initial.rows > 0 && initial.rows <= 800)
  await capture('review-long-preview')

  const matches = [], quotations = []
  const followUp = '請解釋這兩行的差異，保留草稿。'
  async function inspectQuote(button, expected, position, turn, name) {
    await click(lines + ' ' + button)
    const title = await wait('review excerpt in draft', () => ui(s => {
      const list = document.querySelectorAll('.session-composer .neo-reference-open')
      const editor = document.querySelector(s)
      return list.length === 1 && editor === document.activeElement && list[0].title
    }, composer))
    assert(title.includes(ledger) && title.includes(position) && title.includes(turn.revision.slice(0, 10)), title)
    assert.equal(await ui(s => document.querySelector(s).value, composer), followUp)
    await click('.session-composer .neo-reference-open')
    const shown = await wait('exact excerpt preview', () => ui(() =>
      document.querySelector('.neo-reference-preview pre')?.textContent))
    assert.equal(shown, expected)
    await capture(name)
    await click('.neo-reference-preview .settings-dialog-close')
    await click('.session-composer .neo-reference-remove')
    assert.equal(await ui(s => document.querySelector(s).value, composer), followUp)
    quotations.push({ title, shown })
  }
  async function match(index) {
    const n = numbers[index]
    const result = await wait('marked ledger entry ' + n, () => ui((s, line) => {
      const block = document.querySelector(s)
      const row = block.querySelector('.neo-diff-location [data-current]')
      const mark = row?.querySelector('mark')
      if (!mark || row.querySelector('code').textContent !== line) return
      const box = mark.getBoundingClientRect()
      const scroller = mark.closest('.neo-diff-location')
      const containers = [scroller, block.closest('.neo-reviewed-diff'), block.closest('.neo-turn-review')]
      const visible = containers.every(node => {
        const r = node.getBoundingClientRect()
        return box.top >= r.top - 1 && box.bottom <= r.bottom + 1 &&
          box.left >= r.left - 1 && box.right <= r.right + 1
      }) && box.top >= 0 && box.bottom <= innerHeight && box.width > 0 && box.height > 0
      return {
        visible, width: innerWidth, kind: row.dataset.kind, needle: mark.textContent,
        status: block.querySelector('.neo-diff-step [role=status]').innerText,
        gutter: [...row.querySelectorAll('.zc-diff-gutter > span')].map(el => el.textContent),
        rendered: scroller.querySelectorAll('[data-kind]').length,
        scrollTop: scroller.scrollTop, height: scroller.clientHeight, overflow: getComputedStyle(scroller).overflowY,
        markTop: Math.round(box.top),
      }
    }, lines, '+' + entry(n)))
    assert.equal(result.kind, 'added')
    assert.equal(result.needle, index === 1 ? query : query.toUpperCase())
    assert.equal(result.status, (index + 1) + ' / 3')
    assert.deepEqual(result.gutter, ['', String(n)])
    assert(result.rendered <= 800 && result.visible, 'Search target outside review ' + JSON.stringify(result))
    matches.push(result)
  }
  const search = async () => {
    await key(lines, 'f', { ctrlKey: true })
    await wait('diff search focus', () => ui(s => document.activeElement === document.querySelector(s), field))
    await write(field, query)
    await match(0)
  }
  await search()
  await key(field, 'Enter')
  await match(1)
  await capture('review-middle')
  await key(field, 'Enter', { shiftKey: true })
  await match(0)
  // This value was later corrected. Review must quote the original row even
  // though the same file now contains a different version.
  await write(composer, followUp)
  await inspectQuote('.neo-diff-quote-line', '+' + entry(463), '新第 463 行', turns[0], 'review-quote-original')
  await match(0)
  await key(field, 'F3', { shiftKey: true })
  await match(2)
  await key(field, 'F3')
  await match(0)
  await backToPreview(field)
  assert.deepEqual(await preview(), initial)

  // Language changes use the same local preference and event as the other
  // workbench probes. They must not silently switch to the newer revision.
  win.setContentSize(760, 850)
  await wait('narrow window', () => ui(() => innerWidth < 900))
  for (const [language, name] of [['en', 'Find in diff'], ['zh-Hans', '搜索差异'], ['zh-Hant', '搜尋差異']]) {
    await ui(locale => {
      localStorage.setItem('neo-ui-language-v1', locale)
      window.dispatchEvent(new StorageEvent('storage', { key: 'neo-ui-language-v1' }))
    }, language)
    await wait('localized search ' + language, () => ui((s, name) =>
      document.querySelector(s)?.ariaLabel === name, find, name))
    await search()
    await capture('review-narrow-' + language)
    await backToPreview(field)
  }
  win.setContentSize(1280, 850)
  await wait('wide window', () => ui(() => innerWidth > 1100))
  await close()

  await openStage(turns[1])
  await review(turns[1], ledger)
  const reviewTabs = await wait('distinct labels for the same file', () => ui((file, starts) => {
    const items = [...document.querySelectorAll('.neo-side-tab[data-tool-kind=turn] [role=tab]')]
    if (items.length !== 2) return
    const tabs = items.map(t => ({ label: t.textContent, title: t.title, accessible: t.ariaLabel }))
    return tabs.every(({ label, title, accessible }, i) => label.startsWith('#' + starts[i] + ' · ') &&
      title === accessible && title.endsWith(file)) && tabs
  }, ledger, turns.map(t => t.start)))
  const headers = turns[1].diff.split('\n').filter(line => line.startsWith('@@ '))
  assert.equal(headers.length, 2)
  const newest = await ui(s => [...document.querySelectorAll(s + ' [data-lightweight-diff-preview] code')]
    .map(el => el.textContent), lines)
  for (const n of [numbers[0], numbers[2]]) {
    assert(newest.includes('-' + entry(n)))
    assert(newest.includes('+' + corrected(n)))
  }
  assert(!newest.includes('+' + entry(numbers[1])))
  const hunk = n => wait('hunk ' + n, () => ui((s, header) =>
    document.querySelector(s + ' [data-current] code')?.textContent === header, lines, headers[n]))
  await click(lines + ' .neo-diff-step button[aria-label="下一個差異區段"]')
  await hunk(0)
  await key(lines, 'F3')
  await hunk(1)
  await capture('review-second-hunk')
  await key(lines, 'F3', { shiftKey: true })
  await hunk(0)
  await backToPreview(lines)
  await ui((s, previous, updated) => {
    const code = [...document.querySelectorAll(s + ' .zc-diff code')]
    const first = code.find(el => el.textContent === previous)
    const last = code.find(el => el.textContent === updated)
    first.scrollIntoView({ block: 'center' })
    const selection = window.getSelection()
    const range = document.createRange()
    range.setStart(first.firstChild, 0)
    range.setEnd(last.firstChild, updated.length)
    selection.removeAllRanges()
    selection.addRange(range)
    last.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  }, lines, '-' + entry(651), '+' + corrected(651))
  await wait('quote selection button', () => ui(s => !!document.querySelector(s + ' .neo-selection-add:enabled'), lines))
  await capture('review-quote-selected')
  await inspectQuote('.neo-selection-add', '-' + entry(651) + '\n+' + corrected(651),
    '原第 651 行 · 新第 651 行', turns[1], 'review-quote-pair')
  await close()

  // Reopen the original tool after inspecting the later edit of the same
  // path. All navigation and version checks must be passive.
  await openStage(turns[0])
  await review(turns[0], ledger)
  assert.deepEqual(await preview(), initial)
  assert.equal((await rpc('model-work/context')).revision, commits[1].revision)
  assert.deepEqual(await wait('unchanged summaries after review', cards), summaries)
  assert.equal(server.calls.length, 5)
  assert.deepEqual(packets, ['prompt', 'base', 'patch-one', 'prompt', 'patch-two'])
  assert.deepEqual(issues, [])
  const terminal = await ui(() => window.reviewQA.filter(type => type.startsWith('turn/')))
  assert.deepEqual(terminal, ['turn/start', 'turn/end', 'turn/start', 'turn/end'])
  return {
    mode, captures, matches, modelRequests: packets.length, reviewRequestsToModel: packets.length - 5,
    summary: initial, summaries, hunks: headers, proposal, commits, quotations, reviewTabs,
    turns: turns.map(({ diff, ...turn }) => ({ ...turn, diffRows: diff.trimEnd().split('\n').length })),
  }
}

async function run() {
  assert(['dev', 'portable'].includes(mode))
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(config, path.join(dir, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir, 'profile'))
  assert.equal(path.relative(await fs.realpath(dir), await fs.realpath(workspace)), 'books')
  const before = await fs.readFile(path.join(workspace, 'README.md'), 'utf8')
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  server = await startLocalModels({
    onError: error => issues.push(error.message),
    handleTool(packet) {
      try { return respond(packet) }
      catch (error) {
        issues.push(String(error.stack).slice(0, 1200))
        return { text: '測試資料與預期不符。' }
      }
    },
  })
  await fs.mkdir(config)
  const llm = {
    defaultModel: { provider: 'control', model: 'book' },
    providers: { control: {
      protocol: 'openai-completions', baseURL: server.baseUrl, apiKeyEnv: 'QA_REVIEW',
      models: [{ id: 'book', contextWindow: 131072 }],
    } },
  }
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(config, 'credentials.json'), JSON.stringify({ refs: { QA_REVIEW: 'fixture' } }), { flag: 'wx' })
  const ready = new Promise(resolve => app.once('browser-window-created', (_, win) =>
    win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))))
  require(mode === 'portable' ? './src/main.cjs' : path.join(source, 'apps/desktop/src/main.cjs'))
  const win = await ready
  try {
    const proof = await exercise(win)
    assert.equal(await fs.readFile(path.join(workspace, 'README.md'), 'utf8'), before)
    for (const file of [ledger, notes])
      await assert.rejects(fs.stat(path.join(workspace, file)), { code: 'ENOENT' })
    await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(proof, null, 2), { flag: 'wx' })
  } catch (error) {
    await fs.writeFile(path.join(dir, 'failed.png'), (await win.webContents.capturePage()).toPNG())
    const state = await win.webContents.executeJavaScript('(' + (() => ({
      events: window.reviewQA,
      review: document.querySelector('.neo-turn-path')?.textContent,
      links: [...document.querySelectorAll('.neo-tool-review-link')].map(el => el.title),
      tail: document.body.innerText.slice(-720),
    })) + ')()').catch(() => null)
    throw Error(String(error.stack) + '\n' + JSON.stringify(state))
  }
}

run().catch(error => fs.writeFile(path.join(dir, 'error.txt'),
  String(error.stack) + '\n' + JSON.stringify({ packets, issues }))).finally(async () => {
  await server?.close()
  app.quit()
})

// Runs inside the Dev Electron executable or the private unpacked Portable copy.
const assert = require('node:assert/strict')
const { hash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const { app } = require('electron')

const folder = process.env.IH_NEO_QA_FOLDER
const main = process.env.IH_NEO_QA_MAIN
const mode = process.env.IH_NEO_QA_MODE
if (folder) app.setPath('userData', path.join(folder, 'profile'))

const composer = '.session-composer'
const input = composer + ' textarea'
const slash = '[role="listbox"][aria-label="斜線命令"] [role="option"]'
const tools = 'button[aria-label="工作台工具"]'
const toolItems = '.neo-tools-menu [role="menuitem"]'
const sidebar = '[role="tablist"][aria-label="工作台工具標籤"]'
const panel = '.neo-tool-sidebar [role="tabpanel"]'
const addTab = '.neo-side-header button[aria-label="新增分頁"]'
const recentRows = '.neo-launch-page .neo-recent-tab > span'
const approval = composer + ' button[aria-label^="核準模式"]'
const approvalCard = '.neo-approval-request'
const retiredLabel = /(?:計[畫劃]|计[划画])|\bplan(?:\s+mode)?\b/i

async function seen(read, label, timeout = 15_000) {
  const end = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await pause(60)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + label)
}

function renderer(win) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const tap = (selector, label = null) =>
    seen(
      () =>
        ui(
          (selector, label) => {
            const node = [...document.querySelectorAll(selector)].find(
              (element) =>
                element.getClientRects().length &&
                !element.disabled &&
                element.getAttribute('aria-disabled') !== 'true' &&
                (label === null || element.textContent.trim() === label),
            )
            if (!node) return false
            node.click()
            return true
          },
          selector,
          label,
        ),
      label ?? selector,
    )
  const ready = () =>
    seen(
      () =>
        ui(
          (input) => Boolean(document.querySelector(input + ':not(:disabled)')?.getClientRects().length),
          input,
        ),
      'enabled conversation composer',
      25_000,
    )
  const fill = async (selector, value) => {
    assert.ok(
      await ui(
        (selector, value) => {
          const node = document.querySelector(selector)
          if (!node?.getClientRects().length || node.disabled) return false
          node.focus()
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(node, value)
          node.setSelectionRange(value.length, value.length)
          node.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        },
        selector,
        value,
      ),
      selector,
    )
  }
  const labels = (selector) =>
    ui(
      (selector) =>
        [...document.querySelectorAll(selector)]
          .filter((element) => element.getClientRects().length)
          .map((element) => element.textContent.trim()),
      selector,
    )
  const contains = (selector, value) =>
    seen(
      () =>
        ui(
          (selector, value) => {
            const node = document.querySelector(selector)
            return Boolean(node?.getClientRects().length && node.innerText.includes(value))
          },
          selector,
          value,
        ),
      selector + ' showing ' + value,
    )
  const settle = () =>
    ui(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
    )
  const capture = async (name) => {
    await settle()
    await fs.writeFile(path.join(folder, name + '.png'), (await win.webContents.capturePage()).toPNG())
  }
  return { ui, tap, ready, fill, labels, contains, settle, capture }
}

async function acceptance(win, fixture, phase) {
  const { ui, tap, ready, fill, labels, contains, settle, capture } = renderer(win)
  const failures = []
  function absent(label, found) {
    if (found.length) failures.push({ label, found })
  }
  const readyTab = (kind) =>
    seen(
      async () => (await tabs()).find((tab) => tab.kind === kind && tab.selected),
      'selected ' + kind + ' sidebar tab',
    )
  const tabs = () =>
    ui(
      (sidebar) =>
        [...document.querySelectorAll(sidebar + ' [role="tab"]')]
          .filter((tab) => tab.getClientRects().length)
          .map((tab) => ({
            kind: tab.parentElement.dataset.toolKind,
            label: tab.textContent.trim(),
            selected: tab.getAttribute('aria-selected') === 'true',
          })),
      sidebar,
    )
  const retiredTabs = (rows) => rows.filter((tab) => tab.kind === 'plan' || retiredLabel.test(tab.label))
  const openTool = async (label) => {
    await tap(tools)
    await tap(toolItems, label)
  }
  const slashCommands = () =>
    ui(
      (slash) =>
        [...document.querySelectorAll(slash)]
          .filter((row) => row.getClientRects().length)
          .map((row) => row.querySelector('code')?.textContent.trim() ?? row.textContent.trim()),
      slash,
    )

  phase('private workspace and native renderer boot')
  await ready()
  const boot = await ui(() => window.neo.request('bootstrap'))
  assert.equal(path.relative(fixture.workspace, boot.workspace), '')
  assert.equal(path.relative(path.join(folder, 'profile'), app.getPath('userData')), '')
  assert.equal(boot.initialSession, fixture.sessionId)
  assert.equal(boot.propose, false)
  assert.equal(boot.profile, fixture.provider)
  assert.equal(boot.model, fixture.model)
  assert.equal(boot.modelConfigured, true)
  assert.equal(boot.build.mode, mode)
  assert.equal(boot.build.packaged, mode === 'portable')
  const rendererPath = path.join(path.dirname(main), '../build/index.html')
  assert.equal(win.webContents.getURL(), pathToFileURL(rendererPath).href)

  phase('composer, slash picker and right-side tools')
  const controls = await ui(
    (composer) =>
      [...document.querySelectorAll(composer + ' :is(button, [role="button"], [role="switch"], select)')].map(
        (node) => ({
          text: node.textContent.trim(),
          label: node.getAttribute('aria-label'),
          title: node.title,
          legacy: node.classList.contains('neo-plan-control'),
        }),
      ),
    composer,
  )
  assert.ok(controls.some((control) => control.label?.startsWith('核準模式')))
  absent(
    'Plan Mode composer control',
    controls.filter(
      (control) =>
        control.legacy ||
        [control.label, control.title, control.text].some((value) => retiredLabel.test(value ?? '')),
    ),
  )
  await fill(input, '/')
  const commands = await seen(async () => {
    const rows = await slashCommands()
    return rows.includes('/todo') && rows.includes('/goal') && rows
  }, 'slash picker with /todo and /goal')
  absent(
    'Plan Mode in unfiltered slash picker',
    commands.filter((command) => /^\/plan(?:\b|$)/i.test(command)),
  )
  await capture('slash-picker')
  await fill(input, '/plan')
  await settle()
  const planQuery = await slashCommands()
  absent(
    'Plan Mode when filtering the slash picker',
    planQuery.filter((command) => /^\/plan(?:\b|$)/i.test(command)),
  )
  await fill(input, '/todo')
  await tap(
    slash,
    await seen(() => ui(selector => [...document.querySelectorAll(selector)]
      .find(row => row.querySelector('code')?.textContent.trim() === '/todo')?.textContent.trim(), slash),
    '/todo option'),
  )
  await readyTab('todos')
  await contains(panel, '目前沒有待辦')

  await tap(tools)
  const toolLabels = await seen(async () => {
    const rows = await labels(toolItems)
    return rows.includes('待辦清單') && rows.includes('會話目標') && rows
  }, 'Workbench tool menu with Todos and Goal')
  absent(
    'Plan Mode in Workbench tools',
    toolLabels.filter((label) => retiredLabel.test(label)),
  )
  await capture('workbench-tools')
  await tap('button[aria-label="關閉工具選單"]')

  // Use the pre-retirement on-disk schema at the actual window, workspace and session scope.
  const storageKey = JSON.stringify(['neo-tool-tabs', 1, boot.workspace, boot.directoryId, fixture.sessionId])
  assert.ok(boot.directoryId)
  assert.ok(
    await ui((key) => JSON.parse(localStorage.getItem(key))?.tabs.includes('todos'), storageKey),
    'The real sidebar must write the same storage scope before injecting a legacy fixture',
  )
  async function reloadWithTabs(state) {
    await ui((key, state) => localStorage.setItem(key, JSON.stringify(state)), storageKey, state)
    const loaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
    win.reload()
    await loaded
    await ready()
    await seen(async () => (await tabs()).some((tab) => tab.kind === 'todos'), 'restored valid Todos sibling')
    await settle()
  }
  phase('restore a legacy active plan tab')
  // Use the same isolated reload to restore a pre-existing ask-all choice.
  // Ordinary chats now update progress without showing the Todo card.
  assert.ok(boot.sessionScope)
  const approvalKey = JSON.stringify(['neo-workspace', boot.sessionScope, 'approval', fixture.sessionId])
  await ui((key) => localStorage.setItem(key, 'ask-all'), approvalKey)
  const legacyActive = { tabs: ['todos', 'plan'], current: 'plan', visible: true, recent: [] }
  await reloadWithTabs(legacyActive)
  const restoredTabs = await tabs()
  absent('Legacy active plan tab was restored', retiredTabs(restoredTabs))
  absent('Legacy active plan panel was rendered', await labels(panel + ' .neo-plan'))
  await capture('legacy-active-tabs')

  phase('open a new tab and reopen from legacy recent history')
  const legacyRecent = {
    tabs: ['todos'],
    current: 'todos',
    visible: true,
    recent: [
      { key: 'plan', index: 0 },
      { key: 'goal', index: 1 },
    ],
  }
  await reloadWithTabs(legacyRecent)
  await tap(addTab)
  await readyTab('new')
  const recent = await seen(async () => {
    const rows = await labels(recentRows)
    return rows.includes('會話目標') && rows
  }, 'new-tab launcher with known recent Goal control')
  absent(
    'Legacy plan entry in recent tabs',
    recent.filter((label) => label !== '會話目標'),
  )
  absent(
    'Plan Mode in new-tab launcher',
    (await labels('.neo-launch-page .neo-launch-row')).filter((label) => retiredLabel.test(label)),
  )
  await capture('legacy-recent-tabs')
  assert.ok(
    await ui((sidebar) => {
      const tab = document.querySelector(sidebar + ' [role="tab"][aria-selected="true"]')
      tab.focus()
      return !tab.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'T',
          code: 'KeyT',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    }, sidebar),
    'The sidebar must handle Ctrl+Shift+T',
  )
  const reopened = await seen(async () => {
    const tab = (await tabs()).find((tab) => tab.selected)
    return tab && tab.kind !== 'new' && tab
  }, 'a recently closed sidebar tab reopened')
  absent('Ctrl+Shift+T did not skip retired plan history', reopened.kind === 'goal' ? [] : [reopened])
  const persisted = await ui((key) => JSON.parse(localStorage.getItem(key)), storageKey)
  absent(
    'Plan tab remained in sidebar state after new tab and reopen',
    [...persisted.tabs, persisted.current, ...persisted.recent.map((entry) => entry.key)].filter(
      (key) => key === 'plan',
    ),
  )

  phase('ordinary planning message via loopback')
  async function send(prompt) {
    await fill(input, prompt)
    await tap(composer + ' button[aria-label="送出訊息"]')
  }
  const reply = (answer) =>
    seen(
      async () => (await labels('.timeline .timeline-assistant')).some((message) => message.includes(answer)),
      'assistant reply: ' + answer,
    )
  const finished = () =>
    seen(
      () =>
        ui(
          (composer) => Boolean(document.querySelector(composer + ' button[aria-label="送出訊息"]')),
          composer,
        ),
      'ordinary composer after the turn',
    )
  await send(fixture.planPrompt)
  await reply(fixture.planAnswer)
  await finished()
  await capture('ordinary-planning-reply')

  phase('retained ask-all and real Todo tool approval')
  await openTool('待辦清單')
  await readyTab('todos')
  await tap(approval)
  await contains('.composer-approval-note', '讀取專案時也會詢問')
  assert.deepEqual(await labels('.composer-approval-menu [role=menuitemradio] strong'), ['要求核准', '代我核准', '完整存取權'])
  assert.equal(await ui(() => document.querySelectorAll('.composer-approval-menu [aria-checked=true]').length), 0)
  await tap(approval)
  await send(fixture.todoPrompt)
  await contains(approvalCard, 'tool_search')
  await tap(approvalCard + ' button', '允許一次')
  await contains(approvalCard, '允許更新此會話的待辦清單嗎？')
  await contains(approvalCard, fixture.item)
  await contains(panel, '目前沒有待辦')
  const decisionButtons = await ui(
    (card) =>
      [...document.querySelectorAll(card + ' button')]
        .filter((button) => button.getClientRects().length && !button.disabled)
        .map((button) => button.textContent.trim()),
    approvalCard,
  )
  assert.ok(
    decisionButtons.includes('拒絕') && decisionButtons.includes('允許一次'),
    JSON.stringify(decisionButtons),
  )
  await capture('todo-approval')
  await tap(approvalCard + ' button', '允許一次')
  await reply(fixture.todoAnswer)
  await finished()
  await contains(panel, fixture.item)
  await capture('todo-write')

  phase('explicit replacement of the retained approval preference')
  const askChanges = '要求核准'
  const policy = '.composer-approval-menu [role=menuitemradio][aria-label="' + askChanges + '"]'
  await tap(approval)
  await tap(policy)
  await tap(approval + '[aria-label$="' + askChanges + '"]')
  await seen(
    () => ui((policy) => document.querySelector(policy)?.getAttribute('aria-checked') === 'true', policy),
    'selected approval policy',
  )
  assert.equal(await ui((key) => JSON.parse(localStorage.getItem(key)).policy, approvalKey), 'ask-changes')
  await tap(approval)

  phase('Existing Goal can be viewed without starting a run')
  await ui((sessionId, objective) => window.neo.request('goal/edit', {
    sessionId, command: { type: 'create', expected: null, actor: 'user', commandId: 'previous-goal', objective },
  }), fixture.sessionId, fixture.goal)
  await seen(() => ui(() => !!document.querySelector('.neo-goal-strip [aria-label=移除目標]')), 'Existing Goal')
  await openTool('會話目標')
  await readyTab('goal')
  const goal = '.neo-goal-panel'
  await contains(goal, fixture.goal)
  assert.equal(await ui(() => document.querySelectorAll('.neo-goal-panel input[type=number]').length), 0)
  await openTool('待辦清單')
  await openTool('會話目標')
  await contains(goal, fixture.goal)
  await contains(goal, '開始持續工作')
  await capture('goal-saved')

  phase('Coding Plan subscription is still accessible')
  await tap('button[aria-label="設定"], button[title="設定"]')
  await tap('.neo-settings nav button', 'Coding Plan 訂閱')
  const subscription = '.neo-settings section[aria-label="Coding Plan 訂閱"] .neo-coding-plan'
  await contains(subscription, 'ChatGPT／Codex')
  await contains(subscription, '未連接')
  await capture('coding-plan-subscription')

  return {
    build: boot.build,
    renderer: {
      url: win.webContents.getURL(),
      sha256: hash('sha256', await fs.readFile(path.join(path.dirname(rendererPath), 'workbench.js'))),
    },
    controls,
    commands,
    planQuery,
    toolLabels,
    legacyActive,
    restoredTabs,
    legacyRecent,
    recent,
    reopened,
    ordinaryPlanning: { prompt: fixture.planPrompt, reply: fixture.planAnswer },
    todo: { tool: 'todo_write', items: [{content: fixture.item, status: 'pending'}], approvedWith: '允許一次' },
    approval: { restored: 'ask-all', selected: askChanges, decisionButtons },
    goal: fixture.goal,
    subscription: 'Coding Plan 訂閱 · 未連接',
    failures,
  }
}

async function start() {
  assert.ok(folder && main && ['dev', 'portable'].includes(mode), 'Use check-retired-plan-ui.mjs')
  const fixture = JSON.parse(await fs.readFile(path.join(folder, 'fixture.json'), 'utf8'))
  assert.equal(path.relative(folder, fixture.workspace), 'workspace')
  app.once('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', async () => {
      let phase = 'startup'
      try {
        const proof = await acceptance(win, fixture, (label) => {
          phase = label
          console.log(label)
        })
        await fs.writeFile(path.join(folder, 'renderer.json'), JSON.stringify(proof, null, 2) + '\n')
      } catch (error) {
        const dom = await renderer(win)
          .ui(
            (input, slash) => {
              const editor = document.querySelector(input)
              return {
                focused: editor === document.activeElement,
                documentFocused: document.hasFocus(),
                draft: editor?.value,
                selection: [editor?.selectionStart, editor?.selectionEnd],
                slash: [...document.querySelectorAll(slash)].map((row) => row.innerText),
                body: document.body.innerText.slice(0, 12000),
              }
            },
            input,
            slash,
          )
          .catch(() => null)
        await fs.writeFile(
          path.join(folder, 'error.txt'),
          phase + '\n' + error.stack + '\n\n' + JSON.stringify(dom, null, 2),
        )
        const screenshot = await win.webContents.capturePage().catch(() => null)
        if (screenshot) await fs.writeFile(path.join(folder, 'error.png'), screenshot.toPNG())
      } finally {
        app.quit()
      }
    })
  })
  require(main)
}

start().catch(async (error) => {
  if (folder) await fs.writeFile(path.join(folder, 'error.txt'), String(error.stack) + '\n')
  else console.error(error)
  app.quit()
})

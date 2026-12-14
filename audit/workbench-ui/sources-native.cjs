// Two separate real Git repositories. Only the directory picker and the
// loopback model supply scripted responses. Do not use a user's profile.
const { app, dialog, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { execFile } = require('node:child_process')
const { once } = require('node:events')
const { promisify } = require('node:util')
const { setTimeout: delay } = require('node:timers/promises')
const qa = process.env.IH_NEO_QA_FOLDER
const root = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const cfg = process.env.IH_CONFIG_DIR
const books = path.join(path.dirname(qa), 'books')
const notes = path.join(qa, 'notes')
const file = 'README.md'
const original = 'April closes on day 30.'
assert.equal(qa, process.cwd())
assert.equal(cfg, path.join(qa, 'settings'))
assert.equal(process.env.IH_NEO_HOME, path.join(qa, 'state'))
assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(qa, 'profile'))
const git = (...args) => promisify(execFile)('git', args, { cwd: notes, windowsHide: true })

async function start() {
  const { startLocalModels } = await import(pathToFileURL(path.join(root, 'audit/local-model-server.mjs')))
  await fs.mkdir(notes)
  await git('init', '-q', '--template=')
  await fs.writeFile(path.join(notes, file), original + '\n', { flag: 'wx' })
  await git('add', file)
  await git(
    '-c',
    'user.name=I-Harness QA',
    '-c',
    'user.email=qa@invalid.test',
    'commit',
    '-qm',
    'Fixture notes',
  )
  const primary = await fs.readFile(path.join(books, file), 'utf8')
  assert(primary.includes(original))
  const calls = []
  let sourceId
  const peer = await startLocalModels({
    handleTool({ result, offered }) {
      assert(offered.includes('list_project_sources'))
      calls.push(result?.id ?? 'begin')
      if (!result) return { tool: 'list_project_sources', id: 'list', args: {} }
      const record = JSON.parse(result.content)
      if (result.id === 'list') {
        assert.equal(record.sources.length, 1)
        assert.equal(record.sources[0].name, 'notes')
        assert.equal(record.sources[0].writable, true)
        sourceId = record.sources[0].id
        return { tool: 'read_file', id: 'primary', args: { path: file } }
      }
      if (result.id === 'primary' || result.id === 'extra') {
        const extra = result.id === 'extra'
        assert(record.content.includes(original))
        return {
          tool: extra ? 'edit_source_file' : 'edit_file',
          id: extra ? 'notes-change' : 'books-change',
          args: {
            ...(extra && { sourceId }),
            path: file,
            revision: record.revision,
            version: record.version,
            oldText: original,
            newText: extra ? 'Review the April checklist.' : 'Close the April ledger.',
          },
        }
      }
      if (result.id === 'books-change')
        return { tool: 'read_source_file', id: 'extra', args: { sourceId, path: file } }
      assert.equal(result.id, 'notes-change')
      assert.equal(record.sourceId, sourceId)
      return { text: '帳冊與備註已分別更新，兩份提案都可以檢閱。' }
    },
  })
  await fs.mkdir(cfg)
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          control: {
            displayName: '本機測試',
            protocol: 'openai-completions',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'IH_SOURCE_FIXTURE',
            models: [{ id: 'book', contextWindow: 64000 }],
          },
        },
        defaultProvider: 'control',
        defaultModel: 'book',
      },
    }),
    { flag: 'wx' },
  )
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { IH_SOURCE_FIXTURE: 'synthetic' } }),
    { flag: 'wx' },
  )
  app.once('browser-window-created', (_event, win) => {
    win.setSkipTaskbar(true)
    win.setOpacity(0)
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
    dialog.showOpenDialog = async (owner, options) => {
      assert.equal(owner, win)
      assert(options.properties.includes('multiSelections'))
      return { canceled: false, filePaths: [books, notes] }
    }
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (fn, ...args) =>
          win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
        async function wait(fn, label) {
          const deadline = Date.now() + 22000
          while (Date.now() < deadline) {
            if (await fn()) return
            await delay(60)
          }
          throw Error('Missing ' + label)
        }
        const click = (selector, text) =>
          wait(
            () =>
              ui(
                (selector, text) => {
                  const el = [...document.querySelectorAll(selector)].find(
                    (el) =>
                      el.getBoundingClientRect().width &&
                      !el.disabled &&
                      (!text || el.textContent.trim() === text),
                  )
                  if (el) el.click()
                  return !!el
                },
                selector,
                text ?? null,
              ),
            text ?? selector,
          )
        const capture = async (name) => {
          await ui(
            () =>
              new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
              ),
          )
          await fs.writeFile(path.join(qa, name + '.png'), (await win.webContents.capturePage()).toPNG())
        }
        const workbench = () =>
          wait(
            () => ui(() => !!document.querySelector('.session-composer textarea:enabled')),
            'workbench',
          )
        try {
          await workbench()
          await click('.navigation-projects')
          await click('.project-library .project-primary')
          await click('.project-add-source')
          await wait(() => ui(() => document.querySelectorAll('.project-source').length === 2), 'two sources')
          await ui(() => {
            const name = document.querySelector('.project-name-field input')
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(name, '四月帳冊')
            name.dispatchEvent(new Event('input', { bubbles: true }))
          })
          await click('.neo-project-editor button[type=submit]')
          await wait(
            () =>
              ui(
                () =>
                  document.querySelector('.project-title')?.textContent.includes('四月帳冊') &&
                  !document.querySelector('dialog[open]'),
              ),
            'saved project',
          )
          // Bind both folders when the legacy proposal is created, after saving the project.
          const info = await ui(() => window.neo.request('bootstrap'))
          assert.equal(path.relative(books, info.workspace), '')
          const { sessionId } = await ui(() => window.neo.request('create', { mode: 'proposal' }))
          assert.notEqual(sessionId, info.initialSession)
          const loaded = once(win.webContents, 'did-finish-load', { signal: AbortSignal.timeout(22000) })
          win.webContents.reload()
          await loaded
          await workbench()
          if (await ui(() => !!document.querySelector('.navigation-home[aria-expanded=false]')))
            await click('.navigation-home')
          const row =
            '.neo-sidebar .neo-nav-folder:has(.neo-nav-target[aria-label="專案 四月帳冊"]) ' +
            `.neo-nav-sessions button[data-folder-id="${info.sessionScope}"][data-session-id="${sessionId}"]`
          await click(row)
          await wait(
            () =>
              ui(
                (row) =>
                  !!document.querySelector(row + '[aria-current=page]') &&
                  document.querySelector('.neo-empty-title')?.textContent.includes('books') &&
                  document.querySelector('.session-composer textarea:enabled')?.value === '' &&
                  !document.querySelector('.neo-picker, [aria-modal=true]'),
                row,
              ),
            'selected project proposal in books',
          )
          const sources = await ui(
            (sessionId) => window.neo.request('project/sources', { sessionId }),
            sessionId,
          )
          assert.equal(sources.length, 1)
          assert.equal(sources[0].available, true)
          assert.equal(sources[0].writable, true)
          assert.equal(path.relative(notes, sources[0].workspace), '')
          assert.equal(calls.length, 0)
          await click('.session-composer .composer-approval-trigger')
          await click('.composer-approval-menu [aria-label="寫入或執行前詢問"]')
          await wait(
            () =>
              ui(() =>
                document
                  .querySelector('.composer-approval-trigger:enabled')
                  ?.textContent.includes('寫入或執行前詢問'),
              ),
            'ask before changes',
          )
          await ui(() => {
            const field = document.querySelector('.session-composer textarea')
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(
              field,
              '請分別更新帳冊和備註的四月說明。',
            )
            field.dispatchEvent(new Event('input', { bubbles: true }))
          })
          await click('.session-composer [aria-label="送出訊息"]')
          await click('.neo-approval-request button', '允許一次')
          await wait(
            () =>
              ui(
                (path) =>
                  document.querySelector('.neo-permission-brief')?.textContent.includes(path) ||
                  [...document.querySelectorAll('.neo-permission-brief')].some((row) =>
                    row.textContent.includes(path),
                  ),
                notes,
              ),
            'secondary folder on approval',
          )
          await capture('source-approval')
          await click('.neo-approval-request button', '允許一次')
          await wait(
            () => ui(() => document.querySelectorAll('.neo-turn-changes .neo-change-file').length === 2),
            'two distinct changed files',
          )
          assert.equal(sourceId, sources[0].id)
          const files = await ui(() =>
            [...document.querySelectorAll('.neo-turn-changes .neo-change-file>span:first-of-type')].map(
              (s) => s.textContent,
            ),
          )
          assert.deepEqual(files.sort(), ['books/README.md', 'notes/README.md'])
          assert.equal(await ui(() => !!document.querySelector('.neo-turn-changes [title*="復原"]')), false)
          await capture('turn-changes')
          await click('.neo-timeline-source[title="查看本回合來源"]')
          await wait(
            () => ui(() => document.querySelectorAll('.neo-recorded-entries button').length === 2),
            'recorded reads of both files',
          )
          await click('.neo-recorded-entries button:last-child')
          await wait(
            () =>
              ui(() => {
                const item = document.querySelector('.neo-recorded-file[data-source-state=file]')
                return (
                  item?.querySelector('header')?.textContent.includes('notes / README.md') &&
                  item.textContent.includes('April closes on day 30.') &&
                  !item.textContent.includes('Monthly ledger')
                )
              }),
            'read the original second source',
          )
          await capture('source-history')
          await click('.neo-turn-changes .neo-change-file:last-child')
          await wait(
            () =>
              ui(() =>
                document
                  .querySelector('.neo-turn-review .neo-reviewed-diff')
                  ?.innerText.includes('checklist'),
              ),
            'turn diff for notes',
          )
          await capture('turn-diff')
          await click('.neo-progress-stack section[aria-label="變更"] button')
          await wait(
            () => ui(() => document.querySelector('.neo-project-review select')?.options.length === 2),
            'two review folders',
          )
          await ui((id) => {
            const picker = document.querySelector('.neo-project-review select')
            picker.value = id
            picker.dispatchEvent(new Event('change', { bubbles: true }))
          }, sourceId)
          await wait(
            () =>
              ui(() =>
                document
                  .querySelector('.neo-project-review .neo-reviewed-diff')
                  ?.innerText.includes('checklist'),
              ),
            'repository diff for notes',
          )
          assert(
            await ui(() =>
              document
                .querySelector('.neo-project-review select')
                ?.selectedOptions[0]?.textContent.startsWith('notes · '),
            ),
          )
          await capture('review-source')
          await click('.neo-project-review .neo-delivery-actions button', '套用到工作區…')
          await wait(
            () =>
              ui((path) => document.querySelector('.neo-delivery-target')?.textContent.includes(path), notes),
            'delivery only to notes',
          )
          await capture('source-preview')
          assert.equal(await fs.readFile(path.join(notes, file), 'utf8'), original + '\n')
          assert.equal(await fs.readFile(path.join(books, file), 'utf8'), primary)
          assert.equal(BrowserWindow.getAllWindows().length, 1)
          assert.deepEqual(calls, ['begin', 'list', 'primary', 'books-change', 'extra', 'notes-change'])
          await fs.writeFile(
            path.join(qa, 'verified.json'),
            JSON.stringify({ files, calls, sourceBound: true, unchanged: true }),
          )
        } catch (error) {
          await fs.writeFile(
            path.join(qa, 'error.txt'),
            String(error.stack) +
              '\n' +
              JSON.stringify(calls) +
              '\n' +
              (await ui(() => document.body.innerText.slice(-1150)).catch(() => '')),
          )
        } finally {
          await peer.close()
          app.quit()
        }
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(root, 'apps/desktop/src/main.cjs'))
}
start().catch((error) => {
  console.error(error.stack)
  app.exit(1)
})

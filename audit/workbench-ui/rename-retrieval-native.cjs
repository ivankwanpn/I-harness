// Launched by check-rename-retrieval-ui.mjs in its private Electron process.
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { hash } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { promisify } = require('node:util')
const { app } = require('electron')

const folder = process.env.IH_NEO_QA_FOLDER
const main = process.env.IH_NEO_QA_MAIN
const mode = process.env.IH_NEO_QA_MODE
// Electron can initialize Chromium while the asynchronous Git baseline is being read.
if (folder) app.setPath('userData', path.join(folder, 'profile'))
const run = promisify(execFile)
const code = '.neo-file-preview pre[aria-label="檔案內容"] > code'
const source = '.neo-file-preview .neo-source-detail'
const rename = '.neo-rename-preview'
const related = 'section[aria-label="相關程式碼結果"]'
const operationRefs = 'refs/ih-neo/operations/'
const proposalRefs = 'refs/ih-neo/proposals/'

async function seen(read, label, timeout = 25000) {
  const end = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await pause(80)
  } while (Date.now() < end)
  throw Error('Timed out: ' + label)
}

function renderer(win) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const tap = (selector, label) =>
    seen(
      () =>
        ui(
          (selector, label) => {
            const button = [...document.querySelectorAll(selector)].find(
              (node) =>
                node.getClientRects().length &&
                !node.disabled &&
                (label === null || node.textContent.trim() === label),
            )
            if (!button) return false
            button.click()
            return true
          },
          selector,
          label ?? null,
        ),
      label ?? selector,
    )
  const fill = (selector, value) =>
    seen(
      () =>
        ui(
          (selector, value) => {
            const input = document.querySelector(selector)
            if (!input?.getClientRects().length || input.disabled) return false
            input.focus()
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
            input.dispatchEvent(new Event('input', { bubbles: true }))
            return true
          },
          selector,
          value,
        ),
      selector,
    )
  const text = (selector) => ui((selector) => document.querySelector(selector)?.textContent, selector)
  const contains = (selector, value) =>
    seen(async () => (await text(selector))?.includes(value), selector + ' to show ' + value)
  const file = () =>
    ui(
      (code, source) => {
        const [revision, version, , location] = document.querySelectorAll(source + ' span')
        const content = document.querySelector(code)
        return (
          content &&
          version && {
            path: document.querySelector('.neo-file-preview .neo-file-path').textContent,
            revision: revision.getAttribute('title'),
            source: revision.textContent,
            version: version.title,
            location: location?.textContent,
            content: content.textContent,
            highlight: content.querySelector('mark')?.textContent,
          }
        )
      },
      code,
      source,
    )
  return { ui, tap, fill, text, contains, file }
}

async function acceptance(win, f, gitRaw, before, phase) {
  const { ui, tap, fill, text, contains, file } = renderer(win)
  const git = async (...args) => (await gitRaw(...args)).trimEnd()
  const ready = () =>
    seen(
      () => ui(() => !!document.querySelector('button[aria-label="工作台工具"]:not(:disabled)')),
      'workbench toolbar',
    )
  const openFiles = async () => {
    await tap('button[aria-label="工作台工具"]')
    await tap('[role="menuitem"]', '開啟檔案')
  }
  const openFile = async (file) => {
    await openFiles()
    // The prior file tab can retain the related-search mode within this session.
    await tap('.neo-file-search-modes button', '檔名')
    await fill('input[aria-label="篩選檔案"]', file)
    await tap('[role="treeitem"][data-path=' + JSON.stringify(file) + ']')
  }
  const selectProposalFixture = async () => {
    // A legacy proposal is created outside the UI. Reload the catalog, then select its exact row.
    const { sessionId } = await ui(() => window.neo.request('create', { mode: 'proposal' }))
    assert.notEqual(sessionId, f.sessionId)
    const loaded = once(win.webContents, 'did-finish-load', { signal: AbortSignal.timeout(25000) })
    win.webContents.reload()
    await loaded
    await ready()
    if (await ui(() => !!document.querySelector('.navigation-home[aria-expanded=false]')))
      await tap('.navigation-home')
    const row = '.neo-sidebar .neo-nav-sessions button[data-session-id=' + JSON.stringify(sessionId) + ']'
    await tap(row)
    await seen(
      () =>
        ui(
          (row) =>
            !!document.querySelector(row + '[aria-current=page]') &&
            !!document.querySelector('.neo-empty-title') &&
            !document.querySelector('.neo-picker, [aria-modal=true]') &&
            document.querySelector('.session-composer textarea:enabled')?.value === '',
          row,
        ),
      'selected legacy proposal',
    )
    await ready()
    return sessionId
  }
  const confirm = rename + ' .neo-rename-confirm'
  const observe = () => tap(confirm + ' button', '核對套用結果')
  const jobTab = '.neo-side-tabs [data-tool-kind="job"] [role="tab"]'
  const bytes = (value) => Buffer.from(value, 'utf8')
  const renamed = (file) => f.original[file].replaceAll(f.oldName, f.newName)

  phase('launch')
  await ready()
  const boot = await ui(() => window.neo.request('bootstrap'))
  assert.equal(path.relative(f.workspace, boot.workspace), '')
  assert.equal(boot.initialSession, f.sessionId)
  assert.equal(boot.propose, false)
  assert.equal(boot.profile, 'native-qa')
  assert.equal(boot.model, 'unused')
  assert.equal(boot.build.mode, mode)
  assert.equal(boot.build.packaged, mode === 'portable')
  assert.match(win.webContents.getURL(), /^file:.*\/build\/index\.html$/)

  phase('select and preview rename')
  const proposalSession = await selectProposalFixture()
  await openFile(f.declaration)
  await contains(code, f.oldName)
  const declaration = await file()
  assert.equal(declaration.path, f.declaration)
  assert.equal(declaration.revision, f.base)
  assert.equal(declaration.content, f.original[f.declaration])
  assert.equal(
    await ui(
      (selector, symbol) => {
        const element = document.querySelector(selector)
        const node = element.firstChild
        const start = node.textContent.indexOf(symbol)
        if (start < 0 || node.nodeType !== Node.TEXT_NODE) return null
        const range = document.createRange()
        range.setStart(node, start)
        range.setEnd(node, start + symbol.length)
        const selection = window.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
        element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
        return selection.toString()
      },
      code,
      f.oldName,
    ),
    f.oldName,
  )
  await tap('.neo-file-ref-actions button', '重新命名符號')
  assert.equal(
    await ui(() => document.querySelector('input[aria-label="符號新名稱"]').placeholder),
    f.oldName,
  )
  await fill('.neo-symbol-rename input[aria-label="專案設定路徑"]', f.project)
  await fill('input[aria-label="符號新名稱"]', f.newName)
  await tap('.neo-symbol-rename button[type="submit"]', '預覽重新命名')
  await contains(rename + ' h3', f.newName)
  const previewTab = await ui(
    (selector) => document.querySelector(selector + '[aria-selected="true"]').title,
    jobTab,
  )
  const readEdits = () =>
    ui(
      (selector) =>
        [...document.querySelectorAll(selector + ' .neo-rename-rows > li')].map((row) => ({
          location: row.querySelector('button').textContent,
          before: row.querySelector('del').textContent,
          after: row.querySelector('ins').textContent,
        })),
      rename,
    )
  const expectedLocations = [f.declaration + ':2:17', f.consumer + ':1:10', f.consumer + ':2:28']
  const edits = await readEdits()
  const warnings = await text(rename + ' [aria-label="相容性提醒"]')
  assert.ok(warnings.includes('模組匯出') && warnings.includes('.name'))
  assert.deepEqual(edits.map((edit) => edit.location).sort(), expectedLocations.sort())
  assert.ok(edits.every((edit) => edit.before === f.oldName && edit.after === f.newName))
  assert.match(await text(rename), /2 個檔案，共 3 處修改/)
  await contains(rename, f.base.slice(0, 10))
  await fs.writeFile(path.join(folder, 'rename-preview.png'), (await win.webContents.capturePage()).toPNG())

  phase('open pinned rename evidence and check unpublished receipt')
  const returnToPreview = () => tap(jobTab + '[title=' + JSON.stringify(previewTab) + ']')
  await tap(rename + ' .neo-rename-rows button', f.consumer + ':2:28')
  await seen(async () => (await file())?.highlight === f.oldName, 'original rename highlight')
  const original = await file()
  assert.equal(original.path, f.consumer)
  assert.equal(original.revision, f.base)
  assert.equal(original.version, await git('rev-parse', f.base + ':' + f.consumer))
  assert.equal(original.location, '第 2 行 · 第 28 欄')
  assert.equal(original.content, f.original[f.consumer].split('\n')[1].slice(27) + '\n')
  await returnToPreview()
  await observe()
  await contains(confirm, '已核對，這份預覽尚未套用。')
  assert.equal(await git('for-each-ref', '--format=%(refname)', operationRefs), '')
  assert.deepEqual(await snapshot(f, git), before)

  phase('apply rename, verify proposal and original Git operation')
  await tap(confirm + ' button', '將 3 處修改套用至提案')
  await contains(confirm + ' [role="status"]', '已套用至提案')
  const application = await text(confirm + ' [role="status"] code')
  assert.match(application, /^[a-f0-9]{12}$/)
  const revision = await git('rev-parse', '--verify', application + '^{commit}')
  assert.equal(await git('rev-parse', revision + '^'), f.base)
  const readRefs = async (prefix) =>
    (await git('for-each-ref', '--format=%(refname) %(objectname)', prefix)).split('\n').filter(Boolean)
  const [proposal, ...otherProposals] = await readRefs(proposalRefs)
  const [operation, ...otherOperations] = await readRefs(operationRefs)
  assert.equal(otherProposals.length + otherOperations.length, 0)
  assert.ok(proposal && operation, 'Proposal and Git operation refs are required')
  const [proposalRef, proposalRevision] = proposal.split(' ')
  const [operationRef, operationRevision] = operation.split(' ')
  assert.equal(proposalRevision, revision)
  assert.equal(operationRevision, revision)
  const proposalId = proposalRef.slice(proposalRefs.length)
  const operationId = operationRef.split('/').at(-1)
  assert.equal(operationRef, operationRefs + proposalId + '/' + operationId)
  assert.equal(await git('rev-parse', 'refs/ih-neo/bases/' + proposalId), f.base)
  const commit = await git('show', '-s', '--format=%B', revision)
  assert.ok(commit.split('\n').includes('IH-Neo-Operation: ' + operationId))
  const request = /^IH-Neo-Request: ([a-f0-9]{64})$/m.exec(commit)?.[1]
  assert.ok(request, 'Missing Git request digest')
  assert.deepEqual(
    (await git('diff', '--name-only', f.base, revision)).split('\n').sort(),
    [f.declaration, f.consumer].sort(),
  )
  for (const file of [f.declaration, f.consumer]) {
    assert.equal(await gitRaw('show', revision + ':' + file), renamed(file))
  }
  assert.deepEqual(await snapshot(f, git), before)

  // Leave the panel to drop its local apply state, then observe from the same original preview.
  await tap('.neo-side-tabs [role="tab"][title=' + JSON.stringify(f.consumer) + ']')
  await contains(code, f.oldName)
  await returnToPreview()
  await seen(async () => (await readEdits()).length === edits.length, 'original preview reopened')
  assert.deepEqual(await readEdits(), edits)
  assert.ok(!(await text(confirm))?.includes('已套用至提案'))
  await observe()
  await contains(confirm + ' [role="status"]', '已套用至提案')
  assert.equal(await text(confirm + ' [role="status"] code'), revision.slice(0, 12))
  assert.deepEqual(await readRefs(operationRefs), [operation])

  await tap(confirm + ' button', '在改名提交搜尋舊名稱')
  await contains(confirm + ' .neo-content-hits', 'compatibility-notes.txt')
  assert.match(await text(confirm + ' .neo-content-search'), /1 個符合行/)
  assert.equal(
    await ui(
      (selector) => document.querySelector(selector + ' .neo-content-search [title][role="status"]').title,
      confirm,
    ),
    revision,
  )
  await tap(confirm + ' button', '開啟改名後的檔案')
  await seen(
    async () => (await file())?.revision === revision,
    'new publication opened by its original commit',
  )
  assert.equal((await file()).content, renamed(f.declaration))

  phase('search and open versioned related code')
  await openFiles()
  await tap('.neo-file-search-modes button', '相關程式碼')
  await fill('input[aria-label="程式碼檢索詞"]', f.newName)
  await fill('input[aria-label="檢索目錄"]', 'src')
  await tap('.neo-related-form button[type="submit"]', '查找相關程式碼')
  await contains(related, 'Git 提案 ' + revision.slice(0, 10))
  const hit = await seen(
    () =>
      ui(
        (selector, file, term) => {
          for (const row of document.querySelectorAll(selector + ' > ul > li')) {
            const label = row.querySelector('button').textContent
            const snippet = row.querySelector('code').textContent
            const reference = row.querySelector('small').textContent
            if (label.startsWith(file + ' · ') && snippet.includes(term)) return { label, snippet, reference }
          }
        },
        related,
        f.declaration,
        f.newName,
      ),
    'versioned declaration hit',
  )
  const [, line, endLine] = /第 (\d+)–(\d+) 行/.exec(hit.label) ?? []
  const [, blobPrefix, startByte, endByte] =
    / · ([a-f0-9]{10}) · 位元組 (\d+)–(\d+)$/.exec(hit.reference) ?? []
  const version = await git('rev-parse', revision + ':' + f.declaration)
  assert.equal(blobPrefix, version.slice(0, 10))
  const expected = await gitRaw('show', revision + ':' + f.declaration)
  assert.equal(hit.snippet, bytes(expected).subarray(Number(startByte), Number(endByte)).toString())
  assert.equal(Number(line), bytes(expected).subarray(0, Number(startByte)).toString().split('\n').length)
  assert.equal(Number(endLine), Number(line) + hit.snippet.trimEnd().split('\n').length - 1)
  await tap(related + ' > ul button', hit.label)
  await seen(async () => (await file())?.highlight === hit.snippet, 'pinned related snippet in file preview')
  const excerpt = await file()
  assert.equal(excerpt.path, f.declaration)
  assert.equal(excerpt.revision, revision)
  assert.equal(excerpt.version, version)
  assert.match(excerpt.location, new RegExp('^第 ' + line + ' 行 · 位元組 ' + startByte + '$'))
  assert.equal(excerpt.content, bytes(expected).subarray(Number(startByte)).toString())
  assert.deepEqual(await snapshot(f, git), before)

  phase('read-only session reflects an external atomic save')
  await tap('button[aria-label="新增會話"]')
  await seen(
    () =>
      ui((initial, proposal) => {
        const id = document.querySelector('.neo-nav-sessions [aria-current=page]')?.dataset.sessionId
        const editor = document.querySelector('.session-composer textarea:enabled')
        return (
          id && id !== initial && id !== proposal &&
          !!document.querySelector('.neo-empty-title') &&
          !document.querySelector('.neo-picker, [aria-modal=true]') &&
          editor?.offsetWidth && editor === document.activeElement && editor.value === ''
        )
      }, f.sessionId, proposalSession),
    'focused new workspace conversation',
  )
  await ready()
  await tap('button[aria-label="工作台工具"]')
  await tap('.neo-tools-menu [role="menuitem"]', '檢閱')
  await contains('.neo-git-status', 'staged-note.txt')
  await tap('.neo-git-views button', '已暫存')
  await contains('.neo-review .neo-file-tree', 'staged-note.txt')
  assert.equal(await ui(() => !!document.querySelector('.neo-new-proposal')), false)
  assert.ok(!(await text('.neo-review')).includes('建立 Git 提案對話'))
  await openFile(f.live)
  await contains(code, f.liveBefore)
  const liveBefore = await file()
  assert.equal(liveBefore.path, f.live)
  assert.equal(liveBefore.revision, null)
  assert.equal(liveBefore.source, '工作區')
  assert.equal(liveBefore.content, f.liveBefore)
  const navigation = await ui(() => performance.timeOrigin)
  const saveAs = path.join(f.workspace, 'external-save.tmp')
  const save = await run(
    process.env.IH_NEO_NODE,
    [
      '-e',
      `
    const fs = require('node:fs')
    const [temp, target, content] = process.argv.slice(1)
    fs.writeFileSync(temp, content, { flag: 'wx' })
    fs.renameSync(temp, target)
    console.log(Date.now())
  `,
      saveAs,
      path.join(f.workspace, f.live),
      f.liveAfter,
    ],
    { cwd: f.workspace, windowsHide: true },
  )
  const savedAt = Number(save.stdout.trim())
  assert.ok(Number.isSafeInteger(savedAt) && savedAt > 0)
  // Poll the rendered DOM only. A reload, click, RPC read or tab change could mask a broken watcher.
  const liveAfter = await seen(
    async () => {
      const current = await file()
      return current?.content === f.liveAfter && current
    },
    'watcher updates the already-open file',
    15000,
  )
  const updateMs = Date.now() - savedAt
  assert.equal(liveAfter.path, f.live)
  assert.equal(liveAfter.source, '工作區')
  assert.equal(liveAfter.revision, null)
  assert.notEqual(liveAfter.version, liveBefore.version)
  assert.equal(await git('rev-parse', 'HEAD'), f.base)
  assert.equal(await indexHash(f), before.index)
  assert.equal(await fs.readFile(path.join(f.workspace, f.live), 'utf8'), f.liveAfter)
  assert.equal(await ui(() => performance.timeOrigin), navigation)
  assert.equal((await ui(() => window.neo.request('bootstrap'))).windowId, boot.windowId)

  return {
    mode,
    build: {
      ...boot.build,
      runtimeAssetSha256: Object.fromEntries(
        await Promise.all(
          [
            'index.html',
            'workbench.js',
            'workbench.css',
            'retained.css',
            'Inter.ttf',
            'fork-client.cjs',
            'source.json',
          ].map(async (name) => [
            name,
            hash('sha256', await fs.readFile(path.join(path.dirname(main), '../build', name))),
          ]),
        ),
      ),
    },
    rename: {
      base: f.base,
      revision,
      edits,
      proposalRef,
      operationRef,
      request,
      originalHighlight: original.highlight,
      publicNameWarning: true,
      runtimeNameWarning: true,
      openedPublishedFile: true,
      checkedRemainingLiteralAtPublishedCommit: true,
      observed: true,
      workspaceUnchanged: true,
    },
    retrieval: {
      revision,
      path: f.declaration,
      version,
      lines: [Number(line), Number(endLine)],
      bytes: [Number(startByte), Number(endByte)],
      snippet: hit.snippet,
      opened: true,
    },
    live: { path: f.live, before: liveBefore.version, after: liveAfter.version, updateMs, refreshed: false },
  }
}

async function indexHash(f) {
  return hash('sha256', await fs.readFile(path.join(f.workspace, '.git/index')))
}

async function snapshot(f, git) {
  const files = {}
  for (const name of Object.keys(f.original))
    files[name] = await fs.readFile(path.join(f.workspace, name), 'utf8')
  return {
    head: await git('rev-parse', 'HEAD'),
    branches: await git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'),
    status: await git('status', '--porcelain=v1', '--untracked-files=all'),
    index: await indexHash(f),
    files,
  }
}

async function start() {
  assert.ok(folder && main && ['dev', 'portable'].includes(mode), 'Use the QA launcher')
  const fixture = JSON.parse(await fs.readFile(path.join(folder, 'fixture.json'), 'utf8'))
  assert.equal(path.relative(folder, fixture.workspace), 'workspace')
  const gitRaw = async (...args) =>
    (
      await run('git', args, {
        cwd: fixture.workspace,
        windowsHide: true,
        encoding: 'utf8',
      })
    ).stdout
  const git = async (...args) => (await gitRaw(...args)).trimEnd()
  const before = await snapshot(fixture, git)
  assert.equal(before.head, fixture.base)
  assert.deepEqual(before.files, fixture.original)
  let phase = 'browser window startup'
  app.once('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () => {
      void (async () => {
        try {
          const result = await acceptance(win, fixture, gitRaw, before, (label) => {
            phase = label
            console.log(label)
          })
          await fs.writeFile(path.join(folder, 'renderer.json'), JSON.stringify(result) + '\n')
        } catch (error) {
          const dom = await renderer(win)
            .ui(() => document.body.innerText.slice(0, 12000))
            .catch(() => '')
          await fs.writeFile(path.join(folder, 'error.txt'), phase + '\n' + error.stack + '\n\n' + dom)
          const screenshot = await win.webContents.capturePage().catch(() => null)
          if (screenshot) await fs.writeFile(path.join(folder, 'error.png'), screenshot.toPNG())
        } finally {
          app.quit()
        }
      })()
    })
  })
  require(main)
}

start().catch(async (error) => {
  if (folder) await fs.writeFile(path.join(folder, 'error.txt'), String(error.stack) + '\n')
  else console.error(error)
  app.quit()
})

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const { createReadStream } = require('node:fs')
const fs = require('node:fs/promises')
const { createServer } = require('node:http')
const { createRequire } = require('node:module')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { fileURLToPath, pathToFileURL } = require('node:url')
const { parseArgs, promisify } = require('node:util')

const sha = (value) => createHash('sha256').update(value).digest('hex')
const writeJson = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n')
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
const maybe = (promise) =>
  promise.catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
const journalName = /^session\.v\d+\.jsonl$/
const previewUnits = 4096

function inside(parent, item) {
  const relative = path.relative(parent, item)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  )
}

async function physicalOutput(directory) {
  try {
    return await fs.realpath(directory)
  } catch (error) {
    const parent = path.dirname(directory)
    if (error.code !== 'ENOENT' || parent === directory) throw error
    assert.ok(!(await maybe(fs.lstat(directory))), 'Scratch path has a broken link: ' + directory)
    return path.join(await physicalOutput(parent), path.basename(directory))
  }
}

async function proof(root, journalsOnly = false) {
  const rows = {}
  async function walk(relative) {
    for (const item of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const name = path.join(relative, item.name)
      if (journalsOnly && item.name === '.i-harness-locks') continue
      assert.ok(!item.isSymbolicLink(), 'Unexpected linked input: ' + name)
      if (item.isDirectory()) await walk(name)
      else if (item.isFile() && (!journalsOnly || journalName.test(item.name))) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(path.join(root, name))) hash.update(chunk)
        rows[name] = hash.digest('hex')
      }
    }
  }
  await walk('')
  return rows
}

async function goldLocation(gold) {
  const graph = await maybe(readJson(path.join(gold, 'native-graph.json')))
  const manifest = {
    ...(graph?.large && {
      rootSessionId:
        typeof graph.nativeFile === 'string' ? path.basename(path.dirname(graph.nativeFile)) : undefined,
      forkSessionId: graph.child?.id,
      successCallId: graph.large.callId,
      errorCallId: graph.error?.callId,
      proposal: graph.patch && { ref: graph.patch.ref, revision: graph.patch.revision },
      archives: [
        {
          id: path.basename(path.dirname(graph.nativeFile)),
          birth: graph.parentBirth,
          name: 'root-original-generation',
        },
        { id: graph.child?.id, birth: graph.child?.birth, name: 'child-original-generation' },
      ],
    }),
    ...(await maybe(readJson(path.join(gold, 'recorded-output-gold.json')))),
  }
  const state =
    (await maybe(fs.realpath(path.join(gold, manifest.state ?? 'state')))) ??
    (await fs.realpath(path.join(gold, 'home')))
  let workspace
  for (const name of manifest.workspace ? [manifest.workspace] : ['workspace', 'work', 'project']) {
    workspace = await maybe(fs.realpath(path.join(gold, name)))
    if (workspace) break
  }
  assert.ok(
    workspace && inside(gold, workspace) && inside(gold, state),
    'Gold requires its native workspace and state',
  )
  return { gold, state, workspace, manifest }
}

async function copyState(gold, target) {
  await fs.cp(gold.state, target, {
    recursive: true,
    filter: (name) => path.basename(name) !== '.i-harness-locks',
  })
  const lane = path.join(target, 'sessions', sha(gold.workspace.toLowerCase()))
  for (const { id, birth, name } of gold.manifest.archives ?? []) {
    assert.ok(typeof id === 'string' && id !== '.' && id !== '..' && /^[a-zA-Z0-9_-]+$/.test(id))
    const archive = await maybe(fs.realpath(path.join(gold.gold, 'archived-native', name)))
    if (!archive) continue
    assert.ok(inside(gold.gold, archive))
    const journals = (await fs.readdir(archive)).filter((file) => journalName.test(file))
    assert.equal(journals.length, 1)
    const first = JSON.parse((await fs.readFile(path.join(archive, journals[0]), 'utf8')).split('\n')[0])
    assert.equal(first.digest, birth)
    assert.equal(first.ops[0].value.sessionId, id)
    const destination = path.join(lane, id)
    const existing = await maybe(fs.realpath(destination))
    if (existing) {
      assert.ok(inside(target, existing) && path.relative(target, existing))
      await fs.rename(existing, path.join(path.dirname(target), path.basename(target) + '-replaced-' + id))
    }
    await fs.cp(archive, destination, { recursive: true, errorOnExist: true, force: false })
  }
}

function outputFacts(log) {
  const records = log.records()
  const facts = records.flatMap((record) =>
    record.ops.flatMap(({ patch }) =>
      patch?.neoTextFact
        ? [{ fact: patch.neoTextFact, revision: record.seq - 1, digest: record.digest }]
        : [],
    ),
  )
  const requests = new Map(
    facts.filter(({ fact }) => fact.type === 'tool/request').map(({ fact, revision }) => [revision, fact]),
  )
  return facts.flatMap(({ fact, revision, digest }) => {
    if (fact.type !== 'tool/result' || typeof fact.content !== 'string') return []
    const request = requests.get(fact.request)
    const call = request?.calls.find(({ id }) => id === fact.callId)
    if (!call || request.inputId !== fact.inputId || request.start !== fact.start) return []
    return [
      {
        inputId: fact.inputId,
        start: fact.start,
        callId: fact.callId,
        request: fact.request,
        requestAnchor: fact.request + '.' + records[fact.request].digest,
        resultRevision: revision,
        resultAnchor: revision + '.' + digest,
        tool: call.name,
        errorCode: fact.errorCode,
        original: fact.content,
      },
    ]
  })
}

function hits(text, marker) {
  assert.ok(typeof marker === 'string' && marker.length && marker.length <= 256)
  const positions = []
  for (let index = text.indexOf(marker); index !== -1; index = text.indexOf(marker, index + 1)) {
    positions.push({ offset: index, line: text.slice(0, index).split('\n').length })
  }
  return positions
}

function findMarker(text) {
  const candidates = new Set(
    text.slice(previewUnits).match(/\b[\w-]*(?:needle|marker|sentinel|diagnostic|breakpoint)[\w-]*\b/gi) ??
      [],
  )
  return [...candidates].find((word) => word.length >= 10 && hits(text, word).length >= 2)
}

async function readFixture(runtime, gold, copy, options) {
  const req = createRequire(path.join(runtime, 'package.json'))
  const { openCommitLog } = await import(pathToFileURL(req.resolve('@i-harness/session-commit-log')).href)
  const root = path.join(copy, 'sessions', sha(gold.workspace.toLowerCase()))
  const sessions = []
  const manifest = gold.manifest
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const files = await fs.readdir(path.join(root, entry.name))
    if (!files.some((name) => journalName.test(name))) continue
    const reader = await openCommitLog({ root, sessionId: entry.name }, 'read')
    try {
      const header = reader.header()
      if (header.kind !== 'ih-neo/text-session' || header.sessionId !== entry.name) continue
      sessions.push({
        id: reader.sessionId,
        birth: reader.records()[0].digest,
        header,
        outputs: outputFacts(reader),
      })
    } finally {
      await reader.close()
    }
  }
  const markerHint = options.marker ?? manifest.marker
  const candidates = sessions.filter((row) => !manifest.rootSessionId || row.id === manifest.rootSessionId)
  let selected
  for (const session of candidates) {
    for (const row of session.outputs) {
      if (
        row.errorCode ||
        row.original.length <= previewUnits ||
        (manifest.successCallId && row.callId !== manifest.successCallId)
      )
        continue
      const marker = markerHint ?? findMarker(row.original)
      const found = marker ? hits(row.original, marker) : []
      if (options.expect === 'gap' || (found.length >= 2 && found[0].offset > previewUnits)) {
        selected = { session, row, marker, found }
        break
      }
    }
    if (selected) break
  }
  assert.ok(
    selected,
    'Gold needs a completed large tool result with two recorded marker hits beyond the preview. Supply --marker if needed.',
  )
  const { session, row, marker, found } = selected
  const rootSession = { id: session.id, birth: session.birth }
  if (options.expect === 'gap') return { root: rootSession, output: row, expect: 'gap' }
  const error =
    session.outputs.find(
      (r) =>
        r.errorCode &&
        r.inputId === row.inputId &&
        (!manifest.errorCallId || r.callId === manifest.errorCallId),
    ) ??
    session.outputs.find((r) => r.errorCode && (!manifest.errorCallId || r.callId === manifest.errorCallId))
  assert.ok(error, 'Gold needs a recorded tool error')
  let recordedPath
  try {
    recordedPath = JSON.parse(row.original).path
  } catch {}
  const editedFile = options['edited-file'] ?? manifest.editedFile ?? recordedPath
  assert.ok(
    typeof editedFile === 'string' && !path.isAbsolute(editedFile),
    'Supply the relative edited file via --edited-file',
  )
  const currentFile = await fs.realpath(path.resolve(gold.workspace, editedFile))
  assert.ok(inside(gold.workspace, currentFile), 'Edited file must be in the synthetic workspace')
  if (manifest.proposal) {
    const git = async (...args) =>
      (
        await promisify(execFile)('git', ['--no-optional-locks', ...args], {
          cwd: gold.workspace,
          encoding: 'utf8',
          windowsHide: true,
        })
      ).stdout
    const revision = (await git('rev-parse', '--verify', manifest.proposal.ref)).trim()
    assert.equal(revision, manifest.proposal.revision)
    assert.ok(
      !(await git('show', revision + ':' + editedFile)).includes(marker),
      'The changed proposal still contains the original marker',
    )
  } else {
    assert.ok(
      !(await fs.readFile(currentFile, 'utf8')).includes(marker),
      'The present workspace still contains the historical marker',
    )
  }
  const fork = sessions.find(
    ({ id, header }) =>
      (!manifest.forkSessionId || id === manifest.forkSessionId) &&
      header.fork?.operation?.sourceSessionId === session.id &&
      header.fork.sourceBirth === session.birth,
  )
  assert.ok(fork, 'Gold needs a verified published fork of the source')
  assert.equal(sha(fork.header.forkContent), fork.header.fork.contentDigest)
  const inherited = JSON.parse(fork.header.forkContent).turns.flatMap((turn) =>
    turn.messages.filter((message) => message.role === 'tool' && message.callId === row.callId),
  )
  assert.ok(
    inherited.some((message) => message.content === row.original),
    'Fork must carry the recorded output snapshot',
  )
  return {
    root: rootSession,
    fork: { id: fork.id, birth: fork.birth },
    expect: 'green',
    output: row,
    error,
    marker,
    hits: found,
    editedFile,
    proposalRevision: manifest.proposal?.revision,
  }
}

async function wait(read, label, timeout = 16000) {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await pause(50)
  } while (Date.now() < deadline)
  throw Error('Timed out waiting for ' + label)
}

function assertPage(page, original) {
  assert.equal(typeof page.text, 'string')
  assert.ok(Number.isSafeInteger(page.offset) && page.offset >= 0)
  const end = page.offset + page.text.length
  assert.equal(page.offsetUnit, 'utf16')
  assert.equal(page.totalUnits, original.length)
  assert.equal(page.text, original.slice(page.offset, end), 'Visible page differs from saved bytes')
  assert.ok(page.text.length <= previewUnits, 'Page exceeds the bounded read size')
  assert.equal(page.pageBytes, Buffer.byteLength(page.text))
  assert.equal(page.fieldSha256, sha(original))
  assert.equal(page.fieldBytes, Buffer.byteLength(original))
  assert.equal(page.nextOffset, end < original.length ? end : null)
  const split = (at) =>
    at > 0 &&
    at < original.length &&
    /[\uD800-\uDBFF]/.test(original[at - 1]) &&
    /[\uDC00-\uDFFF]/.test(original[at])
  assert.ok(!split(page.offset) && !split(end), 'Page split a Unicode surrogate pair')
  if (page.nextOffset !== null) assert.notEqual(original.slice(end - 1, end + 1), '\r\n')
}

async function exercise(win, folder, fixture, exchanges) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const find = (selector, label) =>
    ui(
      (selector, label) =>
        [...document.querySelectorAll(selector)].some(
          (element) =>
            element.getClientRects().length &&
            !element.disabled &&
            (label === null ||
              element.getAttribute('aria-label') === label ||
              element.textContent.trim() === label),
        ),
      selector,
      label ?? null,
    )
  const click = (selector, label) =>
    wait(
      () =>
        ui(
          (selector, label) => {
            const button = [...document.querySelectorAll(selector)].find(
              (element) =>
                element.getClientRects().length &&
                !element.disabled &&
                (label === null ||
                  element.getAttribute('aria-label') === label ||
                  element.textContent.trim() === label),
            )
            if (!button) return false
            button.scrollIntoView({ block: 'nearest' })
            button.click()
            return true
          },
          selector,
          label ?? null,
        ),
      label ?? selector,
    )
  const clickText = (selector, text) =>
    wait(
      () =>
        ui(
          (selector, text) => {
            const matches = [...document.querySelectorAll(selector)].filter(
              (element) =>
                element.getClientRects().length && !element.disabled && element.textContent.includes(text),
            )
            if (matches.length !== 1) return false
            matches[0].scrollIntoView({ block: 'nearest' })
            matches[0].click()
            return true
          },
          selector,
          text,
        ),
      text,
    )
  const screenshots = []
  async function capture(name) {
    await ui(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await pause(120)
    const bitmap = await win.webContents.capturePage()
    assert.ok(!bitmap.isEmpty())
    const file = name + '.png'
    await fs.writeFile(path.join(folder, file), bitmap.toPNG())
    screenshots.push(file)
  }
  const success = ({ reply }) => {
    assert.equal(reply?.ok, true, JSON.stringify(reply?.error))
    return reply.value
  }
  const launched = await ui(() => window.neo.request('bootstrap', {}))
  assert.equal(launched.build.mode, fixture.mode)
  assert.equal(launched.build.packaged, fixture.mode === 'portable')
  const renderer = await ui(() =>
    [...document.scripts].map(({ src }) => src).find((src) => src.endsWith('/workbench.js')),
  )
  const rendererSha256 = sha(await fs.readFile(fileURLToPath(renderer)))
  const parent = {
    build: launched.build,
    mode: fixture.mode,
    role: fixture.role,
    rendererSha256,
    screenshots,
  }
  const target = fixture[fixture.role]
  const opened = success(
    await wait(
      () => exchanges.find(({ kind, params }) => kind === 'open' && params.sessionId === target.id),
      'cold conversation',
    ),
  )
  assert.equal(opened.birth, target.birth)
  const toolMenu = 'button[aria-label="工作台工具"]'
  const menuItem = '.neo-tools-menu [role="menuitem"]'
  const section = 'section[aria-label="工具輸出"]'
  const rowButton = section + ' button.neo-output-row'
  const savedText = section + ' pre[aria-label="已保存的輸出文字"]'
  const provenanceLabel = fixture.role === 'fork' ? '分支保存的原始回傳' : '本會話的原始回傳'
  const selector = '[data-row-id=' + JSON.stringify('work:' + fixture.output.inputId) + ']'
  if (fixture.role === 'root' && (await find(selector + ' button[aria-expanded=false]')))
    await click(selector + ' button[aria-expanded=false]')
  if (fixture.expect === 'gap') {
    assert.ok(
      !(await find('button', '查看完整輸出')),
      'The baseline unexpectedly has the new timeline affordance',
    )
    await click(toolMenu)
    await wait(() => find(menuItem, '上下文'), 'baseline workbench menu')
    assert.ok(!(await find(menuItem, '工具輸出')), 'The baseline unexpectedly has the new output sidebar')
    await capture('01-baseline-missing-output-entry')
    return { ...parent, evidence: { toolResultInNativeJournal: true, recordedOutputUiAvailable: false } }
  }

  async function openOutputs() {
    if (await find(section)) return
    await click(toolMenu)
    await click(menuItem, '工具輸出')
    await wait(() => find(section), 'recorded output sidebar')
  }
  const outputCalls = (from = 0) => exchanges.slice(from).filter(({ kind }) => /output/.test(kind))
  const output = fixture.output
  const validateIdentity = (row, record = output) => {
    assert.equal(row.callId, record.callId)
    assert.equal(row.tool, record.tool)
    assert.equal(row.sourceSessionId, fixture.root.id)
    assert.equal(row.sourceBirth, fixture.root.birth)
    assert.equal(row.requestAnchor, record.requestAnchor)
    assert.equal(row.resultAnchor, record.resultAnchor)
    assert.equal(row.status, record.errorCode ? 'error' : 'recorded')
    assert.equal(row.errorCode, record.errorCode)
    assert.equal(row.provenance, fixture.role === 'fork' ? 'inherited-original' : 'native')
  }
  const readPage = async (from, predicate = () => true) => {
    const item = await wait(
      () =>
        outputCalls(from).find(
          ({ reply }) => reply?.ok && typeof reply.value?.text === 'string' && predicate(reply.value),
        ),
      'bounded output IPC page',
    )
    const page = success(item)
    await wait(
      () =>
        ui(
          (selector, text) => {
            const node = document.querySelector(selector)
            return node?.getClientRects().length && node.textContent === text
          },
          savedText,
          page.text,
        ),
      'rendered saved output',
    )
    return page
  }
  const requestPage = (from, kind) =>
    wait(
      () => outputCalls(from).find(({ params }) => kind === undefined || params.query?.kind === kind),
      'saved-output ' + (kind ?? 'navigation'),
    )
  const searchForMarker = async () => {
    const box = section + ' input[aria-label="搜尋已保存的輸出"]'
    await wait(() => find(box), 'output search field')
    await ui(
      (selector, text) => {
        const input = document.querySelector(selector)
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      },
      box,
      fixture.marker,
    )
    const fromSearch = exchanges.length
    await click(section + ' button', '尋找')
    const item = await requestPage(fromSearch, 'find')
    assert.equal(item.params.query.query, fixture.marker)
    const matches = success(item).rows.filter((match) => match.ref === original.ref)
    assert.deepEqual(
      matches.map(({ offset, line }) => ({ offset, line })),
      fixture.hits,
    )
    for (const match of matches) {
      validateIdentity(match)
      await wait(
        () =>
          ui(
            (selector, row) =>
              [...document.querySelectorAll(selector)].some(
                (button) =>
                  button.getClientRects().length &&
                  button.dataset.outputRef === row.ref &&
                  button.querySelector('code')?.textContent === row.snippet &&
                  button.querySelector('small')?.textContent.includes('第 ' + row.line + ' 行'),
              ),
            rowButton,
            match,
          ),
        'visible line for saved-output match at ' + match.offset,
      )
    }
    return matches
  }
  const verifyProof = async (page) => {
    await click(section + ' .neo-output-proof:not([open]) summary', '核對參照與完整文字')
    await wait(
      () =>
        ui(
          (selector, digest) => {
            const code = document.querySelector(
              selector + ' .neo-output-proof[open] code[aria-label="完整文字 SHA-256"]',
            )
            return code?.getClientRects().length && code.textContent === digest
          },
          section,
          page.fieldSha256,
        ),
      'visible full-output SHA-256',
    )
    const shown = await ui(
      (selector) => document.querySelector(selector + ' [data-output-provenance]')?.innerText,
      section,
    )
    assert.equal(shown, provenanceLabel + ' · 紀錄 ' + page.record.revision)
  }
  await openOutputs()
  const list = success(
    await wait(
      () =>
        outputCalls().find(
          ({ reply }) =>
            reply?.ok &&
            reply.value?.kind === 'list' &&
            reply.value.rows.some(({ callId }) => callId === output.callId),
        ),
      'native output list',
    ),
  )
  const original = list.rows.find(({ callId }) => callId === output.callId)
  validateIdentity(original)
  const matches = await searchForMarker()
  await capture('01-recorded-output-matches')

  let mark = exchanges.length
  await clickText(rowButton, matches[0].snippet)
  const first = await readPage(mark, (page) => page.record?.ref === original.ref)
  validateIdentity(first.record)
  assertPage(first, output.original)
  assert.equal(first.offset, fixture.hits[0].offset)
  await verifyProof(first)
  await capture('02-recorded-output-original')
  mark = exchanges.length
  await click(section + ' button', '下一段文字')
  const next = await readPage(
    mark,
    (page) => page.record?.ref === original.ref && page.offset === first.nextOffset,
  )
  assertPage(next, output.original)
  await capture('03-recorded-output-next-page')

  const subsequent = await searchForMarker()
  mark = exchanges.length
  await clickText(rowButton, subsequent[1].snippet)
  const second = await readPage(mark, (page) => page.record?.ref === original.ref)
  assertPage(second, output.original)
  assert.equal(second.offset, fixture.hits[1].offset)
  await capture('04-recorded-output-second-match')

  const errorRow = list.rows.find(({ callId }) => callId === fixture.error.callId)
  validateIdentity(errorRow, fixture.error)
  let back
  for (let step = 0; step < 5 && back?.kind !== 'list'; step++) {
    const from = exchanges.length
    await click(section + ' button', '返回上一頁')
    back = success(await requestPage(from))
  }
  assert.equal(back?.kind, 'list')
  mark = exchanges.length
  await clickText(
    rowButton + '[data-output-ref=' + JSON.stringify(errorRow.ref) + ']',
    fixture.error.errorCode,
  )
  const error = await readPage(mark, (page) => page.record?.ref === errorRow.ref)
  validateIdentity(error.record, fixture.error)
  assertPage(error, fixture.error.original)
  await verifyProof(error)
  assert.ok(
    await ui(
      (selector, errorCode) => document.querySelector(selector).innerText.includes(errorCode),
      section,
      fixture.error.errorCode,
    ),
    'Recorded error status is not visible',
  )
  await capture('05-recorded-output-error')
  return {
    ...parent,
    evidence: {
      provenance: original.provenance,
      resultAnchor: output.resultAnchor,
      errorCode: fixture.error.errorCode,
      sha256: first.fieldSha256,
      fieldBytes: first.fieldBytes,
      hits: fixture.hits,
      pageOffset: next.offset,
      secondMatchOffset: second.offset,
      provenanceLabel,
    },
  }
}

async function runRenderer() {
  const { app, ipcMain, session } = require('electron')
  const { NEO_OUTPUT_AUDIT_DIR: folder, NEO_OUTPUT_AUDIT_MAIN: main } = process.env
  process.argv = process.argv.filter((arg) => arg !== '--user-data-dir=' + process.env.IH_NEO_DESKTOP_HOME)
  const fixture = await readJson(path.join(folder, 'fixture.json'))
  const exchanges = []
  const requests = []
  const originalHandle = ipcMain.handle
  ipcMain.handle = function (channel, listener) {
    if (channel !== 'neo:request') return originalHandle.call(this, channel, listener)
    ipcMain.handle = originalHandle
    return originalHandle.call(this, channel, async (event, kind, params) => {
      requests.push(kind)
      const reply = await listener(event, kind, params)
      if (kind === 'open' || /(?:output|result|fork\/history)/.test(kind))
        exchanges.push({ kind, params, reply })
      return reply
    })
  }
  let blocked = 0
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((request, done) => {
      const cancel = /^(https?|wss?|ftp):/i.test(request.url)
      if (cancel) blocked++
      done({ cancel })
    })
  })
  app.once('browser-window-created', (_, win) => {
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once(
      'did-finish-load',
      () =>
        void (async () => {
          try {
            const report = await exercise(win, folder, fixture, exchanges)
            assert.equal(blocked, 0, 'Unexpected external renderer request was blocked')
            assert.ok(
              !requests.some((kind) =>
                /^(?:submit|ask|send|turn\/submit|fork\/create|model-work\/start|jobs\/start)$/.test(kind),
              ),
              'Recorded output inspection tried to start new work',
            )
            await writeJson(path.join(folder, 'renderer.json'), {
              ...report,
              requests,
              blockedRendererRequests: blocked,
            })
          } catch (error) {
            await fs.writeFile(path.join(folder, 'renderer-error.txt'), String(error.stack))
            const dom = await win.webContents
              .executeJavaScript(
                "document.querySelector('section[aria-label=\"工具輸出\"]')?.innerText.slice(0, 4000) ?? ''",
              )
              .catch(() => '')
            if (dom) await fs.writeFile(path.join(folder, 'renderer-panel.txt'), dom)
            process.exitCode = 1
          } finally {
            app.quit()
          }
        })(),
    )
  })
  require(main)
}

async function launch(folder, mode, role, fixture, gold, runtime, portable, endpoint) {
  const local = (name) => path.join(folder, name)
  await fs.mkdir(folder)
  const state = local('state')
  await copyState(gold, state)
  if (role === 'fork') {
    // A cold fork must use its saved snapshot even when the source journal is absent.
    const copiedSource = path.join(state, 'sessions', sha(gold.workspace.toLowerCase()), fixture.root.id)
    const physicalSource = await fs.realpath(copiedSource)
    assert.ok(inside(state, physicalSource) && path.relative(state, physicalSource))
    await fs.rename(physicalSource, local('detached-native-source'))
  }
  const before = await proof(state, true)
  await writeJson(local('fixture.json'), { ...fixture, mode, role })
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(name),
    ),
  )
  for (const [name, directory] of Object.entries({
    HOME: 'user',
    APPDATA: 'roaming',
    LOCALAPPDATA: 'local',
    TEMP: 'temp',
    XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data',
    XDG_CACHE_HOME: 'cache',
    IH_CONFIG_DIR: 'providers',
    IH_NEO_DESKTOP_HOME: 'desktop',
  })) {
    env[name] = local(directory)
    await fs.mkdir(env[name])
  }
  Object.assign(env, {
    USERPROFILE: env.HOME,
    TMP: env.TEMP,
    TMPDIR: env.TEMP,
    IH_NEO_HOME: state,
    IH_NEO_RUNTIME: runtime,
    IH_NEO_NODE: process.execPath,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'qa-recorded-output',
    IH_NEO_BASE_URL: endpoint,
    IH_NEO_API_KEY: 'loopback-only',
    NO_PROXY: '127.0.0.1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: local('absent-git-config'),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    ELECTRON_ENABLE_LOGGING: '1',
    NEO_OUTPUT_AUDIT_DIR: folder,
  })
  const desktop = path.resolve(__dirname, '../apps/desktop')
  const args = ['--user-data-dir=' + env.IH_NEO_DESKTOP_HOME]
  let executable
  if (mode === 'dev') {
    env.NEO_OUTPUT_AUDIT_MAIN = path.join(desktop, 'src/main.cjs')
    executable = createRequire(path.join(desktop, 'package.json'))('electron')
    args.push(__filename)
  } else {
    const copy = local('private-portable')
    await fs.cp(portable, copy, { recursive: true })
    const app = path.join(copy, 'resources/app')
    const manifest = path.join(app, 'package.json')
    const pkg = await readJson(manifest)
    env.NEO_OUTPUT_AUDIT_MAIN = await fs.realpath(path.resolve(app, pkg.main))
    assert.ok(inside(app, env.NEO_OUTPUT_AUDIT_MAIN))
    env.IH_NEO_RUNTIME = path.join(copy, 'resources/gateway')
    const driver = 'recorded-output-desktop-audit.cjs'
    await fs.copyFile(__filename, path.join(app, driver))
    await writeJson(manifest, { ...pkg, main: driver })
    executable = path.join(copy, 'I-Harness.exe')
  }
  args.push('--workspace', gold.workspace, '--session', fixture[role].id)
  const result = await promisify(execFile)(executable, args, {
    cwd: folder,
    env,
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 2 ** 20,
  }).catch((error) => error)
  await fs.writeFile(local('electron.stdout.log'), result.stdout ?? '')
  await fs.writeFile(local('electron.stderr.log'), result.stderr ?? '')
  assert.deepEqual(await proof(state, true), before, 'Recorded output browsing changed the copied journals')
  const error = await maybe(fs.readFile(local('renderer-error.txt'), 'utf8'))
  assert.ok(!error, error)
  if (result instanceof Error) throw result
  return { ...(await readJson(local('renderer.json'))), sourceJournalPresent: role !== 'fork' }
}

async function runAudit() {
  const { values } = parseArgs({
    options: {
      gold: { type: 'string' },
      runtime: { type: 'string' },
      portable: { type: 'string' },
      out: { type: 'string' },
      marker: { type: 'string' },
      'edited-file': { type: 'string' },
      expect: { type: 'string', default: 'green' },
      'check-gold': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  const usage =
    'node audit/check-recorded-output-desktop.cjs --gold FIXTURE --runtime DEV_GATEWAY ' +
    '--out SCRATCH [--portable UNPACKED_NEO] [--marker LITERAL] [--edited-file RELATIVE_PATH] ' +
    '[--expect green|gap] [--check-gold]'
  if (values.help) return console.log(usage)
  assert.equal(process.platform, 'win32')
  assert.ok(values.gold && values.runtime && values.out && ['green', 'gap'].includes(values.expect), usage)
  const runtime = await fs.realpath(values.runtime)
  const portable = values.portable && (await fs.realpath(values.portable))
  const gold = await goldLocation(await fs.realpath(values.gold))
  const out = await physicalOutput(path.resolve(values.out))
  const originals = [gold.gold, ...(portable ? [portable] : [])]
  assert.ok(
    ![...originals, runtime, path.resolve(__dirname, '..')].some((input) => inside(input, out)),
    'Scratch must be outside the input artifacts and checkout',
  )
  const before = await Promise.all(originals.map((dir) => proof(dir)))
  await fs.mkdir(out, { recursive: true })
  assert.equal(path.relative(out, await fs.realpath(out)), '')
  const folder = await fs.mkdtemp(path.join(out, 'neo-recorded-output-desktop-'))
  console.log('Audit scratch: ' + folder)
  const preflight = path.join(folder, 'preflight-state')
  await copyState(gold, preflight)
  const fixture = await readFixture(runtime, gold, preflight, values)
  const selected = {
    callId: fixture.output.callId,
    resultAnchor: fixture.output.resultAnchor,
    bytes: Buffer.byteLength(fixture.output.original),
    sha256: sha(fixture.output.original),
    hits: fixture.hits,
    errorCode: fixture.error?.errorCode,
  }
  if (values['check-gold']) {
    assert.deepEqual(await Promise.all(originals.map((dir) => proof(dir))), before)
    return console.log(JSON.stringify(selected))
  }
  let connections = 0
  const server = createServer((_request, response) => response.writeHead(503).end())
  server.on('connection', () => {
    connections++
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + server.address().port
  let failure
  const reports = {}
  try {
    for (const mode of portable ? ['dev', 'portable'] : ['dev']) {
      reports[mode] = {}
      for (const role of fixture.fork ? ['root', 'fork'] : ['root']) {
        const subfolder = mode + '-' + role
        const report = await launch(
          path.join(folder, subfolder),
          mode,
          role,
          fixture,
          gold,
          runtime,
          portable,
          endpoint,
        )
        assert.equal(connections, 0, 'Recorded output inspection attempted a model connection')
        reports[mode][role] = {
          ...report,
          screenshots: report.screenshots.map((name) => subfolder + '/' + name),
        }
        console.log(mode + '/' + role + ' ' + values.expect + ' passed')
      }
    }
    if (portable)
      for (const role of Object.keys(reports.dev))
        assert.deepEqual(reports.dev[role].evidence, reports.portable[role].evidence)
  } catch (error) {
    failure = error
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  try {
    assert.deepEqual(
      await Promise.all(originals.map((dir) => proof(dir))),
      before,
      'Original Gold or Portable changed',
    )
    if (failure) throw failure
    await writeJson(path.join(folder, 'receipt.json'), {
      gold: gold.gold,
      runtime,
      portable,
      expect: values.expect,
      selected,
      originalsUnchanged: true,
      coldModelConnections: connections,
      reports,
    })
    console.log(path.join(folder, 'receipt.json'))
  } catch (error) {
    await writeJson(path.join(folder, 'failure.json'), {
      error: String(error.stack),
      coldModelConnections: connections,
    })
    throw error
  }
}

const electron = Boolean(process.versions.electron)
;(electron ? runRenderer() : runAudit()).catch((error) => {
  console.error(error)
  process.exitCode = 1
  if (electron) require('electron').app.exit(1)
})

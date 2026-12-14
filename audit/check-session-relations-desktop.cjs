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

const section = 'section[aria-label="相關會話"]'
const rows = section + ' button.neo-relation-row'
const history = 'section[aria-label="搜尋命中的歷史片段"]'
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
const writeJson = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const cutLabel = ({ boundary, cut }) =>
  (boundary === 'before' ? '提問之前' : '至已完成的回答') + ' · 紀錄 ' + cut.split('.')[0]
const reviewLabel = ({ id }) => '已完成 · ' + id.slice(0, 12)
const normalizeLabel = (text) => text.replace(/\s+/g, ' ').trim()
const evidenceLabel = (evidence) => {
  if (evidence.kind === 'workspace') return '工作區快照'
  assert.equal(evidence.kind, 'proposal')
  const caption = { same: '目前提交', different: '其他提交', unknown: '未比對' }
  assert.ok(caption[evidence.comparison], 'Unknown proposal comparison')
  return '提案 ' + evidence.revision.slice(0, 8) + ' · ' + caption[evidence.comparison]
}

async function wait(read, label) {
  const end = Date.now() + 20_000
  do {
    const value = await read()
    if (value) return value
    await pause(60)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + label)
}

async function exercise(win, folder, fixture, ipc) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const click = (selector, label, small = false) =>
    wait(
      () =>
        ui(
          (selector, label, small) => {
            const matches = [...document.querySelectorAll(selector)].filter(
              (element) =>
                element.getClientRects().length &&
                !element.disabled &&
                (label === null ||
                  (small ? element.querySelector('small') : element)?.textContent
                    .replace(/\s+/g, ' ')
                    .trim() === label),
            )
            if (matches.length !== 1) return false
            matches[0].scrollIntoView({ block: 'nearest' })
            matches[0].click()
            return true
          },
          selector,
          label ?? null,
          small,
        ),
      label ?? selector,
    )
  const screenshots = []
  async function capture(name, selector, block = 'nearest') {
    await ui(
      async (selector, block) => {
        if (selector) document.querySelector(selector)?.scrollIntoView({ block })
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      },
      selector,
      block,
    )
    await pause(150)
    const bitmap = await win.webContents.capturePage()
    assert.ok(!bitmap.isEmpty(), 'Empty Electron screenshot')
    const filename = name + '.png'
    await fs.writeFile(path.join(folder, filename), bitmap.toPNG())
    screenshots.push(filename)
  }
  const exchange = (kind, after, match = () => true) =>
    wait(() => ipc.slice(after).find((item) => item.kind === kind && match(item)), kind)
  const success = (item) => {
    assert.equal(item.reply?.ok, true, JSON.stringify(item.reply?.error))
    return item.reply.value
  }
  const openPanel = async (current, from = ipc.length) => {
    if (!(await ui((s) => Boolean(document.querySelector(s)?.getClientRects().length), section))) {
      await click('button[aria-label="建立會話分支"]')
      await click('button', '查看相關會話')
    }
    const item = await exchange('relations/page', from, ({ params }) => params.sessionId === current.id)
    assert.equal(item.params.birth, current.birth)
    const page = success(item)
    assert.equal(page.sessionId, current.id)
    assert.equal(page.birth, current.birth)
    assert.equal(page.incomplete, false)
    const timestamps = await ui(
      (values) => {
        const clock = new Intl.DateTimeFormat('zh-Hant', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
        return values.map((value) => clock.format(new Date(value)))
      },
      page.rows.map(({ createdAt }) => createdAt),
    )
    const labels = page.rows.map((row, index) =>
      row.kind === 'fork'
        ? '會話分支 · ' +
          cutLabel({ boundary: row.boundary, cut: row.sourceAnchor }) +
          ' · ' +
          timestamps[index]
        : '已完成 · ' +
          timestamps[index] +
          ' · ' +
          row.jobId.slice(0, 12) +
          ' · ' +
          evidenceLabel(row.evidence),
    )
    const sourceLabel =
      page.source && cutLabel({ boundary: page.source.boundary, cut: page.source.sourceAnchor })
    const visible = await wait(
      () =>
        ui(
          (selector, total) => {
            const list = [...document.querySelectorAll(selector)]
            if (list.length !== total || list.some((row) => !row.getClientRects().length || row.disabled))
              return false
            return list.map((row) => row.querySelector('small').textContent.trim())
          },
          rows,
          page.total + Number(Boolean(page.source)),
        ),
      'rendered relation rows for ' + current.id,
    )
    assert.deepEqual(
      visible.map(normalizeLabel),
      [...(sourceLabel ? [sourceLabel] : []), ...labels],
      'Visible labels must match each native IPC row in display order',
    )
    return {
      page,
      sourceLabel,
      byId: new Map(page.rows.map((row, index) => [row.sessionId ?? row.jobId, labels[index]])),
    }
  }
  const assertFork = (row, edge, source = false) => {
    assert.equal(row.kind, 'fork')
    assert.equal(row.sessionId, source ? edge.parent : edge.id)
    assert.equal(row.birth, source ? edge.parentBirth : edge.birth)
    assert.equal(row.sourceAnchor, edge.cut)
    assert.equal(row.boundary, edge.boundary)
    assert.equal(row.sourceInputId, edge.input)
    if (!source) assert.equal(row.createdAt, edge.createdAt)
  }
  const assertReviews = (page, expected) => {
    const observed = page.rows.filter((row) => row.kind === 'review')
    assert.deepEqual(observed.map(({ jobId }) => jobId).sort(), expected.map(({ id }) => id).sort())
    for (const review of observed) {
      assert.equal(review.status, 'completed')
      assert.equal(review.trigger, 'operator')
      assert.equal(review.sessionId, undefined)
      const original = expected.find(({ id }) => id === review.jobId)
      assert.equal(review.createdAt, original.createdAt)
      assert.deepEqual(review.evidence, original.evidence)
    }
  }
  const { root, child, sibling, grandchild, reviews, childReview, parentAnswer, replacement } = fixture
  const build = (await ui(() => window.neo.request('bootstrap', {}))).build
  assert.equal(build.mode, fixture.mode)
  assert.equal(build.packaged, fixture.mode === 'portable')
  const renderer = await ui(() =>
    [...document.scripts].map(({ src }) => src).find((src) => src.endsWith('/workbench.js')),
  )
  assert.ok(renderer)
  const rendererSha256 = sha(await fs.readFile(fileURLToPath(renderer)))
  const initial = success(await exchange('open', 0, ({ params }) => params.sessionId === root.id))
  assert.equal(initial.birth, root.birth)
  const rootView = await openPanel(root)
  assert.equal(rootView.page.source, null)
  assertReviews(rootView.page, reviews)

  async function readReview(review) {
    const from = ipc.length
    await click(rows, rootView.byId.get(review.id), true)
    const reviewItem = await exchange('relations/review', from)
    assert.deepEqual(reviewItem.params, { sessionId: root.id, birth: root.birth, jobId: review.id })
    const details = success(reviewItem)
    assert.equal(details.jobId, review.id)
    assert.equal(details.status, 'completed')
    assert.equal(details.trigger, 'operator')
    assert.equal(details.createdAt, review.createdAt)
    assert.deepEqual(details.evidence, review.evidence)
    assert.equal(details.result, review.text)
    const rendered = await wait(
      () =>
        ui((selector) => {
          const pre = document.querySelector(selector + ' pre[aria-label="已記錄的審閱結果"]')
          if (pre?.getClientRects().length)
            return {
              result: pre.textContent,
              status: pre.parentElement.querySelector('small').textContent.trim(),
              evidence: pre.parentElement.querySelector('[aria-label="審閱來源"]')?.textContent.trim(),
            }
        }, section),
      'recorded operator review',
    )
    assert.deepEqual(rendered, {
      result: review.text,
      status: reviewLabel(review),
      evidence: evidenceLabel(review.evidence),
    })
    assert.ok(
      !ipc.slice(from).some(({ kind }) => kind === 'open'),
      'Review switched the selected conversation',
    )
    return { details, rendered }
  }

  if (fixture.gitReview) {
    assert.equal(rootView.page.total, 1)
    const review = reviews[0]
    const { details, rendered } = await readReview(review)
    const { currentRevision, currentBlob, source } = fixture.gitReview
    assert.equal(details.comparedRevision, currentRevision)
    assert.deepEqual(details.sources, [source])
    await click(section + ' .neo-relation-sources summary', '送審的檔案片段（1）')
    const visible = await wait(
      () =>
        ui((selector) => {
          const list = document.querySelector(selector + ' .neo-relation-sources[open] li')
          if (list?.getClientRects().length)
            return {
              file: list.querySelector('strong').textContent,
              labels: [...list.querySelectorAll('small')].map((el) =>
                el.textContent.replace(/\s+/g, ' ').trim(),
              ),
            }
        }, section),
      'expanded Git review evidence',
    )
    assert.deepEqual(visible, {
      file: source.path,
      labels: [
        '從 byte ' + source.offset + ' 起，共 ' + source.bytes + ' / ' + source.totalBytes + ' bytes',
        'Git blob ' + source.blob + ' · 目前內容已變更',
        '送審片段 SHA-256 ' + source.excerptSha256,
      ],
    })
    await capture('01-git-review-evidence', section, 'start')
    return {
      mode: fixture.mode,
      build,
      rendererSha256,
      screenshots,
      rootLabels: [...rootView.byId.values()],
      gitEvidence: {
        jobId: review.id,
        createdAt: review.createdAt,
        resultSha256: sha(rendered.result),
        evidence: details.evidence,
        comparedRevision: details.comparedRevision,
        currentBlob,
        source,
        visibleEvidenceLabel: rendered.evidence,
        visibleSource: visible,
      },
    }
  }

  assert.equal(rootView.page.total, 4)
  assertFork(
    rootView.page.rows.find((row) => row.sessionId === child.id),
    child,
  )
  assertFork(
    rootView.page.rows.find((row) => row.sessionId === sibling.id),
    sibling,
  )
  await capture('01-root-relations', section, 'start')

  const review = reviews[0]
  const { details, rendered } = await readReview(review)
  await capture('02-recorded-operator-review', section)
  await click(section + ' button', '返回清單')

  let mark = ipc.length
  await click(rows, rootView.byId.get(child.id), true)
  const childTarget = await exchange('relations/target', mark)
  assert.deepEqual(childTarget.params.target, { kind: 'fork', sessionId: child.id, birth: child.birth })
  assert.deepEqual(success(childTarget), { sessionId: child.id, birth: child.birth })
  const openedChild = await exchange('open', mark, ({ params }) => params.sessionId === child.id)
  assert.equal(openedChild.params.expectedBirth, child.birth)
  assert.equal(success(openedChild).birth, child.birth)
  const childView = await openPanel(child, mark)
  assert.equal(childView.page.total, 2)
  assertFork(childView.page.source, child, true)
  assertFork(
    childView.page.rows.find((row) => row.sessionId === grandchild.id),
    grandchild,
  )
  assertReviews(childView.page, [childReview])
  await capture('03-child-direct-relations', section, 'start')

  mark = ipc.length
  await click(rows, childView.sourceLabel, true)
  const parentTarget = await exchange('relations/target', mark)
  assert.deepEqual(parentTarget.params.target, { kind: 'source', sessionId: root.id, birth: root.birth })
  assert.deepEqual(success(parentTarget), { sessionId: root.id, birth: root.birth, anchor: child.cut })
  const openedParent = await exchange('open', mark, ({ params }) => params.sessionId === root.id)
  assert.equal(openedParent.params.anchor, child.cut)
  assert.equal(openedParent.params.expectedBirth, root.birth)
  const passage = success(openedParent).passage
  const cutRevision = Number(child.cut.split('.')[0])
  assert.equal(passage.anchor, child.cut)
  assert.equal(passage.revision, cutRevision)
  assert.equal(passage.events.find((entry) => entry.revision === cutRevision)?.fact.answer, parentAnswer)
  await wait(
    () =>
      ui(
        (selector, revision, answer) => {
          const node = document.querySelector(selector)
          return (
            node?.getClientRects().length &&
            node.querySelector('header strong')?.textContent.trim() === '搜尋命中 · 紀錄 ' + revision &&
            node.innerText.includes(answer)
          )
        },
        history,
        cutRevision,
        parentAnswer,
      ),
    'parent history at exact source cut',
  )
  await capture('04-parent-at-exact-cut', history, 'start')
  const returned = await openPanel(root, mark)
  assert.deepEqual(returned.page.rows, rootView.page.rows)

  // Replace the sibling generation only in this run's private state, leaving the visible row stale.
  const targetDirectory = path.join(folder, 'state', replacement.relative)
  await fs.rename(targetDirectory, path.join(folder, 'parked-original-fork'))
  await fs.rename(path.join(folder, 'replacement', sibling.id), targetDirectory)
  mark = ipc.length
  await click(rows, returned.byId.get(sibling.id), true)
  const stale = await exchange('relations/target', mark)
  assert.deepEqual(stale.params.target, { kind: 'fork', sessionId: sibling.id, birth: sibling.birth })
  assert.equal(stale.reply.ok, false)
  assert.equal(stale.reply.error.code, 'RELATION_UNAVAILABLE')
  const alert = await wait(
    () => ui((selector) => document.querySelector(selector + ' [role="alert"]')?.textContent, section),
    'visible stale relation refusal',
  )
  assert.ok(alert.includes('RELATION_UNAVAILABLE') || alert.includes(stale.reply.error.message))
  assert.ok(
    !ipc.slice(mark).some(({ kind }) => kind === 'open'),
    'Stale row navigated to a replacement session',
  )
  await capture('05-stale-binding-refused', section + ' [role="alert"]')

  return {
    mode: fixture.mode,
    build,
    rendererSha256,
    screenshots,
    rootRows: rootView.page.rows.map((row) => row.sessionId ?? row.jobId).sort(),
    rootLabels: [...rootView.byId.values()],
    childSource: success(parentTarget),
    childRows: childView.page.rows.map((row) => row.sessionId ?? row.jobId).sort(),
    childLabels: [childView.sourceLabel, ...childView.byId.values()],
    operatorReview: {
      id: review.id,
      resultSha256: sha(rendered.result),
      status: details.status,
      createdAt: details.createdAt,
      evidenceLabel: rendered.evidence,
    },
    parentCut: { anchor: passage.anchor, revision: cutRevision },
    stale: { oldBirth: sibling.birth, newBirth: replacement.birth, code: stale.reply.error.code },
  }
}

async function runRenderer() {
  const { app, ipcMain, session } = require('electron')
  const { NEO_RELATIONS_AUDIT_DIR: folder, NEO_RELATIONS_AUDIT_MAIN: main } = process.env
  process.argv = process.argv.filter((arg) => arg !== '--user-data-dir=' + process.env.IH_NEO_DESKTOP_HOME)
  const fixture = await readJson(path.join(folder, 'fixture.json'))
  const calls = []
  const captured = new Set(['open', 'relations/page', 'relations/target', 'relations/review'])
  const handle = ipcMain.handle
  ipcMain.handle = function (channel, listener) {
    if (channel !== 'neo:request') return handle.call(this, channel, listener)
    ipcMain.handle = handle
    return handle.call(this, channel, async (event, kind, params) => {
      const reply = await listener(event, kind, params)
      if (captured.has(kind)) calls.push({ kind, params, reply })
      return reply
    })
  }
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((request, done) =>
      done({ cancel: /^(https?|wss?|ftp):/i.test(request.url) }),
    )
  })
  app.once('browser-window-created', (_, win) => {
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once(
      'did-finish-load',
      () =>
        void (async () => {
          try {
            const report = await exercise(win, folder, fixture, calls)
            await writeJson(path.join(folder, 'renderer.json'), report)
          } catch (error) {
            await fs.writeFile(path.join(folder, 'renderer-error.txt'), String(error.stack))
            process.exitCode = 1
          } finally {
            app.quit()
          }
        })(),
    )
  })
  require(main)
}

function inside(parent, item) {
  const relative = path.relative(parent, item)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  )
}

async function resolveOutput(directory) {
  try {
    return await fs.realpath(directory)
  } catch (error) {
    if (error.code !== 'ENOENT' || path.dirname(directory) === directory) throw error
    return path.join(await resolveOutput(path.dirname(directory)), path.basename(directory))
  }
}

async function fileProof(root, skipLocks = false) {
  const result = {}
  async function walk(relative) {
    const items = await fs.readdir(path.join(root, relative), { withFileTypes: true })
    for (const item of items) {
      const name = path.join(relative, item.name)
      if (skipLocks && item.name === '.i-harness-locks') continue
      assert.ok(!item.isSymbolicLink(), 'Unexpected link: ' + name)
      if (item.isDirectory()) await walk(name)
      else if (item.isFile()) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(path.join(root, name))) hash.update(chunk)
        result[name] = hash.digest('hex')
      }
    }
  }
  await walk('')
  return result
}

async function readNative(state, input) {
  const file = await fs.realpath(input)
  assert.ok(inside(state, file), 'Native evidence must belong to the original fixture state')
  const bytes = await fs.readFile(file)
  const commits = bytes.toString('utf8').trimEnd().split('\n').map(JSON.parse)
  const header = commits[0].ops[0].value
  return { commits, header, relative: path.relative(state, file), sha256: sha(bytes) }
}

async function loadGold(gold) {
  const { passed, expected } = await readJson(path.join(gold, 'result.json'))
  assert.equal(passed, true, 'Gold must be a successful blackbox fixture')
  assert.equal(expected, 'green')
  const graph = await readJson(path.join(gold, 'native-graph.json'))
  const state = await fs.realpath(path.join(gold, 'state'))
  const workspace = await fs.realpath(path.join(gold, 'workspace'))
  assert.ok(inside(gold, state) && inside(gold, workspace))
  const native = ({ file }) => readNative(state, file)
  const identity = ({ id, birth }) => ({ id, birth })
  const edge = ({ id, birth, parent, parentBirth, cut, boundary, input }) => ({
    id,
    birth,
    parent,
    parentBirth,
    cut,
    boundary,
    input,
  })
  const [root, child, sibling, grandchild] = [graph.root, graph.child, graph.sibling, graph.grandchild]
  const [rootLog, childLog, siblingLog, grandchildLog] = await Promise.all(
    [root, child, sibling, grandchild].map(native),
  )
  for (const [record, log] of [
    [root, rootLog],
    [child, childLog],
    [sibling, siblingLog],
    [grandchild, grandchildLog],
  ]) {
    assert.equal(log.commits[0].digest, record.birth)
    assert.equal(log.header.sessionId, record.id)
    if (record.parent) {
      const { sourceBirth, operation } = log.header.fork
      assert.deepEqual(
        {
          id: operation.targetSessionId,
          birth: log.commits[0].digest,
          parent: operation.sourceSessionId,
          parentBirth: sourceBirth,
          cut: operation.sourceAnchor,
          boundary: operation.boundary,
          input: operation.sourceInputId,
        },
        edge(record),
      )
    }
  }
  const [revision, digest] = child.cut.split('.')
  const cut = rootLog.commits[Number(revision)]
  assert.equal(cut.digest, digest)
  const fact = cut.ops[0].patch.neoTextFact
  assert.equal(fact.type, 'turn/end')
  assert.equal(fact.inputId, child.input)
  const review = async (record) => {
    const log = await native(record)
    const terminal = log.commits.at(-1).ops[0].patch.neoJob
    assert.equal(log.header.id, record.id)
    assert.equal(log.header.origin.sessionId, record.sessionId)
    assert.equal(log.header.origin.birth, record.birth)
    assert.equal(log.header.origin.parentCall, undefined)
    assert.equal(log.sha256, record.sha256)
    assert.equal(terminal.status, 'completed')
    assert.equal(terminal.result.text, record.text)
    assert.equal(record.trigger, 'operator')
    assert.equal(log.header.origin.sourceKind, 'workspace')
    return {
      id: record.id,
      text: terminal.result.text,
      createdAt: log.commits[0].at,
      evidence: { kind: 'workspace' },
    }
  }
  assert.equal(graph.rootReviews.length, 2)
  return {
    gold,
    state,
    workspace,
    root: identity(root),
    child: { ...edge(child), createdAt: childLog.commits[0].at },
    sibling: { ...edge(sibling), createdAt: siblingLog.commits[0].at },
    grandchild: { ...edge(grandchild), createdAt: grandchildLog.commits[0].at },
    reviews: await Promise.all(graph.rootReviews.map(review)),
    childReview: await review(graph.childReview),
    parentAnswer: fact.answer,
    siblingLog,
  }
}

async function loadGitReview(gold) {
  const state = await fs.realpath(path.join(gold, 'state'))
  const workspace = await fs.realpath(path.join(gold, 'project'))
  assert.ok(inside(gold, state) && inside(gold, workspace))
  const records = await fs.readdir(state, { recursive: true })
  const logs = await Promise.all(
    records
      .filter((file) => /^session\.v\d+\.jsonl$/.test(path.basename(file)))
      .map((file) => readNative(state, path.join(state, file))),
  )
  const parents = logs.filter(({ header }) => header.kind === 'ih-neo/text-session')
  const jobs = logs.filter(({ header }) => header.kind === 'ih-neo/background-job')
  assert.equal(parents.length, 1)
  assert.equal(jobs.length, 1)
  const [parent] = parents
  const [job] = jobs
  const root = { id: parent.header.sessionId, birth: parent.commits[0].digest }
  assert.equal(root.id, 'source')
  const { origin, id } = job.header
  const terminal = job.commits.at(-1).ops[0].patch.neoJob
  assert.equal(origin.sessionId, root.id)
  assert.equal(origin.birth, root.birth)
  assert.equal(origin.kind, 'review')
  assert.equal(origin.trigger, 'operator')
  assert.equal(origin.sourceKind, 'proposal')
  assert.equal(terminal.type, 'settled')
  assert.equal(terminal.status, 'completed')
  assert.equal(origin.sources.length, 1)
  const { path: filename, offset, bytes, totalBytes, version: blob, excerptSha256 } = origin.sources[0]
  assert.equal(bytes, 4)
  const git = async (...args) =>
    (
      await promisify(execFile)('git', ['--no-optional-locks', ...args], {
        cwd: workspace,
        windowsHide: true,
        encoding: 'buffer',
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: path.join(gold, 'absent-git-config'),
          GIT_TERMINAL_PROMPT: '0',
        },
      })
    ).stdout
  const { revision } = origin
  const capturedBlob = (await git('rev-parse', revision + ':' + filename)).toString().trim()
  assert.equal(capturedBlob, blob)
  const capturedContent = await git('cat-file', 'blob', capturedBlob)
  assert.equal(capturedContent.byteLength, totalBytes)
  const excerpt = capturedContent.subarray(offset, offset + bytes)
  assert.deepEqual(excerpt, Buffer.from('😀', 'utf8'))
  assert.equal(sha(excerpt), excerptSha256)

  const currentRevision = (await git('rev-parse', parent.header.proposal.ref)).toString().trim()
  const currentBlob = (await git('rev-parse', currentRevision + ':' + filename)).toString().trim()
  const currentContent = await git('cat-file', 'blob', currentBlob)
  assert.notEqual(currentRevision, revision)
  assert.notEqual(currentBlob, blob)
  assert.notDeepEqual(currentContent, capturedContent)
  return {
    gold,
    state,
    workspace,
    root,
    reviews: [
      {
        id,
        text: terminal.result.text,
        createdAt: job.commits[0].at,
        evidence: { kind: 'proposal', revision, comparison: 'different' },
      },
    ],
    gitReview: {
      currentRevision,
      currentBlob,
      source: { path: filename, offset, bytes, totalBytes, blob, excerptSha256, comparison: 'different' },
    },
  }
}

async function prepareReplacement(folder, fixture, runtime) {
  const storageEntry = createRequire(path.join(runtime, 'package.json')).resolve(
    '@i-harness/session-commit-log',
  )
  const { createCommitLog } = await import(pathToFileURL(storageEntry).href)
  const replacementRoot = path.join(folder, 'replacement')
  await fs.mkdir(replacementRoot)
  const newLog = await createCommitLog(
    { root: replacementRoot, sessionId: fixture.sibling.id },
    { header: fixture.siblingLog.header },
  )
  let birth
  try {
    birth = newLog.records()[0].digest
  } finally {
    await newLog.close()
  }
  assert.notEqual(birth, fixture.sibling.birth)
  const relative = path.dirname(fixture.siblingLog.relative)
  return {
    replacement: { relative, birth },
    proof: await fileProof(path.join(replacementRoot, fixture.sibling.id), true),
  }
}

async function launch(mode, folder, fixture, runtime, portable, endpoint) {
  const local = (name) => path.join(folder, name)
  await fs.mkdir(folder)
  await fs.cp(fixture.state, local('state'), {
    recursive: true,
    filter: (source) => path.basename(source) !== '.i-harness-locks',
  })
  const before = await fileProof(local('state'), true)
  const staged = fixture.gitReview ? undefined : await prepareReplacement(folder, fixture, runtime)
  const { state: _state, siblingLog: _siblingLog, ...productFixture } = fixture
  await writeJson(local('fixture.json'), { ...productFixture, replacement: staged?.replacement, mode })
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(name),
    ),
  )
  const dirs = {
    HOME: 'user',
    APPDATA: 'roaming',
    LOCALAPPDATA: 'local',
    TEMP: 'temp',
    XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data',
    XDG_CACHE_HOME: 'cache',
    IH_CONFIG_DIR: 'providers',
    IH_NEO_DESKTOP_HOME: 'desktop',
  }
  for (const [name, directory] of Object.entries(dirs)) {
    env[name] = local(directory)
    await fs.mkdir(env[name])
  }
  Object.assign(env, {
    USERPROFILE: env.HOME,
    TMP: env.TEMP,
    TMPDIR: env.TEMP,
    IH_NEO_HOME: local('state'),
    IH_NEO_RUNTIME: runtime,
    IH_NEO_NODE: process.execPath,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'qa-relations',
    IH_NEO_BASE_URL: endpoint,
    IH_NEO_API_KEY: 'loopback-only',
    NO_PROXY: '127.0.0.1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: local('absent-git-config'),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    ELECTRON_ENABLE_LOGGING: '1',
    NEO_RELATIONS_AUDIT_DIR: folder,
  })
  const desktop = path.resolve(__dirname, '../apps/desktop')
  const args = ['--user-data-dir=' + env.IH_NEO_DESKTOP_HOME]
  let executable
  if (mode === 'dev') {
    env.NEO_RELATIONS_AUDIT_MAIN = path.join(desktop, 'src/main.cjs')
    executable = createRequire(path.join(desktop, 'package.json'))('electron')
    args.push(__filename)
  } else {
    const copy = local('private-portable')
    await fs.cp(portable, copy, { recursive: true })
    const app = path.join(copy, 'resources/app')
    const manifest = path.join(app, 'package.json')
    const pkg = await readJson(manifest)
    const main = await fs.realpath(path.resolve(app, pkg.main))
    assert.ok(inside(app, main))
    env.NEO_RELATIONS_AUDIT_MAIN = main
    env.IH_NEO_RUNTIME = path.join(copy, 'resources/gateway')
    const driver = 'session-relations-desktop-audit.cjs'
    await fs.copyFile(__filename, path.join(app, driver))
    await writeJson(manifest, { ...pkg, main: driver })
    executable = path.join(copy, 'I-Harness.exe')
  }
  args.push('--workspace', fixture.workspace, '--session', fixture.root.id)
  const exit = await promisify(execFile)(executable, args, {
    cwd: folder,
    env,
    windowsHide: true,
    timeout: 150_000,
    maxBuffer: 2 ** 20,
  }).catch((error) => error)
  await fs.writeFile(local('electron.stdout.log'), exit.stdout ?? '')
  await fs.writeFile(local('electron.stderr.log'), exit.stderr ?? '')
  const rendererError = await fs.readFile(local('renderer-error.txt'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  assert.ok(!rendererError, rendererError)
  if (exit instanceof Error) throw exit
  const after = await fileProof(local('state'), true)
  if (staged) {
    const { relative } = staged.replacement
    const expected = Object.fromEntries(
      Object.entries(before).filter(
        ([name]) => !inside(local(path.join('state', relative)), local(path.join('state', name))),
      ),
    )
    for (const [name, hash] of Object.entries(staged.proof)) expected[path.join(relative, name)] = hash
    assert.deepEqual(
      after,
      expected,
      'Only the controlled private stale-target replacement may change native state',
    )
  } else {
    assert.deepEqual(after, before, 'Git review inspection wrote native state')
  }
  return readJson(local('renderer.json'))
}

async function runAudit() {
  const { values } = parseArgs({
    options: {
      gold: { type: 'string', multiple: true },
      runtime: { type: 'string' },
      portable: { type: 'string' },
      out: { type: 'string' },
      'review-fixture': { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  const usage =
    'node audit/check-session-relations-desktop.cjs --gold GREEN_FIXTURE [--gold OTHER_GREEN_FIXTURE] ' +
    '--runtime DEV_GATEWAY --out SCRATCH [--portable UNPACKED_NEO] [--review-fixture GIT_REVIEW_FIXTURE]'
  if (values.help) return console.log(usage)
  assert.equal(process.platform, 'win32')
  assert.ok(values.gold?.length && values.runtime && values.out, usage)
  const runtime = await fs.realpath(values.runtime)
  const portable = values.portable && (await fs.realpath(values.portable))
  const golds = await Promise.all(values.gold.map((dir) => fs.realpath(dir)))
  const reviewFixture = values['review-fixture'] && (await fs.realpath(values['review-fixture']))
  const out = await resolveOutput(path.resolve(values.out))
  const originals = [...golds, ...(reviewFixture ? [reviewFixture] : []), ...(portable ? [portable] : [])]
  assert.ok(
    ![...originals, runtime, path.resolve(__dirname, '..')].some((dir) => inside(dir, out)),
    'Scratch must be outside the inputs and checkout',
  )
  const before = await Promise.all(originals.map((directory) => fileProof(directory)))
  const fixtures = await Promise.all([
    ...golds.map(loadGold),
    ...(reviewFixture ? [loadGitReview(reviewFixture)] : []),
  ])
  await fs.mkdir(out, { recursive: true })
  assert.equal(path.relative(out, await fs.realpath(out)), '')
  const root = await fs.mkdtemp(path.join(out, 'neo-session-relations-desktop-'))
  console.log('Audit scratch: ' + root)
  let connections = 0
  const server = createServer((_request, reply) => reply.writeHead(503).end())
  server.on('connection', () => {
    connections++
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + server.address().port
  let failure
  const checks = []
  try {
    for (const [index, fixture] of fixtures.entries()) {
      const modes = portable ? ['dev', 'portable'] : ['dev']
      const run = { gold: fixture.gold, modes: {} }
      for (const mode of modes) {
        const directory = index + 1 + '-' + mode
        const result = await launch(mode, path.join(root, directory), fixture, runtime, portable, endpoint)
        assert.equal(connections, 0, mode + ' contacted the synthetic model endpoint')
        run.modes[mode] = { ...result, screenshots: result.screenshots.map((name) => directory + '/' + name) }
        console.log(mode + ' passed for ' + path.basename(fixture.gold))
      }
      if (portable) {
        const observation = ({
          rootRows,
          rootLabels,
          childSource,
          childRows,
          childLabels,
          operatorReview,
          parentCut,
          stale,
          gitEvidence,
        }) => ({
          rootRows,
          rootLabels,
          childSource,
          childRows,
          childLabels,
          operatorReview,
          parentCut,
          refusal: stale?.code,
          gitEvidence,
        })
        assert.deepEqual(observation(run.modes.dev), observation(run.modes.portable))
      }
      checks.push(run)
    }
  } catch (error) {
    failure = error
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  try {
    assert.deepEqual(
      await Promise.all(originals.map((directory) => fileProof(directory))),
      before,
      'Original Gold or Portable bytes changed',
    )
    if (failure) throw failure
    await writeJson(path.join(root, 'receipt.json'), {
      runtime,
      ...(portable && { portable }),
      originalsUnchanged: true,
      coldModelConnections: connections,
      checks,
    })
    console.log(path.join(root, 'receipt.json'))
  } catch (error) {
    await writeJson(path.join(root, 'failure.json'), {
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

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
import { digest, json, makeFixture, observeReads } from './session-relations-fixture.mjs'

const { values } = parseArgs({
  options: { runtime: { type: 'string' }, out: { type: 'string' }, seed: { type: 'boolean' } },
})
assert.ok(
  values.runtime && values.out,
  'node audit/check-approved-review-origin.mjs --runtime GATEWAY --out QA_DIR [--seed]',
)
const repo = fileURLToPath(new URL('../', import.meta.url))
const parent = await fs.realpath(values.out)
const relative = path.relative(repo, parent)
assert.ok(
  relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative),
  '--out must be outside the checkout',
)
const dir = await fs.mkdtemp(path.join(parent, 'neo-approved-review-origin-'))
const program = {
  node: process.execPath,
  cli: path.join(repo, 'apps', 'cli', 'src', 'cli.mjs'),
  runtime: await fs.realpath(values.runtime),
}
const fixture = await makeFixture(dir, program)
for (const key of [
  'IH_CONFIG_DIR',
  'IH_NEO_BASE_URL',
  'IH_NEO_PROTOCOL',
  'IH_NEO_API_KEY',
  'IH_NEO_MODEL',
  'IH_NEO_PROMPT_CACHE',
  'NO_PROXY',
  'TEMP',
  'TMP',
  'TMPDIR',
]) {
  process.env[key] = fixture.env[key]
}
const sessionId = 'approved-review-session'
const inputId = 'review-origin-input'
const callId = 'qa_review_call'
const tool = 'start_readonly_review'
const brief = 'Review the orchard ledger without changing files.'
const prompt = 'Use the requested read-only review of ledger.mjs after operator approval.'
const reviewText = 'The orchard ledger declares a single readonly fixture constant.'
const parentAnswer = 'The approved review has a durable job receipt.'
const selection = { profile: null, model: fixture.env.IH_NEO_MODEL }
const launchArgs = { selection, brief, files: ['ledger.mjs'] }
const report = { dir, runtime: program.runtime }
const openWorkspace = (work) => localWorkspace(work, { home: fixture.state, runtime: program.runtime })

function originalFacts(journal) {
  return journal.rows.flatMap(({ seq, digest, ops }) =>
    ops.flatMap(({ patch }) =>
      patch?.neoTextFact ? [{ revision: seq - 1, digest, fact: patch.neoTextFact }] : [],
    ),
  )
}

async function approvedReview(work, label) {
  const approvalEvents = []
  let wireJobId
  let reviewRequests = 0
  let mainContinuations = 0
  const finish = ({ body, offered, result }) => {
    if (offered.length === 0) {
      reviewRequests++
      const payload = JSON.parse(body.messages.findLast(({ role }) => role === 'user').content)
      assert.equal(payload.brief, brief)
      assert.equal(payload.source, 'workspace')
      assert.equal(payload.files.length, 1)
      assert.equal(payload.files[0].path, 'ledger.mjs')
      assert.ok(payload.files[0].content.includes('fixture-readonly-relations-8431'))
      return { text: reviewText }
    }
    mainContinuations++
    assert.equal(result?.id, callId)
    const content = JSON.parse(result.content)
    assert.match(content.id, /^[a-f0-9]{64}$/)
    wireJobId = content.id
    return { text: parentAnswer }
  }
  return fixture.peer.plan(
    label,
    [
      ({ offered, body }) => {
        assert.ok(offered.includes('tool_search'))
        assert.ok(!offered.includes(tool))
        assert.ok(JSON.stringify(body.messages).includes(prompt))
        return { tool: 'tool_search', id: 'qa_discover_review', args: { names: [tool] } }
      },
      ({ offered, result }) => {
        assert.equal(result?.id, 'qa_discover_review')
        assert.ok(JSON.parse(result.content).items.some(({ name }) => name === tool))
        assert.ok(offered.includes(tool))
        return { tool, id: callId, args: launchArgs }
      },
      finish,
      finish,
    ],
    async () =>
      withResource(await openWorkspace(work), async (ws) => {
        const target = ws.location(sessionId)
        const client = await selectModel(ws.load, { model: selection.model })
        return withResource(await target.writer(false), (log) =>
          withResource(ws.backgroundJobs(), async (jobs) => {
            const execution = await target.execute(log, client, {
              backgroundJobs: jobs,
              async requestApproval(call, ctx, effect, plan) {
                assert.equal(call.name, tool)
                assert.equal(call.id, callId)
                assert.deepEqual(JSON.parse(call.argumentsJson), launchArgs)
                assert.equal(ctx.sessionId, sessionId)
                assert.equal(ctx.inputId, inputId)
                assert.equal(effect, 'execute')
                assert.equal(plan.kind, 'review')
                assert.equal(plan.model, selection.model)
                const current = log.records().at(-1)
                assert.equal(
                  current.seq - 1,
                  ctx.request,
                  'approval must follow the committed native request',
                )
                approvalEvents.push({
                  inputId,
                  start: ctx.start,
                  request: ctx.request,
                  callId,
                  effect,
                  decision: 'allow',
                  plan,
                })
                return 'allow'
              },
            })
            return withResource(execution, async ({ submit, session }) => {
              await submit(inputId, prompt, client, true, undefined, undefined, 'ask-changes')
              const outcome = await session.settled(inputId)
              assert.equal(outcome.status, 'completed', outcome.code)
              assert.equal(outcome.answer, parentAnswer)
              assert.equal(approvalEvents.length, 1)
              assert.equal(mainContinuations, 1)
              const job = await jobs.join(sessionId, wireJobId)
              assert.equal(reviewRequests, 1)
              assert.equal(job.trigger, 'approved-tool')
              assert.equal(job.status, 'completed')
              assert.equal(job.result.text, reviewText)
              return job
            })
          }),
        )
      }),
  )
}

function verifyReceipt(journal, job) {
  const facts = originalFacts(journal)
  const request = facts.find(
    ({ fact }) => fact.type === 'tool/request' && fact.calls.some(({ id }) => id === callId),
  )
  const approval = facts.find(({ fact }) => fact.type === 'tool/approval' && fact.callId === callId)
  const result = facts.find(({ fact }) => fact.type === 'tool/result' && fact.callId === callId)
  assert.equal(request.fact.calls[0].name, tool)
  const coordinates = { inputId, start: request.fact.start, request: request.revision, callId }
  assert.deepEqual(job.parentCall, coordinates)
  for (const entry of [approval, result]) {
    for (const [key, value] of Object.entries(coordinates)) assert.equal(entry.fact[key], value)
  }
  assert.equal(approval.fact.decision, 'allow')
  assert.ok(request.revision < approval.revision && approval.revision < result.revision)
  assert.equal(result.fact.errorCode, undefined)
  assert.equal(typeof result.fact.content, 'string')
  const content = JSON.parse(result.fact.content)
  assert.equal(content.id, job.id)
  assert.equal(content.kind, 'review')
  assert.equal(content.trigger, 'approved-tool')
  assert.equal(content.birth, journal.birth)
  assert.equal(content.sessionId, sessionId)
  assert.deepEqual(content.parentCall, coordinates)
  return {
    parent: { sessionId, birth: journal.birth },
    jobId: job.id,
    journal: journal.file,
    request,
    approval,
    result,
    content,
    anchor: `${request.revision}.${request.digest}`,
  }
}

async function createNegativeJobs(job, journal) {
  const wrongTool = originalFacts(journal).find(
    ({ fact }) => fact.type === 'tool/request' && fact.calls.some(({ name }) => name === 'tool_search'),
  )
  assert.ok(wrongTool)
  const cases = [
    {
      label: 'wrong-result-id',
      trigger: 'approved-tool',
      sourceKind: 'workspace',
      parentCall: job.parentCall,
    },
    {
      label: 'wrong-tool',
      trigger: 'approved-tool',
      sourceKind: 'workspace',
      parentCall: { ...job.parentCall, request: wrongTool.revision, callId: 'qa_discover_review' },
    },
    { label: 'goal-evaluation', trigger: 'goal-review', sourceKind: 'goal', parentCall: job.parentCall },
    {
      label: 'approval-evaluation',
      trigger: 'approval-review',
      sourceKind: 'permission',
      parentCall: job.parentCall,
    },
  ]
  const requests = fixture.peer.calls.length
  const created = await withResource(await openWorkspace(fixture.workspace), (ws) =>
    withResource(ws.backgroundJobs(), async (jobs) => {
      const records = []
      for (const { label, ...origin } of cases) {
        // A negative fixture uses the native job API but never claims it was launched by the tool.
        const { id } = await jobs.start(
          {
            ...origin,
            kind: 'review',
            sessionId,
            birth: journal.birth,
            operationId: `qa-negative-${label}`,
            requestDigest: digest(label),
            binding: job.binding,
            protocol: job.protocol,
            revision: job.revision,
            brief: `QA negative fixture ${label}`,
            sources: [],
          },
          async () => ({ status: 'completed', result: { status: 'completed', text: label, sources: [] } }),
          new AbortController().signal,
        )
        const saved = await jobs.join(sessionId, id)
        assert.equal(saved.id, id)
        assert.equal(saved.trigger, origin.trigger)
        assert.deepEqual(saved.parentCall, origin.parentCall)
        assert.equal(saved.modelDispatch, undefined)
        assert.equal(saved.status, 'completed')
        assert.notEqual(id, job.id)
        records.push({ label, id, ...origin })
      }
      return records
    }),
  )
  assert.equal(fixture.peer.calls.length, requests, 'negative fixtures must not dispatch')
  return created
}

async function assertReopens(ws, receipt) {
  const { parent, jobId, anchor, request, result } = receipt
  const origin = await ws.relations.target(parent.sessionId, parent.birth, { kind: 'review-origin', jobId })
  assert.deepEqual(origin, { sessionId: parent.sessionId, birth: parent.birth, anchor })
  return withResource(await ws.location(origin.sessionId).read(), (log) => {
    const history = openTextEventHistory(log)
    const window = history.window(origin.anchor, 'around', 24)
    assert.equal(window.revision, request.revision)
    assert.equal(history.entryAt(request.revision).anchor, origin.anchor)
    assert.deepEqual(window.events.find(({ revision }) => revision === request.revision)?.fact, request.fact)
    assert.deepEqual(window.events.find(({ revision }) => revision === result.revision)?.fact, result.fact)
    return { origin, requestRevision: request.revision, resultRevision: result.revision }
  })
}

function assertUnlinked(row) {
  assert.ok(row)
  assert.equal(row.relatedAnchor, undefined)
  assert.equal(row.relatedInputId, undefined)
  assert.equal(row.parentCall, undefined)
}

function assertUnavailable(ws, birth, jobId) {
  return assert.rejects(ws.relations.target(sessionId, birth, { kind: 'review-origin', jobId }), {
    code: 'RELATION_UNAVAILABLE',
  })
}

async function inspect(positive, other, manual, negatives) {
  return observeReads(fixture, 'approved-review-inspection', async () => {
    const {
      parent: { birth },
      jobId,
      anchor,
    } = positive
    const page = (
      await fixture.cli('approved-review-list', ['relations', '--birth', birth], { id: sessionId })
    ).value
    const detail = (
      await fixture.cli('approved-review-detail', ['relations', '--birth', birth, '--review', jobId], {
        id: sessionId,
      })
    ).value
    const row = page.rows.find((item) => item.jobId === jobId)
    assert.equal(page.incomplete, false)
    assert.deepEqual(
      page.rows.map((item) => item.jobId).sort(),
      [
        jobId,
        manual.id,
        ...negatives.filter((item) => item.trigger === 'approved-tool').map((item) => item.id),
      ].sort(),
    )
    for (const item of [row, detail]) {
      assert.equal(item.jobId, jobId)
      assert.equal(item.trigger, 'approved-tool')
      assert.equal(item.relatedInputId, inputId)
      assert.equal(item.relatedAnchor, anchor)
      assert.equal(item.parentCall, undefined)
    }
    assert.equal(detail.result, reviewText)
    let reopen
    await withResource(await openWorkspace(fixture.workspace), async (ws) => {
      reopen = await assertReopens(ws, positive)
      assertUnlinked(page.rows.find((item) => item.jobId === manual.id))
      assertUnlinked(await ws.relations.review(sessionId, birth, manual.id))
      await assertUnavailable(ws, birth, manual.id)
      for (const fixture of negatives) {
        const listed = page.rows.find((item) => item.jobId === fixture.id)
        if (fixture.trigger === 'approved-tool') {
          assertUnlinked(listed)
          assertUnlinked(await ws.relations.review(sessionId, birth, fixture.id))
        } else {
          assert.equal(listed, undefined)
          await assert.rejects(ws.relations.review(sessionId, birth, fixture.id), {
            code: 'RELATION_UNAVAILABLE',
          })
        }
        await assertUnavailable(ws, birth, fixture.id)
      }
      await assertUnavailable(ws, birth, other.jobId)
      await assertUnavailable(ws, other.parent.birth, other.jobId)
      await assert.rejects(ws.relations.review(sessionId, birth, other.jobId), {
        code: 'RELATION_UNAVAILABLE',
      })
    })
    await withResource(await openWorkspace(fixture.foreign), async (ws) => {
      const foreign = await assertReopens(ws, other)
      assert.notEqual(foreign.origin.birth, birth)
      await assertUnavailable(ws, other.parent.birth, jobId)
    })
    return {
      row,
      detail,
      reopen,
      excluded: negatives,
      foreignJob: other.jobId,
      manualJob: manual.id,
      providerRequests: 0,
    }
  })
}

async function staleGeneration(receipt) {
  const source = path.dirname(receipt.journal)
  const archive = path.join(dir, 'archived-foreign-generation')
  for (const file of [source, archive]) {
    const relative = path.relative(dir, file)
    assert.ok(
      relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative),
    )
  }
  const original = await fs.readFile(receipt.journal)
  const jobs = (await fs.readdir(fixture.state, { recursive: true })).filter(
    (file) =>
      path.basename(path.dirname(file)) === receipt.jobId &&
      /^session\.v\d+\.jsonl$/.test(path.basename(file)),
  )
  assert.equal(jobs.length, 1)
  const existingJob = path.join(fixture.state, jobs[0])
  const oldJob = await fs.readFile(existingJob)
  // Preserve the real original generation while creating a different native birth in its old slot.
  await fs.rename(source, archive)
  await withResource(await openWorkspace(fixture.foreign), async (ws) =>
    withResource(await ws.location(sessionId).writer(false), (writer) => writer.header()),
  )
  const replacement = await fixture.journal(fixture.foreign, sessionId)
  assert.notEqual(replacement.birth, receipt.parent.birth)
  const checked = await observeReads(fixture, 'stale-review-inspection', async () =>
    withResource(await openWorkspace(fixture.foreign), async (ws) => {
      const page = await ws.relations.page(sessionId, { birth: replacement.birth })
      assert.deepEqual(page.rows, [])
      await assertUnavailable(ws, receipt.parent.birth, receipt.jobId)
      await assertUnavailable(ws, replacement.birth, receipt.jobId)
      await assert.rejects(ws.relations.review(sessionId, replacement.birth, receipt.jobId), {
        code: 'RELATION_UNAVAILABLE',
      })
      await withResource(await ws.location(sessionId).read(), (log) => {
        assert.throws(() => openTextEventHistory(log).window(receipt.anchor, 'around'), {
          code: 'STALE_HISTORY_CURSOR',
        })
      })
      return {
        previousBirth: receipt.parent.birth,
        replacementBirth: replacement.birth,
        previousAnchor: receipt.anchor,
        previousJob: receipt.jobId,
        providerRequests: 0,
      }
    }),
  )
  assert.deepEqual(await fs.readFile(path.join(archive, path.basename(receipt.journal))), original)
  assert.deepEqual(await fs.readFile(existingJob), oldJob)
  return checked
}

try {
  const job = await approvedReview(fixture.workspace, 'genuine-approved-tool')
  const journal = await fixture.journal(fixture.workspace, sessionId)
  report.receipt = verifyReceipt(journal, job)
  await fs.writeFile(path.join(dir, 'approved-tool-native-receipt.json'), json(report.receipt))
  if (!values.seed) {
    const foreignJob = await approvedReview(fixture.foreign, 'foreign-approved-tool')
    const foreign = verifyReceipt(await fixture.journal(fixture.foreign, sessionId), foreignJob)
    await fs.writeFile(path.join(dir, 'foreign-native-receipt.json'), json(foreign))
    const manual = await fixture.review('manual-operator-review', fixture.workspace, sessionId)
    const negatives = await createNegativeJobs(job, journal)
    report.inspection = await inspect(report.receipt, foreign, manual, negatives)
    report.stale = await staleGeneration(foreign)
  }
  report.passed = true
} catch (error) {
  report.passed = false
  report.error = error.stack
} finally {
  await fixture.peer.close()
  report.providerRequests = fixture.peer.calls.length
  const resultFile = path.join(dir, 'result.json')
  await fs.writeFile(resultFile, json(report))
  console.log(json({ resultFile, passed: report.passed, error: report.error }))
  if (!report.passed) process.exitCode = 1
}

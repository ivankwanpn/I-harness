import { existsSync } from 'node:fs'
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  copyCommitGeneration,
  openTextEventHistory,
  toolContextJournalHeader,
} from '@ih-neo/commit-log-journal'

const installed = join(
  process.env.ProgramFiles || 'C:/Program Files',
  'I-harness Desktop',
  'resources',
  'gateway',
)
const runtime =
  process.env.IH_NEO_RUNTIME ??
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const entry =
  process.env.IH_NEO_COMMIT_LOG_ENTRY ??
  (runtime && createRequire(join(runtime, 'package.json')).resolve('@i-harness/session-commit-log'))
const storage = entry && (await import(pathToFileURL(entry).href))

const sourceId = 'source'
const targetId = 'destination'
const t0 = '2025-04-17T00:50:30.007Z'
const t1 = '2024-02-29T10:44:20.123Z'
const t2 = '2025-04-17T00:50:31.008Z'
const generation = (root, id) => join(root, id, 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
const anchor = (record) => record.seq - 1 + '.' + record.digest
const meta = (patch) => ({ ops: [{ kind: 'meta', patch }] })
const event = (neoTextFact) => meta({ neoTextFact })
const admitted = { type: 'input/admitted', inputId: 'input', text: ' source\r\n原文 🦊\n ' }
const ended = { type: 'turn/end', inputId: 'input', start: 2, answer: 'source 🧾\n原樣' }

async function fixture(
  onTestFinished,
  { header = toolContextJournalHeader(sourceId), first, commits = [] } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'neo-native-copy-'))
  const sourceRoot = join(dir, 'source-root')
  const stagingRoot = join(dir, 'private-stage')
  const targetRoot = join(dir, 'target-root')
  await mkdir(sourceRoot)
  await mkdir(stagingRoot)
  const sourceLocation = { root: sourceRoot, sessionId: sourceId }
  const target = { root: targetRoot, sessionId: targetId, header: toolContextJournalHeader(targetId) }

  let now = t0
  const sourceWriter = await storage.createCommitLog(
    { ...sourceLocation, now: () => new Date(now) },
    { header, ...first },
  )
  try {
    for (const [at, input] of commits) {
      now = at
      await sourceWriter.append(input)
    }
  } finally {
    await sourceWriter.close()
  }
  const reader = await storage.openCommitLog(sourceLocation, 'read')
  onTestFinished(async () => {
    try {
      await reader.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  return {
    sourceLocation,
    options: { source: { root: sourceRoot, reader }, target, stagingRoot },
    openTarget: () => storage.openCommitLog(target, 'read'),
    sourceFile: generation(sourceRoot, sourceId),
    targetFile: generation(targetRoot, targetId),
  }
}

describe.skipIf(!storage)('copyCommitGeneration with the native commit store', () => {
  it('copies an independent Neo journal, including original tool requests and event text', async ({
    onTestFinished,
  }) => {
    const request = {
      type: 'tool/request',
      inputId: 'input',
      start: 2,
      text: 'source\r\n工具',
      calls: [{ id: 'call', name: 'fixture', argumentsJson: '{"text":"source 🦊"}' }],
    }
    const { options, openTarget, sourceFile } = await fixture(onTestFinished, {
      commits: [
        [t1, event(admitted)],
        [t2, event({ type: 'turn/start', inputId: 'input' })],
        [t2, event(request)],
        [t2, event({ type: 'turn/interrupted', inputId: 'input', start: 2 })],
      ],
    })
    const before = await readFile(sourceFile)
    const source = options.source.reader.records()
    const history = openTextEventHistory(options.source.reader)
    const receipt = await copyCommitGeneration(storage, options)
    const target = await openTarget()
    try {
      const copied = target.records()
      expect(target.header()).toEqual(options.target.header)
      expect(copied.map((r) => r.at)).toEqual([t0, t1, t2, t2, t2])
      expect(copied.slice(1).map((r) => r.ops)).toStrictEqual(source.slice(1).map((r) => r.ops))
      expect(openTextEventHistory(target).page().events).toEqual(history.page().events)
      expect(receipt).toEqual({
        source: { birth: anchor(source[0]), head: anchor(source.at(-1)) },
        target: { birth: anchor(copied[0]), head: anchor(copied.at(-1)) },
        records: 5,
        checks: { timestamps: true, entries: true, ops: true, reboundFields: 0 },
      })
      expect(receipt.target.birth).not.toBe(receipt.source.birth)
      expect(receipt.target.head).not.toBe(receipt.source.head)
      expect(await readFile(sourceFile)).toEqual(before)
      expect(options.source.reader.open).toBe(true)
      expect(await readdir(options.stagingRoot)).toEqual([])
    } finally {
      await target.close()
    }
    const writer = await storage.openCommitLog(options.target, 'write')
    try {
      await writer.append(event({ type: 'input/admitted', inputId: 'another', text: 'only at destination' }))
      expect(writer.records()).toHaveLength(6)
      expect(await readFile(sourceFile)).toEqual(before)
    } finally {
      await writer.close()
    }
  })

  it('preserves birth entries, all commit boundaries and ledger data outside explicit bindings', async ({
    onTestFinished,
  }) => {
    const sourceHeader = { kind: 'ih-neo/model-usage', sessionId: sourceId, birth: 'old-birth' }
    const targetHeader = { ...sourceHeader, sessionId: targetId, birth: 'new-birth' }
    const entries = [{ type: 'fixture', text: 'source\r\n原文' }]
    const patch = {
      modelUsage: { sessionId: sourceId, detail: { sessionId: sourceId }, text: 'source', tokens: 9 },
    }
    const { options, openTarget } = await fixture(onTestFinished, {
      header: sourceHeader,
      first: { entries, ...meta(patch) },
      commits: [
        [
          t1,
          { entries, ops: [{ kind: 'intent', id: 'saved', intent: { text: 'source' } }, ...meta(patch).ops] },
        ],
        [t2, { ops: [{ kind: 'intent-done', id: 'saved', outcome: 'committed' }] }],
        [t2, {}],
      ],
    })
    const source = options.source.reader.records()
    const seen = []
    const receipt = await copyCommitGeneration(storage, {
      ...options,
      target: { ...options.target, header: targetHeader },
      transformOps({ seq, ops }) {
        seen.push(seq)
        const opIndex = ops.findIndex((op) => op.kind === 'meta')
        if (opIndex < 0) return
        ops[opIndex].patch.modelUsage.text = 'ignored mutation of callback input'
        return [{ opIndex, path: ['modelUsage', 'sessionId'], value: targetId }]
      },
    })
    const target = await openTarget()
    try {
      const rebound = meta({ modelUsage: { ...patch.modelUsage, sessionId: targetId } }).ops[0]
      expect(target.records().map((r) => r.ops)).toEqual([
        [{ kind: 'header', value: targetHeader }, rebound],
        [source[1].ops[0], rebound],
        source[2].ops,
        [],
      ])
      expect(target.records().map((r) => [r.seq, r.at, r.entries])).toEqual(
        source.map((r) => [r.seq, r.at, r.entries]),
      )
      expect(source[0].ops[1].patch).toEqual(patch)
      expect(seen).toEqual([1, 2, 3, 4])
      expect(receipt.checks.reboundFields).toBe(2)
    } finally {
      await target.close()
    }
  })

  it('rebinds summary identity and provenance without changing the archived model summary', async ({
    onTestFinished,
  }) => {
    const header = { kind: 'ih-neo/history-summary', sessionId: sourceId, birth: 'old-birth' }
    const record = {
      kind: 'historical-model-summary',
      key: 'history-summary/v1/' + '0'.repeat(64),
      source: {
        sessionId: sourceId,
        sessionBirth: 'old-birth',
        sha256: '1'.repeat(64),
        turnCount: 3,
        messageCount: 8,
      },
      recordSha256: '2'.repeat(64),
      text: '舊工作 old-job 與摘要原文\r\n🦊',
    }
    const { options, openTarget, sourceFile } = await fixture(onTestFinished, {
      header,
      commits: [[t1, meta({ owner: 'old-job', record })]],
    })
    const before = await readFile(sourceFile)
    const key = 'history-summary/v1/' + '3'.repeat(64)
    const receipt = await copyCommitGeneration(storage, {
      ...options,
      target: { ...options.target, header: { ...header, sessionId: targetId, birth: 'new-birth' } },
      explicitDerivedFields: ['owner', 'key', 'sessionBirth', 'sha256', 'recordSha256'],
      transformOps: ({ seq }) =>
        seq === 2
          ? [
              { opIndex: 0, path: ['owner'], expected: 'old-job', value: 'new-job' },
              { opIndex: 0, path: ['record', 'key'], expected: record.key, value: key },
              { opIndex: 0, path: ['record', 'source', 'sessionId'], expected: sourceId, value: targetId },
              {
                opIndex: 0,
                path: ['record', 'source', 'sessionBirth'],
                expected: 'old-birth',
                value: 'new-birth',
              },
              {
                opIndex: 0,
                path: ['record', 'source', 'sha256'],
                expected: record.source.sha256,
                value: '4'.repeat(64),
              },
              {
                opIndex: 0,
                path: ['record', 'recordSha256'],
                expected: record.recordSha256,
                value: '5'.repeat(64),
              },
            ]
          : undefined,
    })
    const target = await openTarget()
    try {
      expect(target.records()[1].ops).toEqual(
        meta({
          owner: 'new-job',
          record: {
            ...record,
            key,
            source: {
              ...record.source,
              sessionId: targetId,
              sessionBirth: 'new-birth',
              sha256: '4'.repeat(64),
            },
            recordSha256: '5'.repeat(64),
          },
        }).ops,
      )
      expect(target.records().map(({ at }) => at)).toEqual([t0, t1])
      expect(receipt.checks.reboundFields).toBe(6)
      expect(await readFile(sourceFile)).toEqual(before)
    } finally {
      await target.close()
    }
  })

  for (const type of ['model-usage', 'settled', 'model-dispatch'])
    it('refuses to rewrite an observation on ' + type, async ({ onTestFinished }) => {
      const neoJob = { type, observation: { inputId: 'old-id' } }
      const { options } = await fixture(onTestFinished, {
        header: { kind: 'ih-neo/background-job', id: 'old-id' },
        commits: [[t1, meta({ neoJob })]],
      })
      await expect(
        copyCommitGeneration(storage, {
          ...options,
          explicitDerivedFields: ['inputId'],
          transformOps: ({ seq }) =>
            seq === 2
              ? [
                  {
                    opIndex: 0,
                    path: ['neoJob', 'observation', 'inputId'],
                    expected: 'old-id',
                    value: 'new-id',
                  },
                ]
              : undefined,
        }),
      ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
    })

  it('rebinds operator job and summary keys in native meta payloads', async ({ onTestFinished }) => {
    const header = { kind: 'ih-neo/background-job', id: 'old-job' }
    const neoJob = {
      jobId: 'old-job',
      summaryKey: 'old-key',
      receipt: { inputId: 'old-job', inputTokens: 42 },
      result: { originalJob: 'old-owner', text: 'old-job\n工具回覆' },
    }
    const { options, openTarget } = await fixture(onTestFinished, {
      header,
      commits: [[t1, meta({ neoJob })]],
    })
    const receipt = await copyCommitGeneration(storage, {
      ...options,
      target: { ...options.target, header: { ...header, id: 'new-job' } },
      explicitDerivedFields: ['jobId', 'summaryKey', 'inputId', 'originalJob'],
      transformOps: ({ seq }) =>
        seq === 2
          ? [
              { opIndex: 0, path: ['neoJob', 'jobId'], expected: 'old-job', value: 'new-job' },
              { opIndex: 0, path: ['neoJob', 'summaryKey'], expected: 'old-key', value: 'new-key' },
              { opIndex: 0, path: ['neoJob', 'receipt', 'inputId'], expected: 'old-job', value: 'new-job' },
              {
                opIndex: 0,
                path: ['neoJob', 'result', 'originalJob'],
                expected: 'old-owner',
                value: 'new-owner',
              },
            ]
          : undefined,
    })
    const target = await openTarget()
    try {
      expect(target.records()[1].ops).toEqual(
        meta({
          neoJob: {
            ...neoJob,
            jobId: 'new-job',
            summaryKey: 'new-key',
            receipt: { ...neoJob.receipt, inputId: 'new-job' },
            result: { ...neoJob.result, originalJob: 'new-owner' },
          },
        }).ops,
      )
      expect(receipt.checks.reboundFields).toBe(4)
    } finally {
      await target.close()
    }
  })

  describe('background model usage comparisons', () => {
    const kind = 'ih-neo/background-job'
    const header = { kind, id: 'old-job' }
    const destination = { kind, id: 'new-job' }
    const current = {
      opIndex: 0,
      path: ['neoJob', 'receipt', 'inputId'],
      expected: header.id,
      value: destination.id,
    }
    const previous = {
      ...current,
      path: ['neoJob', 'receipt', 'inputComparison', 'previous', 'inputId'],
    }

    function usage(inputId, step, previousId = inputId) {
      return {
        type: 'model-usage',
        receipt: {
          version: 1,
          sessionId: sourceId,
          inputId,
          start: 1,
          step,
          purpose: 'review',
          outcome: step === 1 ? 'tools' : 'end',
          attempts: [{ inputTokens: 42, outputTokens: 6 }],
          inputComparison: {
            version: 1,
            messages: step,
            tools: 1,
            ...(step === 2 && {
              previous: { inputId: previousId, start: 1, step: 1 },
              previousMessages: 1,
              commonMessages: 1,
              instructionsChanged: false,
              toolsChanged: false,
              route: 'same',
            }),
          },
        },
      }
    }

    it.for([
      { order: 'current first', pair: [current, previous] },
      { order: 'previous first', pair: [previous, current] },
    ])('moves both job inputs ($order)', async ({ pair }, { onTestFinished }) => {
      const first = meta({ neoJob: usage(header.id, 1) })
      const second = meta({ neoJob: usage(header.id, 2) })
      const { options, openTarget, sourceFile } = await fixture(onTestFinished, {
        header,
        commits: [
          [t1, first],
          [t2, second],
        ],
      })
      const before = await readFile(sourceFile)
      const result = await copyCommitGeneration(storage, {
        ...options,
        target: { ...options.target, header: destination },
        explicitDerivedFields: ['inputId'],
        transformOps: ({ seq }) => (seq === 2 ? [current] : seq === 3 ? pair : undefined),
      })
      const target = await openTarget()
      try {
        expect(result.checks.reboundFields).toBe(3)
        const copied = target.records().slice(1)
        expect(copied.map((record) => record.ops)).toEqual([
          meta({ neoJob: usage(destination.id, 1) }).ops,
          meta({ neoJob: usage(destination.id, 2) }).ops,
        ])
        expect(await readFile(sourceFile)).toEqual(before)
      } finally {
        await target.close()
      }
    })

    it.for([
      { label: 'a different ledger', ledger: 'ih-neo/model-usage' },
      { label: 'a retry', type: 'model-retry' },
      { label: 'a settled job', type: 'settled' },
      { label: 'a foreign receipt', input: 'other-job' },
      { label: 'a foreign predecessor', prior: 'other-job' },
      { label: 'two matching but foreign inputs', input: 'other-job', prior: 'other-job' },
      { label: 'a missing opt-in', fields: [] },
    ])(
      'rejects a comparison on $label',
      async (
        { ledger = kind, type = 'model-usage', input = header.id, prior = header.id, fields = ['inputId'] },
        { onTestFinished },
      ) => {
        const neoJob = { ...usage(input, 2, prior), type }
        const { options, targetFile } = await fixture(onTestFinished, {
          header: { ...header, kind: ledger },
          commits: [[t1, meta({ neoJob })]],
        })
        await expect(
          copyCommitGeneration(storage, {
            ...options,
            target: { ...options.target, header: { ...destination, kind: ledger } },
            explicitDerivedFields: fields,
            transformOps: ({ seq }) =>
              seq === 2 ? [{ ...current, expected: input }, { ...previous, expected: prior }] : undefined,
          }),
        ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
        await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
      },
    )

    it('rejects partial, conflicting and cross-op input pairs before publishing', async ({
      onTestFinished,
    }) => {
      const neoJob = usage(header.id, 2)
      const comparison = neoJob.receipt.inputComparison
      comparison.next = { inputId: header.id }
      comparison.previous.detail = { inputId: header.id }
      comparison.previous.owner = header.id
      comparison.previous.sessionId = header.id
      neoJob.observation = { inputComparison: comparison }
      const op = meta({ neoJob }).ops[0]
      const { options, targetFile } = await fixture(onTestFinished, {
        header,
        commits: [[t1, { ops: [op, op] }]],
      })
      const disguised = ['neoJob', 'receipt', 'inputComparison', 'next', 'inputId']
      disguised.map = () => previous.path
      for (const edits of [
        [current],
        [previous],
        [current, { ...previous, opIndex: 1 }],
        [current, { ...previous, path: disguised }],
        [current, { ...previous, value: 'other-job' }],
        [previous, { ...current, value: 'other-job' }],
        [current, { ...previous, expected: 'other-job' }],
        [current, { ...previous, expected: undefined }],
        [current, previous, previous],
        [current, previous].map((edit) => ({ ...edit, value: 'other-job' })),
        ...[
          ['neoJob', 'observation', 'inputComparison', 'previous', 'inputId'],
          ['neoJob', 'receipt', 'inputComparison', 'next', 'inputId'],
          ['neoJob', 'receipt', 'inputComparison', 'previous', 'detail', 'inputId'],
          ['neoJob', 'receipt', 'inputComparison', 'previous', 'owner'],
          ['neoJob', 'receipt', 'inputComparison', 'previous', 'sessionId'],
        ].map((path) => [current, previous, { ...previous, path }]),
      ]) {
        await expect(
          copyCommitGeneration(storage, {
            ...options,
            target: { ...options.target, header: destination },
            explicitDerivedFields: ['inputId', 'owner'],
            transformOps: ({ seq }) => (seq === 2 ? edits : undefined),
          }),
          JSON.stringify(edits),
        ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
      }
      await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(options.stagingRoot)).toEqual([])
    })

    const prior = { ...previous, expected: 'old-prior', value: 'new-prior' }
    const thisJob = [header.id, destination.id]
    const priorJob = [prior.expected, prior.value]

    function comparedFirst(inputId, priorId, purpose) {
      const neoJob = usage(inputId, 2, priorId)
      neoJob.receipt.step = 1
      neoJob.receipt.purpose = purpose
      return neoJob
    }

    it.for(['review', 'summary'])(
      'keeps a distinct previous job at step one of a %s',
      async (purpose, { onTestFinished }) => {
        function steps(inputId, priorId) {
          const first = comparedFirst(inputId, priorId, purpose)
          if (purpose === 'summary') return [first]
          first.receipt.outcome = 'tools'
          return [first, usage(inputId, 2)]
        }
        const { options, openTarget, sourceFile } = await fixture(onTestFinished, {
          header,
          commits: steps(header.id, prior.expected).map((neoJob, i) => [i === 0 ? t1 : t2, meta({ neoJob })]),
        })
        const before = await readFile(sourceFile)
        const result = await copyCommitGeneration(storage, {
          ...options,
          target: { ...options.target, header: destination },
          explicitDerivedFields: ['inputId'],
          verifiedJobIds: new Map([thisJob, priorJob]),
          transformOps({ seq }) {
            if (seq === 2) return [prior, current]
            if (seq === 3) return [current, previous]
          },
        })
        const target = await openTarget()
        try {
          expect(result.checks.reboundFields).toBe(purpose === 'summary' ? 2 : 4)
          const copied = target.records().slice(1)
          expect(copied.map((record) => record.ops)).toEqual(
            steps(destination.id, prior.value).map((neoJob) => meta({ neoJob }).ops),
          )
          expect(await readFile(sourceFile)).toEqual(before)
        } finally {
          await target.close()
        }
      },
    )

    it.for([
      { label: 'no map', ids: null },
      { label: 'an unlisted predecessor', ids: [thisJob] },
      { label: 'an unlisted current job', ids: [priorJob] },
      { label: 'a conflicting current mapping', ids: [[header.id, 'wrong'], priorJob] },
      { label: 'a conflicting previous mapping', ids: [thisJob, [prior.expected, 'wrong']] },
      {
        label: 'a mapped current edit that contradicts the header',
        ids: [[header.id, 'wrong'], priorJob],
        edits: [{ ...current, value: 'wrong' }, prior],
      },
      {
        label: 'a predecessor mapped to the current job',
        ids: [thisJob, [prior.expected, current.value]],
        edits: [current, { ...prior, value: current.value }],
      },
      {
        label: 'an unchanged predecessor',
        ids: [thisJob, [prior.expected, prior.expected]],
        edits: [current, { ...prior, value: prior.expected }],
      },
      { label: 'a missing current edit', edits: [prior] },
      { label: 'a missing previous edit', edits: [current] },
      { label: 'an undeclared input binding', fields: ['owner'] },
      { label: 'a non-usage event', type: 'model-retry' },
      { label: 'a map expanded by the callback', ids: [thisJob], addPrior: true },
    ])(
      'rejects a cross-job pair with $label',
      async (
        {
          ids = [thisJob, priorJob],
          edits = [current, prior],
          fields = ['inputId'],
          type = 'model-usage',
          addPrior,
        },
        { onTestFinished },
      ) => {
        const neoJob = { ...comparedFirst(header.id, prior.expected, 'review'), type }
        const { options, targetFile } = await fixture(onTestFinished, {
          header,
          commits: [[t1, meta({ neoJob })]],
        })
        const verifiedJobIds = ids ? new Map(ids) : undefined
        await expect(
          copyCommitGeneration(storage, {
            ...options,
            target: { ...options.target, header: destination },
            explicitDerivedFields: fields,
            verifiedJobIds,
            transformOps({ seq }) {
              if (addPrior) verifiedJobIds.set(prior.expected, prior.value)
              if (seq === 2) return edits
            },
          }),
        ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
        await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readdir(options.stagingRoot)).toEqual([])
      },
    )

    it.for([2, 3])('rejects a same-job step 2 pointing to step %i', async (step, { onTestFinished }) => {
      const neoJob = usage(header.id, 2)
      neoJob.receipt.inputComparison.previous.step = step
      const { options, targetFile } = await fixture(onTestFinished, {
        header,
        commits: [[t1, meta({ neoJob })]],
      })
      await expect(
        copyCommitGeneration(storage, {
          ...options,
          target: { ...options.target, header: destination },
          explicitDerivedFields: ['inputId'],
          verifiedJobIds: new Map([thisJob, priorJob]),
          transformOps: ({ seq }) => (seq === 2 ? [current, previous] : undefined),
        }),
      ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
      await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  it('rebinds goal review and evidence strings by own JSON array indices', async ({ onTestFinished }) => {
    const header = { kind: 'ih-neo/goal-run', schema: 1 }
    const original = { id: 'job:old', digest: '1'.repeat(64), summary: '證據文字 job:old\r\n🦊', count: 2 }
    const other = { id: 'kept', digest: '2'.repeat(64), summary: '保留' }
    const goalRun = {
      last: { reviewJob: 'old-review' },
      evidence: [original, other],
      newEvidence: [original.digest, other.digest],
      completion: { facts: [original, other] },
    }
    const { options, openTarget } = await fixture(onTestFinished, {
      header,
      commits: [[t1, meta({ goalRun })]],
    })
    const digest = '3'.repeat(64)
    const receipt = await copyCommitGeneration(storage, {
      ...options,
      target: { ...options.target, header },
      explicitDerivedFields: ['reviewJob', 'id', 'digest', 'newEvidence'],
      transformOps: ({ seq }) =>
        seq === 2
          ? [
              {
                opIndex: 0,
                path: ['goalRun', 'last', 'reviewJob'],
                expected: 'old-review',
                value: 'new-review',
              },
              { opIndex: 0, path: ['goalRun', 'evidence', 0, 'id'], expected: original.id, value: 'job:new' },
              {
                opIndex: 0,
                path: ['goalRun', 'evidence', '0', 'digest'],
                expected: original.digest,
                value: digest,
              },
              { opIndex: 0, path: ['goalRun', 'newEvidence', 0], expected: original.digest, value: digest },
              {
                opIndex: 0,
                path: ['goalRun', 'completion', 'facts', 0, 'id'],
                expected: original.id,
                value: 'job:new',
              },
            ]
          : undefined,
    })
    const target = await openTarget()
    try {
      expect(target.records()[1].ops).toEqual(
        meta({
          goalRun: {
            last: { reviewJob: 'new-review' },
            evidence: [{ ...original, id: 'job:new', digest }, other],
            newEvidence: [digest, other.digest],
            completion: { facts: [{ ...original, id: 'job:new' }, other] },
          },
        }).ops,
      )
      expect(receipt.checks.reboundFields).toBe(5)
    } finally {
      await target.close()
    }
  })

  it('requires explicit fields, original string matches and safe own paths', async ({ onTestFinished }) => {
    const header = { kind: 'ih-neo/goal-run', schema: 1 }
    const goalRun = JSON.parse(`{
      "owner": "old",
      "sessionId": "source",
      "evidence": [{"id":"old","summary":"original","count":2,"sessionId":"source"}],
      "text": "original",
      "neoTextFact":{"owner":"old"},
      "report":{"evidence":[{"id":"old"}]},
      "id":"old",
      "nested":{"__proto__":{"owner":"old"},"constructor":{"owner":"old"},"prototype":{"owner":"old"}}
    }`)
    const { options, openTarget } = await fixture(onTestFinished, {
      header,
      commits: [[t1, meta({ goalRun })]],
    })
    const destination = { ...options.target, header }
    const enabled = ['owner', 'id']
    const owner = ['goalRun', 'owner']
    const evidenceId = ['goalRun', 'evidence', 0, 'id']
    const cases = [
      { fields: undefined, path: owner, expected: 'old' },
      { fields: undefined, path: ['goalRun', 'evidence', 0, 'sessionId'], expected: sourceId },
      { fields: ['id'], path: owner, expected: 'old' },
      { fields: enabled, path: owner, expected: undefined },
      { fields: enabled, path: owner, expected: 'old ' },
      { fields: enabled, path: owner, expected: 'OLD', value: 'old' },
      { fields: enabled, path: ['goalRun', 'sessionId'], expected: undefined },
      { fields: enabled, path: ['goalRun', 'neoTextFact', 'owner'], expected: 'old' },
      { fields: enabled, path: ['goalRun', 'report', 'evidence', 0, 'id'], expected: 'old' },
      { fields: enabled, path: ['goalRun', 'id'], expected: 'old' },
      { fields: enabled, path: ['goalRun', 'text'], expected: 'original' },
      { fields: [...enabled, 'text'], path: ['goalRun', 'text'], expected: 'original' },
      { fields: [...enabled, 'count'], path: ['goalRun', 'evidence', 0, 'count'], expected: '2' },
      { fields: enabled, path: ['goalRun', 'evidence', 'length'], expected: '1' },
      { fields: enabled, path: ['goalRun', 'evidence', '01', 'id'], expected: 'old' },
      { fields: enabled, path: ['goalRun', 'evidence', 1, 'id'], expected: 'old' },
      { fields: enabled, path: ['goalRun', 'nested', 'toString', 'owner'], expected: 'old' },
      ...['__proto__', 'constructor', 'prototype'].map((key) => ({
        fields: enabled,
        path: ['goalRun', 'nested', key, 'owner'],
        expected: 'old',
      })),
    ]
    for (const { fields, path, expected, value = 'new' } of cases) {
      await expect(
        copyCommitGeneration(storage, {
          ...options,
          target: destination,
          explicitDerivedFields: fields,
          transformOps: ({ seq }) => (seq === 2 ? [{ opIndex: 0, path, expected, value }] : undefined),
        }),
        JSON.stringify({ fields, path, expected }),
      ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
    }
    await expect(
      copyCommitGeneration(storage, {
        ...options,
        target: destination,
        explicitDerivedFields: enabled,
        transformOps: ({ seq }) =>
          seq === 2
            ? [
                { opIndex: 0, path: evidenceId, expected: 'old', value: 'new' },
                {
                  opIndex: 0,
                  path: ['goalRun', 'evidence', '0', 'id'],
                  expected: 'new',
                  value: 'replacement',
                },
              ]
            : undefined,
      }),
    ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
    await expect(openTarget()).rejects.toMatchObject({ code: 'COMMIT_LOG_NOT_FOUND' })
    expect(await readdir(options.stagingRoot)).toEqual([])
  })

  it.for([
    { label: 'text journal', sourceKind: 'ih-neo/text-session', targetKind: 'ih-neo/text-session' },
    { label: 'kind mismatch', sourceKind: 'ih-neo/goal-run', targetKind: 'ih-neo/history-summary' },
    { label: 'native entries', entries: [{ text: 'original entry' }] },
    { label: 'non-meta operations', extraOps: [{ kind: 'intent', id: 'work', intent: {} }] },
  ])(
    'refuses derived opt-in on $label',
    async ({ sourceKind, targetKind, entries, extraOps }, { onTestFinished }) => {
      const kind = sourceKind ?? 'ih-neo/goal-run'
      const { options, openTarget } = await fixture(onTestFinished, {
        header: { kind },
        commits: [[t1, { entries, ops: [...meta({ owner: 'old' }).ops, ...(extraOps ?? [])] }]],
      })
      await expect(
        copyCommitGeneration(storage, {
          ...options,
          target: { ...options.target, header: { kind: targetKind ?? kind } },
          explicitDerivedFields: ['owner'],
          transformOps: ({ seq }) =>
            seq === 2 ? [{ opIndex: 0, path: ['owner'], expected: 'old', value: 'new' }] : undefined,
        }),
      ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
      await expect(openTarget()).rejects.toMatchObject({ code: 'COMMIT_LOG_NOT_FOUND' })
    },
  )

  it('publishes a birth-only generation once, including when two copies race', async ({ onTestFinished }) => {
    const { options, openTarget, targetFile } = await fixture(onTestFinished)
    const { stagingRoot: _, ...defaults } = options
    const race = await Promise.allSettled([
      copyCommitGeneration(storage, defaults),
      copyCommitGeneration(storage, defaults),
    ])
    expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(race.find((result) => result.status === 'rejected').reason.code).toBe('COPY_TARGET_EXISTS')
    const { value } = race.find((result) => result.status === 'fulfilled')
    expect(value.records).toBe(1)
    expect(value.source.birth).toBe(value.source.head)
    expect(value.target.birth).toBe(value.target.head)
    const opened = await openTarget()
    try {
      expect(opened.records()).toHaveLength(1)
    } finally {
      await opened.close()
    }
    const before = await readFile(targetFile)
    await expect(copyCommitGeneration(storage, defaults)).rejects.toMatchObject({
      code: 'COPY_TARGET_EXISTS',
    })
    expect(await readFile(targetFile)).toEqual(before)
  })

  it('rejects an existing empty target location', async ({ onTestFinished }) => {
    const { options } = await fixture(onTestFinished)
    const directory = join(options.target.root, targetId)
    await mkdir(directory, { recursive: true })
    await expect(copyCommitGeneration(storage, options)).rejects.toMatchObject({ code: 'COPY_TARGET_EXISTS' })
    expect(await readdir(directory)).toEqual([])
  })

  it('rejects a stale reader and an incomplete native tail', async ({ onTestFinished }) => {
    const { options, sourceLocation, sourceFile, openTarget } = await fixture(onTestFinished)
    const writer = await storage.openCommitLog(sourceLocation, 'write')
    try {
      await writer.append(event(admitted))
    } finally {
      await writer.close()
    }
    await expect(copyCommitGeneration(storage, options)).rejects.toMatchObject({
      code: 'COPY_SOURCE_CHANGED',
    })
    await options.source.reader.refresh()
    await appendFile(sourceFile, '{"incomplete":')
    await options.source.reader.refresh()
    expect(options.source.reader.records()).toHaveLength(2)
    await expect(copyCommitGeneration(storage, options)).rejects.toMatchObject({
      code: 'COPY_SOURCE_INCOMPLETE',
    })
    await expect(openTarget()).rejects.toMatchObject({ code: 'COMMIT_LOG_NOT_FOUND' })
  })

  it('rejects a native source that changes while staging and permits a retry', async ({ onTestFinished }) => {
    const { options, sourceLocation, targetFile } = await fixture(onTestFinished, {
      commits: [[t1, event(admitted)]],
    })
    const sourceWriter = await storage.openCommitLog(sourceLocation, 'write')
    const racingStorage = {
      ...storage,
      async createCommitLog(...args) {
        await sourceWriter.append(event({ type: 'input/admitted', inputId: 'racing', text: 'later' }))
        return storage.createCommitLog(...args)
      },
    }
    try {
      await expect(copyCommitGeneration(racingStorage, options)).rejects.toMatchObject({
        code: 'COPY_SOURCE_CHANGED',
      })
      await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(options.target.root)).toEqual([])
      expect(await readdir(options.stagingRoot)).toEqual([])
    } finally {
      await sourceWriter.close()
    }
    await options.source.reader.refresh()
    expect((await copyCommitGeneration(storage, options)).records).toBe(3)
  })

  it('rejects historical document operations and edits to an event or ledger text', async ({
    onTestFinished,
  }) => {
    const ledger = { detail: { sessionId: sourceId }, text: 'source' }
    const { options, sourceLocation, openTarget } = await fixture(onTestFinished, {
      commits: [[t1, meta({ ...event(admitted).ops[0].patch, ledger })]],
    })
    for (const path of [
      ['neoTextFact', 'sessionId'],
      ['ledger', 'text'],
    ]) {
      await expect(
        copyCommitGeneration(storage, {
          ...options,
          transformOps: ({ seq }) => (seq === 2 ? [{ opIndex: 0, path, value: targetId }] : undefined),
        }),
      ).rejects.toMatchObject({ code: 'COPY_INVALID_REBIND' })
    }
    const writer = await storage.openCommitLog(sourceLocation, 'write')
    try {
      const side = await writer.writeSidecar(Buffer.from('fixture document'))
      await writer.append({ ops: [{ kind: 'doc', key: 'notes', side }] })
      await writer.append({ ops: [{ kind: 'doc-clear', key: 'notes' }] })
      expect(writer.view().documents.size).toBe(0)
    } finally {
      await writer.close()
    }
    await options.source.reader.refresh()
    await expect(copyCommitGeneration(storage, options)).rejects.toMatchObject({
      code: 'COPY_UNSUPPORTED_OP',
    })
    await expect(openTarget()).rejects.toMatchObject({ code: 'COMMIT_LOG_NOT_FOUND' })
    expect(await readdir(options.stagingRoot)).toEqual([])
  })

  it('closes its native handles and leaves the target absent after a staged write fails', async ({
    onTestFinished,
  }) => {
    const { options, openTarget } = await fixture(onTestFinished, {
      commits: [
        [t1, event(admitted)],
        [t2, event(ended)],
      ],
    })
    const owned = []
    const error = new Error('injected failure after one staged append')
    const failingStorage = {
      ...storage,
      async createCommitLog(...args) {
        const writer = await storage.createCommitLog(...args)
        owned.push(writer)
        let written = false
        return {
          close: writer.close,
          async append(input) {
            if (written) throw error
            written = true
            return writer.append(input)
          },
        }
      },
      async openCommitLog(...args) {
        const reader = await storage.openCommitLog(...args)
        owned.push(reader)
        return reader
      },
    }
    await expect(copyCommitGeneration(failingStorage, options)).rejects.toBe(error)
    expect(owned.map((handle) => handle.open)).toEqual([false, false])
    expect(options.source.reader.open).toBe(true)
    await expect(openTarget()).rejects.toMatchObject({ code: 'COMMIT_LOG_NOT_FOUND' })
    expect(await readdir(options.stagingRoot)).toEqual([])
  })

  it('retires the native cleanup capability before removing the failed stage', async ({ onTestFinished }) => {
    const { options, targetFile } = await fixture(onTestFinished)
    let writer
    const error = Object.assign(new Error('injected cleanup failure'), {
      code: 'COMMIT_LOG_CLEANUP_REQUIRED',
      cleanup: { close: () => writer.close() },
    })
    const failingStorage = {
      ...storage,
      async createCommitLog(...args) {
        writer = await storage.createCommitLog(...args)
        return {
          append: writer.append,
          close: async () => {
            throw error
          },
        }
      },
    }
    await expect(copyCommitGeneration(failingStorage, options)).rejects.toBe(error)
    expect(writer.open).toBe(false)
    await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(options.stagingRoot)).toEqual([])
  })

  it('refuses a staged generation whose persisted payload differs', async ({ onTestFinished }) => {
    const { options, targetFile } = await fixture(onTestFinished, { commits: [[t1, event(admitted)]] })
    const wrongStorage = {
      ...storage,
      async createCommitLog(...args) {
        const writer = await storage.createCommitLog(...args)
        return { close: writer.close, append: () => writer.append(event({ ...admitted, text: 'different' })) }
      },
    }
    await expect(copyCommitGeneration(wrongStorage, options)).rejects.toMatchObject({
      code: 'COPY_VERIFICATION_FAILED',
    })
    await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(options.stagingRoot)).toEqual([])
  })

  it('retains the exact generation bytes when the caller keeps its ID and header', async ({
    onTestFinished,
  }) => {
    const { options, sourceFile } = await fixture(onTestFinished, { commits: [[t1, event(admitted)]] })
    const target = { ...options.target, sessionId: sourceId, header: options.source.reader.header() }
    const receipt = await copyCommitGeneration(storage, { ...options, target })
    expect(receipt.target).toEqual(receipt.source)
    expect(await readFile(generation(target.root, sourceId))).toEqual(await readFile(sourceFile))
  })

  it('rejects an incomplete staged tail that a native read would otherwise ignore', async ({
    onTestFinished,
  }) => {
    const { options, targetFile } = await fixture(onTestFinished)
    const tornStorage = {
      ...storage,
      async createCommitLog(location, first) {
        const writer = await storage.createCommitLog(location, first)
        return {
          append: writer.append,
          async close() {
            await writer.close()
            await appendFile(generation(location.root, location.sessionId), '{"torn":')
          },
        }
      },
    }
    await expect(copyCommitGeneration(tornStorage, options)).rejects.toMatchObject({
      code: 'COPY_VERIFICATION_FAILED',
    })
    await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(options.stagingRoot)).toEqual([])
  })

  it('rejects complete corrupt data, even with a previously verified reader', async ({ onTestFinished }) => {
    const { options, sourceFile, targetFile } = await fixture(onTestFinished)
    const original = await readFile(sourceFile, 'utf8')
    await writeFile(sourceFile, original.replace(sourceId, 'forged'))
    await expect(copyCommitGeneration(storage, options)).rejects.toThrow(/digest/)
    await expect(lstat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

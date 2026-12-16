import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util'
import { completedTextTurns } from '@ih-neo/core'
import { readTextJournal, toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { historyWithSummary } from '../packages/local-session/src/summary-window.mjs'
import { messageSections } from '../packages/local-session/src/input-meter.mjs'

// Only explicitly listed originals are read. No workspace host, account state,
// usage ledgers, image sidecars, or model clients are opened.
// Manifest v1 lists journal { file, sha256, sessionId, birth }, optional native
// selection { file, sha256 }, and observations [{ inputId, start, step,
// startAnchor, contextRetry?, selectionAnchor?, receipt: { file, sha256 } }].
// A receipt is the captured input/show envelope { sessionId, reading }.
// selectionAnchor is conditional evidence for legacy receipts only.
// Optional prospective comparison pins an inputAnchor and inputId, or a
// completed throughAnchor (or sourceAnchor) and unsubmitted text, plus
// historyBytes and a selectionAnchor. Relative read paths resolve from the
// private manifest.
const local = createRequire(new URL('../packages/local-session/package.json', import.meta.url))
const signal = new AbortController().signal
const isCount = (value) => Number.isSafeInteger(value) && value >= 0
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const hash = (value) => createHash('sha256').update(value).digest('hex')
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value))
const anchor = ({ seq, digest }) => seq - 1 + '.' + digest
const codeSet = new Set([
  'usage',
  'outside-scratch',
  'invalid-manifest',
  'input-digest-mismatch',
  'native-snapshot-invalid',
  'native-birth-mismatch',
  'native-anchor-mismatch',
  'unsupported-original',
  'receipt-coordinate-mismatch',
  'input-changed',
])
const check = (condition, code = 'invalid-manifest') => {
  if (!condition) throw Object.assign(new Error(code), { auditCode: code })
}

function within(root, file) {
  const relative = path.relative(root, file)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  )
}

async function inside(root, file) {
  check(within(root, path.resolve(file)), 'outside-scratch')
  const resolved = await fs.realpath(file)
  check(within(root, resolved), 'outside-scratch')
  return resolved
}

const localPackage = (name) => import(pathToFileURL(local.resolve('@ih-neo/' + name)).href)

/** Read only the pinned selector modules from Git. Imports within the released
 * module tree stay on that revision, while the candidate uses the worktree. */
async function releasedSelector(root, baseline) {
  const dir = await fs.mkdtemp(path.join(root, 'released-selector-'))
  // Baselines before compaction-dsh still use the retired compaction package.
  const names = ['contracts', 'compaction', 'compaction-dsh', 'history-summary', 'history-context']
  const host = 'packages/local-session/src/summary-window.mjs'
  const opts = { cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true }
  const exec = promisify(execFile)
  const revision = (
    await exec('git', ['rev-parse', '--verify', '--end-of-options', baseline + '^{commit}'], opts)
  ).stdout.trim()
  const listing = await exec(
    'git',
    [
      'ls-tree',
      '-r',
      '--name-only',
      revision,
      '--',
      host,
      ...names.map((name) => 'packages/' + name + '/src'),
    ],
    opts,
  )
  const files = listing.stdout.trim().split(/\r?\n/u).filter(Boolean)
  await Promise.all(
    files.map(async (file) => {
      const output = path.resolve(dir, file)
      check(within(dir, output))
      const { stdout } = await exec('git', ['show', '--no-textconv', revision + ':' + file], {
        ...opts,
        encoding: 'buffer',
      })
      await fs.mkdir(path.dirname(output), { recursive: true })
      await fs.writeFile(output, stdout, { flag: 'wx' })
    }),
  )
  const tree = pathToFileURL(dir + path.sep).href
  const imports = new Map(
    names
      .filter((name) => files.includes('packages/' + name + '/src/index.ts'))
      .map((name) => ['@ih-neo/' + name, new URL('packages/' + name + '/src/index.ts', tree).href]),
  )
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(tree) && specifier.startsWith('@ih-neo/')) {
        check(imports.has(specifier))
        return next(imports.get(specifier), context)
      }
      return next(specifier, context)
    },
  })
  try {
    return { revision, select: (await import(new URL(host, tree).href)).historyWithSummary }
  } finally {
    hooks.deregister()
  }
}

async function nativeStorage(runtime) {
  const root = await fs.realpath(runtime)
  const from = createRequire(path.join(root, 'cli', 'package.json'))
  const entry = await inside(root, from.resolve('@i-harness/session-commit-log'))
  return import(pathToFileURL(entry).href)
}

function sameFile(a, b) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}

async function readOnly(file) {
  const handle = await fs.open(file, 'r')
  try {
    const info = await handle.stat({ bigint: true })
    check(info.isFile())
    const bytes = await handle.readFile()
    check(sameFile(info, await handle.stat({ bigint: true })), 'input-changed')
    return { bytes, info }
  } finally {
    await handle.close()
  }
}

async function evidence(file, expected, label) {
  const actual = await fs.realpath(file)
  const { bytes, info } = await readOnly(actual)
  const digest = hash(bytes)
  check(expected === undefined || (isDigest(expected) && digest === expected), 'input-digest-mismatch')
  return {
    file: actual,
    bytes,
    label,
    async verify() {
      check((await fs.realpath(file)) === actual, 'input-changed')
      const after = await readOnly(actual)
      check(sameFile(info, after.info) && hash(after.bytes) === digest, 'input-changed')
      return { role: label, bytes: Number(info.size), sha256Unchanged: true }
    },
  }
}

function parseJson(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    check(false)
  }
}

async function readAudit(manifestFile, storage, lockRoot, released) {
  const manifest = await evidence(manifestFile, undefined, 'manifest')
  const changedChecks = [manifest.verify],
    readers = []
  const spec = parseJson(manifest.bytes)
  check(
    spec?.version === 1 && spec.journal && Array.isArray(spec.observations) && spec.observations.length > 0,
  )
  check(
    typeof spec.journal.sessionId === 'string' && !!spec.journal.sessionId && isDigest(spec.journal.birth),
  )
  function resolveFile(item) {
    check(typeof item?.file === 'string' && isDigest(item.sha256))
    return path.resolve(path.dirname(manifest.file), item.file)
  }
  async function open(item, label) {
    const file = await evidence(resolveFile(item), item.sha256, label)
    check(file.bytes.at(-1) === 10, 'native-snapshot-invalid')
    // Pass the exact captured bytes to the native verifier. Its scratch lock
    // uses a neutral name, and this port can neither write nor open sidecars.
    const virtualPath = path.join(lockRoot, label, 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
    const onlyGeneration = (pathname) => check(pathname === virtualPath, 'native-snapshot-invalid')
    const io = {
      async open(pathname, mode) {
        onlyGeneration(pathname)
        check(mode === 'r', 'native-snapshot-invalid')
        return { fd: -1, async close() {} }
      },
      async readFile(pathname) {
        onlyGeneration(pathname)
        return file.bytes
      },
    }
    let reader
    try {
      reader = await storage.openCommitLog(
        {
          root: lockRoot,
          sessionId: label,
          io,
          lease: { deadlineMs: 0 },
        },
        'read',
      )
    } catch {
      check(false, 'native-snapshot-invalid')
    }
    readers.push(reader)
    changedChecks.push(file.verify)
    await file.verify()
    return reader
  }

  try {
    const { sessionId, birth } = spec.journal
    const journal = await open(spec.journal, 'native-original')
    const raw = journal.records()
    const header = journal.header()
    check(raw[0]?.digest === birth, 'native-birth-mismatch')
    // An inherited snapshot has a separate provenance chain. This audit measures
    // only a session whose completed prefix comes from its own native facts.
    check(header.fork === undefined && header.forkContent === undefined, 'unsupported-original')
    let selectionRows
    if (spec.selection !== undefined) {
      const selected = await open(spec.selection, 'native-summary-selection')
      const h = selected.header()
      check(
        h.kind === 'ih-neo/summary-selection' &&
          h.schema === 1 &&
          h.sessionId === sessionId &&
          h.birth === birth,
        'native-birth-mismatch',
      )
      selectionRows = selected.records()
    }
    const rows = []
    for (const observation of spec.observations) {
      const { inputId, start, step, startAnchor, contextRetry } = observation ?? {}
      check(
        typeof inputId === 'string' &&
          !!inputId &&
          isCount(start) &&
          start > 0 &&
          isCount(step) &&
          step >= start &&
          (contextRetry === undefined || contextRetry === 1),
      )
      check(requiredAnchor(raw, startAnchor) === start, 'native-anchor-mismatch')
      const file = await evidence(resolveFile(observation.receipt), observation.receipt.sha256, 'input-show')
      changedChecks.push(file.verify)
      const exported = parseJson(file.bytes)
      const reading = exported?.reading
      check(
        exported?.sessionId === sessionId &&
          reading?.inputId === inputId &&
          reading.start === start &&
          reading.step === step &&
          reading.contextRetry === contextRetry,
        'receipt-coordinate-mismatch',
      )
      rows.push({ observation, reading })
    }

    const next = spec.prospective
    if (next !== undefined) {
      check(
        next &&
          [next.inputAnchor, next.throughAnchor, next.sourceAnchor].filter((value) => value !== undefined)
            .length === 1,
      )
    }
    const prospectiveRevision =
      next && requiredAnchor(raw, next.inputAnchor ?? next.throughAnchor ?? next.sourceAnchor)
    const last = Math.max(0, ...rows.map(({ observation }) => observation.step), prospectiveRevision ?? 0)
    const records = readTextJournal({
      open: true,
      sessionId,
      header: () => header,
      records: () => raw.slice(0, last + 1),
    })
    const factAt = (revision) => records[revision - 1]?.fact
    function selectionAtRevision(revision) {
      const row = isCount(revision) && revision > 0 ? selectionRows?.[revision] : undefined
      if (!row || row.seq !== revision + 1 || !isDigest(row.digest)) return { verified: false }
      const patch = row.ops[0]?.patch
      if (
        row.entries.length ||
        row.ops.length !== 1 ||
        row.ops[0].kind !== 'meta' ||
        !patch ||
        Object.keys(patch).length !== 1 ||
        !Object.hasOwn(patch, 'value')
      )
        return { verified: false }
      return { verified: true, record: patch.value }
    }
    function selection(selectionAnchor) {
      return selectionAnchor === undefined
        ? { verified: true }
        : selectionAtRevision(anchorRevision(selectionRows, selectionAnchor))
    }
    function selectionForReceipt(budget, legacyAnchor) {
      const { summarySelectionVersion, summaryRecordSha256, summaryKey } = budget
      if (summarySelectionVersion === undefined && summaryRecordSha256 === undefined) {
        const { verified, record } = selection(legacyAnchor)
        return {
          verified: verified && (summaryKey ?? null) === (record?.key ?? null),
          record,
          source: record ? 'legacy-key-conditional' : 'legacy-no-summary-conditional',
        }
      }
      const { verified, record } = selectionAtRevision(summarySelectionVersion)
      return {
        verified:
          verified &&
          isDigest(summaryRecordSha256) &&
          record?.recordSha256 === summaryRecordSha256 &&
          typeof record.key === 'string' &&
          (summaryKey === undefined || summaryKey === record.key),
        record,
        source: 'receipt-version-and-record-digest',
      }
    }
    function atBoundary(revision, type, inputId) {
      const fact = factAt(revision)
      check(fact?.type === type && fact.inputId === inputId, 'native-anchor-mismatch')
      const prior = records.slice(0, revision - 1)
      const input =
        type === 'input/admitted'
          ? fact
          : prior.find(({ fact }) => fact.type === 'input/admitted' && fact.inputId === inputId)?.fact
      check(input?.type === 'input/admitted', 'native-anchor-mismatch')
      return {
        completed: completedTextTurns(prior),
        current: {
          sessionId,
          inputId,
          start: type === 'turn/start' ? revision : revision + 1,
          text: input.text,
          signal,
        },
      }
    }
    const result = []
    for (const { observation, reading } of rows) {
      const { inputId, start, step, selectionAnchor, contextRetry } = observation
      const cut = atBoundary(start, 'turn/start', inputId)
      const stepFact = factAt(step)
      check(
        step === start ||
          (stepFact?.inputId === inputId &&
            stepFact.start === start &&
            ['tool/result', 'steer/applied'].includes(stepFact.type)),
        'native-anchor-mismatch',
      )
      const { historyBudget: budget, inputMeter: meter } = reading
      const stored = storedNumbers(reading)
      if (step !== start || contextRetry !== undefined) {
        result.push({ status: 'stored-only', reason: 'later-step-or-retry', stored })
        continue
      }
      if (!isCount(budget?.configuredBytes) || budget.configuredBytes < 2 || !isCount(budget.selectedBytes)) {
        result.push({ status: 'stored-only', reason: 'history-budget-missing', stored })
        continue
      }
      const { verified, record: savedSummary, source } = selectionForReceipt(budget, selectionAnchor)
      if (!verified) {
        result.push({ status: 'stored-only', reason: 'historical-summary-unproven', stored })
        continue
      }
      const replay = await project(released.select, cut, birth, budget.configuredBytes, savedSummary)
      const candidate = await project(historyWithSummary, cut, birth, budget.configuredBytes, savedSummary)
      const savedHistory = readSection(meter?.messageSections?.history)
      const matches = (p) =>
        !!savedHistory &&
        p.summaryUsed === !!savedSummary &&
        p.metrics.selectedBudgetBytes === budget.selectedBytes &&
        isDeepStrictEqual(p.metrics.history, savedHistory)
      const storedHistoryMatch = { released: matches(replay), candidate: matches(candidate) }
      const authoritative = source === 'receipt-version-and-record-digest'
      result.push(
        storedHistoryMatch.released || storedHistoryMatch.candidate
          ? {
              status: authoritative
                ? 'receipt-bound-replay-matches-stored-history-metrics'
                : 'conditional-replay-matches-stored-history-metrics',
              stored,
              storedHistoryMatch,
              summaryEvidence: source,
              replay,
              candidate,
              summaryDigest: savedSummary?.recordSha256,
              authoritative,
            }
          : {
              status: 'stored-only',
              reason:
                savedSummary && !replay.summaryUsed && !candidate.summaryUsed
                  ? 'historical-summary-unproven'
                  : !savedHistory
                    ? 'stored-history-section-missing'
                    : 'history-metrics-differ',
              ...(authoritative &&
                (replay.summaryUsed || candidate.summaryUsed) && { summaryEvidence: source }),
              stored,
            },
      )
    }
    let prospective
    if (next) {
      const { inputId, text, historyBytes, selectionAnchor } = next
      check(isCount(historyBytes) && historyBytes >= 2)
      let cut, inputBasis
      if (next.inputAnchor !== undefined) {
        cut = atBoundary(prospectiveRevision, 'input/admitted', inputId)
        inputBasis = 'anchored-admission'
      } else {
        check(typeof text === 'string')
        check(factAt(prospectiveRevision)?.type === 'turn/end', 'native-anchor-mismatch')
        cut = {
          completed: completedTextTurns(records.slice(0, prospectiveRevision)),
          current: {
            sessionId,
            inputId: 'offline-prospective',
            start: prospectiveRevision + 1,
            text,
            signal,
          },
        }
        inputBasis = 'unsubmitted-input-at-completed-native-cut'
      }
      const { verified, record: summary } = selection(selectionAnchor)
      if (verified && typeof summary?.key === 'string') {
        const before = await project(released.select, cut, birth, historyBytes, summary)
        const after = await project(historyWithSummary, cut, birth, historyBytes, summary)
        prospective =
          before.summaryUsed && after.summaryUsed
            ? {
                status: 'verified-local-counterfactual',
                inputBasis,
                before: before.metrics,
                after: after.metrics,
                commonHistoryPrefix: prefix(before, after),
                priorTransition: prospectiveTransition(rows, result, cut.completed.at(-1), after),
              }
            : { status: 'unavailable', inputBasis, reason: 'summary-not-usable-at-prospective-cut' }
      } else {
        prospective = { status: 'unavailable', inputBasis, reason: 'summary-anchor-unverified' }
      }
    }
    const { readInputComparison, sameInputCoordinate } = await localPackage('model-usage')
    const adjacentReplays = result.slice(1).map((after, i) => {
      const before = result[i]
      const comparison = readInputComparison(rows[i + 1].reading.inputMeter?.inputComparison, {
        ...rows[i + 1].observation,
        purpose: 'turn',
      })
      const saved = comparison?.previous && sameInputCoordinate(comparison.previous, rows[i].observation)
      return {
        from: i + 1,
        to: i + 2,
        commonHistoryPrefix: before.replay && after.replay ? prefix(before.replay, after.replay) : null,
        candidateCommonHistoryPrefix:
          before.candidate && after.candidate ? prefix(before.candidate, after.candidate) : null,
        releasedToCandidatePrefix:
          before.replay && after.candidate ? prefix(before.replay, after.candidate) : null,
        ...(before.summaryDigest &&
          after.summaryDigest && {
            summaryComparison: {
              sameRecord: before.summaryDigest === after.summaryDigest,
              basis:
                before.authoritative && after.authoritative
                  ? 'both-receipts-identify-records'
                  : 'conditional-replay-records',
            },
          }),
        ...(saved && {
          storedNeutralRequestComparison: {
            previousMessages: comparison.previousMessages,
            messages: comparison.messages,
            commonMessages: comparison.commonMessages,
            route: comparison.route,
            instructionsChanged: comparison.instructionsChanged,
            toolsChanged: comparison.toolsChanged,
          },
        }),
      }
    })
    return {
      version: 1,
      scope: 'offline local history selector; message projection only',
      releasedSelector: released.revision,
      candidateSelector: 'working tree',
      originalReceiptEvidence: 'operator-pinned input/show exports checked against native coordinates',
      observations: result.map(
        ({ replay, candidate, summaryDigest: _summaryDigest, authoritative: _authority, ...row }, i) => ({
          observation: i + 1,
          ...row,
          ...(replay && {
            released: replay.metrics,
            candidate: candidate.metrics,
            candidateVsReleasedPrefix: prefix(replay, candidate),
          }),
        }),
      ),
      adjacentReplays,
      ...(prospective && { prospective }),
      evidence: await Promise.all(changedChecks.map((verify) => verify())),
      providerCalls: 0,
      limitations: [
        'A receipt-bound summary identifies the local record. Legacy key and metric matches are conditional on the supplied candidate record. Prefixes compare local replays.',
        'Old receipts cannot reconstruct exact serialized wire bytes, provider route fitting, rendered instructions, tool declarations, image payloads or live continuation handles.',
        'Stored provider counters are observations from their receipts. Local transition prefixes do not measure a first-upgrade cache hit, usage or billing.',
      ],
    }
  } finally {
    const closed = await Promise.allSettled(readers.reverse().map((reader) => reader.close()))
    check(
      closed.every((item) => item.status === 'fulfilled'),
      'native-snapshot-invalid',
    )
  }
}

function anchorRevision(rows, value) {
  const match = typeof value === 'string' && /^(0|[1-9]\d{0,15})\.[a-f0-9]{64}$/.exec(value)
  const revision = match ? Number(match[1]) : NaN
  if (
    match &&
    match[0] === value &&
    isCount(revision) &&
    rows?.[revision]?.seq === revision + 1 &&
    anchor(rows[revision]) === value
  )
    return revision
}

function requiredAnchor(rows, value) {
  const revision = anchorRevision(rows, value)
  check(revision !== undefined, 'native-anchor-mismatch')
  return revision
}

function readSection(section) {
  const keys = ['messages', 'jsonBytes', 'imageReferences', 'imageBytes']
  if (section && keys.every((key) => isCount(section[key]))) {
    return Object.fromEntries(keys.map((key) => [key, section[key]]))
  }
}

function storedNumbers(reading) {
  const { inputMeter: meter, historyBudget: history } = reading
  const section = readSection(meter?.messageSections?.history)
  const counters = ['input', 'output', 'cacheRead', 'cacheMiss', 'cacheWrite', 'total'].filter((key) =>
    isCount(meter?.reportedTotals?.[key]),
  )
  return {
    ...(isCount(history?.configuredBytes) && { configuredHistoryBytes: history.configuredBytes }),
    ...(isCount(history?.selectedBytes) && { selectedHistoryBytes: history.selectedBytes }),
    ...(section && { history: section }),
    ...(isCount(meter?.bodyBytes) && { storedPreparedBodyBytes: meter.bodyBytes }),
    ...(isCount(reading.input) &&
      ['reported', 'estimated'].includes(reading.quality) && {
        inputTokens: reading.input,
        inputTokenQuality: reading.quality,
      }),
    ...(counters.length && {
      reportedTotals: Object.fromEntries(counters.map((key) => [key, meter.reportedTotals[key]])),
    }),
  }
}

async function project(historySelector, { completed, current }, birth, configuredBytes, summary) {
  const selector = historySelector(
    configuredBytes,
    { selected: async () => ({ summary }) },
    current.sessionId,
    birth,
  )
  const selected = await selector(completed, current)
  const messages = selected?.messages ?? completed.flatMap((turn) => turn.messages)
  const history = messageSections({ messages, historyMessageCount: messages.length }).history
  return {
    messages,
    summaryUsed: !!selected?.window.summary,
    metrics: {
      history,
      configuredHistoryBytes: configuredBytes,
      selectedBudgetBytes:
        selected?.window.selectedBytes ??
        history.jsonBytes +
          messages.reduce(
            (sum, m) =>
              sum +
              (m.imageDelivery === 'reference'
                ? 0
                : (m.images ?? []).reduce((n, image) => n + 4 * Math.ceil(image.bytes / 3), 0)),
            0,
          ),
      completedTurns: completed.length,
      ...(selected?.window && {
        includedTurns: selected.window.includedTurns,
        dialogueOnlyTurns: selected.window.dialogueOnlyTurns,
      }),
    },
  }
}

function prefix(before, after) {
  let messages = 0
  while (
    messages < Math.min(before.messages.length, after.messages.length) &&
    JSON.stringify(before.messages[messages]) === JSON.stringify(after.messages[messages])
  )
    messages++
  return { messages, jsonArrayBytes: jsonBytes(before.messages.slice(0, messages)) }
}

function prospectiveTransition(rows, result, lastCompleted, nextCandidate) {
  const previous = rows.at(-1).observation
  if (!lastCompleted || previous.inputId !== lastCompleted.inputId || previous.start !== lastCompleted.start)
    return { status: 'unverified', reason: 'last-receipt-is-outside-immediate-completed-cut' }
  const { replay, candidate, summaryEvidence, storedHistoryMatch } = result.at(-1)
  if (!replay || !candidate) return { status: 'unverified', reason: 'last-receipt-replay-unverified' }
  return {
    status: 'local-replay',
    previousObservation: rows.length,
    summaryEvidence,
    previousReleasedMatchesStored: storedHistoryMatch.released,
    releasedToCandidatePrefix: prefix(replay, nextCandidate),
    candidateToCandidatePrefix: prefix(candidate, nextCandidate),
  }
}

async function writeJson(file, value) {
  const bytes = JSON.stringify(value, null, 2) + '\n'
  await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
  return hash(bytes)
}

/** Only --fixture may call a writer. Its two clients receive generated test strings in a new scratch directory. */
async function fixture(root, storage, released) {
  const dir = await fs.mkdtemp(path.join(root, 'replay-fixture-'))
  const sessionId = 'replay-fixture'
  const historyBytes = 24_576
  const header = toolContextJournalHeader(sessionId)
  const nativeName = 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl'
  const journalFile = path.join(dir, sessionId, nativeName)
  const observations = []
  let prospective, records, startRows
  const writer = await storage.createCommitLog({ root: dir, sessionId }, { header })
  try {
    const append = (neoTextFact) => writer.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
    startRows = []
    for (let i = 0; i < 29; i++) {
      const inputId = 'fixture-input-' + i
      await append({ type: 'input/admitted', inputId, text: 'Continue the synthetic ledger ' + i })
      const row = await append({ type: 'turn/start', inputId })
      const start = row.seq - 1
      if (i === 27 || i === 28) startRows.push({ inputId, start, step: start, startAnchor: anchor(row) })
      if (i === 27) {
        const callId = 'fixture-read'
        const request =
          (
            await append({
              type: 'tool/request',
              inputId,
              start,
              text: '',
              calls: [{ id: callId, name: 'read_fixture', argumentsJson: '{}' }],
            })
          ).seq - 1
        await append({
          type: 'tool/result',
          inputId,
          start,
          request,
          callId,
          content: 'synthetic larger tool receipt '.repeat(340),
        })
      }
      await append({
        type: 'turn/end',
        inputId,
        start,
        answer: ('Synthetic verified result ' + i + '. ').repeat(32),
      })
    }
    const inputId = 'fixture-prospective'
    const admission = await append({
      type: 'input/admitted',
      inputId,
      text: 'Check the synthetic ledger tomorrow',
    })
    prospective = { inputId, inputAnchor: anchor(admission), historyBytes }
    records = writer.records()
  } finally {
    await writer.close()
  }
  const birth = records[0].digest
  const facts = readTextJournal({ open: true, sessionId, header: () => header, records: () => records })
  const completed = completedTextTurns(facts)
  const { prepareHistorySummary } = await localPackage('compaction-dsh')
  const { inputId, end } = completed[1]
  const summary = (
    await prepareHistorySummary({
      sessionId,
      sessionBirth: birth,
      completed,
      through: { inputId, end },
      recipeId: 'offline-fixture',
    }).generate({
      summarize: () => ({ complete: true, text: 'Only synthetic ledger test data appears in this summary.' }),
    })
  ).summary
  check(summary)
  const selectionWriter = await storage.createCommitLog(
    { root: dir, sessionId: 'selection' },
    {
      header: { kind: 'ih-neo/summary-selection', schema: 1, sessionId, birth },
    },
  )
  let selectionAnchor, summarySelectionVersion
  try {
    const selected = await selectionWriter.append({ ops: [{ kind: 'meta', patch: { value: summary } }] })
    selectionAnchor = anchor(selected)
    summarySelectionVersion = selected.seq - 1
  } finally {
    await selectionWriter.close()
  }
  const selectionFile = path.join(dir, 'selection', nativeName)
  let previous, lastReading, lastCut
  for (const [i, row] of startRows.entries()) {
    const cut = {
      completed: completedTextTurns(facts.slice(0, row.start - 1)),
      current: { ...row, sessionId, text: 'Continue the synthetic ledger ' + (27 + i), signal },
    }
    const saved = await project(released, cut, birth, historyBytes, summary)
    assert.equal(saved.summaryUsed, true)
    const file = 'input-show-' + (i + 1) + '.json'
    const exported = {
      sessionId,
      reading: {
        inputId: row.inputId,
        start: row.start,
        step: row.step,
        historyBudget: {
          configuredBytes: historyBytes,
          selectedBytes: saved.metrics.selectedBudgetBytes,
          summaryKey: summary.key,
          summarySelectionVersion,
          summaryRecordSha256: summary.recordSha256,
        },
        inputMeter: {
          messageSections: { history: saved.metrics.history },
          ...(i === 1 && {
            inputComparison: {
              version: 1,
              messages: saved.messages.length + 1,
              tools: 2,
              previous: {
                inputId: startRows[0].inputId,
                start: startRows[0].start,
                step: startRows[0].step,
              },
              previousMessages: previous.messages.length + 1,
              commonMessages: prefix(previous, saved).messages,
              instructionsChanged: false,
              toolsChanged: false,
              route: 'same',
            },
          }),
        },
      },
    }
    const sha256 = await writeJson(path.join(dir, file), exported)
    observations.push({
      ...row,
      ...(i === 1 && { selectionAnchor: '1.' + '0'.repeat(64) }),
      receipt: { file, sha256 },
    })
    previous = saved
    lastReading = exported
    lastCut = cut
  }
  const legacy = structuredClone(lastReading)
  delete legacy.reading.historyBudget.summarySelectionVersion
  delete legacy.reading.historyBudget.summaryRecordSha256
  const legacyFile = 'input-show-legacy.json'
  const legacyReceipt = { file: legacyFile, sha256: await writeJson(path.join(dir, legacyFile), legacy) }
  observations.push({ ...startRows.at(-1), receipt: legacyReceipt, selectionAnchor })
  observations.push({ ...startRows.at(-1), receipt: legacyReceipt })
  const bad = structuredClone(lastReading)
  bad.reading.historyBudget.summaryRecordSha256 = '0'.repeat(64)
  const badFile = 'input-show-mismatched-record.json'
  observations.push({
    ...startRows.at(-1),
    selectionAnchor,
    receipt: { file: badFile, sha256: await writeJson(path.join(dir, badFile), bad) },
  })
  const currentReplay = await project(historyWithSummary, lastCut, birth, historyBytes, summary)
  const current = structuredClone(lastReading)
  current.reading.historyBudget.selectedBytes = currentReplay.metrics.selectedBudgetBytes
  current.reading.inputMeter.messageSections.history = currentReplay.metrics.history
  const currentFile = 'input-show-candidate.json'
  observations.push({
    ...startRows.at(-1),
    receipt: { file: currentFile, sha256: await writeJson(path.join(dir, currentFile), current) },
  })
  const manifest = path.join(dir, 'manifest.json')
  await writeJson(manifest, {
    version: 1,
    journal: {
      file: path.relative(dir, journalFile),
      sha256: hash(await fs.readFile(journalFile)),
      sessionId,
      birth,
    },
    selection: { file: path.relative(dir, selectionFile), sha256: hash(await fs.readFile(selectionFile)) },
    observations,
    prospective: { ...prospective, selectionAnchor },
  })
  return manifest
}

const usage =
  'node audit/replay-history-cache.mjs --baseline-rev GIT_HEX --runtime GATEWAY --scratch DIR ' +
  '(--fixture | --manifest FILE) [--out REPORT_JSON]'

async function main() {
  const { values } = parseArgs({
    options: {
      'baseline-rev': { type: 'string' },
      runtime: { type: 'string' },
      scratch: { type: 'string' },
      fixture: { type: 'boolean' },
      manifest: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) return process.stdout.write(usage + '\n')
  check(
    Boolean(values.fixture) !== Boolean(values.manifest) &&
      values.runtime &&
      values.scratch &&
      typeof values['baseline-rev'] === 'string' &&
      /^[0-9a-f]{7,64}$/.test(values['baseline-rev']),
    'usage',
  )
  const root = await fs.realpath(values.scratch)
  let out
  if (values.out) {
    const requested = path.resolve(values.out)
    check(within(root, requested), 'outside-scratch')
    const parent = await fs.realpath(path.dirname(requested))
    out = path.join(parent, path.basename(requested))
    check(within(root, out), 'outside-scratch')
  }
  const storage = await nativeStorage(values.runtime)
  const released = await releasedSelector(root, values['baseline-rev'])
  const file = values.fixture ? await fixture(root, storage, released.select) : values.manifest
  const lockRoot = await fs.mkdtemp(path.join(root, 'replay-locks-'))
  const report = await readAudit(file, storage, lockRoot, released)
  if (values.fixture) {
    assert.equal(report.observations[0].status, 'receipt-bound-replay-matches-stored-history-metrics')
    assert.equal(report.observations[1].status, 'receipt-bound-replay-matches-stored-history-metrics')
    assert.equal(report.observations[2].status, 'conditional-replay-matches-stored-history-metrics')
    assert.equal(report.observations[3].reason, 'historical-summary-unproven')
    assert.equal(report.observations[4].reason, 'historical-summary-unproven')
    assert.equal(report.observations[5].storedHistoryMatch.candidate, true)
    assert.equal(
      report.adjacentReplays[0].storedNeutralRequestComparison.commonMessages,
      report.adjacentReplays[0].commonHistoryPrefix.messages,
    )
    assert.deepEqual(report.adjacentReplays[0].summaryComparison, {
      sameRecord: true,
      basis: 'both-receipts-identify-records',
    })
    assert.equal(report.adjacentReplays[1].summaryComparison.basis, 'conditional-replay-records')
    assert.equal(report.adjacentReplays[2].commonHistoryPrefix, null)
    assert.equal(report.adjacentReplays[2].releasedToCandidatePrefix, null)
    assert(report.adjacentReplays[0].releasedToCandidatePrefix)
    assert.equal(report.prospective.status, 'verified-local-counterfactual')
    assert.equal(report.prospective.priorTransition.previousObservation, report.observations.length)
    assert(report.prospective.priorTransition.releasedToCandidatePrefix)
    assert(report.prospective.priorTransition.candidateToCandidatePrefix)
    report.synthetic = true
    report.syntheticManifest = path.relative(root, file).split(path.sep).join('/')
  }
  if (out) await writeJson(out, report)
  else process.stdout.write(JSON.stringify(report, null, 2) + '\n')
}

try {
  await main()
} catch (error) {
  // Native/JSON errors can include values or path names. User-facing output
  // stays within this fixed vocabulary even on a failed verification.
  console.error(
    JSON.stringify({
      status: 'refused',
      code: codeSet.has(error?.auditCode) ? error.auditCode : 'audit-failed',
    }),
  )
  process.exitCode = 1
}

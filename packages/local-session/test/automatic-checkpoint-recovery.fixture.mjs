import { mkdir, mkdtemp, cp, readFile, truncate, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { modelFormat } from '@ih-neo/contracts'
import { completedTextTurns } from '@ih-neo/core'
import { DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { prepareHistorySummary } from '@ih-neo/compaction'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import {
  automaticSummaryPrompt,
  summaryInstructions,
  summaryTranscriptPrompt,
} from '@ih-neo/compaction'
import { openRuntime } from '../src/runtime-modules.mjs'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'

export const sessionId = 'synthetic-checkpoint'
export const summaryText = 'Verified fixture decisions and the remaining invoice work.'
export const originalBudget = { historyBytes: 4096, maxRequestBytes: 32000, maxOutputTokens: 137 }
export const nextBudget = { historyBytes: 16384, maxRequestBytes: 48000, maxOutputTokens: 191 }
const choice = { profile: null, model: 'checkpoint-fixture' }
const answer = 'The synthetic foreground turn completed.'

// Fault only the selected native write. All successful writes and all cold reads use the shipped log.
function faultStorage(storage, fault, hits) {
  function trip(point) {
    hits.push(point)
    throw Object.assign(new Error('Synthetic interruption at ' + point), { code: 'FIXTURE_INTERRUPTED' })
  }
  function wrap(log) {
    const header = log.header()
    return new Proxy(log, {
      get(target, property) {
        if (property !== 'append') return Reflect.get(target, property)
        return async (build) => {
          let after
          const record = await log.append((context) => {
            const input = typeof build === 'function' ? build(context) : build
            const patch = input.ops?.[0]?.patch
            const action = fault(header, patch)
            if (action?.before) trip(action.before)
            after = action?.after
            return input
          })
          if (after) trip(after)
          return record
        }
      },
    })
  }
  return {
    ...storage,
    async openCommitLog(options, mode) {
      const log = await storage.openCommitLog(options, mode)
      return mode === 'write' ? wrap(log) : log
    },
    async createCommitLog(options, input) {
      const before = fault(input.header)?.before
      if (before) trip(before)
      return wrap(await storage.createCommitLog(options, input))
    },
  }
}

export async function recoveryFixture(runtime, registerCleanup) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-checkpoint-recovery-'))
  const workspace = path.join(root, 'work')
  const home = path.join(root, 'state')
  const snapshot = path.join(root, 'snapshot')
  registerCleanup(async () => rm(root, { recursive: true, force: true }))
  await mkdir(workspace)
  const requests = []
  let nextSummary
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 2048, completion_tokens: 25 }),
    handleTool({ body, bytes, path: url }) {
      const summary = body.messages.some(
        (message) =>
          message.role === 'system' && message.content.includes('Maintain an accurate historical handoff'),
      )
      requests.push({ kind: summary ? 'summary' : 'foreground', body, bytes, url })
      if (summary && nextSummary) {
        nextSummary.resolve(peer.holdNextEnd())
        nextSummary = undefined
      }
      return { text: summary ? summaryText : answer }
    },
  })
  registerCleanup(() => peer.close())
  const load = await openRuntime(runtime)
  registerCleanup(() => load.close())
  const storage = neoCommitLog
  vi.stubEnv('IH_CONFIG_DIR', path.join(root, 'settings'))
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-checkpoint-only')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'off')
  vi.stubEnv('IH_NEO_IMAGE_INPUT', '0')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  const fakeRuntimes = new WeakMap()
  registerCleanup(
    setModelRuntimeFactoryForTest(async (usedLoad) => fakeRuntimes.get(usedLoad)),
  )

  const open = async (fault, hits, binding) => {
    const ws = await localWorkspace(workspace, {
      home,
      runtime: binding
        ? {
            load: (entry) => {
              return load(entry)
            },
          }
        : runtime,
      ...(fault && { storage: faultStorage(storage, fault, hits) }),
    })
    if (binding)
      fakeRuntimes.set(ws.load, {
        resolveModel: async () => ({ status: 'ready', binding }),
      })
    return ws
  }

  async function foreground(ws, inputId, budget, id = sessionId, profile) {
    const location = ws.location(id)
    const client = await selectModel(ws.load, {
      profile,
      model: choice.model,
      maxOutputTokens: budget.maxOutputTokens,
    })
    await withResource(await location.writer(true), async (log) => {
      const actor = await location.execute(log, client, budget)
      await withResource(actor, async () => {
        await actor.submit(inputId, 'Synthetic foreground ' + inputId, client, false)
        expect(await actor.session.settled(inputId)).toMatchObject({ status: 'completed', answer })
      })
    })
    // A second host can finish its own turn while this host is still checking the reservation.
    await ws.autoSummary.drain(id)
  }

  function interruptReservation(header, patch) {
    if (header.kind === 'ih-neo/auto-summary-control' && patch?.value?.pending?.dispatchClaimed === false)
      return { after: 'reserved before handoff' }
  }
  async function seed(ws, id, route, firstText) {
    await withResource(await ws.location(id).writer(false), async (log) => {
      for (let i = 0; i < 12; i++) {
        const inputId = 'history-' + i
        const start = log.records().length + 1
        const text =
          i === 0 && firstText ? firstText : 'Synthetic invoice decisions ' + i + ' ' + 'evidence '.repeat(100)
        for (const fact of [
          { type: 'input/admitted', inputId, text },
          { type: 'turn/start', inputId },
          { type: 'turn/end', inputId, start, answer: 'Verified invoice decision ' + i },
        ]) {
          await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
        }
      }
    })
    await ws.autoSummary.configure(id, 0, route, new AbortController().signal)
  }

  const reservationHits = []
  await withResource(await open(interruptReservation, reservationHits), async (ws) => {
    await seed(ws, sessionId, choice)
    await foreground(ws, 'trigger', originalBudget)
  })
  expect(reservationHits).toEqual(['reserved before handoff'])
  expect(requests.map(({ kind }) => kind)).toEqual(['foreground'])

  function prepareSource(log, intent) {
    return prepareHistorySummary({
      sessionId,
      sessionBirth: log.records()[0].digest,
      completed: completedTextTurns(readTextJournal(log)),
      through: intent.through,
      recipeId: 'fixture-source-verification',
      maxSummaryBytes: intent.budget.outputBytes,
    })
  }

  async function sourceProof(ws, intent) {
    return withResource(await ws.location(sessionId).read(), (log) => {
      const { sha256, turnCount, messageCount } = prepareSource(log, intent).source
      return {
        birth: log.records()[0].digest,
        triggerDigest: log.records()[intent.evidence.turn.end].digest,
        source: { sha256, turnCount, messageCount },
      }
    })
  }

  const intent = await withResource(await open(), async (ws) => {
    const status = await ws.autoSummary.status(sessionId)
    expect(status).toMatchObject({
      policyVersion: 1,
      lastSettled: null,
      recovery: null,
      pending: {
        dispatchClaimed: false,
        manualSelectionVersion: 0,
        priorSummaryKey: null,
        evidence: { turn: { inputId: 'trigger' }, input: { tokens: 2048 }, output: { tokens: 25 } },
        budget: { ...originalBudget, outputBytes: 1024 },
        pressure: { localHistory: true },
      },
    })
    const intent = status.pending
    expect(await sourceProof(ws, intent)).toEqual({
      birth: intent.sessionBirth,
      triggerDigest: intent.evidence.turn.digest,
      source: intent.evidence.source,
    })
    expect((await ws.modelWork.context(sessionId)).selected).toEqual({ version: 0, summary: null })
    return intent
  })
  await cp(home, snapshot, { recursive: true })

  return {
    intent,
    open,
    foreground,
    sourceProof,
    requests,
    async oversizedExchange() {
      // Change only the profile's advertised window. Use the same gateway adapter and local endpoint.
      const id = 'synthetic-large-checkpoint'
      const profile = 'synthetic-capacity'
      const client = await selectModel(load, { model: choice.model })
      const binding = {
        client,
        providerId: profile,
        modelId: choice.model,
        protocol: client.protocol,
        contextMetadata: {
          identityCoverage: 'complete',
          bindingConfigFingerprint: client.binding.fingerprint,
        },
      }
      const { historyBytes, maxOutputTokens } = originalBudget
      return {
        id,
        open(contextWindow, { hits, onSummaryPrepare } = {}) {
          const model = { ...binding, contextWindow }
          if (onSummaryPrepare)
            model.client = {
              ...client,
              async prepare(request) {
                const packet = await client.prepare(request)
                if (request.systemPrompt.includes(automaticSummaryPrompt)) await onSummaryPrepare()
                return packet
              },
            }
          return open(hits && interruptReservation, hits, model)
        },
        holdSummaryReply() {
          nextSummary = Promise.withResolvers()
          return nextSummary.promise
        },
        seed: (ws) => seed(ws, id, { ...choice, profile }, 'x'.repeat(DEFAULT_HISTORY_BYTES + 1)),
        foreground: (ws, inputId, maxRequestBytes) =>
          foreground(ws, inputId, { historyBytes, maxOutputTokens, maxRequestBytes }, id, profile),
      }
    },
    async reservedPacketBytes(ws, maxOutputTokens) {
      // Prepare the original cut through the shipped adapter without sending it.
      const source = await withResource(await ws.location(sessionId).read(), (log) =>
        prepareSource(log, intent),
      )
      const { sha256, turnCount, messageCount } = source.source
      expect({ sha256, turnCount, messageCount }).toEqual(intent.evidence.source)
      const client = await selectModel(ws.load, { model: intent.selection.model, maxOutputTokens })
      const instructions = summaryInstructions(intent.budget.outputBytes, true)
      const model = ihTextModel(client, instructions, undefined, {
        namespace: ws.sessionScope,
        disabled: true,
      })
      const packet = await model.prepare({
        ...modelFormat,
        sessionId,
        inputId: intent.jobId,
        start: 1,
        step: 1,
        purpose: 'summary',
        tools: [],
        signal: new AbortController().signal,
        messages: [{ role: 'user', content: summaryTranscriptPrompt(source.inspectInput()) }],
      })
      return packet.measurement.bodyBytes
    },
    counts() {
      return {
        foreground: requests.filter(({ kind }) => kind === 'foreground').length,
        summary: requests.filter(({ kind }) => kind === 'summary').length,
      }
    },
    async restoreSnapshot() {
      // The workspace directory and state path stay fixed so the native session keeps its owner and birth.
      await rm(home, { recursive: true, force: true })
      await cp(snapshot, home, { recursive: true })
      requests.length = 0
      nextSummary = undefined
      vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    },
    changeRoute() {
      vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl + '/changed-binding')
    },
    async changeSource(ws) {
      const location = ws.location(sessionId)
      const { suffix, kept } = await withResource(await location.read(), (log) => ({
        kept: intent.through.end,
        suffix: log
          .records()
          .slice(intent.through.end)
          .map(({ entries, ops }) => ({ entries, ops })),
      }))
      const first = suffix[0].ops[0].patch.neoTextFact
      expect(first).toMatchObject({ type: 'turn/end', inputId: intent.through.inputId })
      suffix[0] = {
        ops: [{ kind: 'meta', patch: { neoTextFact: { ...first, answer: 'Revised synthetic evidence.' } } }],
      }

      // Retain the original native prefix (including genesis), then append the alternative branch
      // using the real writer. Only the fixture copy is truncated. No digest is synthesized.
      const file = path.join(ws.root, sessionId, 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
      const lines = (await readFile(file, 'utf8')).split('\n')
      expect(lines).toHaveLength(kept + suffix.length + 1)
      await truncate(file, Buffer.byteLength(lines.slice(0, kept).join('\n') + '\n'))
      await withResource(await location.writer(true), async (log) => {
        for (const input of suffix) await log.append(input)
      })
    },
  }
}

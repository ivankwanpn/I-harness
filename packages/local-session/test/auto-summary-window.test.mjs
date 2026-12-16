import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { modelInputParts } from '@ih-neo/contracts'
import { completedTextTurns } from '@ih-neo/core'
import { DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
import { automaticSummaryPrompt } from '@ih-neo/compaction-dsh'
import { openRuntime } from '../src/runtime-modules.mjs'

const id = 'expanded-checkpoint'
const selection = { profile: 'fixture', model: 'wide' }
const runtime = process.env.IH_AUDIT_GATEWAY ?? process.env.IH_NEO_RUNTIME
const size = (messages) => Buffer.byteLength(JSON.stringify(messages))

// Both routes remain available after reopening. Only the committed foreground binding changes.
function modelBinding(model, sent) {
  const contextWindow = model === 'wide' ? 64000 : 16000
  return {
    providerId: selection.profile,
    modelId: model,
    protocol: 'openai-compatible',
    contextWindow,
    contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: 'a'.repeat(64) },
    client: {
      async prepare({ messages, systemPrompt, maxOutputTokens }) {
        const summary = systemPrompt.includes(automaticSummaryPrompt)
        const tokens = Math.ceil(size(messages) / 4)
        const components = Object.fromEntries(
          modelInputParts.map((part) => [part, { heuristicTokens: part === 'visibleText' ? tokens : 0 }]),
        )
        return {
          measurement: { input: { coverage: 'complete', components } },
          async *stream() {
            sent.push({ model, summary, maxOutputTokens })
            const usage = {
              inputTokens: Math.ceil(contextWindow * 0.85),
              outputTokens: 5,
              inputTokenSemantics: 'includes-cache',
            }
            yield { type: 'usage', usage }
            yield { type: 'text/chunk', text: summary ? 'Verified checkpoint.' : 'Done.' }
            yield { type: 'end' }
          },
        }
      },
    },
  }
}

async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-expanded-checkpoint-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  await mkdir(project)
  const load = await openRuntime(runtime)
  onTestFinished(() => load.close())
  const storage = await load('session-commit-log')
  const sent = []
  let interrupt = true
  const services = {
    load(name) {
      if (name === 'settings') return { resolveSettingsPath: () => join(root.path, 'settings.json') }
      if (name === 'provider-runtime/file')
        return {
          createFileProviderRuntime: () => ({
            resolveModel: ({ sessionSelection }) => ({
              status: 'ready',
              binding: modelBinding(sessionSelection.model, sent),
            }),
          }),
        }
      if (name === 'session-commit-log')
        return {
          ...storage,
          async openCommitLog(options, mode) {
            const log = await storage.openCommitLog(options, mode)
            // Interrupt the first read after the native reservation has committed, before the claim.
            if (
              interrupt &&
              mode === 'read' &&
              log.header().kind === 'ih-neo/auto-summary-control' &&
              log.records().at(-1).ops[0].patch?.value?.pending?.dispatchClaimed === false
            ) {
              interrupt = false
              await log.close()
              throw new Error('Synthetic interruption after reservation')
            }
            return log
          },
        }
      return load(name)
    },
  }
  const open = () => localWorkspace(project, { home: join(root.path, 'state'), runtime: services })
  async function foreground(ws, inputId, model, maxOutputTokens, historyBytes) {
    const loc = ws.location(id)
    const fallback = await selectModel(ws.load, { ...selection, maxOutputTokens: 191 })
    const selected = await selectModel(ws.load, { ...selection, model, maxOutputTokens })
    await withResource(await loc.writer(true), async (log) => {
      await withResource(await loc.execute(log, fallback, { historyBytes }), async (actor) => {
        await actor.submit(inputId, 'Continue', selected)
        expect(await actor.session.settled(inputId)).toMatchObject({ status: 'completed' })
      })
    })
    await ws.autoSummary.drain(id)
    return ws.autoSummary.status(id)
  }
  const intent = await withResource(await open(), async (ws) => {
    const loc = ws.location(id)
    await withResource(await loc.writer(false), async (log) => {
      for (let i = 0; i < 12; i++) {
        const inputId = 'history-' + i
        const start = log.records().length + 1
        for (const neoTextFact of [
          { type: 'input/admitted', inputId, text: 'Inspect ' + i },
          { type: 'turn/start', inputId },
          { type: 'turn/end', inputId, start, answer: 'x'.repeat(13600) },
        ])
          await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
      }
    })
    await ws.autoSummary.configure(id, 0, selection, ws.load.signal)
    const state = await foreground(ws, 'trigger', 'wide', 137)
    expect(state.pending).toMatchObject({
      dispatchClaimed: false,
      budget: {
        historyBytes: DEFAULT_HISTORY_BYTES,
        outputBytes: DEFAULT_HISTORY_BYTES / 4,
        maxOutputTokens: 137,
      },
      pressure: { provider: true, localHistory: false },
    })
    await withResource(await loc.read(), async (log) => {
      const [reading] = await loc.display(log, ['trigger'])
      const turns = completedTextTurns(readTextJournal(log))
      const bytes = size(turns.slice(0, -1).flatMap((turn) => turn.messages))
      expect(bytes).toBeGreaterThan(DEFAULT_HISTORY_BYTES)
      expect(reading.historyBudget).toMatchObject({
        source: 'full',
        configuredBytes: DEFAULT_HISTORY_BYTES,
        budgetBytes: bytes,
        selectedBytes: bytes,
        fullBytes: bytes,
      })
      const surface = turns.flatMap((turn) => turn.messages)
      const retained = surface.slice(state.pending.evidence.source.messageCount)
      // The DSH policy keeps 16% of the 64k window as the verbatim tail.
      expect(size(retained)).toBeGreaterThanOrEqual(Math.floor(64_000 * 0.16) * 4)
      expect(size(retained)).toBeLessThan(bytes)
    })
    return state.pending
  })
  expect(sent).toEqual([{ model: 'wide', summary: false, maxOutputTokens: 137 }])
  return { open, foreground, sent, intent }
}

it.skipIf(!runtime).each([
  { change: 'a wider output limit', summaryLimit: 137 },
  { change: 'a tighter per-turn output limit', maxOutputTokens: 53, summaryLimit: 53 },
  { change: 'a smaller history budget', historyBytes: 4096, reason: 'current-budget' },
  { change: 'a smaller foreground model', model: 'small', reason: 'foreground-route-changed' },
])(
  'rechecks a full-history reservation after reopening with $change',
  async ({ model = 'wide', maxOutputTokens = 191, historyBytes, reason, summaryLimit }) => {
    const { open, foreground, sent, intent } = await fixture()
    await withResource(await open(), async (ws) => {
      expect((await ws.autoSummary.status(id)).pending).toEqual(intent)
      expect(sent).toHaveLength(1)
      const state = await foreground(ws, 'resume', model, maxOutputTokens, historyBytes)
      expect(state.pending).toBeNull()
      expect(sent[1]).toEqual({ model, summary: false, maxOutputTokens })
      if (reason) {
        expect(sent).toHaveLength(2)
        expect(state.observation).toEqual({ reason })
        expect(state.lastSettled).toEqual({ intent, status: 'superseded', receipt: null })
      } else {
        expect(sent.slice(2)).toEqual([{ model, summary: true, maxOutputTokens: summaryLimit }])
        expect(state.lastSettled).toMatchObject({ status: 'applied', receipt: { jobId: intent.jobId } })
      }
    })
  },
)

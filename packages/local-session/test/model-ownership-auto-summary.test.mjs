import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { modelInputParts } from '@ih-neo/contracts'
import { automaticSummaryPrompt } from '@ih-neo/compaction'
import { DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'

const profile = 'fixture'
const sessionId = 'auto-ownership'
const foregroundModel = 'wide'
const summaryModel = 'summary-fake'
const contextWindow = 64000

function disposableRuntime(state) {
  let index = 0
  return {
    async resolveModel({ sessionSelection }) {
      const model = sessionSelection?.model
      if (model !== foregroundModel && model !== summaryModel)
        return { status: 'unconfigured', reason: 'missing test model' }
      index += 1
      const number = index
      const client = {
        disposed: 0,
        async prepare(request) {
          if (model === summaryModel && state.failSummary) {
            throw new Error('synthetic inspect failure')
          }
          const text = request.messages
            ? JSON.stringify(request.messages)
            : ''
          const components = Object.fromEntries(
            modelInputParts.map((part) => [
              part,
              { heuristicTokens: part === 'visibleText' ? Math.ceil(text.length / 4) : 0 },
            ]),
          )
          const outputCap = request.maxOutputTokens ?? 4096
          return {
            measurement: {
              input: {
                version: 1,
                protocol: 'openai-compatible',
                modelId: model,
                expectedModelId: model,
                coverage: 'complete',
                uncertainties: [],
                overriddenInputFields: [],
                components,
              },
              output: {
                capSupport: 'supported',
                minimumCap: 1,
                source: 'request',
                configuredCap: outputCap,
                effectiveCap: outputCap,
              },
              packet: {
                sizeKind: 'http-json-body',
                bodyBytes: Buffer.byteLength(text),
                signatureBytes: 0,
              },
            },
            validation: {
              version: 1,
              route: 'openai-compatible',
              contract: 'chat-v1',
              status: 'partial',
              coverage: 'final-protocol',
              native: 'absent',
              issues: [],
              gaps: [],
              omittedIssueCount: 0,
            },
            async *stream(control) {
              yield* client.stream(control ?? request)
            },
            withOutputCap(cap) {
              return { ...this, cap }
            },
          }
        },
        async *stream(request) {
          const summary = request.systemPrompt?.includes(automaticSummaryPrompt)
          yield {
            type: 'usage',
            usage: {
              inputTokens: summary ? 100 : Math.ceil(contextWindow * 0.85),
              outputTokens: 5,
              inputTokenSemantics: 'includes-cache',
            },
          }
          yield { type: 'text/chunk', text: summary ? 'Verified summary.' : 'Done.' }
          yield { type: 'end' }
        },
        async dispose() {
          client.disposed += 1
          state.destroyed += 1
        },
      }
      state.clients.push({ model, number, client })
      state.built += 1
      const ready = {
        status: 'ready',
        binding: {
          providerId: profile,
          modelId: model,
          protocol: 'openai-compatible',
          contextWindow,
          contextMetadata: {
            identityCoverage: 'complete',
            bindingConfigFingerprint: 'a'.repeat(64),
          },
          routeIdentity: 'stable-fake-route',
          reasoningEfforts: ['low', 'medium', 'high'],
          client,
        },
      }
      const abort = state.onResolve
      state.onResolve = undefined
      abort?.()
      return ready
    },
  }
}

async function fixture({ seed = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'neo-auto-summary-ownership-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  await mkdir(project)
  const state = { clients: [], built: 0, destroyed: 0, failSummary: false, onResolve: undefined }
  const runtime = disposableRuntime(state)
  const restore = setModelRuntimeFactoryForTest(async () => runtime)
  onTestFinished(() => restore())
  const ws = await localWorkspace(project, {
    home: join(root, 'state'),
    runtime: {
      load(name) {
        throw new Error('Unexpected legacy runtime entry: ' + name)
      },
    },
  })
  onTestFinished(() => ws.close())
  const loc = ws.location(sessionId)
  if (seed) await withResource(await loc.writer(false), async (log) => {
    for (let index = 0; index < 12; index += 1) {
      const inputId = 'history-' + index
      const start = log.records().length + 1
      for (const neoTextFact of [
        { type: 'input/admitted', inputId, text: 'Inspect ' + index },
        { type: 'turn/start', inputId },
        { type: 'turn/end', inputId, start, answer: 'x'.repeat(13600) },
      ])
        await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
    }
  })
  return { root, ws, state, loc }
}

test('auto-summary configure abort and inspect failure dispose every disposable client', async () => {
  const { ws, state, loc } = await fixture()
  const aborted = new AbortController()
  state.onResolve = () => aborted.abort()
  const failure = await ws.autoSummary
    .configure(sessionId, 0, { profile, model: summaryModel }, aborted.signal)
    .then(
      () => null,
      (error) => error,
    )
  expect(failure).toBeDefined()
  expect(state.built).toBeGreaterThan(0)
  expect(state.destroyed).toBe(state.built)
  expect(state.clients.every(({ client }) => client.disposed === 1)).toBe(true)

  await ws.autoSummary.configure(sessionId, 0, { profile, model: summaryModel }, ws.load.signal)
  state.failSummary = true
  const fallback = await selectModel(ws.load, {
    profile,
    model: foregroundModel,
    maxOutputTokens: 191,
  })
  const selected = await selectModel(ws.load, {
    profile,
    model: foregroundModel,
    maxOutputTokens: 137,
  })
  await withResource(await loc.writer(true), async (log) => {
    await withResource(
      await loc.execute(log, fallback, { historyBytes: DEFAULT_HISTORY_BYTES }),
      async (actor) => {
        await actor.submit('trigger', 'Continue', selected)
        expect(await actor.session.settled('trigger')).toMatchObject({ status: 'completed' })
      },
    )
  })
  await ws.autoSummary.drain(sessionId)
  const summaryClients = state.clients.filter(({ model }) => model === summaryModel)
  expect(summaryClients.length).toBeGreaterThan(1)
  expect(summaryClients.every(({ client }) => client.disposed === 1)).toBe(true)
  expect(state.destroyed).toBe(state.built)
})

test('execute disposes an externally supplied selectable client when workspace setup fails before adapter tracking', async () => {
  const { root, ws, state, loc } = await fixture({ seed: false })
  const selected = await selectModel(ws.load, { profile, model: foregroundModel })
  expect(state.built).toBeGreaterThan(0)
  await withResource(await loc.writer(false), async (log) => {
    await rename(join(root, 'project'), join(root, 'moved'))
    await expect(loc.execute(log, selected, {})).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
  })
  expect(state.destroyed).toBe(state.built)
  expect(state.clients.every(({ client }) => client.disposed === 1)).toBe(true)
})

test('submit disposes an externally supplied selectable model when pre-admission validation rejects', async () => {
  const { ws, state, loc } = await fixture({ seed: false })
  const fallback = await selectModel(ws.load, { profile, model: foregroundModel })
  const external = await selectModel(ws.load, { profile, model: foregroundModel })
  expect(state.built).toBeGreaterThanOrEqual(2)
  await withResource(await loc.writer(false), async (log) => {
    await withResource(
      await loc.execute(log, fallback, { historyBytes: DEFAULT_HISTORY_BYTES }),
      async (actor) => {
        const failure = await actor
          .submit('bad', 'hello', external, true, undefined, ['image-ref'])
          .then(
            () => null,
            (error) => error,
          )
        expect(failure).toMatchObject({ code: 'IMAGE_INPUT_UNSUPPORTED' })
      },
    )
  })
  expect(state.destroyed).toBe(state.built)
  expect(state.clients.every(({ client }) => client.disposed === 1)).toBe(true)
})

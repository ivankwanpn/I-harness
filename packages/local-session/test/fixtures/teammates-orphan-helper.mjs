import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import {
  createTeammateActorHost,
  createTeammatesService,
  createTeammatesSupervisor,
  localWorkspace,
} from '@ih-neo/local-session'

/** Shared deterministic identity/config for the parent test and this child process. */
export const ORPHAN_ROOT = Object.freeze({
  sessionId: 'teammates-orphan-root-session',
  birth: 'a'.repeat(64),
})
export const ORPHAN_CONFIG = Object.freeze({
  teamId: 'team-orphan-cross-process',
  rootId: ORPHAN_ROOT.sessionId,
  rootSessionId: ORPHAN_ROOT.sessionId,
  rootAuthorizedCapabilities: Object.freeze([
    'read',
    'search',
    'edit',
    'testExecute',
    'command',
    'delegate',
    'interrupt',
  ]),
  availableCapabilities: Object.freeze([
    'read',
    'search',
    'edit',
    'testExecute',
    'command',
    'delegate',
    'interrupt',
  ]),
  limits: Object.freeze({
    maxMembers: 4,
    maxNameChars: 24,
    maxDescriptionChars: 160,
    maxBriefChars: 400,
    maxMessageChars: 2048,
    maxSummaryChars: 1024,
  }),
})
export const ORPHAN_SPAWN = Object.freeze({
  type: 'spawn',
  expectedRevision: 0,
  operationId: 'op-orphan-alpha',
  name: 'alpha',
  role: 'implementer',
  description: 'Cross-process orphan child',
  brief: 'Stay pending until this host process is killed.',
  kind: 'fresh',
})
const BINDING = Object.freeze({
  version: 1,
  model: 'fixture',
  profile: null,
  fingerprint: 'f'.repeat(64),
})

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function readChildInput(ws, childSessionId, inputId) {
  const log = await ws.location(childSessionId, { workspaceEdits: true }).read(true)
  if (!log) return undefined
  try {
    return openTextEventHistory(log).inputs.find((input) => input.inputId === inputId)
  } finally {
    await log.close().catch(() => {})
  }
}

async function writeReady(readyPath, payload) {
  const temporary = `${readyPath}.tmp-${process.pid}`
  await writeFile(temporary, JSON.stringify(payload))
  await rename(temporary, readyPath)
}

function keepAliveUntilKilled() {
  // The parent must forcefully kill this real process; keep the event loop alive
  // even if the pending model promise or child writer handles are not ref'ed.
  process.stdin.resume()
  setInterval(() => {}, 1 << 30)
}

async function waitUntil(predicate, label, attempts = 3000) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await predicate()
    if (value) return value
    await delay(10)
  }
  throw new Error(`Helper timed out waiting for ${label}.`)
}

async function startedMode({ directory, readyPath }) {
  const ws = await localWorkspace(path.join(directory, 'workspace'), {
    home: path.join(directory, 'home'),
  })
  const ledgerRoot = path.join(directory, 'teammates-ledger')
  const rootSink = { inputs: [], turns: [], async deliverMessage(effect) { this.inputs.push(effect); return { inputId: 'unexpected-root-input' } }, async startTurn(effect) { this.turns.push(effect); return { turnId: 'unexpected-root-turn' } } }
  let requestSeen
  const requestStarted = new Promise((resolve) => {
    requestSeen = resolve
  })
  const generateCalls = []
  const modelFactory = ({ name, role }) => ({
    binding: BINDING,
    generate(request, emit) {
      generateCalls.push({ name, role, inputId: request.inputId })
      request.onUsage?.({
        attempt: 1,
        usage: { inputTokens: 13, outputTokens: 5, inputTokenSemantics: 'includes-cache' },
      })
      requestSeen()
      // A real model turn is now pending in this OS process. Never settle it:
      // the parent test will forcefully terminate this process.
      return new Promise(() => {})
    },
  })
  const service = await createTeammatesService({
    workspace: ws,
    root: { sessionId: ORPHAN_ROOT.sessionId, birth: ORPHAN_ROOT.birth, memberId: ORPHAN_ROOT.sessionId },
    config: ORPHAN_CONFIG,
    ledgerRoot,
    modelFactory,
    rootSink,
  })
  const spawned = await service.spawn({
    role: ORPHAN_SPAWN.role,
    description: ORPHAN_SPAWN.description,
    prompt: ORPHAN_SPAWN.brief,
    name: ORPHAN_SPAWN.name,
    operationId: ORPHAN_SPAWN.operationId,
  })
  if (spawned.status !== 'applied') throw new Error(`Spawn was not applied: ${JSON.stringify(spawned)}`)
  await requestStarted
  const ready = await waitUntil(async () => {
    const inspected = await service.inspect()
    const alpha = inspected.state.members.find((member) => member.name === 'alpha')
    if (!alpha || alpha.status !== 'running' || !alpha.activeTurnId || alpha.recovery !== null) return undefined
    if (inspected.state.receipts.length !== 0) return undefined
    const input = await readChildInput(ws, alpha.sessionId, alpha.activeTurnId).catch(() => undefined)
    if (!input || input.status !== 'started') return undefined
    return { inspected, alpha, input }
  }, 'pure running + committed started child input + pending model request')
  if (generateCalls.length !== 1) throw new Error(`Expected one pending model request, got ${generateCalls.length}`)
  await writeReady(readyPath, {
    mode: 'started',
    pid: process.pid,
    memberId: ready.alpha.id,
    name: ready.alpha.name,
    sessionId: ready.alpha.sessionId,
    activeTurnId: ready.alpha.activeTurnId,
    turnId: ready.alpha.activeTurnId,
    pureStatus: ready.alpha.status,
    childStatus: ready.input.status,
    pureRevision: ready.inspected.revision,
    receipts: ready.inspected.state.receipts.length,
    generateCalls: generateCalls.length,
    rootInputs: rootSink.inputs.length,
    rootTurns: rootSink.turns.length,
  })
  keepAliveUntilKilled()
}

async function terminalMode({ directory, readyPath }) {
  const ws = await localWorkspace(path.join(directory, 'workspace'), {
    home: path.join(directory, 'home'),
  })
  const ledgerRoot = path.join(directory, 'teammates-ledger')
  const rootSink = { inputs: [], turns: [], async deliverMessage(effect) { this.inputs.push(effect); return { inputId: 'old-host-unexpected-input' } }, async startTurn(effect) { this.turns.push(effect); return { turnId: 'old-host-unexpected-turn' } } }
  const capturedFacts = []
  let actorHost
  const host = {
    launchMember: (effect) => actorHost.ports.launchMember(effect),
    deliverMessage: (effect) => actorHost.ports.deliverMessage(effect),
    startTurn: (effect) => actorHost.ports.startTurn(effect),
    interruptTurn: (effect) => actorHost.ports.interruptTurn(effect),
  }
  const supervisor = createTeammatesSupervisor({
    storage: ws.storage,
    root: ledgerRoot,
    sessionId: ORPHAN_ROOT.sessionId,
    birth: ORPHAN_ROOT.birth,
    config: ORPHAN_CONFIG,
    host,
  })
  actorHost = createTeammateActorHost({
    workspace: ws,
    root: { sessionId: ORPHAN_ROOT.sessionId, birth: ORPHAN_ROOT.birth },
    config: ORPHAN_CONFIG,
    modelFactory: () => ({
      binding: BINDING,
      async generate(request, emit) {
        request.onUsage?.({
          attempt: 1,
          usage: { inputTokens: 11, outputTokens: 4, inputTokenSemantics: 'includes-cache' },
        })
        emit('terminal answer committed before the kill')
        return { type: 'end' }
      },
    }),
    // Simulates the crash window after the child text journal committed its
    // terminal turn but before the old host could append the pure host fact.
    reportFact: async (fact) => {
      capturedFacts.push(JSON.parse(JSON.stringify(fact)))
      return { status: 'applied' }
    },
  })
  const dispatched = await supervisor.dispatch(
    { kind: 'member', id: ORPHAN_ROOT.sessionId },
    ORPHAN_SPAWN,
  )
  if (dispatched.status !== 'applied') throw new Error(`Spawn was not applied: ${JSON.stringify(dispatched)}`)
  const ready = await waitUntil(async () => {
    if (capturedFacts.length < 1) return undefined
    const { state, revision } = await supervisor.replay()
    const alpha = state.members.find((member) => member.name === 'alpha')
    if (!alpha || alpha.status !== 'running' || !alpha.activeTurnId || alpha.recovery !== null) return undefined
    if (state.receipts.length !== 0) return undefined
    const input = await readChildInput(ws, alpha.sessionId, alpha.activeTurnId).catch(() => undefined)
    if (!input || input.status !== 'completed') return undefined
    return { alpha, input, revision, fact: capturedFacts[0] }
  }, 'committed terminal child input with pure state still running')
  await writeReady(readyPath, {
    mode: 'terminal',
    pid: process.pid,
    memberId: ready.alpha.id,
    name: ready.alpha.name,
    sessionId: ready.alpha.sessionId,
    activeTurnId: ready.alpha.activeTurnId,
    turnId: ready.alpha.activeTurnId,
    pureStatus: ready.alpha.status,
    childStatus: ready.input.status,
    pureRevision: ready.revision,
    receipts: 0,
    summary: ready.fact.summary,
    factType: ready.fact.type,
    rootInputs: rootSink.inputs.length,
    rootTurns: rootSink.turns.length,
  })
  keepAliveUntilKilled()
}

async function main() {
  const [mode, directory, readyPath] = process.argv.slice(2)
  if (!mode || !directory || !readyPath) throw new TypeError('Usage: helper.mjs <started|terminal> <directory> <readyPath>')
  await mkdir(path.join(directory, 'workspace'), { recursive: true })
  if (mode === 'started') return startedMode({ directory, readyPath })
  if (mode === 'terminal') return terminalMode({ directory, readyPath })
  throw new TypeError(`Unknown helper mode: ${mode}`)
}

const invokedDirectly =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? String(error)}\n`)
    process.exit(1)
  })
}

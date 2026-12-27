import { mkdir, mkdtempDisposable, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import {
  bindComputerUseConversation,
  computerUseControlGrantsPath,
  computerUseGrantsPath,
  createComputerUseBroker,
  createDesktopComputerUse,
  createDesktopComputerUseControl,
} from '../src/computer-use.mjs'
import { startLocalModels } from '@ih-neo/test-support'

afterEach(() => vi.unstubAllEnvs())

function controlledNative() {
  const state = {
    calls: [],
    disposeCalls: 0,
    selector: {
      id: 'app-demo',
      name: 'Demo',
      attributes: { aumid: ['DEMO.AUMID'], executable: ['C:\\fixture\\demo.exe'] },
    },
  }
  const record = (method, ...args) => state.calls.push({ method, args })
  return {
    state,
    native: {
      async getCapabilities() {
        record('getCapabilities')
        return {
          platform: 'win32',
          methods: [
            'listApps',
            'findApps',
            'getApp',
            'listWindows',
            'getState',
            'screenshot',
            'click',
            'mouseMove',
            'drag',
            'scroll',
            'typeText',
            'pressKey',
            'invoke',
            'performAction',
            'setValue',
            'selectText',
            'activate',
            'show',
          ],
          appLevelAccessibility: false,
          systemInput: true,
          keyboard: ['app', 'window'],
          browser: false,
          coordinateSpace: 'screenshot-pixels',
          sessionLocked: false,
        }
      },
      async listApps() {
        record('listApps')
        return [{ id: 'app-demo', name: 'Demo', identity: null, isRunning: true }]
      },
      async findApps(query) {
        record('findApps', query)
        return []
      },
      async resolveApp(selector) {
        record('resolveApp', selector)
        return state.selector
      },
      async selectApp(appId) {
        record('selectApp', appId)
        return 'raw-handle'
      },
      async listWindows() {
        record('listWindows')
        return [{ windowId: 'w1', title: 'Demo Window' }]
      },
      async windowSize() {
        return { width: 800, height: 600 }
      },
      async readAccessibility() {
        record('readAccessibility')
        return { nodes: [{ id: 'n1', role: 'button', name: 'Save' }], truncated: false }
      },
      async screenshot() {
        record('screenshot')
        throw Error('screenshots are not requested in this fixture')
      },
      async dispatch(appHandle, windowId, call) {
        record('dispatch', appHandle, windowId, call)
        return { dispatched: true, foregroundChanged: false }
      },
      async getInputActivity() {
        // The quiet-input gate can read a quiet desktop immediately.
        return {}
      },
      async dispose() {
        state.disposeCalls += 1
        record('dispose')
      },
    },
  }
}

async function fixture() {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-desktop-cua-control-'))
  const root = await realpath(scratch.path)
  const workspace = path.join(root, 'project')
  await mkdir(workspace)
  onTestFinished(() => scratch.remove())
  return { workspace, home: path.join(root, 'state'), root }
}

function events() {
  const log = []
  const waiters = new Set()
  const emit = (notice) => {
    log.push(notice)
    for (const waiter of [...waiters]) {
      if (waiter.match(notice)) {
        waiters.delete(waiter)
        waiter.resolve(notice)
      }
    }
  }
  const wait = (match) => {
    const existing = log.find(match)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve) => waiters.add({ match, resolve }))
  }
  return { log, emit, wait }
}

const isPrompt = (notice) => notice.type === 'computer-use/pending' && Boolean(notice.item?.requestId)

async function mountPackage(service) {
  const disposers = []
  const mounted = await service.toolPackage.mount({
    signal: new AbortController().signal,
    onDispose: (release) => disposers.push(release),
  })
  return {
    service: mounted,
    release: () => Promise.all(disposers.map((release) => release())),
  }
}

const context = (sessionId) => ({ sessionId, signal: new AbortController().signal })
const parse = (output) => JSON.parse(output.content)
const dispatchCalls = (fake) => fake.state.calls.filter((call) => call.method === 'dispatch')

async function foregroundSession() {
  const prompts = []
  const answers = []
  const grantsPath = { load: () => ({ status: 'missing' }), save: vi.fn() }
  const broker = createComputerUseBroker(({ item }) => {
    if (!item) return
    prompts.push(item.mode ?? item.kind)
    const decision = answers.length ? answers.shift() : item.kind === 'system-input' ? 'granted' : 'allow'
    if (decision) broker.answer({ requestId: item.requestId, sessionId: item.sessionId, decision })
  })
  const fake = controlledNative()
  const read = await createDesktopComputerUse({ broker, grantsPath, native: controlledNative().native })
  const control = await createDesktopComputerUseControl({ broker, grantsPath, native: fake.native })
  onTestFinished(async () => {
    await Promise.all([read.close(), control.close()])
    broker.close()
    expect(grantsPath.save).not.toHaveBeenCalled()
  })
  const pane = { version: 1, view: { id: 'main', birth: 'first', version: 1 } }
  const state = { visible: true, birth: 'first', mode: 'ask-changes', origin: 'human' }
  const actors = new Map()
  const revoke = bindComputerUseConversation([read, control], {
    primaryPane: pane, actors, visible: () => state.visible,
  })
  let sequence = 0
  async function mount(runtime = control) {
    const { service, release } = await mountPackage(runtime)
    const start = ++sequence
    const ctx = { ...context('main'), liveAdmission: true, inputId: 'turn-' + start, start }
    actors.set('main', {
      log: { open: true, records: () => [{ digest: state.birth }] },
      live: { inputId: ctx.inputId, start, approval: state.mode },
      operatorInputs: new Map([[ctx.inputId, { workspaceEdits: true }]]),
      session: { input: () => ({ origin: { kind: state.origin }, status: 'started', start }) },
    })
    const observe = args => service.execute('cua_observe', args, ctx)
    const app = () => observe({ action: 'getApp', selector: 'Demo' })
    async function click() {
      const { appHandle } = parse(await app())
      const [{ windowId }] = parse(await observe({ action: 'listWindows', appHandle }))
      await observe({ action: 'getAccessibilityTree', appHandle, windowId })
      const result = await service.execute('cua_control', {
        action: 'click', appHandle, windowId, target: { x: 500, y: 500, relative: true },
      }, ctx)
      return { appHandle, windowId, result }
    }
    return { app, click, observe, release, ctx }
  }
  return { mount, read, control, revoke, prompts, answers, pane, state, fake }
}

it('retains foreground consent across idle remounts but never a handle, observation, or read/control grant', async () => {
  const { mount, read, control, revoke, prompts, fake } = await foregroundSession()
  const first = await mount()
  const previous = await first.click()
  expect(previous.result.errorCode).toBeUndefined()
  await first.release()
  expect(prompts).toEqual(['control', 'system-input'])
  revoke('other')
  const second = await mount()
  expect(await second.observe({ action: 'listWindows', appHandle: previous.appHandle }))
    .toMatchObject({ errorCode: 'CUA_INVALID_HANDLE' })
  const next = await second.click()
  expect(next.result.errorCode).toBeUndefined()
  expect(next.appHandle).not.toBe(previous.appHandle)
  expect(next.windowId).not.toBe(previous.windowId)
  expect(dispatchCalls(fake)).toHaveLength(2)
  expect(prompts).toEqual(['control', 'system-input'])
  expect(control.toolPackage.tools.find(t => t.definition.name === 'cua_control'))
    .toMatchObject({ confirmEachCall: true, requiresLiveAdmission: true })
  await second.release()
  for (let i = 0; i < 2; i++) {
    const observation = await mount(read)
    expect((await observation.app()).errorCode).toBeUndefined()
    await observation.release()
  }
  expect(prompts).toEqual(['control', 'system-input', 'read'])
  revoke('main')
  const afterStop = await mount()
  expect((await afterStop.click()).result.errorCode).toBeUndefined()
  await afterStop.release()
  expect(prompts).toEqual(['control', 'system-input', 'read', 'control', 'system-input'])
})

it.each([
  ['another view', ({ pane }) => { pane.view = { ...pane.view } }],
  ['another birth', ({ pane, state }) => { pane.view.birth = state.birth = 'new' }],
  ['another mode', ({ state }) => { state.mode = 'ask-all' }],
  ['a background workspace', ({ state }) => { state.visible = false }],
  ['a historical view', ({ pane }) => { pane.view.restrictedTools = true }],
  ['an automated turn', ({ state }) => { state.origin = 'host' }],
  ['another application with the same display details', ({ fake }) => { fake.state.selector.id = 'unrelated' }],
])('does not inherit foreground consent in %s', async (_, change) => {
  const fixture = await foregroundSession()
  const first = await fixture.mount()
  expect((await first.app()).errorCode).toBeUndefined()
  await first.release()
  change(fixture)
  const second = await fixture.mount()
  fixture.answers.push('deny')
  expect((await second.app()).errorCode).toBe('APP_ACCESS_DENIED')
  await second.release()
  expect(fixture.prompts).toEqual(['control', 'control'])
})

it('does not carry a rejected input request or a late foreground answer through idle', async () => {
  const { mount, control, prompts, answers, revoke, fake } = await foregroundSession()
  answers.push('allow', 'denied')
  const first = await mount()
  expect((await first.click()).result.errorCode).toBeDefined()
  await first.release()
  answers.push(null)
  const second = await mount()
  const pending = second.app()
  await vi.waitFor(() => expect(control.pending()).toHaveLength(1))
  const [item] = control.pending()
  revoke()
  expect(() => control.answer({ ...item, decision: 'allow' }))
    .toThrowError(expect.objectContaining({ code: 'COMPUTER_USE_REQUEST_UNKNOWN' }))
  expect((await pending).errorCode).toBeDefined()
  await second.release()
  expect(dispatchCalls(fake)).toHaveLength(0)
  const third = await mount()
  expect((await third.click()).result.errorCode).toBeUndefined()
  await third.release()
  expect(prompts).toEqual(['control', 'system-input', 'control', 'control', 'system-input'])
})

it('checks foreground revocation again after the quiet-input gate on an idle remount', async () => {
  const { mount, prompts, revoke, fake } = await foregroundSession()
  const first = await mount()
  expect((await first.click()).result.errorCode).toBeUndefined()
  await first.release()
  const entered = Promise.withResolvers()
  const quiet = Promise.withResolvers()
  fake.native.getInputActivity = () => {
    entered.resolve()
    return quiet.promise
  }
  const second = await mount()
  const pending = second.click()
  await entered.promise
  revoke()
  quiet.resolve({})
  expect((await pending).result.errorCode).toBeDefined()
  expect(dispatchCalls(fake)).toHaveLength(1)
  expect(prompts).toEqual(['control', 'system-input'])
  await second.release()
})

it('validates pending answers per item kind and dismisses every prompt on close', async () => {
  const broker = createComputerUseBroker(() => {})
  const system = broker.requestSystemDecision({ requestId: 'sys-1', sessionId: 'session-1' })
  const read = broker.requestApplicationDecision({
    requestId: 'read-1',
    sessionId: 'session-1',
    name: 'Demo',
    executablePaths: ['C:\\fixture\\demo.exe'],
  })
  const control = broker.requestApplicationDecision(
    { requestId: 'control-1', sessionId: 'session-1', name: 'Demo', executablePaths: [] },
    { control: true },
  )
  expect(broker.pending()).toMatchObject([
    { kind: 'system-input', requestId: 'sys-1', sessionId: 'session-1' },
    { kind: 'application', mode: 'read', requestId: 'read-1', readOnly: true },
    { kind: 'application', mode: 'control', requestId: 'control-1', readOnly: false, control: true },
  ])
  // Duplicate in-flight requestIds are refused without disturbing the original prompt.
  expect(await broker.requestSystemDecision({ requestId: 'sys-1', sessionId: 'session-1' })).toBe(
    'denied',
  )
  expect(
    await broker.requestApplicationDecision({ requestId: 'control-1', sessionId: 'session-1' }),
  ).toBe('deny')

  for (const decision of ['allow', 'allow-always', 'deny', 'deny-always']) {
    expect(() =>
      broker.answer({ requestId: 'sys-1', sessionId: 'session-1', decision }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }))
  }
  for (const decision of ['granted', 'denied', 'allow-all']) {
    expect(() =>
      broker.answer({ requestId: 'control-1', sessionId: 'session-1', decision }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }))
  }
  expect(() =>
    broker.answer({ requestId: 'control-1', sessionId: 'other-session', decision: 'allow' }),
  ).toThrowError(expect.objectContaining({ code: 'COMPUTER_USE_REQUEST_UNKNOWN' }))
  expect(() => broker.answer({ requestId: 'unknown', decision: 'allow' })).toThrowError(
    expect.objectContaining({ code: 'COMPUTER_USE_REQUEST_UNKNOWN' }),
  )
  expect(broker.pending()).toHaveLength(3)

  expect(broker.answer({ requestId: 'sys-1', decision: 'granted' })).toEqual({
    requestId: 'sys-1',
    sessionId: 'session-1',
  })
  expect(await system).toBe('granted')
  expect(
    broker.answer({ requestId: 'control-1', sessionId: 'session-1', decision: 'allow-always' }),
  ).toEqual({ requestId: 'control-1', sessionId: 'session-1' })
  expect(await control).toBe('allow-always')
  expect(
    broker.answer({ requestId: 'read-1', sessionId: 'session-1', decision: 'deny-always' }),
  ).toEqual({ requestId: 'read-1', sessionId: 'session-1' })
  expect(await read).toBe('deny-always')
  expect(broker.pending()).toEqual([])

  const waitingSystem = broker.requestSystemDecision({ requestId: 'sys-2', sessionId: 'session-2' })
  const waitingApp = broker.requestApplicationDecision(
    { requestId: 'control-2', sessionId: 'session-2', name: 'Demo', executablePaths: [] },
    { control: true },
  )
  expect(broker.answer({ requestId: 'sys-2', decision: 'dismissed' }).requestId).toBe('sys-2')
  expect(await waitingSystem).toBe('dismissed')
  expect(broker.pending()).toHaveLength(1)
  broker.close()
  expect(await waitingApp).toBe('dismissed')
  expect(broker.pending()).toEqual([])
  expect(await broker.requestSystemDecision({ requestId: 'sys-3', sessionId: 'session-3' })).toBe(
    'denied',
  )
  expect(
    await broker.requestApplicationDecision({ requestId: 'app-3', sessionId: 'session-3' }),
  ).toBe('deny')
  expect(() => broker.answer({ requestId: 'app-3', decision: 'dismissed' })).toThrowError(
    expect.objectContaining({ code: 'HOST_CLOSED' }),
  )
})

it('keeps read and control grants in separate files and never reuses read always-allow for control', async () => {
  const { workspace, home } = await fixture()
  const readFake = controlledNative()
  const controlFake = controlledNative()
  const bus = events()
  const read = await createDesktopComputerUse({
    workspace,
    home,
    emit: bus.emit,
    native: readFake.native,
  })
  const control = await createDesktopComputerUseControl({
    workspace,
    home,
    emit: bus.emit,
    native: controlFake.native,
    broker: read.broker,
  })
  expect(read.grantsPath).toBe(computerUseGrantsPath({ workspace, home }))
  expect(control.grantsPath).toBe(computerUseControlGrantsPath({ workspace, home }))
  expect(path.dirname(control.grantsPath)).toBe(path.dirname(read.grantsPath))
  expect(path.basename(control.grantsPath)).toBe('grants-control.json')
  expect(control.grantsPath).not.toBe(read.grantsPath)

  expect(read.toolPackage).toMatchObject({ id: 'computer-use', defaultEnabled: false })
  expect(read.toolPackage.tools.map((tool) => tool.definition.name)).toEqual(['cua_observe'])
  expect(control.toolPackage).toMatchObject({
    id: 'computer-use-control',
    defaultEnabled: false,
    requires: ['computer-use'],
    supersedes: ['computer-use'],
    internal: { supersedes: 'computer-use' },
  })
  expect(control.toolPackage.tools.map((tool) => tool.definition.name)).toEqual([
    'cua_observe',
    'cua_control',
  ])
  expect(control.toolPackage.tools.find((tool) => tool.definition.name === 'cua_control')).toMatchObject({
    effect: 'execute',
    confirmEachCall: true,
    requiresLiveAdmission: true,
  })
  expect(control.toolPackage.tools.find((tool) => tool.definition.name === 'cua_observe')).toMatchObject({
    effect: 'read',
    requiresLiveAdmission: true,
  })
  expect(control.toolPackage.tools.find((tool) => tool.definition.name === 'cua_observe').confirmEachCall).toBeUndefined()

  const readMounted = await mountPackage(read)
  const controlMounted = await mountPackage(control)
  // Read-only allow-always for Demo is persisted in grants.json.
  const readRun = readMounted.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    context('read-session'),
  )
  const readPrompt = await bus.wait(isPrompt)
  expect(readPrompt.item).toMatchObject({
    kind: 'application',
    mode: 'read',
    readOnly: true,
    name: 'Demo',
    executablePaths: ['C:\\fixture\\demo.exe'],
  })
  read.answer({ requestId: readPrompt.item.requestId, sessionId: 'read-session', decision: 'allow-always' })
  expect(parse(await readRun).name).toBe('Demo')
  const readSaved = JSON.parse(await readFile(read.grantsPath, 'utf8'))
  expect(readSaved.decisions).toMatchObject([{ id: 'app-demo', decision: 'allow' }])

  // The same application still asks for separate controlled consent.
  const controlAppRun = controlMounted.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    context('control-session'),
  )
  const controlPrompt = await bus.wait(
    (notice) => isPrompt(notice) && notice.item.requestId !== readPrompt.item.requestId,
  )
  expect(controlPrompt.item).toMatchObject({
    kind: 'application',
    mode: 'control',
    readOnly: false,
    control: true,
    name: 'Demo',
    executablePaths: ['C:\\fixture\\demo.exe'],
  })
  expect(controlPrompt.item.actions).toBeUndefined()
  expect(control.pending()).toHaveLength(1)
  await expect(readFile(control.grantsPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  control.answer({
    requestId: controlPrompt.item.requestId,
    sessionId: 'control-session',
    decision: 'allow-always',
  })
  expect(parse(await controlAppRun).name).toBe('Demo')
  const controlSaved = JSON.parse(await readFile(control.grantsPath, 'utf8'))
  expect(controlSaved.decisions).toMatchObject([{ id: 'app-demo', decision: 'allow' }])
  // The read grant file was not rewritten by the controlled decision.
  expect(JSON.parse(await readFile(read.grantsPath, 'utf8'))).toEqual(readSaved)

  await readMounted.release()
  await controlMounted.release()
  await control.close()
  await read.close()

  // A fresh controlled runtime reuses only its own grants-control.json.
  const reopenedFake = controlledNative()
  const reopenedBus = events()
  const reopened = await createDesktopComputerUseControl({
    workspace,
    home,
    emit: reopenedBus.emit,
    native: reopenedFake.native,
  })
  expect(reopened.grantStatus()).toBe('ok')
  const reopenedMounted = await mountPackage(reopened)
  const reused = await reopenedMounted.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    context('control-reopened'),
  )
  expect(reused.errorCode).toBeUndefined()
  expect(parse(reused).name).toBe('Demo')
  expect(reopenedBus.log.filter(isPrompt)).toEqual([])
  await reopenedMounted.release()
  await reopened.close()
  expect(readFake.state.disposeCalls).toBe(1)
  expect(controlFake.state.disposeCalls).toBe(1)
  expect(reopenedFake.state.disposeCalls).toBe(1)
})

it('asks system-input consent once per session and dispatches only after granted', async () => {
  const { workspace, home } = await fixture()
  const fake = controlledNative()
  const bus = events()
  const control = await createDesktopComputerUseControl({
    workspace,
    home,
    emit: bus.emit,
    native: fake.native,
  })
  const mounted = await mountPackage(control)
  const sessionA = context('session-a')

  // Controlled observation of a new application asks for application consent
  // only; read observation never triggers the system-input prompt.
  const appRun = mounted.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    sessionA,
  )
  const appPrompt = await bus.wait(isPrompt)
  expect(appPrompt.item).toMatchObject({ kind: 'application', mode: 'control', name: 'Demo' })
  control.answer({ requestId: appPrompt.item.requestId, sessionId: 'session-a', decision: 'allow-always' })
  const app = await appRun
  const appHandle = parse(app).appHandle
  const windows = await mounted.service.execute(
    'cua_observe',
    { action: 'listWindows', appHandle },
    sessionA,
  )
  const windowId = parse(windows)[0].windowId
  const beforeObservePrompts = bus.log.filter(isPrompt).length
  const tree = await mounted.service.execute(
    'cua_observe',
    { action: 'getAccessibilityTree', appHandle, windowId },
    sessionA,
  )
  expect(tree.errorCode).toBeUndefined()
  expect(bus.log.filter(isPrompt)).toHaveLength(beforeObservePrompts)
  expect(control.pending()).toEqual([])
  expect(dispatchCalls(fake)).toHaveLength(0)

  // First control action: a system-input prompt appears before any native dispatch.
  const first = mounted.service.execute(
    'cua_control',
    { action: 'click', appHandle, windowId, target: { x: 500, y: 500, relative: true } },
    sessionA,
  )
  const systemPrompt = await bus.wait((notice) => isPrompt(notice) && notice.item.kind === 'system-input')
  expect(systemPrompt.item).toEqual({
    kind: 'system-input',
    requestId: systemPrompt.item.requestId,
    sessionId: 'session-a',
  })
  expect(control.pending()).toHaveLength(1)
  expect(dispatchCalls(fake)).toHaveLength(0)
  expect(() =>
    control.answer({
      requestId: systemPrompt.item.requestId,
      sessionId: 'session-a',
      decision: 'allow-always',
    }),
  ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }))
  expect(control.pending()).toHaveLength(1)
  control.answer({
    requestId: systemPrompt.item.requestId,
    sessionId: 'session-a',
    decision: 'granted',
  })
  const firstOutput = await first
  expect(firstOutput.errorCode).toBeUndefined()
  expect(parse(firstOutput)).toMatchObject({ status: 'dispatched', action: 'click' })
  expect(dispatchCalls(fake)).toHaveLength(1)
  expect(dispatchCalls(fake)[0].args[2]).toMatchObject({ method: 'click', useSystemInput: true })

  // Second action in the same session: no more system-input prompt, still dispatches.
  const promptsBeforeSecond = bus.log.filter(isPrompt).length
  const second = await mounted.service.execute(
    'cua_control',
    { action: 'typeText', appHandle, windowId, text: 'hello' },
    sessionA,
  )
  expect(second.errorCode).toBeUndefined()
  expect(parse(second)).toMatchObject({ status: 'dispatched', action: 'typeText' })
  expect(bus.log.filter(isPrompt)).toHaveLength(promptsBeforeSecond)
  expect(dispatchCalls(fake)).toHaveLength(2)

  // A new session asks for system-input consent again (authorization is per session).
  const sessionB = context('session-b')
  const otherAppRun = mounted.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    sessionB,
  )
  const otherApp = await otherAppRun
  expect(parse(otherApp).name).toBe('Demo')
  const otherHandle = parse(otherApp).appHandle
  const otherWindows = await mounted.service.execute(
    'cua_observe',
    { action: 'listWindows', appHandle: otherHandle },
    sessionB,
  )
  const otherWindowId = parse(otherWindows)[0].windowId
  const otherTree = await mounted.service.execute(
    'cua_observe',
    { action: 'getAccessibilityTree', appHandle: otherHandle, windowId: otherWindowId },
    sessionB,
  )
  expect(otherTree.errorCode).toBeUndefined()
  const dismissedRun = mounted.service.execute(
    'cua_control',
    {
      action: 'click',
      appHandle: otherHandle,
      windowId: otherWindowId,
      target: { x: 500, y: 500, relative: true },
    },
    sessionB,
  )
  const dismissedPrompt = await bus.wait(
    (notice) =>
      isPrompt(notice) &&
      notice.item.kind === 'system-input' &&
      notice.item.sessionId === 'session-b',
  )
  expect(dispatchCalls(fake)).toHaveLength(2)
  control.answer({
    requestId: dismissedPrompt.item.requestId,
    sessionId: 'session-b',
    decision: 'dismissed',
  })
  const dismissed = await dismissedRun
  expect(dismissed.errorCode).toBeDefined()
  expect(dispatchCalls(fake)).toHaveLength(2)
  // Denial/dismiss is sticky for that session: later actions do not prompt or dispatch.
  const afterDismissPrompts = bus.log.filter(isPrompt).length
  const retry = await mounted.service.execute(
    'cua_control',
    {
      action: 'click',
      appHandle: otherHandle,
      windowId: otherWindowId,
      target: { x: 500, y: 500, relative: true },
    },
    sessionB,
  )
  expect(retry.errorCode).toBeDefined()
  expect(bus.log.filter(isPrompt)).toHaveLength(afterDismissPrompts)
  expect(dispatchCalls(fake)).toHaveLength(2)

  // Explicitly denying a fresh prompt never dispatches.
  control.revoke()
  const sessionC = context('session-c')
  const thirdApp = await mounted.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    sessionC,
  )
  const thirdHandle = parse(thirdApp).appHandle
  const thirdWindows = await mounted.service.execute(
    'cua_observe',
    { action: 'listWindows', appHandle: thirdHandle },
    sessionC,
  )
  const thirdWindowId = parse(thirdWindows)[0].windowId
  const thirdTree = await mounted.service.execute(
    'cua_observe',
    { action: 'getAccessibilityTree', appHandle: thirdHandle, windowId: thirdWindowId },
    sessionC,
  )
  expect(thirdTree.errorCode).toBeUndefined()
  const denyRun = mounted.service.execute(
    'cua_control',
    {
      action: 'click',
      appHandle: thirdHandle,
      windowId: thirdWindowId,
      target: { x: 500, y: 500, relative: true },
    },
    sessionC,
  )
  const denyPrompt = await bus.wait(
    (notice) =>
      isPrompt(notice) &&
      notice.item.kind === 'system-input' &&
      notice.item.sessionId === 'session-c',
  )
  control.answer({ requestId: denyPrompt.item.requestId, sessionId: 'session-c', decision: 'denied' })
  const denied = await denyRun
  expect(denied.errorCode).toBeDefined()
  expect(dispatchCalls(fake)).toHaveLength(2)

  // Closing with a pending system-input prompt dismisses it without dispatching.
  const sessionD = context('session-d')
  const fourthApp = await mounted.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    sessionD,
  )
  const fourthHandle = parse(fourthApp).appHandle
  const fourthWindows = await mounted.service.execute(
    'cua_observe',
    { action: 'listWindows', appHandle: fourthHandle },
    sessionD,
  )
  const fourthWindowId = parse(fourthWindows)[0].windowId
  const fourthTree = await mounted.service.execute(
    'cua_observe',
    { action: 'getAccessibilityTree', appHandle: fourthHandle, windowId: fourthWindowId },
    sessionD,
  )
  expect(fourthTree.errorCode).toBeUndefined()
  const pendingRun = mounted.service.execute(
    'cua_control',
    {
      action: 'click',
      appHandle: fourthHandle,
      windowId: fourthWindowId,
      target: { x: 500, y: 500, relative: true },
    },
    sessionD,
  )
  await bus.wait(
    (notice) =>
      isPrompt(notice) &&
      notice.item.kind === 'system-input' &&
      notice.item.sessionId === 'session-d',
  )
  expect(control.pending()).toHaveLength(1)
  await control.close()
  const pendingResult = await pendingRun
  expect(pendingResult.errorCode).toBeDefined()
  expect(control.pending()).toEqual([])
  expect(dispatchCalls(fake)).toHaveLength(2)
  expect(fake.state.disposeCalls).toBe(1)
  await mounted.release()
})

it('revokes session-only system consent so the next control action asks again', async () => {
  const { workspace, home } = await fixture()
  const fake = controlledNative()
  const bus = events()
  const control = await createDesktopComputerUseControl({
    workspace,
    home,
    emit: bus.emit,
    native: fake.native,
  })
  const mounted = await mountPackage(control)
  const session = context('revoke-session')
  const appRun = mounted.service.execute('cua_observe', { action: 'getApp', selector: 'Demo' }, session)
  const appPrompt = await bus.wait(isPrompt)
  control.answer({ requestId: appPrompt.item.requestId, sessionId: 'revoke-session', decision: 'allow-always' })
  const appHandle = parse(await appRun).appHandle
  const windows = await mounted.service.execute('cua_observe', { action: 'listWindows', appHandle }, session)
  const windowId = parse(windows)[0].windowId
  const tree = await mounted.service.execute(
    'cua_observe',
    { action: 'getAccessibilityTree', appHandle, windowId },
    session,
  )
  expect(tree.errorCode).toBeUndefined()
  const firstRun = mounted.service.execute(
    'cua_control',
    { action: 'click', appHandle, windowId, target: { x: 500, y: 500, relative: true } },
    session,
  )
  const firstPrompt = await bus.wait((notice) => isPrompt(notice) && notice.item.kind === 'system-input')
  control.answer({ requestId: firstPrompt.item.requestId, sessionId: 'revoke-session', decision: 'granted' })
  expect((await firstRun).errorCode).toBeUndefined()
  expect(dispatchCalls(fake)).toHaveLength(1)

  control.revoke()
  const secondRun = mounted.service.execute(
    'cua_control',
    { action: 'click', appHandle, windowId, target: { x: 500, y: 500, relative: true } },
    session,
  )
  const secondPrompt = await bus.wait(
    (notice) =>
      isPrompt(notice) &&
      notice.item.kind === 'system-input' &&
      notice.item.requestId !== firstPrompt.item.requestId,
  )
  expect(dispatchCalls(fake)).toHaveLength(1)
  control.answer({ requestId: secondPrompt.item.requestId, sessionId: 'revoke-session', decision: 'denied' })
  expect((await secondRun).errorCode).toBeDefined()
  expect(dispatchCalls(fake)).toHaveLength(1)
  await control.close()
  await mounted.release()
})

it('rejects elementId targets for pointer actions before system consent or native dispatch', async () => {
  const { workspace, home } = await fixture()
  const fake = controlledNative()
  const bus = events()
  const control = await createDesktopComputerUseControl({
    workspace,
    home,
    emit: bus.emit,
    native: fake.native,
  })
  const mounted = await mountPackage(control)
  const session = context('pointer-reject')
  const appRun = mounted.service.execute('cua_observe', { action: 'getApp', selector: 'Demo' }, session)
  const appPrompt = await bus.wait(isPrompt)
  control.answer({
    requestId: appPrompt.item.requestId,
    sessionId: 'pointer-reject',
    decision: 'allow-always',
  })
  const appHandle = parse(await appRun).appHandle
  const windows = await mounted.service.execute(
    'cua_observe',
    { action: 'listWindows', appHandle },
    session,
  )
  const windowId = parse(windows)[0].windowId
  const pointerCalls = [
    { action: 'click', appHandle, windowId, target: { elementId: 'n1' } },
    { action: 'mouseMove', appHandle, windowId, target: { elementId: 'n1' } },
    {
      action: 'drag',
      appHandle,
      windowId,
      from: { x: 10, y: 10 },
      to: { elementId: 'n1' },
    },
    {
      action: 'scroll',
      appHandle,
      windowId,
      target: { elementId: 'n1' },
      delta: { x: 0, y: 1 },
    },
  ]
  for (const args of pointerCalls) {
    const output = await mounted.service.execute('cua_control', args, session)
    expect(output.errorCode, args.action).toBe('INVALID_ARGUMENT')
  }
  expect(dispatchCalls(fake)).toHaveLength(0)
  expect(bus.log.filter((notice) => isPrompt(notice) && notice.item.kind === 'system-input')).toEqual(
    [],
  )
  expect(control.pending()).toEqual([])
  await control.close()
  await mounted.release()
})

async function startHost(workspace, home, readFake, controlFake, bus, handleTool, openLocalRunner) {
  const peer = await startLocalModels({ handleTool })
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const host = await createDesktopHost(
    {
      workspace,
      home,
      openLocalRunner,
      computerUseNative: readFake.native,
      computerUseControlNative: controlFake.native,
    },
    (notice) => bus.emit(notice),
  )
  return { peer, host }
}

it.each(['switches', 'revocation'])('keeps foreground consent only across real idle actor disposal (%s)', async scenario => {
  const { workspace, home } = await fixture()
  const fake = controlledNative()
  fake.native.show = vi.fn(async () => ({ dispatched: true }))
  const bus = events()
  const handles = []
  const { peer, host } = await startHost(workspace, home, controlledNative(), fake, bus, ({ result }) => {
    if (!result) return { tool: 'cua_observe', id: 'app', args: { action: 'getApp', selector: 'Demo' } }
    if (result.id === 'app') {
      const { appHandle } = parse(result)
      handles.push(appHandle)
      return { tool: 'cua_control', id: 'show', args: { action: 'show', appHandle } }
    }
    return { text: 'Done.' }
  })
  onTestFinished(async () => {
    await host.close()
    await peer.close()
  })
  let state = await host.request('extensions/list')
  for (const bundleId of ['computer-use', 'computer-use-control']) {
    state = await host.request('extensions/change', {
      operationId: 'enable-' + bundleId, expectedRevision: state.snapshot.revision, bundleId, action: 'enable',
    })
  }
  const sessionId = 'main'
  async function run(inputId, stop = false) {
    const seen = new Set(bus.log)
    const prompts = []
    await host.request('submit', {
      sessionId, inputId, text: 'Show Demo.', mode: 'workspace', approval: 'ask-changes',
    })
    while (true) {
      const notice = await bus.wait(n => !seen.has(n) && (
        isPrompt(n) || (n.type === 'approval/pending' && n.item) ||
        (n.type === 'committed' && n.record.fact.inputId === inputId &&
          ['turn/end', 'turn/failed', 'turn/stopped'].includes(n.record.fact.type))))
      seen.add(notice)
      if (notice.type === 'committed') {
        expect(notice.record.fact.type).toBe(stop ? 'turn/stopped' : 'turn/end')
        return prompts
      }
      const { item } = notice
      if (notice.type === 'approval/pending') {
        expect(item).toMatchObject({ tool: 'cua_control', repeatable: false })
        prompts.push(item.tool)
        if (stop) await host.request('cancel', { sessionId, inputId })
        else await host.request('approval/decide', { sessionId, token: item.token, decision: 'allow' })
      } else {
        prompts.push(item.kind)
        await host.request('computer-use/answer', {
          sessionId, requestId: item.requestId, decision: item.kind === 'system-input' ? 'granted' : 'allow',
        })
      }
    }
  }
  const all = ['application', 'cua_control', 'system-input']
  await host.request('open', { sessionId })
  expect(await run('first')).toEqual(all)
  if (scenario === 'switches') {
    expect(await run('second')).toEqual(['cua_control'])
    await host.request('open', await host.request('create'))
    await host.request('open', { sessionId })
    expect(await run('back')).toEqual(all)
    await host.request('workspace/deactivated')
    await host.request('workspace/activated')
    expect(await run('return')).toEqual(all)
  } else {
    expect(await run('cancelled', true)).toEqual(['cua_control'])
    expect(await run('after-stop')).toEqual(all)
    await host.request('workspace/forget-computer-use')
    expect(await run('after-reload')).toEqual(all)
    const { directoryId } = await host.request('bootstrap')
    const { token } = await host.request('settings/bind-folder', { workspace, directoryId })
    for (const action of ['disable', 'enable']) {
      state = await host.request('settings/for-folder', {
        token, kind: 'extensions/change', params: {
          operationId: 'control-' + action, expectedRevision: state.snapshot.revision,
          bundleId: 'computer-use-control', action,
        },
      })
    }
    await host.request('settings/unbind', { token })
    expect(await run('after-extension-change')).toEqual(all)
  }
  expect(fake.native.show).toHaveBeenCalledTimes(4)
  expect(new Set(handles).size).toBe(scenario === 'switches' ? 4 : 5)
}, 30000)

it('adds the default-off control row, requires the read row first, and disposes both runtimes on close', async () => {
  const { workspace, home } = await fixture()
  const readFake = controlledNative()
  const controlFake = controlledNative()
  const bus = events()
  const host = await createDesktopHost(
    {
      workspace,
      home,
      computerUseNative: readFake.native,
      computerUseControlNative: controlFake.native,
    },
    (notice) => bus.emit(notice),
  )
  onTestFinished(() => host.close().catch(() => {}))
  expect(readFake.state.calls).toEqual([])
  expect(controlFake.state.calls).toEqual([])
  const catalog = await host.request('extensions/list')
  const readEntry = catalog.entries.find((row) => row.id === 'computer-use')
  const controlEntry = catalog.entries.find((row) => row.id === 'computer-use-control')
  expect(readEntry).toMatchObject({ id: 'computer-use', kind: 'optional', enabled: false })
  expect(controlEntry).toMatchObject({
    id: 'computer-use-control',
    kind: 'optional',
    enabled: false,
    label: '電腦使用 · 受控操作',
    requires: ['computer-use'],
  })
  expect(controlEntry.description).toContain('核准模式')
  expect(controlEntry.description).toContain('每次操作仍會個別顯示核准提示')
  expect(controlEntry.description).toContain('唯讀觀察')
  expect(catalog.snapshot.bundleIds).not.toContain('computer-use-control')

  // Enabling control alone is rejected until read observation is enabled.
  await expect(
    host.request('extensions/change', {
      operationId: 'enable-control-first',
      expectedRevision: catalog.snapshot.revision,
      bundleId: 'computer-use-control',
      action: 'enable',
    }),
  ).rejects.toMatchObject({ code: 'EXTENSION_CHANGE_DEPENDENCY_DISABLED' })

  const readEnabled = await host.request('extensions/change', {
    operationId: 'enable-read',
    expectedRevision: catalog.snapshot.revision,
    bundleId: 'computer-use',
    action: 'enable',
  })
  expect(readEnabled.entries.find((row) => row.id === 'computer-use').enabled).toBe(true)
  const bothEnabled = await host.request('extensions/change', {
    operationId: 'enable-control',
    expectedRevision: readEnabled.snapshot.revision,
    bundleId: 'computer-use-control',
    action: 'enable',
  })
  expect(bothEnabled.entries.find((row) => row.id === 'computer-use-control').enabled).toBe(true)
  expect(bothEnabled.entries.find((row) => row.id === 'computer-use').enabled).toBe(true)
  // Enabling the extensions performs no native work.
  expect(readFake.state.calls).toEqual([])
  expect(controlFake.state.calls).toEqual([])

  // The required read package cannot be disabled while control is enabled.
  await expect(
    host.request('extensions/change', {
      operationId: 'disable-read-while-control-on',
      expectedRevision: bothEnabled.snapshot.revision,
      bundleId: 'computer-use',
      action: 'disable',
    }),
  ).rejects.toMatchObject({ code: 'EXTENSION_CHANGE_REQUIRED_BY_ENABLED' })

  const controlDisabled = await host.request('extensions/change', {
    operationId: 'disable-control',
    expectedRevision: bothEnabled.snapshot.revision,
    bundleId: 'computer-use-control',
    action: 'disable',
  })
  expect(controlDisabled.entries.find((row) => row.id === 'computer-use-control').enabled).toBe(false)
  expect(controlDisabled.entries.find((row) => row.id === 'computer-use').enabled).toBe(true)
  const controlReenabled = await host.request('extensions/change', {
    operationId: 'reenable-control',
    expectedRevision: controlDisabled.snapshot.revision,
    bundleId: 'computer-use-control',
    action: 'enable',
  })
  expect(controlReenabled.entries.find((row) => row.id === 'computer-use-control').enabled).toBe(true)

  await host.close()
  expect(readFake.state.disposeCalls).toBe(1)
  expect(controlFake.state.disposeCalls).toBe(1)
})

it('asks per-call cua_control approval each time under ask-changes and dispatches only after allow and system consent', async () => {
  const { workspace, home } = await fixture()
  const readFake = controlledNative()
  const controlFake = controlledNative()
  const bus = events()
  let appHandle, windowId, observedTree = false
  const controlResults = []
  const offered = []
  const { peer, host } = await startHost(
    workspace,
    home,
    readFake,
    controlFake,
    bus,
    ({ result, offered: tools }) => {
      offered.push(tools)
      if (!result) {
        return { tool: 'cua_observe', id: 'observe-app', args: { action: 'getApp', selector: 'Demo' } }
      }
      if (!appHandle) {
        appHandle = JSON.parse(result.content).appHandle
        return { tool: 'cua_observe', id: 'observe-windows', args: { action: 'listWindows', appHandle } }
      }
      if (!windowId) {
        windowId = JSON.parse(result.content)[0].windowId
        return {
          tool: 'cua_observe',
          id: 'observe-tree',
          args: { action: 'getAccessibilityTree', appHandle, windowId },
        }
      }
      if (!observedTree) {
        observedTree = true
        expect(result.content).toContain('nodes')
        return {
          tool: 'cua_control',
          id: 'control-click-1',
          args: {
            action: 'click',
            appHandle,
            windowId,
            target: { x: 500, y: 500, relative: true },
          },
        }
      }
      controlResults.push(result)
      if (controlResults.length === 1)
        return {
          tool: 'cua_control',
          id: 'control-click-2',
          args: {
            action: 'click',
            appHandle,
            windowId,
            target: { x: 500, y: 500, relative: true },
          },
        }
      if (controlResults.length === 2)
        return {
          tool: 'cua_control',
          id: 'control-type-3',
          args: { action: 'typeText', appHandle, windowId, text: 'hello' },
        }
      return { text: 'Done.' }
    },
  )
  onTestFinished(async () => {
    await host.close().catch(() => {})
    await peer.close().catch(() => {})
  })

  const initial = await host.request('extensions/list')
  let state = await host.request('extensions/change', {
    operationId: 'enable-read-int',
    expectedRevision: initial.snapshot.revision,
    bundleId: 'computer-use',
    action: 'enable',
  })
  state = await host.request('extensions/change', {
    operationId: 'enable-control-int',
    expectedRevision: state.snapshot.revision,
    bundleId: 'computer-use-control',
    action: 'enable',
  })
  await host.request('open', { sessionId: 'main' })
  await host.request('submit', {
    sessionId: 'main',
    inputId: 'control-turn',
    text: 'Control the demo application.',
    mode: 'workspace',
    approval: 'ask-changes',
  })

  const appPrompt = await bus.wait((notice) => isPrompt(notice) && notice.item.kind === 'application')
  expect(appPrompt.item).toMatchObject({ mode: 'control', name: 'Demo', readOnly: false })
  await host.request('computer-use/answer', {
    requestId: appPrompt.item.requestId,
    sessionId: 'main',
    decision: 'allow-always',
  })

  // First cua_control call: deny the per-call approval, so nothing is dispatched and no system prompt appears.
  const firstApproval = await bus.wait(
    (notice) => notice.type === 'approval/pending' && notice.item?.callId === 'control-click-1',
  )
  expect(firstApproval.item).toMatchObject({
    tool: 'cua_control',
    effect: 'execute',
    repeatable: false,
  })
  expect(dispatchCalls(controlFake)).toHaveLength(0)
  await host.request('approval/decide', {
    sessionId: 'main',
    token: firstApproval.item.token,
    decision: 'deny',
  })

  // Second cua_control call: a new per-call approval is required before dispatch.
  const secondApproval = await bus.wait(
    (notice) => notice.type === 'approval/pending' && notice.item?.callId === 'control-click-2',
  )
  expect(secondApproval.item.token).not.toBe(firstApproval.item.token)
  expect(secondApproval.item.tool).toBe('cua_control')
  expect(dispatchCalls(controlFake)).toHaveLength(0)
  await host.request('approval/decide', {
    sessionId: 'main',
    token: secondApproval.item.token,
    decision: 'allow',
  })

  // After the per-call allow, the runtime asks once for session system-input consent.
  const systemPrompt = await bus.wait((notice) => isPrompt(notice) && notice.item.kind === 'system-input')
  expect(systemPrompt.item.sessionId).toBe('main')
  expect(dispatchCalls(controlFake)).toHaveLength(0)
  await host.request('computer-use/answer', {
    requestId: systemPrompt.item.requestId,
    sessionId: 'main',
    decision: 'granted',
  })

  // Third cua_control call: must be approved again, but system consent already exists for this session.
  const thirdApproval = await bus.wait(
    (notice) => notice.type === 'approval/pending' && notice.item?.callId === 'control-type-3',
  )
  expect(thirdApproval.item.token).not.toBe(secondApproval.item.token)
  expect(thirdApproval.item.tool).toBe('cua_control')
  expect(dispatchCalls(controlFake)).toHaveLength(1)
  expect(dispatchCalls(controlFake)[0].args[2]).toMatchObject({ method: 'click', useSystemInput: true })
  await host.request('approval/decide', {
    sessionId: 'main',
    token: thirdApproval.item.token,
    decision: 'allow',
  })
  await bus.wait(
    (notice) =>
      notice.type === 'committed' &&
      notice.record.fact.type === 'turn/end' &&
      notice.record.fact.inputId === 'control-turn',
  )

  expect(dispatchCalls(controlFake)).toHaveLength(2)
  expect(dispatchCalls(controlFake)[1].args[2]).toMatchObject({ method: 'typeText', text: 'hello' })
  const approvals = bus.log.filter(
    (notice) => notice.type === 'approval/pending' && notice.item?.tool === 'cua_control',
  )
  expect(approvals).toHaveLength(3)
  expect(approvals.every((notice) => notice.item.repeatable === false)).toBe(true)
  const started = bus.log.find(n => n.type === 'committed' && n.record.fact.type === 'turn/start')
  const decisions = bus.log.filter(n => n.type === 'computer-use/pending')
  expect(started.birth).toMatch(/^[a-f0-9]{64}$/)
  expect(decisions.map(n => n.waiting)).toEqual([true, false, true, false])
  expect([...decisions, ...approvals].every(n => n.birth === started.birth && n.sessionId === 'main')).toBe(true)
  const systemPrompts = bus.log.filter(
    (notice) => isPrompt(notice) && notice.item.kind === 'system-input',
  )
  expect(systemPrompts).toHaveLength(1)
  expect(controlResults).toHaveLength(3)
  expect(controlResults[0].content).toContain('TOOL_APPROVAL_DENIED')
  expect(JSON.parse(controlResults[1].content)).toMatchObject({ status: 'dispatched', action: 'click' })
  expect(JSON.parse(controlResults[2].content)).toMatchObject({ status: 'dispatched', action: 'typeText' })
  // Controlled tools are offered by the control package (one observe tool, no duplicates).
  for (const tools of offered) {
    expect(tools.filter((name) => name === 'cua_observe')).toHaveLength(1)
    expect(tools).toContain('cua_control')
  }
}, 30000)

it('verifies application and input consent under full access without per-tool approval', async () => {
  const {workspace, home} = await fixture()
  const bus = events(), native = controlledNative()
  let appHandle, windowId
  const {peer, host} = await startHost(workspace, home, controlledNative(), native, bus, ({result}) => {
    if (!result) return {tool:'cua_observe', id:'app', args:{action:'getApp', selector:'Demo'}}
    if (!appHandle) {
      appHandle = JSON.parse(result.content).appHandle
      return {tool:'cua_observe', id:'windows', args:{action:'listWindows', appHandle}}
    }
    if (!windowId) {
      windowId = JSON.parse(result.content)[0].windowId
      return {tool:'cua_observe', id:'tree', args:{action:'getAccessibilityTree', appHandle, windowId}}
    }
    if (result.id === 'tree') return {tool:'cua_control', id:'click', args:{
      action:'click', appHandle, windowId, target:{x:500,y:500,relative:true},
    }}
    return {text:'Done.'}
  }, async () => ({shell:'powershell', run:vi.fn()}))
  onTestFinished(async () => { await host.close(); await peer.close() })
  let state = await host.request('extensions/list')
  for (const bundleId of ['computer-use', 'computer-use-control'])
    state = await host.request('extensions/change', {
      operationId:'enable-' + bundleId, expectedRevision:state.snapshot.revision, bundleId, action:'enable',
    })
  const {sessionId} = await host.request('create', {mode:'workspace'})
  const view = await host.request('open', {sessionId})
  await host.request('approval/native-full', {
    sessionId, birth:view.birth, selectionVersion:view.selectionVersion, policy:'full-access',
  })
  await host.request('submit', {
    sessionId, inputId:'full', mode:'workspace', approval:'full-access', text:'Click the demo button.',
  })
  for (const [kind,decision] of [['application','allow-always'],['system-input','granted']]) {
    const {item} = await bus.wait(n => isPrompt(n) && n.item.kind === kind)
    expect(item.sessionId).toBe(sessionId)
    expect(dispatchCalls(native)).toHaveLength(0)
    await host.request('computer-use/answer', {requestId:item.requestId,sessionId,decision})
  }
  await bus.wait(n => n.type === 'committed' && n.record.fact.type === 'turn/end')
  expect(dispatchCalls(native)).toHaveLength(1)
  expect(bus.log.some(n => n.type === 'approval/pending' && n.item)).toBe(false)
}, 30000)

it('denies cua_control under the default scoped mode before approval or native dispatch', async () => {
  const { workspace, home } = await fixture()
  const readFake = controlledNative()
  const controlFake = controlledNative()
  const bus = events()
  const offered = []
  const results = []
  const { peer, host } = await startHost(
    workspace,
    home,
    readFake,
    controlFake,
    bus,
    ({ result, offered: tools }) => {
      offered.push(tools)
      if (!result) {
        return {
          tool: 'cua_control',
          id: 'scoped-control',
          args: {
            action: 'click',
            appHandle: 'opaque-app',
            windowId: 'opaque-window',
            target: { x: 1, y: 1 },
          },
        }
      }
      results.push(result.content)
      return { text: 'Scoped denial complete.' }
    },
  )
  onTestFinished(async () => {
    await host.close().catch(() => {})
    await peer.close().catch(() => {})
  })
  const initial = await host.request('extensions/list')
  let state = await host.request('extensions/change', {
    operationId: 'enable-read-scoped',
    expectedRevision: initial.snapshot.revision,
    bundleId: 'computer-use',
    action: 'enable',
  })
  state = await host.request('extensions/change', {
    operationId: 'enable-control-scoped',
    expectedRevision: state.snapshot.revision,
    bundleId: 'computer-use-control',
    action: 'enable',
  })
  await host.request('open', { sessionId: 'main' })
  await host.request('submit', {
    sessionId: 'main',
    inputId: 'scoped-turn',
    text: 'Try to control the desktop.',
    mode: 'workspace',
  })
  await bus.wait(
    (notice) =>
      notice.type === 'committed' &&
      notice.record.fact.type === 'turn/end' &&
      notice.record.fact.inputId === 'scoped-turn',
  )
  expect(results).toHaveLength(1)
  expect(results[0]).toMatch(/TOOL_(?:APPROVAL_)?UNAVAILABLE/)
  expect(bus.log.some((notice) => notice.type === 'approval/pending')).toBe(false)
  expect(bus.log.some((notice) => isPrompt(notice))).toBe(false)
  expect(dispatchCalls(controlFake)).toHaveLength(0)
  expect(dispatchCalls(readFake)).toHaveLength(0)
  // Under scoped the control action is not advertised, while the superseding
  // control package's single observe tool is.
  expect(offered[0]).toContain('cua_observe')
  expect(offered[0].filter((name) => name === 'cua_observe')).toHaveLength(1)
  expect(offered[0]).not.toContain('cua_control')
}, 30000)

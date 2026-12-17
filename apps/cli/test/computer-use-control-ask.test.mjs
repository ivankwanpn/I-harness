import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import {
  computerUseExecutionOptions,
  computerUseSubmitApproval,
  createTerminalApplicationAccessPresenter,
  createTerminalSystemInputAccessPresenter,
  createTerminalToolApproval,
  formatApplicationAccessPrompt,
  formatControlApplicationAccessPrompt,
  formatSystemInputAccessPrompt,
  formatToolApprovalPrompt,
  prepareAskComputerUse,
} from '../src/ask/computer-use.mjs'

function waitFor(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const poll = () => {
      let matched = false
      try {
        matched = predicate()
      } catch {
        matched = false
      }
      if (matched) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('Timed out waiting for condition.'))
      setTimeout(poll, 5)
    }
    poll()
  })
}

async function rejectionOf(promise) {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

function createStubReadline({
  answer,
  pending = false,
  throwOnCreate = false,
  returnNull = false,
} = {}) {
  const created = []
  const createInterface = (options) => {
    if (throwOnCreate) throw new Error('no terminal')
    if (returnNull) return null
    const rl = new EventEmitter()
    rl.options = options
    rl.closed = 0
    rl.prompt = undefined
    if (pending) {
      rl.answer = new Promise((resolve, reject) => {
        rl.resolveAnswer = resolve
        rl.rejectAnswer = reject
      })
      rl.question = (text) => {
        rl.prompt = text
        return rl.answer
      }
    } else {
      rl.question = (text) => {
        rl.prompt = text
        return Promise.resolve(answer)
      }
    }
    rl.close = () => {
      rl.closed += 1
      rl.emit('close')
    }
    created.push(rl)
    return rl
  }
  return { createInterface, created }
}

function createQueuedReadline(answers) {
  const created = []
  const createInterface = () => {
    const rl = new EventEmitter()
    rl.closed = 0
    rl.prompt = undefined
    const next = answers.shift()
    rl.question = (text) => {
      rl.prompt = text
      if (next && typeof next === 'object' && 'reject' in next) return Promise.reject(next.reject)
      return Promise.resolve(next)
    }
    rl.close = () => {
      rl.closed += 1
      rl.emit('close')
    }
    created.push(rl)
    return rl
  }
  return { createInterface, created }
}

function approvalInfo(policy = 'ask-changes') {
  return { policy, revision: 4, confirmEachCall: true, reevaluated: false }
}

const controlCall = Object.freeze({
  id: 'call-1',
  name: 'cua_control',
  argumentsJson: '{"action":"click","target":{"x":10,"y":20}}',
})

function testControlTools() {
  return Object.freeze([
    Object.freeze({
      definition: Object.freeze({
        name: 'cua_observe',
        description: 'Fixture observation tool.',
        inputSchema: Object.freeze({ type: 'object', properties: {} }),
      }),
      effect: 'read',
      requiresLiveAdmission: true,
    }),
    Object.freeze({
      definition: Object.freeze({
        name: 'cua_control',
        description: 'Fixture control tool.',
        inputSchema: Object.freeze({ type: 'object', properties: {} }),
      }),
      effect: 'execute',
      confirmEachCall: true,
      requiresLiveAdmission: true,
    }),
  ])
}

function createTestControlToolPackage(executed = []) {
  return {
    id: 'computer-use-control',
    workspaceExtension: false,
    tools: testControlTools(),
    async mount() {
      return {
        async execute(name, args, context) {
          if (name !== 'cua_control') {
            return {
              content: JSON.stringify({ status: 'error', errorCode: 'CUA_UNKNOWN_TOOL' }),
              errorCode: 'CUA_UNKNOWN_TOOL',
            }
          }
          executed.push({ name, args, sessionId: context?.sessionId })
          return { content: JSON.stringify({ status: 'dispatched', action: args?.action }) }
        },
      }
    },
  }
}

function createTestControlRuntime(toolPackage = createTestControlToolPackage()) {
  const state = { closed: 0, boundPublisher: undefined }
  const runtime = {
    enabled: true,
    mode: 'control',
    toolPackage,
    bindImagePublisher(publisher) {
      state.boundPublisher = publisher
    },
    async getCapabilities() {
      return { available: false, reason: 'PROVIDER_UNAVAILABLE' }
    },
    revoke() {},
    async close() {
      state.closed += 1
    },
  }
  return { runtime, state }
}

function createControlFakeNative() {
  const calls = []
  const native = {
    async getCapabilities() {
      calls.push({ method: 'getCapabilities', args: [] })
      return {
        platform: 'win32',
        methods: [
          'listApps',
          'findApps',
          'getApp',
          'listWindows',
          'getState',
          'screenshot',
          'activate',
          'show',
          'click',
          'drag',
          'mouseMove',
          'scroll',
          'typeText',
          'pressKey',
          'invoke',
          'performAction',
          'setValue',
          'selectText',
        ],
        appLevelAccessibility: false,
        systemInput: true,
        keyboard: ['window'],
        browser: false,
        coordinateSpace: 'screenshot-pixels',
        sessionLocked: false,
      }
    },
    async listApps() {
      calls.push({ method: 'listApps', args: [] })
      return [{ id: 'fixture-app', name: 'Fixture App', identity: null, isRunning: true }]
    },
    async findApps(query) {
      calls.push({ method: 'findApps', args: [query] })
      return []
    },
    async resolveApp(selector) {
      calls.push({ method: 'resolveApp', args: [selector] })
      return {
        id: 'fixture-app',
        name: 'Fixture App',
        attributes: { executable: ['C:\\fixture\\app.exe'] },
      }
    },
    async selectApp(appId) {
      calls.push({ method: 'selectApp', args: [appId] })
      return 'raw-fixture-app-handle'
    },
    async launchApp(appId) {
      calls.push({ method: 'launchApp', args: [appId] })
      return { dispatched: true }
    },
    async activate(appHandle, windowId) {
      calls.push({ method: 'activate', args: [appHandle, windowId] })
      return { dispatched: true }
    },
    async show(appHandle, windowId) {
      calls.push({ method: 'show', args: [appHandle, windowId] })
      return { dispatched: true }
    },
    async listWindows(appHandle) {
      calls.push({ method: 'listWindows', args: [appHandle] })
      return [{ windowId: 'raw-fixture-window', title: 'Fixture Window' }]
    },
    async windowSize(appHandle, windowId) {
      calls.push({ method: 'windowSize', args: [appHandle, windowId] })
      return { width: 800, height: 600 }
    },
    async readAccessibility(appHandle, windowId, options) {
      calls.push({ method: 'readAccessibility', args: [appHandle, windowId, options] })
      return { nodes: [{ id: 'fixture-el', role: 'button', name: 'Hello' }] }
    },
    async screenshot(appHandle, windowId) {
      calls.push({ method: 'screenshot', args: [appHandle, windowId] })
      return { attachment: 'never', width: 1, height: 1 }
    },
    async dispatch(appHandle, windowId, call) {
      calls.push({ method: 'dispatch', args: [appHandle, windowId, call] })
      return { dispatched: true }
    },
    async getInputActivity() {
      calls.push({ method: 'getInputActivity', args: [] })
      return {}
    },
    async dispose() {
      calls.push({ method: 'dispose', args: [] })
    },
  }
  return { native, calls }
}

describe('control consent prompts and terminal presenters', () => {
  it('formats a stronger sanitized control application prompt disclosing screenshots, desktop control and separate system consent', () => {
    const info = {
      name: '\u001b[31mEvil\nName\u001b[0m\u202e',
      executablePaths: [
        'C:\\Apps\\good.exe\nForged prompt line',
        'C:\\Apps\\good.exe\nForged prompt line',
        'C:\\Apps\\' + 'x'.repeat(700),
      ],
    }
    const readPrompt = formatApplicationAccessPrompt(info)
    const prompt = formatControlApplicationAccessPrompt(info)
    expect(prompt).not.toBe(readPrompt)
    expect(readPrompt).toContain('Computer-use read-only access request')
    expect(readPrompt).toContain('No input actions are offered.')
    expect(prompt).toContain('Computer-use control access request')
    expect(prompt).toContain('Screenshots of allowed windows may be sent to the model; screen contents may be sensitive.')
    expect(prompt).toContain('desktop control')
    for (const action of ['click', 'drag', 'scroll', 'type text', 'press keys', 'UIA actions', 'show or activate']) {
      expect(prompt).toContain(action)
    }
    expect(prompt).toContain('System keyboard and mouse input requires a separate consent for this session')
    expect(prompt).toContain('every control tool call is confirmed individually')
    expect(prompt).toContain('  Application: Evil Name')
    expect(prompt).toContain('  Executable: C:\\Apps\\good.exe Forged prompt line')
    expect(prompt.split('\n').filter((line) => line.includes('  Executable:'))).toHaveLength(2)
    for (const line of prompt.split('\n')) {
      expect(line.length).toBeLessThan(600)
      expect(line).not.toMatch(/[\n\r\u001b\u202e]/)
    }
    expect(prompt.endsWith('Allow this application for this ask session only? [y/N] ')).toBe(true)
    expect(prompt.toLowerCase()).not.toContain('always')
    expect(prompt.toLowerCase()).not.toContain('remember')

    const bare = formatControlApplicationAccessPrompt({ name: '\n\t', executablePaths: null })
    expect(bare).toContain('Application: (unnamed application)')
    expect(bare).toContain('Executable: (not reported)')
  })

  it('formats the once-per-session system input prompt for mouse, clicks, drag, scroll, typing, keys, UIA and window actions', () => {
    const prompt = formatSystemInputAccessPrompt()
    expect(prompt).toContain('Computer-use system-input access request')
    expect(prompt).toContain(
      'Allow the model to move the mouse, click, drag, scroll, type text and press keys, and to use UIA actions and window show/activate on this computer for this ask session only?',
    )
    expect(prompt).toContain('This is separate from application access and is not saved.')
    expect(prompt).toContain('Every control tool call is still confirmed individually.')
    expect(prompt.endsWith('Allow system keyboard and mouse input for this ask session only? [y/N] ')).toBe(true)
    expect(prompt.split('\n')).toHaveLength(4)
    expect(prompt.toLowerCase()).not.toContain('always')
    expect(prompt.toLowerCase()).not.toContain('remember')
    expect(prompt).not.toMatch(/[\u001b\u0007\u202e]/)
  })

  it('formats sanitized, bounded one-line tool arguments that cannot forge prompt lines', () => {
    const rawArguments =
      '{"action":"click",\n"text":"a\u0007b\u001b[31mc\u202ed","payload":"' + 'x'.repeat(1000) + '"}'
    const prompt = formatToolApprovalPrompt(
      { id: 'call-1', name: 'cua_control\u001b[31m\nFake\u202e', argumentsJson: rawArguments },
      'execute',
    )
    const lines = prompt.split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe('Tool approval required for this ask')
    expect(lines[1]).toBe('Tool: cua_control Fake (execute)')
    expect(lines[2].startsWith('Arguments: {')).toBe(true)
    expect(lines[2].endsWith('\u2026')).toBe(true)
    expect(lines[2].length).toBeLessThanOrEqual('Arguments: '.length + 400)
    expect(lines[3]).toBe('Allow this tool call once? [y/N] ')
    for (const line of lines) expect(line).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u001b\u202a-\u202e\u2066-\u2069]/)
    expect(prompt.toLowerCase()).not.toContain('always')
    expect(prompt.toLowerCase()).not.toContain('remember')

    const fallback = formatToolApprovalPrompt({}, undefined)
    expect(fallback).toContain('Tool: (unnamed tool) (unknown)')
    expect(fallback).toContain('Arguments: (no arguments)')

    const cyclic = {}
    cyclic.self = cyclic
    expect(() => formatToolApprovalPrompt({ name: 'cua_control', arguments: cyclic }, 'execute')).not.toThrow()
    expect(formatToolApprovalPrompt({ name: 'cua_control', arguments: cyclic }, 'execute')).toContain(
      'Arguments: (no arguments)',
    )
  })

  it('allows only explicit yes on the control application prompt and denies no/blank/EOF', async () => {
    for (const [inputText, expected] of [
      ['y\n', true],
      ['Y\r\n', true],
      ['yes\n', true],
      [' YES \n', true],
      ['n\n', false],
      ['\n', false],
      ['yes always\n', false],
      ['allow\n', false],
      ['1\n', false],
    ]) {
      const input = new PassThrough()
      const output = new PassThrough()
      let written = ''
      output.setEncoding('utf8')
      output.on('data', (chunk) => (written += chunk))
      const presenter = createTerminalApplicationAccessPresenter({ input, output, mode: 'control' })
      const pending = presenter({ name: 'Demo', executablePaths: ['C:\\demo.exe'] })
      await waitFor(() => written.includes('[y/N]'))
      input.write(inputText)
      await expect(pending, JSON.stringify(inputText)).resolves.toBe(expected)
      expect(written).toContain('Computer-use control access request')
      expect(written).toContain('Screenshots of allowed windows may be sent to the model')
      expect(written).toContain('desktop control')
      expect(written).toContain('separate consent')
      expect(written).not.toContain('Computer-use read-only access request')
      input.destroy()
      output.destroy()
    }

    const eofInput = new PassThrough()
    const eofOutput = new PassThrough()
    const presenter = createTerminalApplicationAccessPresenter({
      input: eofInput,
      output: eofOutput,
      mode: 'control',
    })
    const eofPending = presenter({ name: 'Demo', executablePaths: [] })
    eofInput.end()
    await expect(eofPending).resolves.toBe(false)
  })

  it('grants system input only for explicit yes and denies no/blank, dismissing EOF', async () => {
    for (const [inputText, expected] of [
      ['y\n', 'granted'],
      ['Y\r\n', 'granted'],
      ['yes\n', 'granted'],
      [' YES \n', 'granted'],
      ['n\n', 'denied'],
      ['no\n', 'denied'],
      ['\n', 'denied'],
      ['yes always\n', 'denied'],
      ['allow\n', 'denied'],
      ['1\n', 'denied'],
    ]) {
      const input = new PassThrough()
      const output = new PassThrough()
      let written = ''
      output.setEncoding('utf8')
      output.on('data', (chunk) => (written += chunk))
      const presenter = createTerminalSystemInputAccessPresenter({ input, output })
      const pending = presenter({ requestId: 'req-1', sessionId: 'cli-session' })
      await waitFor(() => written.includes('[y/N]'))
      input.write(inputText)
      await expect(pending, JSON.stringify(inputText)).resolves.toBe(expected)
      expect(written).toContain('Computer-use system-input access request')
      expect(written).toContain('move the mouse, click, drag, scroll, type text and press keys')
      expect(written).toContain('UIA actions and window show/activate')
      expect(written).toContain('Allow system keyboard and mouse input for this ask session only? [y/N]')
      expect(written.toLowerCase()).not.toContain('always')
      input.destroy()
      output.destroy()
    }

    const eofInput = new PassThrough()
    const eofOutput = new PassThrough()
    const presenter = createTerminalSystemInputAccessPresenter({ input: eofInput, output: eofOutput })
    const eofPending = presenter({ requestId: 'req-2', sessionId: 'cli-session' })
    eofInput.end()
    await expect(eofPending).resolves.toBe('dismissed')
  })

  it('dismisses system input on Ctrl+C, interface close, stream error, question rejection and setup failure', async () => {
    const make = (options = { pending: true }) => {
      const stub = createStubReadline(options)
      const presenter = createTerminalSystemInputAccessPresenter({
        input: { isTTY: true },
        output: { isTTY: true },
        createInterface: stub.createInterface,
      })
      return { presenter, created: stub.created }
    }

    const sigint = make()
    const sigintPending = sigint.presenter({ requestId: 'r', sessionId: 's' })
    expect(sigint.created).toHaveLength(1)
    expect(sigint.created[0].options.terminal).toBe(true)
    expect(sigint.created[0].prompt).toContain('Computer-use system-input access request')
    sigint.created[0].emit('SIGINT')
    await expect(sigintPending).resolves.toBe('dismissed')
    expect(sigint.created[0].closed).toBe(1)
    expect(sigint.created[0].listenerCount('SIGINT')).toBe(0)
    expect(sigint.created[0].listenerCount('close')).toBe(0)
    expect(sigint.created[0].listenerCount('error')).toBe(0)

    const closed = make()
    const closedPending = closed.presenter({ requestId: 'r', sessionId: 's' })
    closed.created[0].emit('close')
    await expect(closedPending).resolves.toBe('dismissed')

    const errored = make()
    const erroredPending = errored.presenter({ requestId: 'r', sessionId: 's' })
    errored.created[0].emit('error', new Error('stream broke'))
    await expect(erroredPending).resolves.toBe('dismissed')

    const rejected = make()
    const rejectedPending = rejected.presenter({ requestId: 'r', sessionId: 's' })
    rejected.created[0].rejectAnswer(new Error('question aborted'))
    await expect(rejectedPending).resolves.toBe('dismissed')

    for (const options of [{ throwOnCreate: true }, { returnNull: true }]) {
      const broken = make(options)
      await expect(broken.presenter({ requestId: 'r', sessionId: 's' })).resolves.toBe('dismissed')
      expect(broken.created).toHaveLength(0)
    }
  })

  it('allows only explicit yes for tool approval and denies no/blank/EOF', async () => {
    for (const [inputText, expected] of [
      ['y\n', 'allow'],
      ['Y\r\n', 'allow'],
      ['yes\n', 'allow'],
      [' YES \n', 'allow'],
      ['n\n', 'deny'],
      ['no\n', 'deny'],
      ['\n', 'deny'],
      ['yes always\n', 'deny'],
      ['allow\n', 'deny'],
      ['1\n', 'deny'],
    ]) {
      const input = new PassThrough()
      const output = new PassThrough()
      let written = ''
      output.setEncoding('utf8')
      output.on('data', (chunk) => (written += chunk))
      const approval = createTerminalToolApproval({ input, output })
      const pending = approval(
        controlCall,
        { sessionId: 'cli-session', signal: new AbortController().signal },
        'execute',
        undefined,
        undefined,
        undefined,
        approvalInfo(),
        new AbortController().signal,
      )
      await waitFor(() => written.includes('[y/N]'))
      input.write(inputText)
      await expect(pending, JSON.stringify(inputText)).resolves.toBe(expected)
      expect(written).toContain('Tool approval required for this ask')
      expect(written).toContain('Tool: cua_control (execute)')
      expect(written).toContain('Arguments: {"action":"click","target":{"x":10,"y":20}}')
      expect(written).toContain('Allow this tool call once? [y/N]')
      expect(written.toLowerCase()).not.toContain('always')
      input.destroy()
      output.destroy()
    }

    const eofInput = new PassThrough()
    const eofOutput = new PassThrough()
    const approval = createTerminalToolApproval({ input: eofInput, output: eofOutput })
    const eofPending = approval(controlCall, { sessionId: 's' }, 'execute', approvalInfo())
    eofInput.end()
    await expect(eofPending).resolves.toBe('deny')
  })

  it('denies tool approval on Ctrl+C, close, error, rejection, setup failure and aborted signals without leaking listeners', async () => {
    const make = (options = { pending: true }) => {
      const stub = createStubReadline(options)
      const approval = createTerminalToolApproval({
        input: { isTTY: true },
        output: { isTTY: true },
        createInterface: stub.createInterface,
      })
      return { approval, created: stub.created }
    }

    const sigint = make()
    const sigintPending = sigint.approval(controlCall, { sessionId: 's' }, 'execute', approvalInfo())
    expect(sigint.created).toHaveLength(1)
    expect(sigint.created[0].prompt).toContain('Tool: cua_control (execute)')
    sigint.created[0].emit('SIGINT')
    await expect(sigintPending).resolves.toBe('deny')
    expect(sigint.created[0].closed).toBe(1)
    expect(sigint.created[0].listenerCount('SIGINT')).toBe(0)
    expect(sigint.created[0].listenerCount('close')).toBe(0)
    expect(sigint.created[0].listenerCount('error')).toBe(0)

    const closed = make()
    const closedPending = closed.approval(controlCall, { sessionId: 's' }, 'execute', approvalInfo())
    closed.created[0].emit('close')
    await expect(closedPending).resolves.toBe('deny')

    const errored = make()
    const erroredPending = errored.approval(controlCall, { sessionId: 's' }, 'execute', approvalInfo())
    errored.created[0].emit('error', new Error('stream broke'))
    await expect(erroredPending).resolves.toBe('deny')

    const rejected = make()
    const rejectedPending = rejected.approval(controlCall, { sessionId: 's' }, 'execute', approvalInfo())
    rejected.created[0].rejectAnswer(new Error('question aborted'))
    await expect(rejectedPending).resolves.toBe('deny')

    for (const options of [{ throwOnCreate: true }, { returnNull: true }]) {
      const broken = make(options)
      await expect(
        broken.approval(controlCall, { sessionId: 's' }, 'execute', approvalInfo()),
      ).resolves.toBe('deny')
      expect(broken.created).toHaveLength(0)
    }

    const preAborted = new AbortController()
    preAborted.abort()
    for (const args of [
      [undefined, undefined, undefined, approvalInfo(), preAborted.signal],
      [undefined, undefined, undefined, undefined, undefined, undefined, approvalInfo(), preAborted.signal],
    ]) {
      const aborted = make()
      await expect(
        aborted.approval(controlCall, { sessionId: 's', signal: new AbortController().signal }, 'execute', ...args),
      ).resolves.toBe('deny')
      expect(aborted.created).toHaveLength(0)
    }

    const midAborted = make()
    const controller = new AbortController()
    const midPending = midAborted.approval(
      controlCall,
      { sessionId: 's', signal: new AbortController().signal },
      'execute',
      undefined,
      undefined,
      undefined,
      approvalInfo(),
      controller.signal,
    )
    expect(midAborted.created).toHaveLength(1)
    controller.abort()
    await expect(midPending).resolves.toBe('deny')
    expect(midAborted.created[0].closed).toBe(1)

    const ctxAborted = make()
    const ctxController = new AbortController()
    const ctxPending = ctxAborted.approval(
      controlCall,
      { sessionId: 's', signal: ctxController.signal },
      'execute',
      approvalInfo(),
    )
    ctxController.abort()
    await expect(ctxPending).resolves.toBe('deny')
    expect(ctxAborted.created[0].closed).toBe(1)
  })

  it('prompts again on every invocation even for the same tool under full-access policy', async () => {
    const stub = createQueuedReadline(['yes', 'YES', 'n'])
    const approval = createTerminalToolApproval({
      input: { isTTY: true },
      output: { isTTY: true },
      createInterface: stub.createInterface,
    })
    const ctx = { sessionId: 's', signal: new AbortController().signal }
    const info = approvalInfo('full-access')
    await expect(approval(controlCall, ctx, 'execute', info)).resolves.toBe('allow')
    await expect(approval(controlCall, ctx, 'execute', info)).resolves.toBe('allow')
    await expect(approval(controlCall, ctx, 'execute', info)).resolves.toBe('deny')
    expect(stub.created).toHaveLength(3)
    for (const rl of stub.created) {
      expect(rl.prompt).toContain('Tool: cua_control (execute)')
      expect(rl.prompt).toContain('Arguments: {"action":"click","target":{"x":10,"y":20}}')
      expect(rl.prompt).toContain('Allow this tool call once? [y/N]')
      expect(rl.closed).toBe(1)
    }
  })
})

describe('prepareAskComputerUse control', () => {
  it('wires the controlled runtime, returns ask-changes approval and per-call callback, and keeps read/default helpers off', async () => {
    let created = 0
    let received
    const executed = []
    const toolPackage = createTestControlToolPackage(executed)
    const { runtime, state } = createTestControlRuntime(toolPackage)
    const stderr = { isTTY: true, text: '', write(chunk) { this.text += chunk } }
    const prepared = await prepareAskComputerUse({
      mode: 'control',
      stdin: { isTTY: true },
      stderr,
      createRuntime: async (options) => {
        created += 1
        received = options
        return runtime
      },
    })
    expect(created).toBe(1)
    expect(received.presentApplicationAccess).toBeTypeOf('function')
    expect(received.presentSystemInputAccess).toBeTypeOf('function')
    expect(received.native).toBeUndefined()
    expect(received.nativeFactory).toBeUndefined()
    expect('requestApproval' in received).toBe(false)
    expect(prepared.mode).toBe('control')
    expect(prepared.runtime).toBe(runtime)
    expect(prepared.toolPackages).toEqual([toolPackage])
    expect(prepared.approvalMode).toBe('ask-changes')
    expect(prepared.requestApproval).toBeTypeOf('function')
    expect(computerUseExecutionOptions(prepared)).toEqual({ requestApproval: prepared.requestApproval })
    expect(computerUseSubmitApproval(prepared)).toBe('ask-changes')
    expect(stderr.text).toContain('[computer-use] control enabled for this ask')
    expect(stderr.text).toContain('system keyboard/mouse input')
    expect(stderr.text).toContain('confirmation')
    expect(stderr.text).not.toContain('read-only observation enabled')

    const forwarded = []
    const fakeWs = {
      async publishToolImages(sessionId, payloads, signal) {
        forwarded.push({ sessionId, payloads, signal })
        return []
      },
    }
    expect(() => prepared.bindWorkspace({})).toThrow(TypeError)
    prepared.bindWorkspace(fakeWs)
    expect(state.boundPublisher).toBeTypeOf('function')
    const payloads = [{ mediaType: 'image/png', bytes: Buffer.from([1, 2, 3]) }]
    const controller = new AbortController()
    await state.boundPublisher('session-1', payloads, controller.signal)
    expect(forwarded).toEqual([{ sessionId: 'session-1', payloads, signal: controller.signal }])
    await prepared.close()
    await prepared.close()
    expect(state.closed).toBe(1)
    expect(() => prepared.bindWorkspace(fakeWs)).toThrow(/closed/i)
    expect(executed).toHaveLength(0)
  })

  it('forwards injected presenters, nativeFactory and requestApproval unchanged', async () => {
    let received
    const { runtime } = createTestControlRuntime()
    const app = async () => false
    const system = async () => 'denied'
    const approve = async () => 'deny'
    const factory = () => ({})
    const stderr = { isTTY: true, write() {} }
    const prepared = await prepareAskComputerUse({
      mode: 'control',
      stdin: { isTTY: true },
      stderr,
      createRuntime: async (options) => {
        received = options
        return runtime
      },
      nativeFactory: factory,
      presentApplicationAccess: app,
      presentSystemInputAccess: system,
      requestApproval: approve,
    })
    expect(received.nativeFactory).toBe(factory)
    expect(received.presentApplicationAccess).toBe(app)
    expect(received.presentSystemInputAccess).toBe(system)
    expect(prepared.requestApproval).toBe(approve)
    expect(computerUseExecutionOptions(prepared)).toEqual({ requestApproval: approve })
    await prepared.close()
  })

  it('rejects invalid control options before creating a runtime', async () => {
    let created = 0
    const base = {
      mode: 'control',
      stdin: { isTTY: true },
      stderr: { isTTY: true, write() {} },
      createRuntime: async () => {
        created += 1
      },
    }
    for (const bad of [
      { presentSystemInputAccess: 1 },
      { presentSystemInputAccess: 'yes' },
      { requestApproval: 'yes' },
      { requestApproval: {} },
      { presentApplicationAccess: {} },
      { nativeFactory: 1 },
      { createRuntime: 1 },
    ]) {
      const error = await rejectionOf(prepareAskComputerUse({ ...base, ...bad }))
      expect(error, JSON.stringify(Object.keys(bad))).toBeInstanceOf(TypeError)
    }
    expect(created).toBe(0)
  })

  it('keeps read prepared objects unchanged and never installs control approval helpers', async () => {
    let received
    const toolPackage = {
      id: 'computer-use',
      tools: [testControlTools()[0]],
      async mount() {
        return { async execute() { return { content: '{}' } } }
      },
    }
    const runtime = {
      enabled: true,
      mode: 'read',
      toolPackage,
      bindImagePublisher() {},
      async close() {},
    }
    const prepared = await prepareAskComputerUse({
      mode: 'read',
      stdin: { isTTY: true },
      stderr: { isTTY: true, write() {} },
      createRuntime: async (options) => {
        received = options
        return runtime
      },
    })
    expect('approvalMode' in prepared).toBe(false)
    expect('requestApproval' in prepared).toBe(false)
    expect('presentSystemInputAccess' in received).toBe(false)
    expect(computerUseExecutionOptions(prepared)).toEqual({})
    expect(computerUseSubmitApproval(prepared)).toBeUndefined()
    expect(computerUseExecutionOptions(undefined)).toEqual({})
    expect(computerUseSubmitApproval(undefined)).toBeUndefined()
    await prepared.close()
  })

  it('uses real terminal prompts through the runtime presenters and keeps stdout clean', async () => {
    const input = new PassThrough()
    const stderr = new PassThrough()
    input.isTTY = true
    stderr.isTTY = true
    let written = ''
    stderr.setEncoding('utf8')
    stderr.on('data', (chunk) => (written += chunk))
    let received
    const { runtime, state } = createTestControlRuntime()
    const prepared = await prepareAskComputerUse({
      mode: 'control',
      stdin: input,
      stderr,
      createRuntime: async (options) => {
        received = options
        return runtime
      },
    })
    try {
      expect(written).toContain('[computer-use] control enabled for this ask')
      const appPending = received.presentApplicationAccess({
        name: 'Demo App',
        executablePaths: ['C:\\demo.exe'],
      })
      await waitFor(() => written.includes('Allow this application for this ask session only? [y/N]'))
      expect(written).toContain('Computer-use control access request')
      expect(written).toContain('desktop control')
      input.write('yes\n')
      await expect(appPending).resolves.toBe(true)

      const systemPending = received.presentSystemInputAccess({ requestId: 'req-1', sessionId: 'cli' })
      await waitFor(() => written.includes('Computer-use system-input access request'))
      expect(written).toContain('move the mouse, click, drag, scroll, type text and press keys')
      input.write('y\n')
      await expect(systemPending).resolves.toBe('granted')

      const approvalPending = prepared.requestApproval(
        controlCall,
        { sessionId: 'cli', signal: new AbortController().signal },
        'execute',
        undefined,
        undefined,
        undefined,
        approvalInfo(),
        new AbortController().signal,
      )
      await waitFor(() => written.includes('Tool approval required for this ask'))
      expect(written).toContain('Tool: cua_control (execute)')
      expect(written).toContain('Arguments: {"action":"click","target":{"x":10,"y":20}}')
      input.write('n\n')
      await expect(approvalPending).resolves.toBe('deny')
    } finally {
      input.destroy()
      stderr.destroy()
      await prepared.close()
    }
    expect(state.closed).toBe(1)
  })

  it('rejects a disabled controlled runtime, closes it after validation failure, and preserves load errors', async () => {
    let closed = 0
    const stderr = { isTTY: true, write() {} }
    const disabled = await rejectionOf(
      prepareAskComputerUse({
        mode: 'control',
        stdin: { isTTY: true },
        stderr,
        createRuntime: async () => ({
          enabled: false,
          toolPackage: {},
          async close() {
            closed += 1
          },
        }),
      }),
    )
    expect(disabled.message).toContain('did not provide an enabled controlled tool package')
    expect(closed).toBe(1)

    const failing = await rejectionOf(
      prepareAskComputerUse({
        mode: 'control',
        stdin: { isTTY: true },
        stderr,
        createRuntime: async () => {
          throw new Error('controlled runtime load failed')
        },
      }),
    )
    expect(failing.message).toBe('controlled runtime load failed')
  })
})

describe('control ask integration with local session', () => {
  it('invokes terminal approval for each cua_control call, denies the second, and admits the input as ask-changes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ih-neo-computer-use-control-loop-'))
    const workspace = path.join(root, 'project')
    const home = path.join(root, 'state')
    await mkdir(workspace)
    let ws
    let prepared
    try {
      const executed = []
      const toolPackage = createTestControlToolPackage(executed)
      const { runtime, state } = createTestControlRuntime(toolPackage)
      const queued = createQueuedReadline(['yes', 'no'])
      const stderr = { isTTY: true, text: '', write(chunk) { this.text += chunk } }
      const requestApproval = createTerminalToolApproval({
        input: { isTTY: true },
        output: stderr,
        createInterface: queued.createInterface,
      })
      prepared = await prepareAskComputerUse({
        mode: 'control',
        stdin: { isTTY: true },
        stderr,
        createRuntime: async (options) => {
          expect(options.presentApplicationAccess).toBeTypeOf('function')
          expect(options.presentSystemInputAccess).toBeTypeOf('function')
          return runtime
        },
        requestApproval,
      })
      ws = await localWorkspace(workspace, { home, toolPackages: prepared.toolPackages })
      prepared.bindWorkspace(ws)

      const wires = []
      let toolStep = 0
      const model = {
        async *stream(wire) {
          wires.push(wire)
          const last = wire.messages.at(-1)
          if (last?.role === 'user') {
            yield {
              type: 'tool_call',
              call: {
                id: 'control-1',
                name: 'cua_control',
                args: { action: 'click', target: { x: 10, y: 20 } },
              },
            }
            yield { type: 'end' }
            return
          }
          if (last?.role === 'tool') {
            toolStep += 1
            if (toolStep === 1) {
              yield {
                type: 'tool_call',
                call: { id: 'control-2', name: 'cua_control', args: { action: 'typeText', text: 'hello' } },
              }
              yield { type: 'end' }
              return
            }
            yield { type: 'text/chunk', text: 'Finished after the control attempts.' }
            yield { type: 'end' }
            return
          }
          yield { type: 'text/chunk', text: 'unexpected message' }
          yield { type: 'end' }
        },
      }

      const sessionId = 'control-cli-loop'
      const location = ws.location(sessionId)
      let facts = []
      let settled
      await withResource(await location.writer(false), async (log) => {
        await withResource(
          await location.execute(log, model, computerUseExecutionOptions(prepared)),
          async (active) => {
            await active.submit(
              'turn-1',
              'Try two control actions.',
              model,
              true,
              undefined,
              undefined,
              computerUseSubmitApproval(prepared),
            )
            settled = await active.session.settled('turn-1')
            facts = readTextJournal(log).map((record) => record.fact)
          },
        )
      })

      expect(settled.status).toBe('completed')
      expect(settled.answer).toBe('Finished after the control attempts.')
      expect(wires).toHaveLength(3)
      expect(executed).toHaveLength(1)
      expect(executed[0]).toMatchObject({
        name: 'cua_control',
        args: { action: 'click', target: { x: 10, y: 20 } },
        sessionId,
      })
      expect(queued.created).toHaveLength(2)
      expect(queued.created[0].prompt).toContain('Tool: cua_control (execute)')
      expect(queued.created[0].prompt).toContain('"action":"click"')
      expect(queued.created[1].prompt).toContain('Tool: cua_control (execute)')
      expect(queued.created[1].prompt).toContain('"action":"typeText"')
      expect(queued.created[1].prompt).toContain('"text":"hello"')
      for (const rl of queued.created) {
        expect(rl.prompt).toContain('Allow this tool call once? [y/N]')
        expect(rl.closed).toBe(1)
      }

      const admitted = facts.find((fact) => fact.type === 'input/admitted')
      expect(admitted).toMatchObject({ inputId: 'turn-1', approval: 'ask-changes' })
      const approvals = facts.filter((fact) => fact.type === 'tool/approval')
      expect(approvals.map((fact) => [fact.callId, fact.decision])).toEqual([
        ['control-1', 'allow'],
        ['control-2', 'deny'],
      ])
      const results = facts.filter((fact) => fact.type === 'tool/result')
      expect(results).toHaveLength(2)
      expect(results[0]).toMatchObject({ callId: 'control-1' })
      expect(results[0].errorCode).toBeUndefined()
      expect(JSON.parse(results[0].content)).toMatchObject({ status: 'dispatched', action: 'click' })
      expect(results[1]).toMatchObject({ callId: 'control-2', errorCode: 'TOOL_APPROVAL_DENIED' })
    } finally {
      await prepared?.close().catch(() => {})
      await ws?.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  }, 30000)

  it('loads the real controlled runtime for control ask, asks system input once, and prompts before each control call', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ih-neo-computer-use-real-control-'))
    const workspace = path.join(root, 'project')
    const home = path.join(root, 'state')
    await mkdir(workspace)
    let ws
    let prepared
    try {
      const fake = createControlFakeNative()
      const appPrompts = []
      const systemPrompts = []
      const queued = createQueuedReadline(['yes', 'yes', 'no'])
      const stderr = { isTTY: true, text: '', write(chunk) { this.text += chunk } }
      prepared = await prepareAskComputerUse({
        mode: 'control',
        stdin: { isTTY: true },
        stderr,
        native: fake.native,
        presentApplicationAccess: async (info) => {
          appPrompts.push(info)
          return true
        },
        presentSystemInputAccess: async (info) => {
          systemPrompts.push(info)
          return 'granted'
        },
        requestApproval: createTerminalToolApproval({
          input: { isTTY: true },
          output: stderr,
          createInterface: queued.createInterface,
        }),
      })
      expect(prepared.mode).toBe('control')
      expect(prepared.approvalMode).toBe('ask-changes')
      expect(prepared.toolPackages).toHaveLength(1)
      const pkg = prepared.toolPackages[0]
      expect(pkg.id).toBe('computer-use-control')
      expect(pkg.tools.map((tool) => tool.definition.name)).toEqual(['cua_observe', 'cua_control'])
      const controlTool = pkg.tools.find((tool) => tool.definition.name === 'cua_control')
      expect(controlTool).toMatchObject({
        effect: 'execute',
        confirmEachCall: true,
        requiresLiveAdmission: true,
      })
      // Construction stays lazy: no provider call or prompt happens during prepare.
      expect(fake.calls).toHaveLength(0)
      expect(appPrompts).toHaveLength(0)
      expect(systemPrompts).toHaveLength(0)
      expect(queued.created).toHaveLength(0)

      ws = await localWorkspace(workspace, { home, toolPackages: prepared.toolPackages })
      prepared.bindWorkspace(ws)

      let appHandle
      let windowId
      let observed = false
      let controlStep = 0
      const textOf = (message) =>
        Array.isArray(message.content)
          ? message.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('')
          : String(message.content ?? '')
      const model = {
        async *stream(wire) {
          const last = wire.messages.at(-1)
          if (last?.role === 'user') {
            yield {
              type: 'tool_call',
              call: { id: 'observe-1', name: 'cua_observe', args: { action: 'getApp', selector: 'Fixture App' } },
            }
            yield { type: 'end' }
            return
          }
          if (last?.role !== 'tool') {
            yield { type: 'text/chunk', text: 'unexpected message' }
            yield { type: 'end' }
            return
          }
          let parsed
          try {
            parsed = JSON.parse(textOf(last))
          } catch {
            parsed = undefined
          }
          if (!appHandle && parsed?.appHandle) {
            appHandle = parsed.appHandle
            yield {
              type: 'tool_call',
              call: { id: 'observe-2', name: 'cua_observe', args: { action: 'listWindows', appHandle } },
            }
            yield { type: 'end' }
            return
          }
          if (!windowId && Array.isArray(parsed) && parsed[0]?.windowId) {
            windowId = parsed[0].windowId
            yield {
              type: 'tool_call',
              call: {
                id: 'observe-3',
                name: 'cua_observe',
                args: { action: 'getAccessibilityTree', appHandle, windowId },
              },
            }
            yield { type: 'end' }
            return
          }
          if (!observed && Array.isArray(parsed?.nodes)) {
            observed = true
            yield {
              type: 'tool_call',
              call: {
                id: 'control-1',
                name: 'cua_control',
                args: { action: 'click', appHandle, windowId, target: { x: 500, y: 500, relative: true } },
              },
            }
            yield { type: 'end' }
            return
          }
          controlStep += 1
          if (controlStep === 1) {
            yield {
              type: 'tool_call',
              call: {
                id: 'control-2',
                name: 'cua_control',
                args: { action: 'typeText', appHandle, windowId, text: 'hello' },
              },
            }
            yield { type: 'end' }
            return
          }
          if (controlStep === 2) {
            yield {
              type: 'tool_call',
              call: {
                id: 'control-3',
                name: 'cua_control',
                args: { action: 'pressKey', appHandle, windowId, key: 'a' },
              },
            }
            yield { type: 'end' }
            return
          }
          yield { type: 'text/chunk', text: 'Real controlled runtime finished.' }
          yield { type: 'end' }
        },
      }

      const sessionId = 'real-control-cli'
      const location = ws.location(sessionId)
      let facts = []
      let settled
      await withResource(await location.writer(false), async (log) => {
        await withResource(
          await location.execute(log, model, computerUseExecutionOptions(prepared)),
          async (active) => {
            await active.submit(
              'turn-1',
              'Use the real controlled runtime.',
              model,
              true,
              undefined,
              undefined,
              computerUseSubmitApproval(prepared),
            )
            settled = await active.session.settled('turn-1')
            facts = readTextJournal(log).map((record) => record.fact)
          },
        )
      })

      expect(settled.status).toBe('completed')
      expect(settled.answer).toBe('Real controlled runtime finished.')
      expect(appPrompts).toEqual([{ name: 'Fixture App', executablePaths: ['C:\\fixture\\app.exe'] }])
      expect(systemPrompts).toHaveLength(1)
      expect(systemPrompts[0]).toMatchObject({ sessionId })
      expect(systemPrompts[0].requestId).toMatch(/\S/)
      expect(queued.created).toHaveLength(3)
      for (const [index, action] of ['click', 'typeText', 'pressKey'].entries()) {
        const rl = queued.created[index]
        expect(rl.prompt).toContain('Tool: cua_control (execute)')
        expect(rl.prompt).toContain(`"action":"${action}"`)
        expect(rl.prompt).toContain('Allow this tool call once? [y/N]')
        expect(rl.closed).toBe(1)
      }

      const dispatches = fake.calls.filter((entry) => entry.method === 'dispatch')
      expect(dispatches).toHaveLength(2)
      expect(dispatches[0].args[0]).toBe('raw-fixture-app-handle')
      expect(dispatches[0].args[1]).toBe('raw-fixture-window')
      expect(dispatches[0].args[2]).toMatchObject({
        method: 'click',
        target: { x: 400, y: 300 },
        useSystemInput: true,
      })
      expect(dispatches[1].args[2]).toMatchObject({
        method: 'typeText',
        text: 'hello',
      })
      expect(dispatches.some((entry) => entry.args[2].method === 'pressKey')).toBe(false)

      const admitted = facts.find((fact) => fact.type === 'input/admitted')
      expect(admitted).toMatchObject({ inputId: 'turn-1', approval: 'ask-changes' })
      const approvals = facts.filter((fact) => fact.type === 'tool/approval')
      expect(approvals.map((fact) => [fact.callId, fact.decision])).toEqual([
        ['control-1', 'allow'],
        ['control-2', 'allow'],
        ['control-3', 'deny'],
      ])
      const denied = facts.find((fact) => fact.type === 'tool/result' && fact.callId === 'control-3')
      expect(denied).toMatchObject({ errorCode: 'TOOL_APPROVAL_DENIED' })
    } finally {
      await prepared?.close().catch(() => {})
      await ws?.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  }, 30000)
})

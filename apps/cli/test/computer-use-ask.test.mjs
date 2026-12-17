import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { createReadOnlyComputerUseRuntime } from '@ih-neo/computer-use-runtime'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import {
  assertInteractiveComputerUseConsent,
  createTerminalApplicationAccessPresenter,
  formatApplicationAccessPrompt,
  prepareAskComputerUse,
  resolveComputerUseMode,
} from '../src/ask/computer-use.mjs'

const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAGElEQVR4nGNkYPitqvkYjph4xb8iI3Q+AIgAEL+UzqFgAAAAAElFTkSuQmCC'
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
const PNG_WIDTH = 5
const PNG_HEIGHT = 3
const runtimeEnv = [
  'IH_NEO_RUNTIME',
  'IH_AUDIT_GATEWAY',
  'IH_NEO_BASE_URL',
  'IH_NEO_MODEL',
  'IH_NEO_API_KEY',
  'IH_NEO_PROTOCOL',
  'IH_CONFIG_DIR',
  'IH_NEO_HOME',
  'IH_NEO_TEST_CACHE_DIR',
  'IH_NEO_IMAGE_INPUT',
  'IH_NEO_PROMPT_CACHE',
]

function runCli(args, cwd, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...envOverrides }
    for (const name of runtimeEnv) {
      if (!(name in envOverrides)) delete env[name]
    }
    for (const [name, value] of Object.entries(envOverrides)) if (value === undefined) delete env[name]
    const child = spawn(process.execPath, ['--no-experimental-sqlite', entry, ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    const guard = setTimeout(() => child.kill(), 30000)
    child.once('error', (error) => {
      clearTimeout(guard)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(guard)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

function errorOf(action) {
  try {
    action()
    return undefined
  } catch (error) {
    return error
  }
}

async function rejectionOf(promise) {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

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

describe('ask --computer-use option parsing', () => {
  it('is default off, accepts only read or control on ask, and rejects every other mode or command', () => {
    expect(resolveComputerUseMode({ command: 'ask', value: undefined })).toBeUndefined()
    expect(resolveComputerUseMode({ command: 'history', value: undefined })).toBeUndefined()
    expect(resolveComputerUseMode({ command: 'goal', value: undefined })).toBeUndefined()
    expect(resolveComputerUseMode({ command: 'ask', value: 'read' })).toBe('read')
    expect(resolveComputerUseMode({ command: 'ask', value: 'control' })).toBe('control')
    for (const { command, value } of [
      { command: 'ask', value: 'write' },
      { command: 'ask', value: 'full' },
      { command: 'ask', value: 'READ' },
      { command: 'ask', value: 'Control' },
      { command: 'ask', value: 'control ' },
      { command: 'ask', value: '' },
      { command: 'ask', value: 'read,write' },
      { command: 'ask', value: 'read,control' },
      { command: 'ask', value: 'control,read' },
      { command: 'history', value: 'read' },
      { command: 'history', value: 'control' },
      { command: 'goal', value: 'read' },
      { command: 'goal', value: 'control' },
      { command: 'computer-use', value: 'read' },
      { command: 'computer-use', value: 'control' },
      { command: undefined, value: 'read' },
      { command: undefined, value: 'control' },
    ]) {
      const error = errorOf(() => resolveComputerUseMode({ command, value }))
      expect(error, JSON.stringify({ command, value })).toBeDefined()
      expect(error.code).toBe('INVALID_ARGUMENT')
      expect(error.publicMessage).toContain('--computer-use read')
      expect(error.publicMessage).toContain('Default: off.')
    }
  })

  it('requires interactive stdin and stderr before any runtime is created', async () => {
    for (const streams of [
      { stdin: { isTTY: false }, stderr: { isTTY: false } },
      { stdin: { isTTY: true }, stderr: { isTTY: false } },
      { stdin: { isTTY: false }, stderr: { isTTY: true } },
      { stdin: {}, stderr: {} },
      {
        stdin: {
          get isTTY() {
            throw new Error('no tty')
          },
        },
        stderr: { isTTY: true },
      },
    ]) {
      const error = errorOf(() => assertInteractiveComputerUseConsent(streams))
      expect(error).toBeDefined()
      expect(error.code).toBe('COMPUTER_USE_TTY_REQUIRED')
      expect(error.publicMessage).toContain('interactive terminal')
    }
    expect(() =>
      assertInteractiveComputerUseConsent({ stdin: { isTTY: true }, stderr: { isTTY: true } }),
    ).not.toThrow()

    let created = 0
    const prepared = await prepareAskComputerUse({
      mode: undefined,
      stdin: { isTTY: false },
      stderr: { isTTY: false },
      createRuntime: async () => {
        created += 1
      },
    })
    expect(prepared).toBeUndefined()
    expect(created).toBe(0)

    for (const streams of [
      { stdin: { isTTY: false }, stderr: { isTTY: false, write() {} } },
      { stdin: { isTTY: true }, stderr: { isTTY: false, write() {} } },
    ]) {
      const error = await rejectionOf(
        prepareAskComputerUse({
          mode: 'read',
          ...streams,
          createRuntime: async () => {
            created += 1
          },
        }),
      )
      expect(error).toBeDefined()
      expect(error.code).toBe('COMPUTER_USE_TTY_REQUIRED')
      expect(created).toBe(0)
    }
    const controlMissingTTY = errorOf(() =>
      assertInteractiveComputerUseConsent({
        stdin: { isTTY: false },
        stderr: { isTTY: false },
        mode: 'control',
      }),
    )
    expect(controlMissingTTY.code).toBe('COMPUTER_USE_TTY_REQUIRED')
    expect(controlMissingTTY.publicMessage).toContain('--computer-use control')
    expect(controlMissingTTY.publicMessage).toContain('system-input and per-call tool approval')
    expect(controlMissingTTY.publicMessage).toContain('no tools were offered')
    for (const streams of [
      { stdin: { isTTY: false }, stderr: { isTTY: false, write() {} } },
      { stdin: { isTTY: true }, stderr: { isTTY: false, write() {} } },
      { stdin: { isTTY: false, write() {} }, stderr: { isTTY: true } },
    ]) {
      const error = await rejectionOf(
        prepareAskComputerUse({
          mode: 'control',
          ...streams,
          createRuntime: async () => {
            created += 1
          },
        }),
      )
      expect(error).toBeDefined()
      expect(error.code).toBe('COMPUTER_USE_TTY_REQUIRED')
      expect(error.publicMessage).toContain('--computer-use control')
      expect(error.publicMessage).toContain('interactive terminal')
      expect(created).toBe(0)
    }

    const invalidMode = await rejectionOf(
      prepareAskComputerUse({
        mode: 'write',
        stdin: { isTTY: true },
        stderr: { isTTY: true, write() {} },
        createRuntime: async () => {
          created += 1
        },
      }),
    )
    expect(invalidMode.code).toBe('INVALID_ARGUMENT')
    expect(created).toBe(0)
  })

  it('loads and disposes the runtime only for an explicit interactive read ask', async () => {
    let created = 0
    let closed = 0
    let received
    let boundPublisher
    const stderr = { isTTY: true, text: '', write(chunk) { this.text += chunk } }
    const fakeRuntime = {
      enabled: true,
      mode: 'read',
      toolPackage: { id: 'computer-use', tools: [], mount: async () => ({ execute: async () => ({}) }) },
      bindImagePublisher(publisher) {
        boundPublisher = publisher
      },
      getCapabilities: async () => ({ available: false, reason: 'PROVIDER_UNAVAILABLE' }),
      revoke() {},
      async close() {
        closed += 1
      },
    }
    const prepared = await prepareAskComputerUse({
      mode: 'read',
      stdin: { isTTY: true },
      stderr,
      createRuntime: async (options) => {
        created += 1
        received = options
        return fakeRuntime
      },
    })
    expect(created).toBe(1)
    expect(received.presentApplicationAccess).toBeTypeOf('function')
    expect(received.presentSystemInputAccess).toBeUndefined()
    expect(received.native).toBeUndefined()
    expect(prepared.mode).toBe('read')
    expect('approvalMode' in prepared).toBe(false)
    expect('requestApproval' in prepared).toBe(false)
    expect(prepared.runtime).toBe(fakeRuntime)
    expect(prepared.toolPackages).toEqual([fakeRuntime.toolPackage])
    expect(stderr.text).toContain('read-only observation enabled')
    expect(stderr.text).toContain('no input tools; screenshots may be sent')
    expect(stderr.text).not.toContain('no input tools or screenshots are offered')
    // Binding forwards the workspace publisher through the runtime with the exact session/signal/payload.
    const forwarded = []
    const fakeWs = {
      async publishToolImages(sessionId, payloads, signal) {
        forwarded.push({ sessionId, payloads, signal })
        return []
      },
    }
    expect(() => prepared.bindWorkspace({})).toThrow(TypeError)
    prepared.bindWorkspace(fakeWs)
    expect(boundPublisher).toBeTypeOf('function')
    const controller = new AbortController()
    await boundPublisher('session-1', [{ mediaType: 'image/png', bytes: PNG_BYTES }], controller.signal)
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0].sessionId).toBe('session-1')
    expect(forwarded[0].signal).toBe(controller.signal)
    expect(Buffer.from(forwarded[0].payloads[0].bytes).equals(PNG_BYTES)).toBe(true)
    await prepared.close()
    await prepared.close()
    expect(closed).toBe(1)
    expect(() => prepared.bindWorkspace(fakeWs)).toThrow(/closed/i)
  })

  it('rejects a runtime that is not enabled, closes it on setup failure, and does not load on absent default', async () => {
    const stderr = { isTTY: true, write() {} }
    let closed = 0
    const error = await rejectionOf(
      prepareAskComputerUse({
        mode: 'read',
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
    expect(error.message).toContain('did not provide an enabled read-only tool package')
    expect(closed).toBe(1)

    const failing = await rejectionOf(
      prepareAskComputerUse({
        mode: 'read',
        stdin: { isTTY: true },
        stderr,
        createRuntime: async () => {
          throw new Error('runtime load failed')
        },
      }),
    )
    expect(failing.message).toBe('runtime load failed')

    // No mode returns before TTY checks, dynamic import or runtime creation.
    const absent = await prepareAskComputerUse({
      stdin: { isTTY: false },
      stderr: { isTTY: false },
    })
    expect(absent).toBeUndefined()
  })
})

describe('terminal application consent presenter', () => {
  it('formats a sanitized single-choice prompt without always-allow or raw control sequences', () => {
    const info = {
      name: '\u001b[31mEvil\nName\u001b[0m\u202e',
      executablePaths: [
        'C:\\Apps\\good.exe\nForged prompt line',
        'C:\\Apps\\good.exe\nForged prompt line',
        'C:\\Apps\\' + 'x'.repeat(700),
      ],
    }
    const prompt = formatApplicationAccessPrompt(info)
    expect(prompt).toContain('Computer-use read-only access request')
    expect(prompt).toContain('  Application: Evil Name')
    expect(prompt).toContain('  Executable: C:\\Apps\\good.exe Forged prompt line')
    expect(prompt.split('\n').filter((line) => line.includes('  Executable:'))).toHaveLength(2)
    for (const line of prompt.split('\n')) {
      expect(line.length).toBeLessThan(540)
      expect(line).not.toMatch(/[\n\r\u001b\u202e]/)
    }
    expect(prompt.endsWith('Allow this application for this ask session only? [y/N] ')).toBe(true)
    expect(prompt.toLowerCase()).not.toContain('always')
    expect(prompt.toLowerCase()).not.toContain('remember')

    const bare = formatApplicationAccessPrompt({ name: '\n\t', executablePaths: null })
    expect(bare).toContain('Application: (unnamed application)')
    expect(bare).toContain('Executable: (not reported)')
  })

  it('allows only explicit yes on a real readline interface, denies no/blank/EOF and never asks always', async () => {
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
      const presenter = createTerminalApplicationAccessPresenter({ input, output })
      const pending = presenter({ name: 'Demo', executablePaths: ['C:\\demo.exe'] })
      await waitFor(() => written.includes('[y/N]'))
      input.write(inputText)
      await expect(pending, JSON.stringify(inputText)).resolves.toBe(expected)
      expect(written).toContain('Application: Demo')
      expect(written).toContain('Executable: C:\\demo.exe')
      expect(written.toLowerCase()).not.toContain('always')
      input.destroy()
      output.destroy()
    }

    const eofInput = new PassThrough()
    const eofOutput = new PassThrough()
    const presenter = createTerminalApplicationAccessPresenter({ input: eofInput, output: eofOutput })
    const eofPending = presenter({ name: 'Demo', executablePaths: [] })
    eofInput.end()
    await expect(eofPending).resolves.toBe(false)
  })

  it('denies Ctrl+C, interface close, stream error, question rejection and setup failure', async () => {
    class FakeReadline extends EventEmitter {
      constructor() {
        super()
        this.closed = 0
        this.prompt = undefined
        this.answer = new Promise((resolve, reject) => {
          this.resolveAnswer = resolve
          this.rejectAnswer = reject
        })
      }
      question(text) {
        this.prompt = text
        return this.answer
      }
      close() {
        this.closed += 1
        this.emit('close')
      }
    }
    const make = () => {
      const created = []
      const presenter = createTerminalApplicationAccessPresenter({
        input: { isTTY: true },
        output: { isTTY: true },
        createInterface: (options) => {
          const rl = new FakeReadline()
          rl.options = options
          created.push(rl)
          return rl
        },
      })
      return { presenter, created }
    }
    const info = { name: 'Demo', executablePaths: ['C:\\demo.exe'] }

    const sigint = make()
    const sigintPending = sigint.presenter(info)
    expect(sigint.created).toHaveLength(1)
    expect(sigint.created[0].options.terminal).toBe(true)
    expect(sigint.created[0].prompt).toContain('Allow this application for this ask session only? [y/N]')
    sigint.created[0].emit('SIGINT')
    await expect(sigintPending).resolves.toBe(false)
    expect(sigint.created[0].closed).toBe(1)
    expect(sigint.created[0].listenerCount('SIGINT')).toBe(0)
    expect(sigint.created[0].listenerCount('close')).toBe(0)

    const closed = make()
    const closedPending = closed.presenter(info)
    closed.created[0].emit('close')
    await expect(closedPending).resolves.toBe(false)

    const errored = make()
    const erroredPending = errored.presenter(info)
    errored.created[0].emit('error', new Error('stream broke'))
    await expect(erroredPending).resolves.toBe(false)

    const rejected = make()
    const rejectedPending = rejected.presenter(info)
    rejected.created[0].rejectAnswer(new Error('question aborted'))
    await expect(rejectedPending).resolves.toBe(false)

    const answered = make()
    const answeredPending = answered.presenter(info)
    answered.created[0].resolveAnswer('yes')
    await expect(answeredPending).resolves.toBe(true)
    expect(answered.created[0].closed).toBe(1)

    const broken = createTerminalApplicationAccessPresenter({
      input: { isTTY: true },
      output: { isTTY: true },
      createInterface: () => {
        throw new Error('no terminal')
      },
    })
    await expect(broken(info)).resolves.toBe(false)
  })
})

function createCliFakeNative() {
  const calls = []
  let disposeCalls = 0
  const native = {
    async getCapabilities() {
      calls.push('getCapabilities')
      return {
        platform: 'fixture',
        methods: ['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'],
        appLevelAccessibility: false,
        systemInput: false,
        keyboard: [],
        browser: false,
        coordinateSpace: 'screenshot-pixels',
        sessionLocked: false,
      }
    },
    async listApps() {
      calls.push('listApps')
      return [{ id: 'fixture-app', name: 'Fixture App', identity: null, isRunning: true }]
    },
    async findApps() {
      calls.push('findApps')
      return []
    },
    async resolveApp() {
      calls.push('resolveApp')
      return { id: 'fixture-app', name: 'Fixture App', attributes: { executable: ['C:\\fixture\\app.exe'] } }
    },
    async selectApp() {
      calls.push('selectApp')
      return 'raw-fixture-handle'
    },
    async launchApp() {
      calls.push('launchApp')
      return { dispatched: true }
    },
    async listWindows() {
      calls.push('listWindows')
      return [{ windowId: 'raw-fixture-window', title: 'Fixture Window' }]
    },
    async windowSize() {
      calls.push('windowSize')
      return { width: 800, height: 600 }
    },
    async activate() {
      calls.push('activate')
      return { dispatched: true }
    },
    async show() {
      calls.push('show')
      return { dispatched: true }
    },
    async readAccessibility() {
      calls.push('readAccessibility')
      return { nodes: [{ id: 'fixture-el', role: 'text', name: 'Hello' }] }
    },
    async screenshot() {
      calls.push('screenshot')
      return { attachment: 'never', width: 1, height: 1 }
    },
    async dispatch() {
      calls.push('dispatch')
      return { dispatched: true }
    },
    async dispose() {
      disposeCalls += 1
      calls.push('dispose')
    },
  }
  return { native, calls, disposeCalls: () => disposeCalls }
}

describe('ask --computer-use read prepared with the real runtime', () => {
  it('stays lazy at prepare, offers only observe tools and disposes once on close', async () => {
    const fake = createCliFakeNative()
    const prompts = []
    const stderr = { isTTY: true, text: '', write(chunk) { this.text += chunk } }
    const prepared = await prepareAskComputerUse({
      mode: 'read',
      stdin: { isTTY: true },
      stderr,
      native: fake.native,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return true
      },
    })
    expect(prepared).toBeDefined()
    expect(fake.calls).toHaveLength(0)
    expect(prompts).toHaveLength(0)
    expect(prepared.toolPackages).toHaveLength(1)
    const pkg = prepared.toolPackages[0]
    expect(pkg.id).toBe('computer-use')
    expect(pkg.tools.map((tool) => tool.definition.name)).toEqual(['cua_observe'])
    expect(pkg.tools[0].effect).toBe('read')
    expect(pkg.tools[0].requiresLiveAdmission).toBe(true)
    expect(pkg.tools[0].definition.inputSchema.properties.action.enum).toEqual([
      'getCapabilities',
      'listApps',
      'findApps',
      'getApp',
      'listWindows',
      'getAccessibilityTree',
      'getScreenshot',
    ])
    expect(pkg.tools[0].definition.inputSchema.properties.action.enum).toContain('getScreenshot')

    const disposers = []
    const service = await pkg.mount({
      signal: new AbortController().signal,
      onDispose: (release) => disposers.push(release),
    })
    expect(fake.calls).toHaveLength(0)
    const context = { sessionId: 'cli-ask-test', signal: new AbortController().signal }
    for (const name of ['cua_click', 'cua_type_text', 'cua_press_key', 'cua_scroll']) {
      const refused = await service.execute(name, {}, context)
      expect(refused.errorCode, name).toBe('CUA_UNKNOWN_TOOL')
    }
    const shot = await service.execute('cua_observe', { action: 'getScreenshot' }, context)
    expect(shot.errorCode).toBe('CUA_SCREENSHOT_PUBLISH_UNAVAILABLE')
    expect(shot.images).toBeUndefined()
    expect(fake.calls).toHaveLength(0)

    const caps = await service.execute('cua_observe', { action: 'getCapabilities' }, context)
    expect(caps.errorCode).toBeUndefined()
    expect(JSON.parse(caps.content)).toMatchObject({ available: true, systemInput: false })
    const app = await service.execute('cua_observe', { action: 'getApp', selector: 'Fixture App' }, context)
    expect(app.errorCode).toBeUndefined()
    expect(JSON.parse(app.content).appHandle).toMatch(/^app_/)
    expect(prompts).toEqual([{ name: 'Fixture App', executablePaths: ['C:\\fixture\\app.exe'] }])
    expect(fake.calls).not.toContain('dispatch')

    await Promise.all(disposers.map((release) => release()))
    expect(fake.disposeCalls()).toBe(0)
    await prepared.close()
    expect(fake.disposeCalls()).toBe(1)
  })

  it('publishes validated screenshot PNG bytes through the bound workspace publisher and clears it on close', async () => {
    const fake = createCliFakeNative()
    let sink
    let savedId
    fake.native.screenshot = async () => {
      fake.calls.push('screenshot')
      savedId = await sink({ png: PNG_BYTES, width: PNG_WIDTH, height: PNG_HEIGHT })
      return { attachment: savedId, width: PNG_WIDTH, height: PNG_HEIGHT }
    }
    const nativeFactory = (saveAttachment) => {
      sink = saveAttachment
      return fake.native
    }
    const prompts = []
    const stderr = { isTTY: true, text: '', write(chunk) { this.text += chunk } }
    const prepared = await prepareAskComputerUse({
      mode: 'read',
      stdin: { isTTY: true },
      stderr,
      nativeFactory,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return true
      },
    })
    expect(prepared).toBeDefined()
    expect(fake.calls).toHaveLength(0)
    const disposers = []
    const service = await prepared.toolPackages[0].mount({
      signal: new AbortController().signal,
      onDispose: (release) => disposers.push(release),
    })
    const controller = new AbortController()
    const context = { sessionId: 'cli-shot', signal: controller.signal }
    // Before bindWorkspace, getScreenshot fails closed without contacting native.
    const unbound = await service.execute('cua_observe', { action: 'getScreenshot' }, context)
    expect(unbound.errorCode).toBe('CUA_SCREENSHOT_PUBLISH_UNAVAILABLE')
    expect(unbound.images).toBeUndefined()
    expect(fake.calls).toHaveLength(0)

    const published = []
    const ws = {
      async publishToolImages(sessionId, payloads, signal) {
        published.push({ sessionId, payloads, signal })
        const bytes = Buffer.from(payloads[0].bytes)
        return [
          {
            sha256: createHash('sha256').update(bytes).digest('hex'),
            mediaType: 'image/png',
            bytes: bytes.length,
            width: PNG_WIDTH,
            height: PNG_HEIGHT,
            name: 'screen.png',
          },
        ]
      },
    }
    prepared.bindWorkspace(ws)
    const app = await service.execute('cua_observe', { action: 'getApp', selector: 'Fixture App' }, context)
    expect(app.errorCode).toBeUndefined()
    const appHandle = JSON.parse(app.content).appHandle
    const windows = await service.execute('cua_observe', { action: 'listWindows', appHandle }, context)
    expect(windows.errorCode).toBeUndefined()
    const windowId = JSON.parse(windows.content)[0].windowId
    const shot = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle, windowId },
      context,
    )
    expect(shot.errorCode).toBeUndefined()
    expect(shot.images).toHaveLength(1)
    expect(shot.images[0]).toEqual({
      sha256: createHash('sha256').update(PNG_BYTES).digest('hex'),
      mediaType: 'image/png',
      bytes: PNG_BYTES.length,
      width: PNG_WIDTH,
      height: PNG_HEIGHT,
      name: 'screen.png',
    })
    expect(JSON.parse(shot.content)).toEqual({
      attachment: savedId,
      width: PNG_WIDTH,
      height: PNG_HEIGHT,
    })
    expect(JSON.stringify(shot)).not.toContain(PNG_BASE64)
    expect(published).toHaveLength(1)
    expect(published[0].sessionId).toBe('cli-shot')
    expect(published[0].signal).toBe(controller.signal)
    expect(published[0].payloads).toHaveLength(1)
    expect(published[0].payloads[0].mediaType).toBe('image/png')
    expect(Buffer.from(published[0].payloads[0].bytes).equals(PNG_BYTES)).toBe(true)
    expect(prompts).toEqual([{ name: 'Fixture App', executablePaths: ['C:\\fixture\\app.exe'] }])
    expect(fake.calls).not.toContain('dispatch')
    expect(fake.calls.filter((name) => name === 'screenshot')).toHaveLength(1)

    await Promise.all(disposers.map((release) => release()))
    await prepared.close()
    expect(fake.disposeCalls()).toBe(1)
    const callsAfterClose = fake.calls.length
    const afterClose = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle, windowId },
      context,
    )
    expect(afterClose.errorCode).toBe('CUA_SCREENSHOT_PUBLISH_UNAVAILABLE')
    expect(afterClose.images).toBeUndefined()
    expect(fake.calls).toHaveLength(callsAfterClose)
    expect(() => prepared.bindWorkspace(ws)).toThrow(/closed/i)
  })
})

describe('ask --computer-use read real workspace image closed loop', () => {
  it('stores the captured PNG through the workspace publisher and projects it as a model tool-result image', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ih-neo-computer-use-ask-loop-'))
    const workspace = path.join(root, 'project')
    const home = path.join(root, 'state')
    await mkdir(workspace)
    let ws
    let runtime
    try {
      const fake = createCliFakeNative()
      let sink
      let savedId
      fake.native.screenshot = async () => {
        fake.calls.push('screenshot')
        savedId = await sink({ png: PNG_BYTES, width: PNG_WIDTH, height: PNG_HEIGHT })
        return { attachment: savedId, width: PNG_WIDTH, height: PNG_HEIGHT }
      }
      const prompts = []
      runtime = createReadOnlyComputerUseRuntime({
        nativeFactory: (saveAttachment) => {
          sink = saveAttachment
          return fake.native
        },
        presentApplicationAccess: async (info) => {
          prompts.push(info)
          return true
        },
      })
      ws = await localWorkspace(workspace, { home, toolPackages: [runtime.toolPackage] })
      runtime.bindImagePublisher((sessionId, payloads, signal) =>
        ws.publishToolImages(sessionId, payloads, signal),
      )

      const wires = []
      let appHandle
      let windowId
      const textOf = (message) =>
        Array.isArray(message.content)
          ? message.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('')
          : String(message.content ?? '')
      const model = {
        imageInput: true,
        async *stream(wire) {
          wires.push(wire)
          const last = wire.messages.at(-1)
          if (last?.role === 'user') {
            yield {
              type: 'tool_call',
              call: { id: 'call-1', name: 'cua_observe', args: { action: 'getApp', selector: 'Fixture App' } },
            }
            yield { type: 'end' }
            return
          }
          if (last?.role !== 'tool') {
            yield { type: 'text/chunk', text: 'unexpected message' }
            yield { type: 'end' }
            return
          }
          const text = textOf(last)
          if (!appHandle) {
            appHandle = JSON.parse(text).appHandle
            yield {
              type: 'tool_call',
              call: { id: 'call-2', name: 'cua_observe', args: { action: 'listWindows', appHandle } },
            }
            yield { type: 'end' }
            return
          }
          if (!windowId) {
            windowId = JSON.parse(text)[0].windowId
            yield {
              type: 'tool_call',
              call: {
                id: 'call-3',
                name: 'cua_observe',
                args: { action: 'getScreenshot', appHandle, windowId },
              },
            }
            yield { type: 'end' }
            return
          }
          yield { type: 'text/chunk', text: 'I can see the fixture window.' }
          yield { type: 'end' }
        },
      }

      const sessionId = 'cli-loop'
      const location = ws.location(sessionId)
      let facts = []
      await withResource(await location.writer(false), async (log) => {
        await withResource(await location.execute(log, model), async (active) => {
          await active.submit('turn-1', 'Look at the fixture app window.')
          expect((await active.session.settled('turn-1')).status).toBe('completed')
          facts = readTextJournal(log).map((record) => record.fact)
        })
      })

      expect(prompts).toEqual([{ name: 'Fixture App', executablePaths: ['C:\\fixture\\app.exe'] }])
      expect(fake.calls.filter((name) => name === 'screenshot')).toHaveLength(1)
      for (const forbidden of ['dispatch', 'launchApp', 'activate', 'show']) {
        expect(fake.calls, forbidden).not.toContain(forbidden)
      }
      const result = facts.find((fact) => fact.type === 'tool/result' && fact.callId === 'call-3')
      const expectedContent = JSON.stringify({ attachment: savedId, width: PNG_WIDTH, height: PNG_HEIGHT })
      expect(result).toMatchObject({
        type: 'tool/result',
        callId: 'call-3',
        content: expectedContent,
        images: [
          {
            sha256: createHash('sha256').update(PNG_BYTES).digest('hex'),
            mediaType: 'image/png',
            bytes: PNG_BYTES.length,
            width: PNG_WIDTH,
            height: PNG_HEIGHT,
          },
        ],
      })
      expect(result.errorCode).toBeUndefined()
      // The durable journal keeps only metadata and content; no raw base64/pixels.
      expect(JSON.stringify(result)).not.toContain(PNG_BASE64)

      // The real workspace image store returns the exact original PNG bytes by content address.
      await expect(ws.images(sessionId).load(result.images[0])).resolves.toEqual({
        mediaType: 'image/png',
        dataBase64: PNG_BASE64,
      })

      // The next model step receives the tool result as text plus the actual PNG image.
      expect(wires).toHaveLength(4)
      const toolWire = wires[3].messages.find((message) => message.role === 'tool' && message.toolCallId === 'call-3')
      expect(toolWire).toEqual({
        role: 'tool',
        toolCallId: 'call-3',
        content: [
          { type: 'text', text: expectedContent },
          { type: 'image', image: { mediaType: 'image/png', dataBase64: PNG_BASE64 } },
        ],
      })
      expect(JSON.stringify(wires[2])).not.toContain(PNG_BASE64)
    } finally {
      await runtime?.close().catch(() => {})
      await ws?.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  }, 30000)
})

describe('CLI ask option wiring without a TTY', () => {
  it('lists --computer-use read|control in ask help and explains default off, read limits and control consents', async () => {
    const result = await runCli(['--help'], process.cwd())
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/ih-neo ask .*\[--computer-use read\|control\]/)
    expect(result.stdout).toContain('--computer-use read|control (ask only) explicitly opts this ask run into computer-use for this session only; nothing is saved.')
    expect(result.stdout).toContain('Both modes require an interactive terminal (TTY stdin and stderr).')
    expect(result.stdout).toContain('read enables read-only computer-use observation')
    expect(result.stdout).toContain('No input actions are offered; screenshots may be sent to the model and screen contents may be sensitive.')
    expect(result.stdout).toContain('Each new application is asked on stderr and allowed for this ask session only.')
    expect(result.stdout).toContain('control enables desktop control in addition to observation')
    expect(result.stdout).toContain('move the mouse, click, drag, scroll, type text and press keys, use UIA actions, and show or activate windows')
    expect(result.stdout).toContain('system keyboard and mouse input is asked once separately')
    expect(result.stdout).toContain('every control tool call is confirmed individually, and other non-read tools may also prompt')
    expect(result.stdout).toContain('Default: off.')
    expect(result.stdout).not.toContain('No input actions or screenshots are offered')
  }, 20000)

  it('rejects invalid modes, non-ask commands and a missing value with help before workspace work', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'ih-neo-computer-use-ask-invalid-'))
    try {
      for (const args of [
        ['ask', '--computer-use', 'write', '--workspace', cwd, '--json', 'question'],
        ['ask', '--computer-use', 'full', '--workspace', cwd, '--json', 'question'],
        ['ask', '--computer-use', '', '--workspace', cwd, '--json', 'question'],
        ['ask', '--computer-use', 'Control', '--workspace', cwd, '--json', 'question'],
        ['ask', '--computer-use', 'read,control', '--workspace', cwd, '--json', 'question'],
        ['history', '--computer-use', 'read', '--workspace', cwd, '--json'],
        ['history', '--computer-use', 'control', '--workspace', cwd, '--json'],
        ['services', '--computer-use', 'read', '--workspace', cwd, '--json'],
        ['services', '--computer-use', 'control', '--workspace', cwd, '--json'],
        ['ask', '--computer-use', '--workspace', cwd, 'question'],
      ]) {
        const result = await runCli(args, cwd)
        expect(result.code, args.join(' ')).not.toBe(0)
        expect(result.stdout).toBe('')
        expect(result.stderr).toContain('--computer-use read')
        expect(result.stderr).toContain('--computer-use read|control')
        expect(result.stderr).toContain('ih-neo ask')
      }
      expect(await readdir(cwd)).toEqual([])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }, 30000)

  it('refuses --computer-use read without a TTY before workspace state, provider or model work', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ih-neo-computer-use-ask-tty-'))
    const workspace = path.join(root, 'workspace')
    const state = path.join(root, 'state')
    await mkdir(workspace)
    try {
      const result = await runCli(
        ['ask', '--computer-use', 'read', '--workspace', workspace, '--json', 'question'],
        workspace,
        { IH_NEO_HOME: state },
      )
      expect(result.code).not.toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('COMPUTER_USE_TTY_REQUIRED')
      expect(result.stderr).toContain('interactive terminal')
      expect(result.stderr).toContain('no tools were offered')
      expect(await readdir(workspace)).toEqual([])
      expect(existsSync(state)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30000)

  it('refuses --computer-use control without a TTY before workspace state, provider or model work', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ih-neo-computer-use-control-tty-'))
    const workspace = path.join(root, 'workspace')
    const state = path.join(root, 'state')
    await mkdir(workspace)
    try {
      const result = await runCli(
        ['ask', '--computer-use', 'control', '--workspace', workspace, '--json', 'question'],
        workspace,
        { IH_NEO_HOME: state },
      )
      expect(result.code).not.toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('COMPUTER_USE_TTY_REQUIRED')
      expect(result.stderr).toContain('--computer-use control requires an interactive terminal')
      expect(result.stderr).toContain('system-input and per-call tool approval')
      expect(result.stderr).toContain('no tools were offered')
      expect(await readdir(workspace)).toEqual([])
      expect(existsSync(state)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30000)

  it('keeps computer-use off for the default ask path (non-TTY prompt reaches ordinary validation only)', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'ih-neo-computer-use-ask-default-'))
    const state = path.join(cwd, 'state')
    try {
      const result = await runCli(
        ['ask', '--workspace', cwd, '--json', 'question'],
        cwd,
        { IH_NEO_HOME: state },
      )
      expect(result.code).not.toBe(0)
      expect(result.stderr).not.toContain('COMPUTER_USE_TTY_REQUIRED')
      expect(result.stderr).not.toContain('--computer-use read')
      expect(result.stderr).not.toContain('computer-use')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }, 30000)
})

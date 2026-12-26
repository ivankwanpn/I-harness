import { AX_STATES, type ConsentScope } from '@ih-neo/computer-use'
import { ComputerUseHostError, HOST_ERROR_MESSAGES } from './errors.ts'
import { brandedHost } from './host.ts'
import { treeObservations } from './tree-observation.ts'
import { CONTROL_ACTIONS } from './types.ts'
import type {
  ControlCommand,
  ControlledToolCommand,
  ComputerUseHost,
  ComputerUseSession,
  ComputerUseToolContext,
  ComputerUseToolMetadata,
  ComputerUseToolOutput,
  ComputerUseToolPackage,
  ComputerUseToolPackageOptions,
  ComputerUseToolScope,
  ComputerUseToolService,
  ToolCommand,
} from './types.ts'
import { copyConsentScope, validateControlledToolArgs, validateToolArgs } from './validation.ts'

const TARGET_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: { elementId: { type: 'string', minLength: 1 } },
      required: ['elementId'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        relative: { type: 'boolean' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  ],
} as const

/** Controlled pointer targets are window-local coordinates only; no element targets. */
const CONTROL_TARGET_SCHEMA = {
  type: 'object',
  properties: {
    x: { type: 'number' },
    y: { type: 'number' },
    relative: { type: 'boolean' },
  },
  required: ['x', 'y'],
  additionalProperties: false,
} as const

const DELTA_SCHEMA = {
  type: 'object',
  properties: { x: { type: 'number' }, y: { type: 'number' } },
  required: ['x', 'y'],
  additionalProperties: false,
} as const

const OBSERVE_ACTION_VALUES = [
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'listWindows',
  'getAccessibilityTree',
  'getScreenshot',
] as const

export const OBSERVE_METADATA: ComputerUseToolMetadata = {
  definition: {
    name: 'cua_observe',
    description:
      'Experimental host-gated computer-use observation (not registered by the default workspace or desktop). ' +
      'Requires live admission and an explicitly injected host provider; request access with action getApp, which ' +
      'may prompt the operator. Supports getCapabilities, listApps, findApps, getApp, listWindows, ' +
      'getAccessibilityTree and getScreenshot. For getAccessibilityTree, use query to find control names or roles, ' +
      'add state to require a reported control state (missing means unknown), ' +
      'or showDiff=true for changes since the preceding read. With either option waitForMs can wait up to 3000 ms. ' +
      'Only use ids in the latest result. Screenshots return host attachment references ' +
      '{attachment,width,height}. Pixel data is never sent inline. Use the returned opaque appHandle/windowId ' +
      'tokens in later calls.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: [...OBSERVE_ACTION_VALUES] },
        query: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        state: { type: 'string', enum: [...AX_STATES] },
        selector: { type: 'string', minLength: 1 },
        appHandle: { type: 'string', minLength: 1 },
        windowId: { type: 'string', minLength: 1 },
        maxElements: { type: 'integer', minimum: 1 },
        maxDepth: { type: 'integer', minimum: 1 },
        showDiff: { type: 'boolean' },
        waitForMs: { type: 'integer', minimum: 0, maximum: 3000 },
      },
    },
  },
  effect: 'read',
  requiresLiveAdmission: true,
}

const CLICK_METADATA: ComputerUseToolMetadata = {
  definition: {
    name: 'cua_click',
    description:
      'Experimental host-gated computer-use click on an application window (not registered by the default ' +
      'workspace or desktop). Requires live admission and per-call confirmation. The request is serialized on ' +
      'the session queue and may be refused by consent, capability, system-input settings or the host input gate. ' +
      'The result is dispatch evidence only; observe the desktop again before the next action. Targets an element ' +
      'from the latest accessibility observation or screenshot pixels (or relative integers 0..999).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['appHandle', 'windowId', 'target'],
      properties: {
        appHandle: { type: 'string', minLength: 1 },
        windowId: { type: 'string', minLength: 1 },
        target: TARGET_SCHEMA,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'integer', enum: [1, 2] },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['ctrl', 'control', 'alt', 'shift', 'win'] },
        },
        holdMs: { type: 'integer', minimum: 0 },
        useSystemInput: { type: 'boolean' },
      },
    },
  },
  effect: 'execute',
  confirmEachCall: true,
  requiresLiveAdmission: true,
}

const TYPE_TEXT_METADATA: ComputerUseToolMetadata = {
  definition: {
    name: 'cua_type_text',
    description:
      'Experimental host-gated computer-use text typing into an application window (not registered by the ' +
      'default workspace or desktop). Requires live admission and per-call confirmation. This host treats ' +
      'typeText as system keyboard input: it is refused unless the host explicitly enables system input and ' +
      'the operator approves for the session, and it passes through the host input gate. The result is dispatch ' +
      'evidence only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['appHandle', 'windowId', 'text'],
      properties: {
        appHandle: { type: 'string', minLength: 1 },
        windowId: { type: 'string', minLength: 1 },
        text: { type: 'string' },
      },
    },
  },
  effect: 'execute',
  confirmEachCall: true,
  requiresLiveAdmission: true,
}

const PRESS_KEY_METADATA: ComputerUseToolMetadata = {
  definition: {
    name: 'cua_press_key',
    description:
      'Experimental host-gated computer-use key chord on an application window (not registered by the default ' +
      'workspace or desktop). Requires live admission and per-call confirmation. useSystemInput:true requests ' +
      'explicit system keyboard input, which is refused unless the host enables system input and the operator ' +
      'approves for the session; every dispatch is submitted to the host input gate. The result is dispatch ' +
      'evidence only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['appHandle', 'windowId', 'key'],
      properties: {
        appHandle: { type: 'string', minLength: 1 },
        windowId: { type: 'string', minLength: 1 },
        key: { type: 'string', minLength: 1 },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['ctrl', 'control', 'alt', 'shift'] },
        },
        useSystemInput: { type: 'boolean' },
      },
    },
  },
  effect: 'execute',
  confirmEachCall: true,
  requiresLiveAdmission: true,
}

const SCROLL_METADATA: ComputerUseToolMetadata = {
  definition: {
    name: 'cua_scroll',
    description:
      'Experimental host-gated computer-use scrolling at a window target (not registered by the default ' +
      'workspace or desktop). Requires live admission and per-call confirmation. This host treats scroll as ' +
      'system input: it is refused unless the host explicitly enables system input and the operator approves ' +
      'for the session, and it passes through the host input gate. The target uses the same rules as click. ' +
      'The result is dispatch evidence only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['appHandle', 'windowId', 'target', 'delta'],
      properties: {
        appHandle: { type: 'string', minLength: 1 },
        windowId: { type: 'string', minLength: 1 },
        target: TARGET_SCHEMA,
        delta: DELTA_SCHEMA,
      },
    },
  },
  effect: 'execute',
  confirmEachCall: true,
  requiresLiveAdmission: true,
}

/** Metadata for the single controlled action tool. One action per call, no model-chosen input route. */
export const CONTROL_METADATA: ComputerUseToolMetadata = {
  definition: {
    name: 'cua_control',
    description:
      'Experimental host-gated controlled computer-use action for an explicitly controlled runtime. ' +
      'Requires live admission and per-call confirmation. Exactly ONE action per call. System mouse, keyboard ' +
      'and UI Automation may modify applications or send data to them. Actions: activate, show, click, drag, ' +
      'mouseMove, scroll, typeText, pressKey, invoke, performAction, setValue, selectText. click, drag, ' +
      'mouseMove and pressKey always use system input; typeText and scroll are system input; invoke, ' +
      'performAction, setValue, selectText, activate and show require the session system-input approval. ' +
      'Use cua_observe first for opaque appHandle/windowId tokens and element IDs from the latest accessibility ' +
      'observation. Pointer actions (click, drag, mouseMove, scroll) accept only window-local coordinate objects ' +
      '{x,y} (optionally relative:true integers 0..999) for target/from/to; elementId is not accepted for pointer ' +
      'actions. UI Automation actions invoke/setValue/selectText take elementId; performAction takes elementId, actionName ' +
      '(a UI Automation action token such as "toggle", "expand", "collapse", "select" or a pattern name) and ' +
      'optional actionArguments. A dispatch alone cannot establish success. Window click/drag/mouseMove/scroll/' +
      'typeText/pressKey can add observeAfter:{query,state?,waitForMs?} to read matching controls in the same window ' +
      'after dispatch, without retrying the action. A missing match or failed read is not a reason to repeat an input.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: [...CONTROL_ACTIONS] },
        appHandle: { type: 'string', minLength: 1 },
        windowId: { type: 'string', minLength: 1 },
        target: CONTROL_TARGET_SCHEMA,
        from: CONTROL_TARGET_SCHEMA,
        to: CONTROL_TARGET_SCHEMA,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'integer', enum: [1, 2] },
        modifiers: {
          type: 'array',
          maxItems: 5,
          items: { type: 'string', enum: ['ctrl', 'control', 'alt', 'shift', 'win'] },
        },
        holdMs: { type: 'integer', minimum: 0, maximum: 5000 },
        delta: {
          type: 'object',
          properties: {
            x: { type: 'number', minimum: -12000, maximum: 12000 },
            y: { type: 'number', minimum: -12000, maximum: 12000 },
          },
          required: ['x', 'y'],
          additionalProperties: false,
        },
        text: { type: 'string', maxLength: 4096 },
        key: { type: 'string', minLength: 1, maxLength: 64 },
        elementId: { type: 'string', minLength: 1, maxLength: 256 },
        actionName: { type: 'string', minLength: 1, maxLength: 128 },
        actionArguments: { type: 'object' },
        observeAfter: {
          type: 'object',
          properties: {
            query: { type: 'string', minLength: 1, maxLength: 160 },
            state: { type: 'string', enum: [...AX_STATES] },
            waitForMs: { type: 'integer', minimum: 0, maximum: 3000 },
          },
          additionalProperties: false,
          required: ['query'],
        },
        value: { type: 'string', maxLength: 4096 },
        mode: { type: 'string', enum: ['select', 'before', 'after'] },
      },
    },
  },
  effect: 'execute',
  confirmEachCall: true,
  requiresLiveAdmission: true,
}

export const COMPUTER_USE_TOOLS: readonly ComputerUseToolMetadata[] = Object.freeze([
  OBSERVE_METADATA,
  CLICK_METADATA,
  TYPE_TEXT_METADATA,
  PRESS_KEY_METADATA,
  SCROLL_METADATA,
])

export const COMPUTER_USE_CONTROL_TOOLS: readonly ComputerUseToolMetadata[] = Object.freeze([
  OBSERVE_METADATA,
  CONTROL_METADATA,
])

function errorOutput(code: keyof typeof HOST_ERROR_MESSAGES): ComputerUseToolOutput {
  const message = HOST_ERROR_MESSAGES[code]
  if (code === 'TOOL_EXECUTION_OUTCOME_UNKNOWN') {
    return {
      errorCode: code,
      outcomeUnknown: true,
      content: JSON.stringify({ status: 'outcome-unknown', errorCode: code, message }),
    }
  }
  return {
    errorCode: code,
    content: JSON.stringify({ status: 'error', errorCode: code, message }),
  }
}

function outputFor(error: unknown): ComputerUseToolOutput {
  if (error instanceof ComputerUseHostError) return errorOutput(error.code)
  return errorOutput('CUA_PROVIDER_ERROR')
}

function scopeSignalAborted(scope: ComputerUseToolScope): boolean {
  try {
    return scope.signal?.aborted === true
  } catch {
    return true
  }
}

function contextSignal(context: ComputerUseToolContext): AbortSignal | undefined {
  try {
    const value = context.signal
    return value === undefined || value === null ? undefined : value
  } catch {
    return undefined
  }
}

function aborted(signal: AbortSignal | undefined): boolean {
  if (signal === undefined) return false
  try {
    return signal.aborted === true
  } catch {
    return true
  }
}

async function runCommand(
  session: ComputerUseSession,
  command: ToolCommand,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  switch (command.tool) {
    case 'cua_observe': {
      const observe = command.command
      switch (observe.action) {
        case 'getCapabilities':
          return session.getCapabilities(signal)
        case 'listApps':
          return session.listApps(signal)
        case 'findApps':
          return session.findApps(observe.query, signal)
        case 'getApp':
          return session.getApp(observe.selector, signal)
        case 'listWindows':
          return session.listWindows(observe.appHandle, signal)
        case 'getAccessibilityTree':
          return session.getAccessibilityTree(observe.input, signal)
        case 'getScreenshot':
          return session.getScreenshot(observe.input, signal)
      }
    }
    case 'cua_click':
      return session.click(command.input, signal)
    case 'cua_type_text':
      return session.typeText(command.input, signal)
    case 'cua_press_key':
      return session.pressKey(command.input, signal)
    case 'cua_scroll':
      return session.scroll(command.input, signal)
  }
}

async function runControlCommand(
  session: ComputerUseSession,
  command: ControlCommand,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  switch (command.action) {
    case 'activate':
      return session.activate(command.appHandle, command.windowId, signal)
    case 'show':
      return session.show(command.appHandle, command.windowId, signal)
    case 'click':
      return session.click(command.input, signal)
    case 'drag':
      return session.drag(command.input, signal)
    case 'mouseMove':
      return session.mouseMove(command.input, signal)
    case 'scroll':
      return session.scroll(command.input, signal)
    case 'typeText':
      return session.typeText(command.input, signal)
    case 'pressKey':
      return session.pressKey(command.input, signal)
    case 'invoke':
      return session.invoke(command.elementId, signal)
    case 'performAction':
      return session.performAction(command.elementId, command.actionName, command.actionArguments, signal)
    case 'setValue':
      return session.setValue(command.elementId, command.value, signal)
    case 'selectText':
      return session.selectText(command.elementId, command.text, command.mode, signal)
  }
}

function createToolService(
  host: ComputerUseHost,
  scopeFor: ((context: ComputerUseToolContext) => ConsentScope) | undefined,
  scope: ComputerUseToolScope,
  controlled = false,
): ComputerUseToolService {
  const sessions = new Map<string, { opening: Promise<ComputerUseSession>; lifetime: AbortSignal | undefined }>()
  const trees = treeObservations()
  const latest = new WeakMap<ComputerUseSession, object>()
  let disposed = false
  let closePromise: Promise<void> | undefined

  function closeOwnedSessions(): Promise<void> {
    if (closePromise !== undefined) return closePromise
    disposed = true
    trees.dispose()
    const pending = [...sessions.values()]
    sessions.clear()
    closePromise = (async () => {
      await Promise.allSettled(
        pending.map(async ({ opening }) => {
          try {
            const session = await opening
            await session.close()
          } catch {
            // A failed open owns nothing; a closed session is idempotent.
          }
        }),
      )
    })()
    return closePromise
  }

  scope.onDispose(closeOwnedSessions)
  if (scopeSignalAborted(scope)) void closeOwnedSessions()

  function active(): boolean {
    return !disposed && !scopeSignalAborted(scope)
  }

  function openFor(context: ComputerUseToolContext, sessionId: string): Promise<ComputerUseSession> {
    const existing = sessions.get(sessionId)
    // Delegated scopes must never acquire a foreground conversation's consent.
    const lifetime = scopeFor === undefined ? scope.consentLifetime?.(context) : undefined
    if (aborted(lifetime)) throw new ComputerUseHostError('CUA_CANCELLED')
    if (existing !== undefined && existing.lifetime === lifetime) return existing.opening
    let scopeValue: unknown
    try {
      scopeValue = scopeFor === undefined ? { conversationId: sessionId } : scopeFor(context)
    } catch {
      throw new ComputerUseHostError('CUA_SCOPE_UNAVAILABLE')
    }
    let consentScope: ConsentScope
    try {
      consentScope = copyConsentScope(scopeValue)
    } catch {
      throw new ComputerUseHostError('CUA_SCOPE_UNAVAILABLE')
    }
    let opening: Promise<ComputerUseSession>
    try {
      const open = () => host.openSession({ ...consentScope, sessionId }, lifetime)
      // A change of owner also retires the previous mount's opaque handles.
      opening = existing === undefined ? open() : existing.opening.then(async session => {
        await session.close()
        if (!active() || aborted(lifetime)) throw new ComputerUseHostError('CUA_CANCELLED')
        return open()
      })
    } catch {
      throw new ComputerUseHostError('CUA_PROVIDER_ERROR')
    }
    sessions.set(sessionId, { opening, lifetime })
    void opening.catch(() => {
      if (sessions.get(sessionId)?.opening === opening) sessions.delete(sessionId)
    })
    return opening
  }

  return {
    async execute(name, args, context): Promise<ComputerUseToolOutput> {
      try {
        if (!active()) return errorOutput('CUA_PACKAGE_DISPOSED')
        const command: ToolCommand | ControlledToolCommand = controlled
          ? validateControlledToolArgs(name, args)
          : validateToolArgs(name, args)
        let sessionId: unknown
        try {
          sessionId = context?.sessionId
        } catch {
          sessionId = undefined
        }
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          return errorOutput('CUA_INVALID_CONTEXT')
        }
        const signal = contextSignal(context)
        if (aborted(signal)) return errorOutput('CUA_CANCELLED')
        const session = await openFor(context, sessionId)
        const request = {}
        latest.set(session, request)
        let payload: unknown
        if (command.tool === 'cua_observe' && command.command.action === 'getAccessibilityTree') {
          payload = await trees.read(session, command.command, signal)
        } else if (command.tool === 'cua_control') {
          trees.interrupt(session)
          const result = await runControlCommand(session, command.command, signal)
          payload = { status: 'dispatched', action: command.command.action, result }
          if (command.observeAfter && (result as { dispatched?: boolean } | undefined)?.dispatched === true) {
            // The input is irrevocable at this point. Preserve its receipt even
            // if the window closes, changes owner or the follow-up read fails.
            let observation: unknown
            try {
              if (latest.get(session) !== request || !active()) throw new ComputerUseHostError('CUA_CANCELLED')
              observation = await trees.read(session, command.observeAfter, signal)
            } catch (error) {
              observation = { mode: 'unavailable', errorCode: outputFor(error).errorCode }
            }
            payload = { status: 'dispatched', action: command.command.action, result, observation }
          }
        } else {
          if (command.tool !== 'cua_observe' || command.command.action === 'getScreenshot') trees.interrupt(session)
          payload = await runCommand(session, command as ToolCommand, signal)
        }
        let content: string | undefined
        try {
          content = JSON.stringify(payload)
        } catch {
          content = undefined
        }
        if (typeof content !== 'string') return errorOutput('CUA_PROVIDER_ERROR')
        return { content }
      } catch (error) {
        return outputFor(error)
      }
    },
  }
}

/**
 * Create the gated SessionTool package for a computer-use host. Returns
 * undefined when the host has no injected native provider or no presenter
 * with requestApplicationAccess. Creation calls no native method and shows no
 * prompt. Mounting does not register the package anywhere.
 */
export function createComputerUseToolPackage(
  options: ComputerUseToolPackageOptions,
): ComputerUseToolPackage | undefined {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return undefined
  let hostValue: unknown
  let scopeForValue: unknown
  try {
    hostValue = (options as { host?: unknown }).host
    scopeForValue = (options as { scopeFor?: unknown }).scopeFor
  } catch {
    return undefined
  }
  const host = brandedHost(hostValue)
  if (host === undefined) return undefined
  if (scopeForValue !== undefined && typeof scopeForValue !== 'function') return undefined
  const scopeFor =
    scopeForValue === undefined
      ? undefined
      : (scopeForValue as (context: ComputerUseToolContext) => ConsentScope)
  return {
    id: 'computer-use',
    tools: COMPUTER_USE_TOOLS,
    async mount(scope: ComputerUseToolScope): Promise<ComputerUseToolService> {
      if (scope === null || typeof scope !== 'object' || typeof scope.onDispose !== 'function') {
        throw new TypeError('A tool package scope with onDispose is required.')
      }
      return createToolService(host, scopeFor, scope)
    },
  }
}

/**
 * Create the two-tool controlled package: read-only `cua_observe` plus the
 * single-action `cua_control`. Emits no native call or prompt at creation.
 * The host still owns every guard; actions fail closed unless the host was
 * created with the controlled allowSystemInput opt-in.
 */
export function createControlledComputerUseToolPackage(
  options: ComputerUseToolPackageOptions,
): ComputerUseToolPackage | undefined {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return undefined
  let hostValue: unknown
  let scopeForValue: unknown
  try {
    hostValue = (options as { host?: unknown }).host
    scopeForValue = (options as { scopeFor?: unknown }).scopeFor
  } catch {
    return undefined
  }
  const host = brandedHost(hostValue)
  if (host === undefined) return undefined
  if (scopeForValue !== undefined && typeof scopeForValue !== 'function') return undefined
  const scopeFor =
    scopeForValue === undefined
      ? undefined
      : (scopeForValue as (context: ComputerUseToolContext) => ConsentScope)
  return {
    id: 'computer-use-control',
    tools: COMPUTER_USE_CONTROL_TOOLS,
    async mount(scope: ComputerUseToolScope): Promise<ComputerUseToolService> {
      if (scope === null || typeof scope !== 'object' || typeof scope.onDispose !== 'function') {
        throw new TypeError('A tool package scope with onDispose is required.')
      }
      return createToolService(host, scopeFor, scope, true)
    },
  }
}

import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { isApprovalPolicy } from '@ih-neo/core'
import {
  COMPUTER_USE_CONTROL_EXTENSION_METADATA,
  COMPUTER_USE_EXTENSION_METADATA,
  READ_ONLY_OBSERVE_ACTIONS,
  createDesktopComputerUseRuntime,
  createDesktopControlledComputerUseRuntime,
} from '@ih-neo/computer-use-runtime'
import { localFailure } from '@ih-neo/local-session'
import { sideParent } from './side-session.mjs'

const APPLICATION_DECISIONS = new Set(['allow', 'allow-always', 'deny', 'deny-always', 'dismissed'])
const SYSTEM_INPUT_DECISIONS = new Set(['granted', 'denied', 'dismissed'])

/**
 * Catalog metadata for a workspace opened only to manage its settings. It is
 * never executed; real workspace hosts supply the filtered runtime package.
 */
export const COMPUTER_USE_EXTENSION_PACKAGE = Object.freeze({
  ...COMPUTER_USE_EXTENSION_METADATA,
  tools: Object.freeze([]),
  mount() {
    throw new Error('Computer-use is available only while a workspace session host is open.')
  },
})

/** Catalog metadata for the separately opted-in controlled computer-use package. */
export const COMPUTER_USE_CONTROL_EXTENSION_PACKAGE = Object.freeze({
  ...COMPUTER_USE_CONTROL_EXTENSION_METADATA,
  tools: Object.freeze([]),
  mount() {
    throw new Error('Controlled computer-use is available only while a workspace session host is open.')
  },
})

function computerUseStateDirectory({ workspace, home } = {}) {
  if (typeof workspace !== 'string' || workspace.trim().length === 0) {
    throw new TypeError('A workspace path is required for computer-use grants.')
  }
  const stateRoot = path.resolve(home || process.env.IH_NEO_HOME || path.join(os.homedir(), '.ih-neo'))
  const resolved = path.resolve(workspace)
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  const workspaceKey = createHash('sha256')
    .update(JSON.stringify(['ih-neo/computer-use/v1', normalized]))
    .digest('hex')
  return path.join(stateRoot, 'computer-use', workspaceKey)
}

/** Persistent saved application decisions for read-only observation, under the Neo state root. */
export function computerUseGrantsPath({ workspace, home } = {}) {
  return path.join(computerUseStateDirectory({ workspace, home }), 'grants.json')
}

/**
 * Persistent saved application decisions for controlled computer use. This is a
 * separate file from the read-only observation grants: allowing an application
 * for observation never authorizes control of that application.
 */
export function computerUseControlGrantsPath({ workspace, home } = {}) {
  return path.join(computerUseStateDirectory({ workspace, home }), 'grants-control.json')
}

export function isComputerUseDecision(value) {
  return typeof value === 'string' && APPLICATION_DECISIONS.has(value)
}

export function isSystemInputDecision(value) {
  return typeof value === 'string' && SYSTEM_INPUT_DECISIONS.has(value)
}

/**
 * Prompt broker between the read-only and controlled runtime presenters and
 * the Desktop renderer. It never answers by itself: every request stays
 * pending until an explicit decision arrives for its random requestId, and
 * closing rejects all pending prompts as dismissed. Pending prompts can be
 * replayed for the active workspace view after a renderer reload; the router
 * allows only that view to call answer.
 *
 * Application prompts may carry read-only or controlled capabilities and use
 * the five application decision literals. System-input (mouse/keyboard/UIA)
 * prompts are session-only and accept only granted, denied or dismissed.
 */
export function createComputerUseBroker(emit) {
  const pending = new Map()
  let closed = false
  const notify = (notice) => {
    try {
      emit(notice)
    } catch {
      // A broken transport must not allow access; the request stays pending
      // and will be dismissed when the host closes.
    }
  }
  function settle(entry, decision) {
    if (pending.get(entry.item.requestId) !== entry) return
    pending.delete(entry.item.requestId)
    entry.resolve(decision)
    notify({
      type: 'computer-use/pending',
      sessionId: entry.item.sessionId,
      requestId: entry.item.requestId,
      item: null,
    })
  }
  return {
    /**
     * Runtime presenter for application access. The optional control flag is
     * supplied by the controlled runtime closure; a runtime-provided mode also
     * selects the stronger controlled wording. Resolves only with an exact
     * application decision literal or 'deny'.
     */
    requestApplicationDecision(request, options = {}) {
      if (closed) return Promise.resolve('deny')
      const requestId = typeof request?.requestId === 'string' ? request.requestId : ''
      const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
      if (!requestId || !sessionId || pending.has(requestId)) return Promise.resolve('deny')
      const control =
        options?.control === true || request?.mode === 'control' || request?.control === true
      const executablePaths = Object.freeze(
        (Array.isArray(request.executablePaths) ? request.executablePaths : []).filter(
          (value) => typeof value === 'string',
        ),
      )
      const name =
        typeof request.name === 'string' && request.name ? request.name : '(unnamed application)'
      // The controlled runtime's advertised actions may differ from the read
      // subset; accept only a sanitized string list supplied by that runtime.
      const actions = control
        ? Array.isArray(request.actions)
          ? Object.freeze(request.actions.filter((value) => typeof value === 'string'))
          : undefined
        : READ_ONLY_OBSERVE_ACTIONS
      const item = Object.freeze({
        kind: 'application',
        mode: control ? 'control' : 'read',
        requestId,
        sessionId,
        name,
        executablePaths,
        ...(actions === undefined ? {} : { actions }),
        readOnly: !control,
        ...(control ? { control: true } : {}),
      })
      return new Promise((resolve) => {
        pending.set(requestId, { item, resolve })
        notify({ type: 'computer-use/pending', sessionId, requestId, item })
      })
    },
    /**
     * Runtime presenter for session system-input control. Resolves only with
     * exact 'granted' | 'denied' | 'dismissed'; there is no durable option.
     */
    requestSystemDecision(request) {
      if (closed) return Promise.resolve('denied')
      const requestId = typeof request?.requestId === 'string' ? request.requestId : ''
      const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
      if (!requestId || !sessionId || pending.has(requestId)) return Promise.resolve('denied')
      // Only prompt correlation data; never copy handles, selectors or raw requests.
      const item = Object.freeze({ kind: 'system-input', requestId, sessionId })
      return new Promise((resolve) => {
        pending.set(requestId, { item, resolve })
        notify({ type: 'computer-use/pending', sessionId, requestId, item })
      })
    },
    /** Answer one pending prompt. Only an exact requestId + sessionId still pending succeeds. */
    answer(params) {
      if (closed) throw localFailure('HOST_CLOSED', 'The desktop host closed.')
      const requestId = params?.requestId
      const sessionId = params?.sessionId
      const decision = params?.decision
      if (typeof requestId !== 'string' || !pending.has(requestId)) {
        throw localFailure('COMPUTER_USE_REQUEST_UNKNOWN', 'This computer-use request is no longer pending.')
      }
      const entry = pending.get(requestId)
      if (
        sessionId !== undefined &&
        (typeof sessionId !== 'string' || sessionId !== entry.item.sessionId)
      ) {
        throw localFailure('COMPUTER_USE_REQUEST_UNKNOWN', 'This computer-use request is no longer pending.')
      }
      if (entry.item.kind === 'system-input') {
        if (!isSystemInputDecision(decision)) {
          throw localFailure('INVALID_ARGUMENT', 'Choose granted, denied or dismissed.')
        }
      } else if (!isComputerUseDecision(decision)) {
        throw localFailure(
          'INVALID_ARGUMENT',
          'Choose allow, allow-always, deny, deny-always or dismissed.',
        )
      }
      settle(entry, decision)
      return { requestId, sessionId: entry.item.sessionId }
    },
    /** Pending prompts for replay; only sanitized display data is exposed. */
    pending() {
      return [...pending.values()].map((entry) => entry.item)
    },
    /** Dismiss only matching pending prompts, leaving other runtimes' prompts intact. */
    dismissWhere(predicate) {
      for (const entry of [...pending.values()]) {
        let matches = false
        try {
          matches = predicate(entry.item) === true
        } catch {
          matches = false
        }
        if (matches) settle(entry, 'dismissed')
      }
    },
    dismissAll() {
      for (const entry of [...pending.values()]) settle(entry, 'dismissed')
    },
    close() {
      if (closed) return
      closed = true
      for (const entry of [...pending.values()]) settle(entry, 'dismissed')
    },
  }
}

const isControlPending = (item) => item?.kind === 'system-input' || item?.mode === 'control'

// One instance per workspace host and per read/control runtime. Its signal is
// private to the mount. No caller-provided session id alone can recreate it.
function conversationConsent(runtime, broker, control) {
  let owner, current
  function reset() {
    current?.controller.abort()
    current = undefined
  }
  function consentLifetime(ctx) {
    const next = owner?.(ctx)
    if (!next) {
      if (current?.id === ctx.sessionId) reset()
      return undefined
    }
    if (current?.view !== next.view || current.id !== ctx.sessionId || current.version !== next.version ||
        current.birth !== next.birth || current.mode !== next.mode || current.workspaceEdits !== next.workspaceEdits) {
      reset()
      current = { ...next, id: ctx.sessionId, controller: new AbortController() }
    }
    return current.controller.signal
  }
  return {
    toolPackage: Object.freeze({
      ...runtime.toolPackage,
      mount: scope => runtime.toolPackage.mount({
        signal: scope.signal,
        onDispose: release => scope.onDispose(release),
        consentLifetime,
      }),
    }),
    bindConversation(resolve) {
      reset()
      owner = resolve
    },
    revoke() {
      reset()
      broker.dismissWhere(item => isControlPending(item) === control)
      runtime.revoke()
    },
  }
}

/** Only live human turns in this window's continuously selected conversation may share consent. */
export function bindComputerUseConversation(services, { primaryPane, actors, visible }) {
  function owner({ sessionId, inputId, start, liveAdmission }) {
    const view = primaryPane.view
    const actor = actors.get(sessionId)
    const operator = actor?.operatorInputs.get(inputId)
    if (!visible() || liveAdmission !== true || !view || view.id !== sessionId || sideParent(sessionId) ||
        view.version !== primaryPane.version || view.restrictedTools || !view.birth ||
        !actor?.log.open || actor.log.records()[0]?.digest !== view.birth ||
        !operator || !actor.live || actor.live.inputId !== inputId || actor.live.start !== start ||
        !isApprovalPolicy(actor.live.approval)) return undefined
    const input = actor.session.input(inputId)
    if (input?.origin?.kind !== 'human' || input.status !== 'started' || input.start !== start) return undefined
    return {
      view, version: view.version, birth: view.birth, mode: actor.live.approval,
      workspaceEdits: operator.workspaceEdits,
    }
  }
  for (const service of services) service.bindConversation(owner)
  return sessionId => {
    if (sessionId !== undefined && sessionId !== primaryPane.view?.id) return
    for (const service of services) service.revoke()
  }
}

/**
 * Per-workspace Desktop computer-use service. Construction loads saved grants
 * fail-closed and builds the filtered cua_observe-only tool package, but calls
 * no native method and shows no prompt until the model invokes the tool.
 */
export async function createDesktopComputerUse({
  workspace,
  home,
  emit,
  native,
  nativeFactory,
  grantsPath,
  broker: sharedBroker,
} = {}) {
  const broker = sharedBroker ?? createComputerUseBroker(emit)
  const ownsBroker = sharedBroker === undefined
  const file = grantsPath ?? computerUseGrantsPath({ workspace, home })
  let runtime
  try {
    runtime = await createDesktopComputerUseRuntime({
      ...(native === undefined ? {} : { native }),
      ...(nativeFactory === undefined ? {} : { nativeFactory }),
      grants: file,
      presentApplicationDecision: (request) => broker.requestApplicationDecision(request),
    })
  } catch (error) {
    if (ownsBroker) broker.close()
    throw error
  }
  const consent = conversationConsent(runtime, broker, false)
  let closing
  return {
    ...consent,
    grantsPath: file,
    grantStatus: () => runtime.getGrantStatus(),
    /**
     * Bind the open workspace as the trusted image publisher for screenshots.
     * The runtime only calls it after cua_observe getScreenshot succeeds; the
     * stored PNG is passed as a validated raw payload, never written here.
     */
    bindWorkspace(ws) {
      if (closing !== undefined) throw new Error('The computer-use service is closed.')
      if (!ws || typeof ws.publishToolImages !== 'function') {
        throw new TypeError('A local workspace with publishToolImages is required.')
      }
      runtime.bindImagePublisher((sessionId, payloads, signal) =>
        ws.publishToolImages(sessionId, payloads, signal),
      )
    },
    answer: (params) => broker.answer(params),
    pending: () => broker.pending(),
    dismissAll: () => broker.dismissAll(),
    getCapabilities: () => runtime.getCapabilities(),
    broker,
    close() {
      if (closing !== undefined) return closing
      consent.revoke()
      if (ownsBroker) broker.close()
      closing = runtime.close()
      return closing
    },
  }
}

/**
 * Per-workspace controlled computer-use service. Shares the Desktop prompt
 * broker with the read-only service, binds its own separate grants file and
 * keeps its own runtime/native lifecycle so observation and control never share
 * opaque handles or saved application decisions.
 */
export async function createDesktopComputerUseControl({
  workspace,
  home,
  emit,
  native,
  nativeFactory,
  grantsPath,
  broker: sharedBroker,
} = {}) {
  const broker = sharedBroker ?? createComputerUseBroker(emit)
  const ownsBroker = sharedBroker === undefined
  const file = grantsPath ?? computerUseControlGrantsPath({ workspace, home })
  let runtime
  try {
    runtime = await createDesktopControlledComputerUseRuntime({
      ...(native === undefined ? {} : { native }),
      ...(nativeFactory === undefined ? {} : { nativeFactory }),
      grants: file,
      presentApplicationDecision: (request) =>
        broker.requestApplicationDecision(request, { control: true }),
      presentSystemInputDecision: (request) => broker.requestSystemDecision(request),
    })
  } catch (error) {
    if (ownsBroker) broker.close()
    throw error
  }
  const consent = conversationConsent(runtime, broker, true)
  let closing
  return {
    ...consent,
    grantsPath: file,
    grantStatus: () => runtime.getGrantStatus(),
    getCapabilities: () => runtime.getCapabilities(),
    /** Bind the open workspace as the trusted screenshot image publisher. */
    bindWorkspace(ws) {
      if (closing !== undefined) throw new Error('The computer-use control service is closed.')
      if (!ws || typeof ws.publishToolImages !== 'function') {
        throw new TypeError('A local workspace with publishToolImages is required.')
      }
      runtime.bindImagePublisher((sessionId, payloads, signal) =>
        ws.publishToolImages(sessionId, payloads, signal),
      )
    },
    answer: (params) => broker.answer(params),
    pending: () => broker.pending(),
    dismissAll: () => broker.dismissAll(),
    broker,
    close() {
      if (closing !== undefined) return closing
      consent.revoke()
      if (ownsBroker) broker.close()
      closing = runtime.close()
      return closing
    },
  }
}

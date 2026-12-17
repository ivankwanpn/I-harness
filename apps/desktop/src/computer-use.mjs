import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {
  COMPUTER_USE_EXTENSION_METADATA,
  READ_ONLY_OBSERVE_ACTIONS,
  createDesktopComputerUseRuntime,
} from '@ih-neo/computer-use-runtime'
import { localFailure } from '@ih-neo/local-session'

const DECISIONS = new Set(['allow', 'allow-always', 'deny', 'deny-always', 'dismissed'])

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

/** Persistent saved application decisions for a workspace, under the Neo state root. */
export function computerUseGrantsPath({ workspace, home } = {}) {
  if (typeof workspace !== 'string' || workspace.trim().length === 0) {
    throw new TypeError('A workspace path is required for computer-use grants.')
  }
  const stateRoot = path.resolve(home || process.env.IH_NEO_HOME || path.join(os.homedir(), '.ih-neo'))
  const resolved = path.resolve(workspace)
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  const workspaceKey = createHash('sha256')
    .update(JSON.stringify(['ih-neo/computer-use/v1', normalized]))
    .digest('hex')
  return path.join(stateRoot, 'computer-use', workspaceKey, 'grants.json')
}

export function isComputerUseDecision(value) {
  return typeof value === 'string' && DECISIONS.has(value)
}

/**
 * Prompt broker between the read-only runtime presenter and the Desktop
 * renderer. It never answers by itself: every request stays pending until an
 * explicit decision arrives for its random requestId, and closing rejects all
 * pending prompts as dismissed. Pending prompts can be replayed for the active
 * workspace view after a renderer reload; the router allows only that view to
 * call answer.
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
    /** Runtime presenter: resolves only with an exact decision literal or 'deny'. */
    requestApplicationDecision(request) {
      if (closed) return Promise.resolve('deny')
      const requestId = typeof request?.requestId === 'string' ? request.requestId : ''
      const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
      if (!requestId || !sessionId || pending.has(requestId)) return Promise.resolve('deny')
      const executablePaths = Object.freeze(
        (Array.isArray(request.executablePaths) ? request.executablePaths : []).filter(
          (value) => typeof value === 'string',
        ),
      )
      const item = Object.freeze({
        requestId,
        sessionId,
        name: typeof request.name === 'string' && request.name ? request.name : '(unnamed application)',
        executablePaths,
        actions: READ_ONLY_OBSERVE_ACTIONS,
        readOnly: true,
      })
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
      if (sessionId !== undefined && sessionId !== entry.item.sessionId) {
        throw localFailure('COMPUTER_USE_REQUEST_UNKNOWN', 'This computer-use request is no longer pending.')
      }
      if (!isComputerUseDecision(decision)) {
        throw localFailure('INVALID_ARGUMENT', 'Choose allow, allow-always, deny, deny-always or dismissed.')
      }
      settle(entry, decision)
      return { requestId, sessionId: entry.item.sessionId }
    },
    /** Pending prompts for replay; only sanitized display data is exposed. */
    pending() {
      return [...pending.values()].map((entry) => entry.item)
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
} = {}) {
  const broker = createComputerUseBroker(emit)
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
    broker.close()
    throw error
  }
  let closing
  return {
    toolPackage: runtime.toolPackage,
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
    revoke: () => runtime.revoke(),
    dismissAll: () => broker.dismissAll(),
    getCapabilities: () => runtime.getCapabilities(),
    close() {
      if (closing !== undefined) return closing
      broker.close()
      closing = runtime.close()
      return closing
    },
  }
}

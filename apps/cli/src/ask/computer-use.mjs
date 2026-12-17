import { createInterface as defaultCreateInterface } from 'node:readline/promises'
import { localFailure } from '@ih-neo/local-session'

export const COMPUTER_USE_READ_MODE = 'read'
export const COMPUTER_USE_CONTROL_MODE = 'control'

export const computerUseAskHelp =
  '--computer-use read|control (ask only) explicitly opts this ask run into computer-use for this session only; nothing is saved. Both modes require an interactive terminal (TTY stdin and stderr). Default: off.\n' +
  '  read enables read-only computer-use observation for this run: list or find applications and windows, read accessibility text, and capture window screenshots as model images. No input actions are offered; screenshots may be sent to the model and screen contents may be sensitive. Each new application is asked on stderr and allowed for this ask session only.\n' +
  '  control enables desktop control in addition to observation: after consent, the model may move the mouse, click, drag, scroll, type text and press keys, use UIA actions, and show or activate windows. Each new application is asked on stderr and allowed for this ask session only; system keyboard and mouse input is asked once separately; every control tool call is confirmed individually, and other non-read tools may also prompt. Screenshots may be sent to the model and screen contents or desktop actions may be sensitive.'

/**
 * Validate the explicit ask option. Returns undefined when absent, 'read' or
 * 'control' when valid, and throws with the caller-provided help otherwise.
 * There is no environment-variable fallback: the flag is the only opt-in.
 */
export function resolveComputerUseMode({ command, value, help = computerUseAskHelp } = {}) {
  if (value === undefined) return undefined
  if (
    command !== 'ask' ||
    (value !== COMPUTER_USE_READ_MODE && value !== COMPUTER_USE_CONTROL_MODE)
  ) {
    throw localFailure('INVALID_ARGUMENT', help)
  }
  return value
}

/**
 * Options passed to target.execute for an ask invocation. Only a control
 * preparation installs the terminal per-call approval callback; read and
 * default runs receive no requestApproval option.
 */
export function computerUseExecutionOptions(computerUse) {
  if (
    computerUse?.mode !== COMPUTER_USE_CONTROL_MODE ||
    computerUse.approvalMode !== 'ask-changes' ||
    typeof computerUse.requestApproval !== 'function'
  ) {
    return {}
  }
  return { requestApproval: computerUse.requestApproval }
}

/**
 * Approval policy passed to submit for a new ask input. Only a control
 * preparation asks for 'ask-changes'; read and default runs leave the policy
 * unchanged (undefined).
 */
export function computerUseSubmitApproval(computerUse) {
  return computerUse?.mode === COMPUTER_USE_CONTROL_MODE &&
    computerUse.approvalMode === 'ask-changes'
    ? 'ask-changes'
    : undefined
}

/** Fixed operator warning for a failed release of held system input during cleanup. */
export const COMPUTER_USE_INPUT_RELEASE_FAILED_MESSAGE =
  'The Windows worker could not confirm releasing held input during disposal; keys or buttons may remain pressed.'

/**
 * Safely format a computer-use runtime cleanup failure. Only the exact
 * INPUT_RELEASE_FAILED code selects its fixed warning; every other error uses
 * a fixed generic sentence. Raw error messages, causes, arguments, getter
 * output and control characters are never included.
 */
export function formatComputerUseCleanupFailure(error) {
  let code
  try {
    code = error?.code
  } catch {
    code = undefined
  }
  if (code === 'INPUT_RELEASE_FAILED') {
    return (
      '[computer-use] cleanup failed: INPUT_RELEASE_FAILED · ' +
      COMPUTER_USE_INPUT_RELEASE_FAILED_MESSAGE
    )
  }
  return '[computer-use] cleanup failed: The computer-use runtime could not be closed cleanly; desktop input state may be unknown.'
}

/**
 * Write one sanitized cleanup failure line to stderr. Reporting failures are
 * swallowed so they can never replace the original ask or cleanup error.
 */
export function reportComputerUseCleanupFailure(error, { stderr = process.stderr } = {}) {
  const line = formatComputerUseCleanupFailure(error)
  try {
    if (typeof stderr?.write === 'function') stderr.write(line + '\n')
  } catch {
    // Best effort only: the caller still preserves the original error.
  }
  return line
}

/**
 * Close a prepared computer-use runtime without losing failures.
 * - When the ask already failed, report the cleanup failure safely on stderr
 *   and let the original ask error propagate.
 * - When the ask succeeded, report the cleanup failure and rethrow it so the
 *   command still fails with the close error.
 */
export async function closeAskComputerUse(
  computerUse,
  { failed = false, stderr = process.stderr } = {},
) {
  if (computerUse === undefined) return
  try {
    await computerUse.close()
  } catch (error) {
    reportComputerUseCleanupFailure(error, { stderr })
    if (!failed) throw error
  }
}

function isInteractive(stream) {
  try {
    return stream?.isTTY === true
  } catch {
    return false
  }
}

/**
 * Fail closed before workspace or model work when there is no interactive TTY
 * channel on which to show and answer consent prompts. The wording covers both
 * the read application consent and the control system-input/tool approvals.
 */
export function assertInteractiveComputerUseConsent({
  stdin = process.stdin,
  stderr = process.stderr,
  mode = COMPUTER_USE_READ_MODE,
} = {}) {
  if (!isInteractive(stdin) || !isInteractive(stderr)) {
    throw localFailure(
      'COMPUTER_USE_TTY_REQUIRED',
      mode === COMPUTER_USE_CONTROL_MODE
        ? '--computer-use control requires an interactive terminal (TTY stdin and stderr) so application, system-input and per-call tool approval prompts can be shown and answered. Computer-use is off for this run and no tools were offered.'
        : '--computer-use read requires an interactive terminal (TTY stdin and stderr) so each new application access request can be shown and answered. Computer-use is off for this run and no tools were offered.',
    )
  }
}

const MAX_APPLICATION_NAME = 200
const MAX_EXECUTABLE_PATH = 512
const MAX_EXECUTABLE_PATHS = 16
const MAX_TOOL_NAME = 120
const MAX_TOOL_EFFECT = 40
const MAX_TOOL_ARGUMENTS = 400
const ANSI_ESCAPE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)?|[()][0-2A-Za-z]|[@-_])/g
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g

function displayText(value, maxLength) {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(ANSI_ESCAPE, ' ')
    .replace(CONTROL_OR_BIDI, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const characters = Array.from(cleaned)
  if (characters.length <= maxLength) return cleaned
  return characters.slice(0, maxLength - 1).join('').trimEnd() + '\u2026'
}

function applicationIdentity(info) {
  const name = displayText(info?.name, MAX_APPLICATION_NAME) || '(unnamed application)'
  const rawPaths = Array.isArray(info?.executablePaths) ? info.executablePaths : []
  const paths = []
  for (const raw of rawPaths) {
    if (paths.length >= MAX_EXECUTABLE_PATHS) break
    const cleaned = displayText(raw, MAX_EXECUTABLE_PATH)
    if (cleaned.length > 0 && !paths.some((path) => path.toLowerCase() === cleaned.toLowerCase())) {
      paths.push(cleaned)
    }
  }
  return { name, paths }
}

function finishApplicationPrompt(lines, paths) {
  if (paths.length === 0) lines.push('  Executable: (not reported)')
  else for (const path of paths) lines.push('  Executable: ' + path)
  lines.push('Allow this application for this ask session only? [y/N] ')
  return lines.join('\n')
}

/** Format the read-only terminal consent question. Only the application name and executable paths are shown. */
export function formatApplicationAccessPrompt(info) {
  const { name, paths } = applicationIdentity(info)
  const lines = [
    'Computer-use read-only access request',
    'Screenshots of allowed windows may be sent to the model; screen contents may be sensitive. No input actions are offered.',
    '  Application: ' + name,
  ]
  return finishApplicationPrompt(lines, paths)
}

/**
 * Format the control-mode terminal consent question. It discloses screenshots,
 * desktop input actions and the separate system-input consent up front.
 */
export function formatControlApplicationAccessPrompt(info) {
  const { name, paths } = applicationIdentity(info)
  const lines = [
    'Computer-use control access request',
    'Screenshots of allowed windows may be sent to the model; screen contents may be sensitive.',
    'Allowing this application lets the model request desktop control of it after separate consent: click, drag, scroll, type text, press keys, UIA actions, and window show or activate. System keyboard and mouse input requires a separate consent for this session, and every control tool call is confirmed individually.',
    '  Application: ' + name,
  ]
  return finishApplicationPrompt(lines, paths)
}

/** Format the once-per-session system keyboard and mouse input consent question. */
export function formatSystemInputAccessPrompt() {
  return [
    'Computer-use system-input access request',
    'Allow the model to move the mouse, click, drag, scroll, type text and press keys, and to use UIA actions and window show/activate on this computer for this ask session only?',
    'This is separate from application access and is not saved. Every control tool call is still confirmed individually.',
    'Allow system keyboard and mouse input for this ask session only? [y/N] ',
  ].join('\n')
}

/**
 * Format the per-call tool approval question. The tool name and arguments are
 * sanitized to a bounded single line so untrusted text cannot forge a prompt.
 */
export function formatToolApprovalPrompt(call, effect) {
  const name = displayText(call?.name, MAX_TOOL_NAME) || '(unnamed tool)'
  const effectText = displayText(typeof effect === 'string' ? effect : '', MAX_TOOL_EFFECT) || 'unknown'
  let raw = ''
  try {
    if (typeof call?.argumentsJson === 'string') raw = call.argumentsJson
    else if (call?.arguments !== undefined) raw = JSON.stringify(call.arguments)
  } catch {
    raw = ''
  }
  const args = displayText(raw, MAX_TOOL_ARGUMENTS) || '(no arguments)'
  return [
    'Tool approval required for this ask',
    'Tool: ' + name + ' (' + effectText + ')',
    'Arguments: ' + args,
    'Allow this tool call once? [y/N] ',
  ].join('\n')
}

function isAffirmative(answer) {
  return typeof answer === 'string' && /^y(es)?$/i.test(answer.trim())
}

function isAbortSignal(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function'
  )
}

/**
 * Shared fail-closed terminal question used by application, system-input and
 * tool approvals. Only "y"/"yes" selects allowResult. Explicit "no", blank or
 * any other answer selects denyResult; EOF, Ctrl+C, interface close, stream or
 * question errors and setup failures select dismissResult. An aborted
 * approval or turn signal denies immediately.
 */
function createTerminalResponder({
  input,
  output,
  createInterface,
  allowResult,
  denyResult,
  dismissResult,
}) {
  return async function ask(prompt, { signal, contextSignal } = {}) {
    const signals = []
    for (const candidate of [signal, contextSignal]) {
      if (isAbortSignal(candidate) && !signals.includes(candidate)) signals.push(candidate)
    }
    if (signals.some((candidate) => candidate.aborted)) return denyResult
    let rl
    try {
      rl = createInterface({
        input,
        output,
        terminal: isInteractive(input),
        crlfDelay: Infinity,
      })
    } catch {
      return dismissResult
    }
    if (rl === null || typeof rl !== 'object' || typeof rl.question !== 'function') {
      return dismissResult
    }
    return await new Promise((resolve) => {
      let settled = false
      const cleanups = []
      function finish(result) {
        if (settled) return
        settled = true
        for (const cleanup of cleanups.splice(0)) {
          try {
            cleanup()
          } catch {
            // Listener cleanup is best effort; the prompt is already settled.
          }
        }
        try {
          rl.close()
        } catch {
          // A failing close must not turn a denial into an allowance.
        }
        resolve(result)
      }
      const onDismiss = () => finish(dismissResult)
      const onAbort = () => finish(denyResult)
      try {
        if (typeof rl.once === 'function') {
          for (const [event, listener] of [
            ['SIGINT', onDismiss],
            ['close', onDismiss],
            ['error', onDismiss],
          ]) {
            rl.once(event, listener)
            cleanups.push(() => {
              if (typeof rl.off === 'function') rl.off(event, listener)
              else if (typeof rl.removeListener === 'function') rl.removeListener(event, listener)
            })
          }
        }
        for (const candidate of signals) {
          candidate.addEventListener('abort', onAbort, { once: true })
          cleanups.push(() => candidate.removeEventListener?.('abort', onAbort))
        }
        const questionSignal = signal ?? contextSignal
        const answer = isAbortSignal(questionSignal)
          ? rl.question(prompt, { signal: questionSignal })
          : rl.question(prompt)
        Promise.resolve(answer).then(
          (value) => finish(isAffirmative(value) ? allowResult : denyResult),
          () => finish(dismissResult),
        )
      } catch {
        finish(dismissResult)
      }
    })
  }
}

/**
 * Terminal presenter for per-application consent.
 *
 * Only "yes"/"y" (case-insensitive) allows the application for this ask
 * session; blank, no, anything else, EOF, closed input, Ctrl+C (SIGINT) and
 * errors deny. There is no "always allow" choice and nothing is persisted.
 * The injected interface factory exists for unit tests; production uses
 * node:readline/promises over the provided input and output streams.
 */
export function createTerminalApplicationAccessPresenter({
  input = process.stdin,
  output = process.stderr,
  mode = COMPUTER_USE_READ_MODE,
  createInterface = defaultCreateInterface,
} = {}) {
  if (mode !== COMPUTER_USE_READ_MODE && mode !== COMPUTER_USE_CONTROL_MODE) {
    throw new TypeError('mode must be read or control.')
  }
  const format =
    mode === COMPUTER_USE_CONTROL_MODE
      ? formatControlApplicationAccessPrompt
      : formatApplicationAccessPrompt
  const ask = createTerminalResponder({
    input,
    output,
    createInterface,
    allowResult: true,
    denyResult: false,
    dismissResult: false,
  })
  return async function presentApplicationAccess(info) {
    return await ask(format(info))
  }
}

/**
 * Terminal presenter for the once-per-session system keyboard and mouse input
 * consent. The runtime caches the answer for the session and maps only the
 * exact "granted" result to system-input access.
 */
export function createTerminalSystemInputAccessPresenter({
  input = process.stdin,
  output = process.stderr,
  createInterface = defaultCreateInterface,
} = {}) {
  const ask = createTerminalResponder({
    input,
    output,
    createInterface,
    allowResult: 'granted',
    denyResult: 'denied',
    dismissResult: 'dismissed',
  })
  return async function presentSystemInputAccess() {
    return await ask(formatSystemInputAccessPrompt())
  }
}

function approvalSignalFrom(args) {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    if (isAbortSignal(args[index])) return args[index]
  }
  return undefined
}

/**
 * Terminal per-call tool approval callback for controlled ask runs. Every
 * invocation prompts, regardless of the approval policy or whether the same
 * tool was allowed earlier. Only an explicit yes allows this single call.
 */
export function createTerminalToolApproval({
  input = process.stdin,
  output = process.stderr,
  createInterface = defaultCreateInterface,
} = {}) {
  const ask = createTerminalResponder({
    input,
    output,
    createInterface,
    allowResult: 'allow',
    denyResult: 'deny',
    dismissResult: 'deny',
  })
  return async function requestApproval(call, ctx, effect, ...args) {
    let contextSignal
    try {
      contextSignal = ctx?.signal
    } catch {
      contextSignal = undefined
    }
    const signal = approvalSignalFrom(args) ?? contextSignal
    if (signal?.aborted === true || contextSignal?.aborted === true) return 'deny'
    return await ask(formatToolApprovalPrompt(call, effect), { signal, contextSignal })
  }
}

/**
 * Prepare the explicit CLI runtime for one ask invocation.
 * Returns undefined when no mode is requested (default off), without checking
 * TTY state or loading the runtime package. For mode 'read' it requires an
 * interactive TTY and returns the filtered read-only tool package for
 * localWorkspace. For mode 'control' it additionally installs the terminal
 * system-input presenter and returns the per-call requestApproval callback
 * with approvalMode 'ask-changes'. The caller must invoke close() in a finally
 * block.
 */
export async function prepareAskComputerUse({
  mode,
  stdin = process.stdin,
  stderr = process.stderr,
  createRuntime,
  native,
  nativeFactory,
  presentApplicationAccess,
  presentSystemInputAccess,
  requestApproval,
} = {}) {
  if (mode === undefined) return undefined
  if (mode !== COMPUTER_USE_READ_MODE && mode !== COMPUTER_USE_CONTROL_MODE) {
    throw localFailure('INVALID_ARGUMENT', computerUseAskHelp)
  }
  const control = mode === COMPUTER_USE_CONTROL_MODE
  assertInteractiveComputerUseConsent({ stdin, stderr, mode })
  if (createRuntime !== undefined && typeof createRuntime !== 'function') {
    throw new TypeError('createRuntime must be a function when provided.')
  }
  if (presentApplicationAccess !== undefined && typeof presentApplicationAccess !== 'function') {
    throw new TypeError('presentApplicationAccess must be a function when provided.')
  }
  if (nativeFactory !== undefined && typeof nativeFactory !== 'function') {
    throw new TypeError('nativeFactory must be a function when provided.')
  }
  if (control && presentSystemInputAccess !== undefined && typeof presentSystemInputAccess !== 'function') {
    throw new TypeError('presentSystemInputAccess must be a function when provided.')
  }
  if (control && requestApproval !== undefined && typeof requestApproval !== 'function') {
    throw new TypeError('requestApproval must be a function when provided.')
  }
  let runtime
  try {
    const applicationPresenter =
      presentApplicationAccess ??
      createTerminalApplicationAccessPresenter({ input: stdin, output: stderr, mode })
    let approval
    let systemInputPresenter
    if (control) {
      systemInputPresenter =
        presentSystemInputAccess ??
        createTerminalSystemInputAccessPresenter({ input: stdin, output: stderr })
      approval = requestApproval ?? createTerminalToolApproval({ input: stdin, output: stderr })
    }
    if (createRuntime !== undefined) {
      runtime = await createRuntime({
        ...(native === undefined ? {} : { native }),
        ...(nativeFactory === undefined ? {} : { nativeFactory }),
        presentApplicationAccess: applicationPresenter,
        ...(control ? { presentSystemInputAccess: systemInputPresenter } : {}),
      })
    } else {
      // Load the runtime, host, core and Windows provider only for an explicit
      // opt-in invocation. The default ask path never imports this package.
      const runtimeModule = await import('@ih-neo/computer-use-runtime')
      if (control) {
        if (typeof runtimeModule.createControlledComputerUseRuntime !== 'function') {
          throw new Error(
            'The computer-use runtime package does not provide createControlledComputerUseRuntime for control mode.',
          )
        }
        runtime = runtimeModule.createControlledComputerUseRuntime({
          ...(native === undefined ? {} : { native }),
          ...(nativeFactory === undefined ? {} : { nativeFactory }),
          presentApplicationAccess: applicationPresenter,
          presentSystemInputAccess: systemInputPresenter,
        })
      } else {
        runtime = runtimeModule.createReadOnlyComputerUseRuntime({
          ...(native === undefined ? {} : { native }),
          ...(nativeFactory === undefined ? {} : { nativeFactory }),
          presentApplicationAccess: applicationPresenter,
        })
      }
    }
    if (
      runtime === null ||
      typeof runtime !== 'object' ||
      runtime.enabled !== true ||
      runtime.toolPackage === undefined ||
      typeof runtime.bindImagePublisher !== 'function' ||
      typeof runtime.close !== 'function'
    ) {
      throw new Error(
        control
          ? 'The computer-use runtime did not provide an enabled controlled tool package.'
          : 'The computer-use runtime did not provide an enabled read-only tool package.',
      )
    }
    if (control) {
      stderr.write(
        '[computer-use] control enabled for this ask. Application access and system keyboard/mouse input are requested for this run only; every control tool call requires separate confirmation on stderr. Screenshots may be sent to the model; screen contents and desktop actions may be sensitive.\n',
      )
    } else {
      stderr.write(
        '[computer-use] read-only observation enabled for this ask. Application access is requested for this run only; no input tools; screenshots may be sent to the model. Screen contents may be sensitive.\n',
      )
    }
    const toolPackages = Object.freeze([runtime.toolPackage])
    let closed = false
    return {
      mode,
      runtime,
      toolPackages,
      ...(control ? { approvalMode: 'ask-changes', requestApproval: approval } : {}),
      /** Bind the opened workspace as the trusted screenshot image publisher. */
      bindWorkspace(ws) {
        if (closed) throw new Error('The computer-use runtime is closed.')
        if (!ws || typeof ws.publishToolImages !== 'function') {
          throw new TypeError('A local workspace with publishToolImages is required.')
        }
        runtime.bindImagePublisher((sessionId, payloads, signal) =>
          ws.publishToolImages(sessionId, payloads, signal),
        )
      },
      async close() {
        if (closed) return
        closed = true
        await runtime.close()
      },
    }
  } catch (error) {
    if (runtime !== undefined && typeof runtime.close === 'function') {
      try {
        await runtime.close()
      } catch {
        // Preserve the original setup failure.
      }
    }
    throw error
  }
}

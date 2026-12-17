import { createInterface as defaultCreateInterface } from 'node:readline/promises'
import { localFailure } from '@ih-neo/local-session'

export const COMPUTER_USE_READ_MODE = 'read'

export const computerUseAskHelp =
  '--computer-use read (ask only) explicitly enables read-only computer-use observation for this run: list or find applications and windows, read accessibility text, and capture window screenshots as model images. ' +
  'It requires an interactive terminal; each new application is asked on stderr and allowed for this ask session only. ' +
  'No input actions are offered; screenshots may be sent to the model and screen contents may be sensitive. Default: off.'

/**
 * Validate the explicit ask option. Returns undefined when absent, 'read' when
 * valid, and throws with the caller-provided help otherwise. There is no
 * environment-variable fallback: the flag is the only opt-in.
 */
export function resolveComputerUseMode({ command, value, help = computerUseAskHelp } = {}) {
  if (value === undefined) return undefined
  if (command !== 'ask' || value !== COMPUTER_USE_READ_MODE) {
    throw localFailure('INVALID_ARGUMENT', help)
  }
  return COMPUTER_USE_READ_MODE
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
 * channel on which to show and answer per-application consent prompts.
 */
export function assertInteractiveComputerUseConsent({ stdin = process.stdin, stderr = process.stderr } = {}) {
  if (!isInteractive(stdin) || !isInteractive(stderr)) {
    throw localFailure(
      'COMPUTER_USE_TTY_REQUIRED',
      '--computer-use read requires an interactive terminal (TTY stdin and stderr) so each new application access request can be shown and answered. Computer-use is off for this run and no tools were offered.',
    )
  }
}

const MAX_APPLICATION_NAME = 200
const MAX_EXECUTABLE_PATH = 512
const MAX_EXECUTABLE_PATHS = 16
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

/** Format the terminal consent question. Only the application name and executable paths are shown. */
export function formatApplicationAccessPrompt(info) {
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
  const lines = [
    'Computer-use read-only access request',
    'Screenshots of allowed windows may be sent to the model; screen contents may be sensitive. No input actions are offered.',
    '  Application: ' + name,
  ]
  if (paths.length === 0) lines.push('  Executable: (not reported)')
  else for (const path of paths) lines.push('  Executable: ' + path)
  lines.push('Allow this application for this ask session only? [y/N] ')
  return lines.join('\n')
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
  createInterface = defaultCreateInterface,
} = {}) {
  return async function presentApplicationAccess(info) {
    let rl
    try {
      rl = createInterface({
        input,
        output,
        terminal: isInteractive(input),
        crlfDelay: Infinity,
      })
    } catch {
      return false
    }
    if (rl === null || typeof rl !== 'object' || typeof rl.question !== 'function') return false
    return await new Promise((resolve) => {
      let settled = false
      const remove = (event, listener) => {
        try {
          if (typeof rl.off === 'function') rl.off(event, listener)
          else if (typeof rl.removeListener === 'function') rl.removeListener(event, listener)
        } catch {
          // Listener cleanup is best effort; the prompt is already settled.
        }
      }
      const onSigint = () => finish(false)
      const onClose = () => finish(false)
      const onError = () => finish(false)
      function finish(allowed) {
        if (settled) return
        settled = true
        remove('SIGINT', onSigint)
        remove('close', onClose)
        remove('error', onError)
        try {
          rl.close()
        } catch {
          // A failing close must not turn a denial into an allowance.
        }
        resolve(allowed === true)
      }
      try {
        if (typeof rl.once === 'function') {
          rl.once('SIGINT', onSigint)
          rl.once('close', onClose)
          rl.once('error', onError)
        }
        Promise.resolve(rl.question(formatApplicationAccessPrompt(info))).then(
          (answer) => finish(typeof answer === 'string' && /^y(es)?$/i.test(answer.trim())),
          () => finish(false),
        )
      } catch {
        finish(false)
      }
    })
  }
}

/**
 * Prepare the explicit read-only CLI runtime for one ask invocation.
 * Returns undefined when no mode is requested (default off), without checking
 * TTY state or loading the runtime package. For mode 'read' it requires an
 * interactive TTY and returns the filtered tool package for localWorkspace.
 * The caller must invoke close() in a finally block.
 */
export async function prepareAskComputerUse({
  mode,
  stdin = process.stdin,
  stderr = process.stderr,
  createRuntime,
  native,
  nativeFactory,
  presentApplicationAccess,
} = {}) {
  if (mode === undefined) return undefined
  if (mode !== COMPUTER_USE_READ_MODE) throw localFailure('INVALID_ARGUMENT', computerUseAskHelp)
  assertInteractiveComputerUseConsent({ stdin, stderr })
  if (createRuntime !== undefined && typeof createRuntime !== 'function') {
    throw new TypeError('createRuntime must be a function when provided.')
  }
  if (presentApplicationAccess !== undefined && typeof presentApplicationAccess !== 'function') {
    throw new TypeError('presentApplicationAccess must be a function when provided.')
  }
  if (nativeFactory !== undefined && typeof nativeFactory !== 'function') {
    throw new TypeError('nativeFactory must be a function when provided.')
  }
  let runtime
  try {
    const presenter =
      presentApplicationAccess ??
      createTerminalApplicationAccessPresenter({ input: stdin, output: stderr })
    if (createRuntime !== undefined) {
      runtime = await createRuntime({
        ...(native === undefined ? {} : { native }),
        ...(nativeFactory === undefined ? {} : { nativeFactory }),
        presentApplicationAccess: presenter,
      })
    } else {
      // Load the runtime, host, core and Windows provider only for an explicit
      // opt-in invocation. The default ask path never imports this package.
      const { createReadOnlyComputerUseRuntime } = await import('@ih-neo/computer-use-runtime')
      runtime = createReadOnlyComputerUseRuntime({
        ...(native === undefined ? {} : { native }),
        ...(nativeFactory === undefined ? {} : { nativeFactory }),
        presentApplicationAccess: presenter,
      })
    }
    if (
      runtime === null ||
      typeof runtime !== 'object' ||
      runtime.enabled !== true ||
      runtime.toolPackage === undefined ||
      typeof runtime.bindImagePublisher !== 'function' ||
      typeof runtime.close !== 'function'
    ) {
      throw new Error('The computer-use runtime did not provide an enabled read-only tool package.')
    }
    stderr.write(
      '[computer-use] read-only observation enabled for this ask. Application access is requested for this run only; no input tools; screenshots may be sent to the model. Screen contents may be sensitive.\n',
    )
    const toolPackages = Object.freeze([runtime.toolPackage])
    let closed = false
    return {
      mode: COMPUTER_USE_READ_MODE,
      runtime,
      toolPackages,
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

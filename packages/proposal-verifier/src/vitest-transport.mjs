import { spawn } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { isVitestRelativePath } from './vitest-path.mjs'
import { vitestError } from './vitest-platform.mjs'

const maxRequestBytes = 64 * 1024
const maxProtocolBytes = 128 * 1024
// Allow both of the guest's 2 KiB preview windows plus the omission marker.
const maxPreviewBytes = 8 * 1024
const reasons = new Set([
  'natural-exit',
  'stopped-before-start',
  'stopped',
  'timeout',
  'output-limit',
  'unconfirmed',
])
const boundedText = (value, limit) => typeof value === 'string' && Buffer.byteLength(value) <= limit
const coordinate = (value) => Number.isSafeInteger(value) && value > 0

/** @returns {import('./vitest-run.mjs').VitestVerificationFailure[]} */
function readFailures(value) {
  if (!Array.isArray(value)) return []
  const failures = []
  for (const entry of value.slice(0, 8)) {
    if (!boundedText(entry?.name, 512) || !boundedText(entry?.message, 1024)) continue
    const { name, message, file, line, column } = entry
    const failure = { name, message }
    if (['test', 'suite', 'process'].includes(entry.level)) failure.level = entry.level
    if (isVitestRelativePath(file) && !/(?:^|\/)node_modules(?:\/|$)/i.test(file)) {
      failure.file = file
      if (coordinate(line)) {
        failure.line = line
        if (coordinate(column)) failure.column = column
      }
    }
    failures.push(failure)
  }
  return failures
}

function readOutputPreview(value) {
  if (!Array.isArray(value)) return []
  let remaining = maxPreviewBytes
  return value.slice(0, 4).filter((text) => {
    if (!boundedText(text, remaining)) return false
    remaining -= Buffer.byteLength(text)
    return true
  })
}

const nodeArch = new Set([
  'arm',
  'arm64',
  'ia32',
  'loong64',
  'mips',
  'mipsel',
  'ppc64',
  'riscv64',
  's390x',
  'x64',
])
const nodeVersion = /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function validProfile(value, identity) {
  return (
    value?.runtimeSha256 === identity.runtimeSha256 &&
    value.platform === 'linux' &&
    nodeArch.has(value.arch) &&
    boundedText(value.version, 128) &&
    nodeVersion.test(value.version) &&
    boundedText(value.modules, 10) &&
    /^[1-9]\d*$/.test(value.modules) &&
    ['glibc', 'musl', 'unknown'].includes(value.libc) &&
    (value.libc === 'unknown' || !identity.allowedLibc || identity.allowedLibc.includes(value.libc)) &&
    Object.keys(value).length === 6
  )
}

function matchesIdentity(message, identity) {
  return Object.entries(identity).every(([key, value]) => {
    const observed = message[key]
    if (key === 'limits') return isDeepStrictEqual(value, observed)
    return Array.isArray(value)
      ? Array.isArray(observed) &&
          observed.length === value.length &&
          value.every((item, i) => item === observed[i])
      : value === observed
  })
}

export function runVitestGuest(binding, identity, archives, signal, onStage, scriptOutput, session) {
  const request =
    JSON.stringify({ ...identity, ...archives, ...session?.packet, runtime: binding.runtime }) + '\n'
  const probe = archives === null
  const terminalIdentity = probe
    ? identity
    : {
        ...identity,
        sourceSha256: archives.source.sha256,
        ...(!scriptOutput && { dependencySha256: archives.dependencies.sha256 }),
      }
  if (Buffer.byteLength(request) > maxRequestBytes)
    throw vitestError('VERIFY_PLAN_INVALID', 'The Vitest verification request is too large.')
  signal.throwIfAborted()
  return new Promise((resolve) => {
    const child = spawn(binding.program, binding.args(identity.runId), {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    let ready = false
    let launched = false
    let sawOutput = false
    let stdoutEof = false
    let stderrEof = false
    let stopRequested = false
    let protocolFault = false
    let transportFault = false
    let exitCode, receipt, refusal, runtimeProfile
    let partial = Buffer.alloc(0)
    let protocolBytes = 0

    function withdraw(sendStop) {
      session?.revoke()
      if (!child.stdin.destroyed && !child.stdin.writableEnded)
        child.stdin.end(sendStop ? 'stop\n' : undefined)
    }
    function stop() {
      stopRequested = true
      // Before ready, use EOF so the stop cannot be consumed by the request reader's read-ahead.
      withdraw(ready)
    }
    function bad() {
      protocolFault = true
      withdraw(false)
    }
    function notify(stage) {
      try {
        onStage?.(stage, identity.runId)
      } catch {
        /* Observer errors must leave the receipt and shutdown protocol intact. */
      }
    }
    function accept(message, frameBytes) {
      if (!message || typeof message !== 'object' || receipt || refusal) return false
      if (scriptOutput && message.kind !== 'chunk' && !scriptOutput.charge(frameBytes)) return false
      if (message.kind === 'error') {
        if (message.runId !== identity.runId && (ready || message.runId != null)) return false
        // A runtime refusal can only come from preflight, before the test process exists.
        if (typeof message.code === 'string' && message.code.startsWith('VERIFY_RUNTIME_')) {
          if (!ready || launched) return false
          if (message.code === 'VERIFY_RUNTIME_PROBE_STOPPED' && !probe) return false
          if (
            message.code === 'VERIFY_RUNTIME_LIBC_MISMATCH' &&
            (!identity.allowedLibc || ['glibc', 'musl'].every((libc) => identity.allowedLibc.includes(libc)))
          )
            return false
        }
        refusal =
          typeof message.code === 'string' && /^VERIFY_[A-Z0-9_]{1,56}$/.test(message.code)
            ? message.code
            : 'VERIFY_GUEST_FAILED'
        withdraw(false)
        return true
      }
      if (message.runId !== identity.runId) return false
      if (message.kind === 'ready' && !ready) {
        ready = true
      } else if (probe) {
        if (
          !ready ||
          message.kind !== 'receipt' ||
          !matchesIdentity(message, terminalIdentity) ||
          message.treeDrained !== true ||
          !validProfile(message.runtimeProfile, identity) ||
          Object.keys(message).length !== 6
        )
          return false
        receipt = message
      } else if (message.kind === 'launched' && ready && !launched) {
        if (!validProfile(message.runtimeProfile, identity) || (session && !session.launched(message)))
          return false
        runtimeProfile = message.runtimeProfile
        launched = true
        notify('launched')
        if (!stopRequested && !signal.aborted) session?.open(child.stdin)
      } else if (
        session &&
        launched &&
        exitCode === undefined &&
        (message.kind === 'inputAck' || message.kind === 'inputRejected')
      ) {
        return session.acknowledge(message)
      } else if (message.kind === 'output' && launched && !sawOutput) {
        sawOutput = true
        if (exitCode === undefined) notify('output')
      } else if (message.kind === 'chunk' && launched && sawOutput && scriptOutput) {
        return scriptOutput.append(message, frameBytes)
      } else if (
        message.kind === 'exited' &&
        launched &&
        exitCode === undefined &&
        Number.isSafeInteger(message.exitCode)
      ) {
        exitCode = message.exitCode
        session?.revoke()
        notify('draining')
      } else if (
        message.kind === 'receipt' &&
        ready &&
        reasons.has(message.reason) &&
        matchesIdentity(message, terminalIdentity) &&
        Object.hasOwn(message, 'allowedLibc') === Object.hasOwn(identity, 'allowedLibc')
      ) {
        if (launched) {
          if (
            !validProfile(message.runtimeProfile, identity) ||
            !matchesIdentity(message.runtimeProfile, runtimeProfile) ||
            message.reason === 'stopped-before-start' ||
            exitCode === undefined ||
            message.exitCode !== exitCode
          )
            return false
        } else if (
          message.exitCode !== null ||
          message.summary !== (scriptOutput ? undefined : null) ||
          Object.hasOwn(message, 'runtimeProfile') ||
          !['stopped-before-start', 'timeout'].includes(message.reason)
        )
          return false
        if (scriptOutput) {
          if (session && !session.confirmed(message)) return false
          if (!scriptOutput.finish(message, launched, sawOutput)) return false
          receipt = message
          return true
        }
        receipt = {
          ...message,
          failures: readFailures(message.failures),
          outputPreview: readOutputPreview(message.outputPreview),
          stderrPreview: boundedText(message.stderrPreview, maxPreviewBytes) ? message.stderrPreview : '',
        }
      } else return false
      return true
    }

    signal.addEventListener('abort', stop, { once: true })
    if (session) {
      child.once('exit', session.revoke)
      child.stdin.once('close', session.revoke)
      child.stdout.once('close', session.revoke)
    }
    child.stdin.on('error', () => {
      session?.revoke()
      /* EPIPE is possible when withdrawal races guest exit. The receipt and close settle the run. */
    })
    child.stdout.on('error', bad).on('end', () => {
      session?.revoke()
      stdoutEof = true
    })
    // Native launcher stderr can contain host paths and arguments. Drain it without retaining it.
    child.stderr
      .on('error', bad)
      .on('end', () => {
        stderrEof = true
      })
      .resume()
    child.stdout.on('data', (chunk) => {
      if (protocolFault) return
      if (!scriptOutput) {
        protocolBytes += chunk.length
        if (protocolBytes > maxProtocolBytes) return bad()
      }
      const data = partial.length ? Buffer.concat([partial, chunk]) : chunk
      let start = 0
      for (let end; (end = data.indexOf(10, start)) !== -1; start = end + 1) {
        try {
          if (scriptOutput && end - start > maxProtocolBytes) return bad()
          const message = JSON.parse(decoder.decode(data.subarray(start, end)))
          if (!accept(message, end - start + 1)) return bad()
        } catch {
          return bad()
        }
      }
      partial = data.subarray(start)
      if (scriptOutput && partial.length > maxProtocolBytes) bad()
    })
    child.on('error', () => {
      transportFault = true
      withdraw(false)
    })
    child.once('close', (code, exitSignal) => {
      session?.revoke()
      signal.removeEventListener('abort', stop)
      const cleanProtocol = !protocolFault && partial.length === 0 && stdoutEof && stderrEof
      const cleanExit = exitSignal === null && !transportFault && cleanProtocol
      const accepted = code === 0 && cleanExit && receipt
      let diagnostic
      if (!accepted) {
        diagnostic = cleanExit && code === 1 && refusal ? refusal : 'VERIFY_RECEIPT_MISSING'
        if (!refusal && !ready && code !== 0) diagnostic = 'VERIFY_SUPERVISOR_UNAVAILABLE'
        if (protocolFault || (partial.length > 0 && stdoutEof) || (refusal && code === 0))
          diagnostic = 'VERIFY_PROTOCOL_INVALID'
      }
      resolve({
        receipt: accepted || null,
        exitCode,
        transportExit: { code: code ?? null, signal: exitSignal ?? null },
        launched,
        stopRequested,
        diagnostic,
      })
    })
    child.stdin.write(request)
    if (signal.aborted) stop()
  })
}

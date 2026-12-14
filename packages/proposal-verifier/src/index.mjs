import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mapVerificationPaths, verificationScope } from './vitest-platform.mjs'

export { SHELL_COMMAND_LIMITS, runShellCommand } from './shell-command.mjs'
/** @typedef {import('./shell-command.mjs').ShellTarget} ShellTarget */
/** @typedef {import('./shell-command.mjs').ShellCommandPlan} ShellCommandPlan */
/** @typedef {import('./shell-command.mjs').ShellCommandEvent} ShellCommandEvent */
/** @typedef {import('./shell-command.mjs').ShellCommandReceipt} ShellCommandReceipt */
/** @typedef {import('./shell-command.mjs').ShellInputRequest} ShellInputRequest */
/** @typedef {import('./shell-command.mjs').ShellInputAck} ShellInputAck */
/** @typedef {import('./shell-command.mjs').ShellInputPort} ShellInputPort */
/** @typedef {import('./shell-command.mjs').ShellInterpreter} ShellInterpreter */
/** @typedef {import('./shell-command.mjs').ShellIsolation} ShellIsolation */
/** @typedef {import('./shell-command.mjs').ShellLauncher} ShellLauncher */

export { NODE_SCRIPT_LIMITS, runNodeScript } from './node-script.mjs'
/** @typedef {import('./node-script.mjs').NodeScriptPlan} NodeScriptPlan */
/** @typedef {import('./node-script.mjs').NodeScriptEvent} NodeScriptEvent */
/** @typedef {import('./node-script.mjs').NodeScriptStream} NodeScriptStream */
/** @typedef {import('./node-script.mjs').NodeScriptReceipt} NodeScriptReceipt */

export {
  judgeVitestRun,
  probeVitestRuntime,
  runVitestVerification,
  supportsVitestVersion,
  VITEST_ARCHIVE_LIMITS,
} from './vitest-run.mjs'
/** @typedef {import('./vitest-run.mjs').VitestRuntimeInput} VitestRuntimeInput */
/** @typedef {import('./vitest-run.mjs').VitestRuntimeProfile} VitestRuntimeProfile */
/** @typedef {import('./vitest-run.mjs').VitestVerificationInput} VitestVerificationInput */
/** @typedef {import('./vitest-run.mjs').VitestVerification} VitestVerification */
/** @typedef {import('./vitest-run.mjs').VitestVerificationFailure} VitestVerificationFailure */
/** @typedef {import('./vitest-run.mjs').VitestVerificationStage} VitestVerificationStage */
/** @typedef {import('./vitest-run.mjs').VitestRunObservation} VitestRunObservation */
/** @typedef {import('./vitest-run.mjs').VitestVerificationVerdict} VitestVerificationVerdict */

const guest = fileURLToPath(new URL('./guest.py', import.meta.url))
const recipe = 'node:test-v1'
const failure = (code, message) => Object.assign(new Error(message), { code, publicMessage: message })
const hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const integer = (value) => Number.isSafeInteger(value) && value >= 0

/** An exit code is one observation. Passing requires the test coordinator's summary and both stream EOFs. */
export function judgeRun(observed, stopRequested) {
  if (observed.treeDrained !== true) return 'unconfirmed'
  if (stopRequested || observed.reason === 'stopped' || observed.reason === 'stopped-before-start')
    return 'stopped'
  if (observed.reason === 'timeout' || observed.reason === 'output-limit') return 'incomplete'
  if (observed.reason !== 'natural-exit' || !Number.isInteger(observed.exitCode)) return 'unconfirmed'
  if (
    !['stdout', 'stderr'].every(
      (k) =>
        observed.streams?.[k]?.eof === true &&
        integer(observed.streams[k].bytes) &&
        hex(observed.streams[k].sha256),
    )
  )
    return 'unconfirmed'
  const s = observed.summary,
    c = s?.counts
  if (
    typeof s?.success !== 'boolean' ||
    typeof s.version !== 'string' ||
    !c ||
    !['tests', 'passed', 'failed', 'cancelled', 'skipped', 'todo'].every((k) => integer(c[k]))
  )
    return 'unconfirmed'
  if (observed.exitCode !== 0 || !s.success || c.failed || c.cancelled) return 'failed'
  if (c.passed + c.skipped + c.todo !== c.tests) return 'unconfirmed'
  const registered = s.registered
  if (
    !registered ||
    !['files', 'tests', 'passed'].every((k) => integer(registered[k])) ||
    registered.passed > registered.tests ||
    registered.tests > c.tests ||
    registered.passed > c.passed
  )
    return 'unconfirmed'
  if (!registered.passed || !registered.tests || !registered.files) return 'no-tests'
  return 'passed'
}

async function platform(node, workspace, distribution, signal) {
  if (typeof node !== 'string' || !path.isAbsolute(node))
    throw failure(
      'VERIFY_RUNTIME_REQUIRED',
      'Select an absolute Linux Node executable outside the workspace.',
    )
  let binary
  try {
    binary = await realpath(node)
  } catch {
    throw failure('VERIFY_RUNTIME_UNAVAILABLE', 'The selected Linux Node executable is unavailable.')
  }
  const relative = path.relative(await realpath(workspace), binary)
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
    throw failure(
      'VERIFY_RUNTIME_IN_WORKSPACE',
      'The test runtime must come from outside the selected project.',
    )
  if (!(await stat(binary)).isFile())
    throw failure('VERIFY_RUNTIME_UNAVAILABLE', 'The selected runtime is not a regular file.')
  const digest = createHash('sha256')
  for await (const part of createReadStream(binary, { signal })) digest.update(part)
  const runtimeSha256 = digest.digest('hex')
  const scope = (runId) => verificationScope(runId, '90s')
  if (process.platform === 'linux')
    return {
      program: '/usr/bin/systemd-run',
      args: (runId) => [...scope(runId), guest],
      runtime: binary,
      runtimeSha256,
    }
  if (process.platform !== 'win32')
    throw failure('VERIFY_PLATFORM_UNAVAILABLE', 'This recipe requires Linux bubblewrap or WSL2.')
  if (typeof distribution !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(distribution))
    throw failure('VERIFY_DISTRIBUTION_INVALID', 'Select an installed WSL2 distribution by name.')
  const program = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'wsl.exe')
  const prefix = ['--distribution', distribution, '--exec']
  const [script, runtime] = await mapVerificationPaths(program, prefix, [guest, binary], signal)
  return {
    program,
    args: (runId) => [...prefix, '/usr/bin/systemd-run', ...scope(runId), script],
    runtime,
    runtimeSha256,
  }
}

function runGuest(binding, packet, signal, onStage) {
  signal.throwIfAborted()
  return new Promise((resolve) => {
    const child = spawn(binding.program, binding.args(packet.runId), {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let ready = false,
      launched = false,
      sawOutput = false,
      observedExit,
      receipt,
      refusal,
      protocolFault = false,
      lost = false,
      stopRequested = false,
      line = '',
      size = 0
    let timer, hardStop
    function stop() {
      stopRequested = true
      if (ready && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('stop\n')
    }
    function bad() {
      protocolFault = true
      if (!child.stdin.destroyed) child.stdin.end()
    }
    signal.addEventListener('abort', stop, { once: true })
    child.stdin.on('error', () => {
      /* Receipt and native process exit determine whether transport completed. */
    })
    child.stderr.resume() // WSL launcher diagnostics can include local paths; never mix them with test output.
    child.stdout.setEncoding('utf8').on('data', (data) => {
      size += Buffer.byteLength(data)
      if (size > 128 * 1024) {
        bad()
        return
      }
      line += data
      let end
      while ((end = line.indexOf('\n')) >= 0) {
        const raw = line.slice(0, end)
        line = line.slice(end + 1)
        let m
        try {
          m = JSON.parse(raw)
        } catch {
          bad()
          continue
        }
        if (m.kind === 'error' && !receipt && !refusal) {
          refusal = /^VERIFY_[A-Z_]+$/.test(m.code) ? m.code : 'VERIFY_GUEST_FAILED'
          continue
        }
        if (m.runId !== packet.runId || receipt || refusal) {
          bad()
          continue
        }
        if (m.kind === 'ready' && !ready) {
          ready = true
          if (stopRequested) stop()
        } else if (m.kind === 'launched' && ready && !launched) {
          launched = true
          onStage?.('launched')
        } else if (m.kind === 'output' && launched && !sawOutput) {
          sawOutput = true
          if (observedExit === undefined) onStage?.('output')
        } else if (
          m.kind === 'exited' &&
          launched &&
          observedExit === undefined &&
          Number.isInteger(m.exitCode)
        ) {
          observedExit = m.exitCode
          onStage?.('draining')
        } else if (
          m.kind === 'receipt' &&
          ready &&
          ((launched && Number.isInteger(observedExit) && m.exitCode === observedExit) ||
            (!launched && m.reason === 'stopped-before-start')) &&
          m.revision === packet.revision &&
          m.runtimeSha256 === binding.runtimeSha256
        )
          receipt = m
        else bad()
      }
    })
    child.on('error', () => {
      lost = true
    })
    timer = setTimeout(() => {
      lost = true
      if (!child.stdin.destroyed) child.stdin.end()
      hardStop = setTimeout(() => child.kill('SIGKILL'), 5000)
    }, 100000)
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer)
      clearTimeout(hardStop)
      signal.removeEventListener('abort', stop)
      const received = code === 0 && !exitSignal && !lost && !protocolFault && !line.trim() && receipt
      const observed = received
        ? receipt
        : {
            reason: 'unconfirmed',
            diagnostic:
              refusal ?? (!ready && code !== 0 ? 'VERIFY_SUPERVISOR_UNAVAILABLE' : 'VERIFY_RECEIPT_MISSING'),
          }
      const verdict = received ? judgeRun(observed, stopRequested) : 'unconfirmed'
      resolve({
        runId: packet.runId,
        revision: packet.revision,
        proposalRef: packet.ref,
        recipe,
        runtimeSha256: binding.runtimeSha256,
        launched,
        transportExit: { code, signal: exitSignal },
        stopRequested,
        verdict,
        terminalReason: observed.reason,
        // The exit frame survives a missing drain receipt, but cannot certify completion.
        exitCode: observedExit ?? null,
        treeDrained: observed.treeDrained === true,
        streams: observed.streams ?? null,
        summary: observed.summary ?? null,
        failures: observed.failures ?? [],
        outputPreview: observed.outputPreview ?? [],
        stderrPreview: observed.stderrPreview ?? '',
        ...(observed.elapsedMs !== undefined && { elapsedMs: observed.elapsedMs }),
        ...(observed.diagnostic && { diagnostic: observed.diagnostic }),
      })
    })
    child.stdin.write(
      JSON.stringify({ ...packet, runtime: binding.runtime, runtimeSha256: binding.runtimeSha256 }) + '\n',
    )
    if (signal.aborted) stop()
  })
}

/** @typedef {{ref:string,revision:string,repositoryId:string,files:readonly {path:string,mode:string,oid:string,bytes:string}[]}} VerificationSnapshot */
/** @typedef {{stage:string,runId:string,revision:string,inputId:string,start:number,request:number,callId:string}} VerificationStage */
/**
 * @param {{capture(revision:string, signal:AbortSignal):Promise<VerificationSnapshot>}} proposal
 * @param {{node:string,workspace:string,distribution?:string,onStage?:(stage:VerificationStage)=>void}} options
 * @returns {import('@ih-neo/contracts').SessionTool}
 */
export function nodeTestTool(proposal, { node, workspace, distribution = 'Ubuntu', onStage }) {
  return {
    requiresLiveAdmission: true,
    effect: 'execute',
    definition: {
      name: 'verify_tests',
      description:
        "Run Node's built-in test suite on this exact current Git proposal revision in an isolated, network-disabled Linux workspace. The receipt includes test counts and physical completion.",
      inputSchema: {
        type: 'object',
        properties: { revision: { type: 'string' } },
        required: ['revision'],
        additionalProperties: false,
      },
    },
    async execute(args, ctx) {
      const revision = args?.revision
      if (
        Object.keys(args ?? {}).length !== 1 ||
        typeof revision !== 'string' ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)
      )
        return {
          content: 'Supply the full previously observed proposal revision.',
          errorCode: 'VERIFY_REVISION_REQUIRED',
        }
      let binding, snapshot
      try {
        ctx.signal.throwIfAborted()
        snapshot = await proposal.capture(revision, ctx.signal)
        ctx.signal.throwIfAborted()
        binding = await platform(node, workspace, distribution, ctx.signal)
        ctx.signal.throwIfAborted()
      } catch (cause) {
        // Only this preparation phase can attest that no guest was dispatched.
        if (ctx.signal.aborted)
          return {
            errorCode: 'VERIFY_STOPPED',
            content: JSON.stringify({
              revision,
              recipe,
              launched: false,
              stopRequested: true,
              verdict: 'stopped',
              terminalReason: 'stopped-before-start',
            }),
          }
        if (cause.publicMessage) return { content: cause.publicMessage, errorCode: cause.code }
        throw cause
      }
      const runId = createHash('sha256')
        .update(
          JSON.stringify([
            snapshot.repositoryId,
            snapshot.ref,
            ctx.sessionId,
            ctx.inputId,
            ctx.start,
            ctx.request,
            ctx.callId,
            revision,
            recipe,
            binding.runtimeSha256,
          ]),
        )
        .digest('hex')
      const result = await runGuest(binding, { runId, recipe, ...snapshot }, ctx.signal, (stage) => {
        try {
          onStage?.({
            stage,
            runId,
            revision,
            inputId: ctx.inputId,
            start: ctx.start,
            request: ctx.request,
            callId: ctx.callId,
          })
        } catch {
          /* An observer cannot settle the run. */
        }
      })
      const codes = {
        stopped: 'VERIFY_STOPPED',
        failed: 'TESTS_FAILED',
        'no-tests': 'VERIFY_NO_TESTS',
        incomplete: 'VERIFY_INCOMPLETE',
        unconfirmed: 'VERIFY_UNCONFIRMED',
      }
      return {
        content: JSON.stringify(result),
        ...(result.verdict !== 'passed' && { errorCode: codes[result.verdict] }),
      }
    },
  }
}

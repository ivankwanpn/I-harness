import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { isAbsolute } from 'node:path'
import { type CliTransport, SdkError } from './protocol.ts'

export interface NodeCli {
  nodePath: string
  cliPath: string
  env?: Readonly<Record<string, string | undefined>>
  /** Use the Neo ready/cancel IPC handshake for ask. Requires a cooperating CLI. */
  cooperativeCancel?: boolean
}

export function nodeTransport({ nodePath, cliPath, env, cooperativeCancel = false }: NodeCli): CliTransport {
  if (typeof cooperativeCancel !== 'boolean') throw new SdkError('INVALID_ARGUMENT')
  for (const path of [nodePath, cliPath]) {
    if (typeof path !== 'string' || !isAbsolute(path) || !path.isWellFormed() || path.includes('\0')) {
      throw new SdkError('INVALID_ARGUMENT')
    }
  }
  const environment = env === undefined ? undefined : { ...env }

  return async ({ args, stdin, signal, stdout }) => {
    signal.throwIfAborted()
    const ipc = cooperativeCancel && args[0] === 'ask'
    const prefix = '--input-id='
    const inputId = ipc ? args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) : undefined
    if (ipc && !inputId) throw new SdkError('INVALID_ARGUMENT')
    const child = spawn(nodePath, [cliPath, ...args], {
      shell: false,
      windowsHide: true,
      env: environment,
      stdio: ipc ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe',
    })
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
    let timer: NodeJS.Timeout | undefined
    let ready = false

    function sendCancel() {
      if (!child.connected) return
      // A late ready still gets the full cleanup window. Only stdout can confirm the outcome.
      timer?.refresh()
      try {
        child.send({ type: 'ih-neo/cancel', inputId }, () => {})
      } catch {
        // Disconnect can race send. Keep draining the original request until close or timeout.
      }
    }

    function onMessage(value: unknown) {
      if (!value || typeof value !== 'object') return
      if (!('type' in value) || value.type !== 'ih-neo/ready') return
      if (!('inputId' in value) || value.inputId !== inputId) return
      child.off('message', onMessage)
      ready = true
      if (timer) sendCancel()
    }
    if (ipc) child.on('message', onMessage)

    function stop() {
      if (timer || child.pid === undefined) return
      timer = setTimeout(
        () => {
          child.off('message', onMessage)
          // Let Node close IPC on exit. Disconnecting here can suppress 'close' on Windows.
          child.kill('SIGKILL')
          child.stdin?.destroy()
          child.stdout?.destroy()
          child.stderr?.destroy()
        },
        ipc ? 10_000 : 3000,
      ).unref()
      if (!ipc) child.kill('SIGINT')
      else if (ready) sendCancel()
    }

    let failed = false
    function fail() {
      failed = true
      stop()
    }
    child.on('error', fail)
    const abort = addAbortListener(signal, stop)
    try {
      if (!child.stdin || !child.stdout || !child.stderr) throw new SdkError('TRANSPORT')
      child.stdin.on('error', fail)
      child.stderr.on('error', fail)
      // Drain independently of stdout. Keep only a bounded tail to recognize CLI refusal codes.
      let tail = ''
      child.stderr.setEncoding('utf8').on('data', (part: string) => {
        tail = (tail + part).slice(-4096)
      })
      child.stdin.end(stdin)
      for await (const chunk of child.stdout) await stdout(chunk)
      const exitCode = await closed
      if (failed) throw new SdkError('TRANSPORT')
      const diagnostic = tail.trimEnd().split('\n').at(-1) ?? ''
      const cliCode = /^([A-Z][A-Z0-9_]{0,63})(?: · |$)/.exec(diagnostic)?.[1]
      return { exitCode, ...(cliCode && { cliCode }) }
    } catch (error) {
      stop()
      throw error
    } finally {
      abort[Symbol.dispose]()
      await closed
      child.off('message', onMessage)
      clearTimeout(timer)
    }
  }
}

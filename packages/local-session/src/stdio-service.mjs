import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { localFailure } from './resource.mjs'

/** A local executable selected by the operator. The model cannot supply launch arguments. */
export async function launchService(profile, cwd, signal, checkWorkspace) {
  signal.throwIfAborted()
  if (!path.isAbsolute(profile.executable) || /^[/\\]{2}/.test(profile.executable))
    throw localFailure('SERVICE_EXECUTABLE_INVALID', '請選擇本機程式的絕對路徑。')
  const executable = await realpath(profile.executable)
  if (!(await stat(executable)).isFile())
    throw localFailure('SERVICE_EXECUTABLE_INVALID', '請選擇本機可執行檔。')
  const inherited = new Set([
    'path',
    'systemroot',
    'windir',
    'home',
    'userprofile',
    'temp',
    'tmp',
    'tmpdir',
    'lang',
    'lc_all',
    'localappdata',
    'appdata',
    'pathext',
    'systemdrive',
  ])
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => inherited.has(k.toLowerCase())))
  await checkWorkspace()
  signal.throwIfAborted()
  const child = spawn(executable, profile.args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {})
  child.stderr.resume()
  const exited = new Promise((resolve) =>
    child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal })),
  )
  let closing
  function close() {
    if (!closing) {
      child.stdin.end()
      const terminate = setTimeout(() => child.kill(), 1500)
      const force = setTimeout(() => child.kill('SIGKILL'), 3500)
      terminate.unref()
      force.unref()
      closing = exited.finally(() => {
        clearTimeout(terminate)
        clearTimeout(force)
      })
    }
    return closing
  }
  const abort = () => {
    void close()
  }
  signal.addEventListener('abort', abort, { once: true })
  void exited.then(() => signal.removeEventListener('abort', abort))
  try {
    await once(child, 'spawn')
    await checkWorkspace()
    if (signal.aborted) {
      await close()
      signal.throwIfAborted()
    }
    return { child, exited, close }
  } catch (cause) {
    await close()
    throw cause
  }
}

/** MCP stdio carries one UTF-8 JSON frame per line. Shutdown waits for the owned process. */
export function mcpStdio(owner) {
  const { child } = owner
  return {
    subscribe(listener) {
      let chunks = [],
        size = 0,
        attached = true,
        ended = false
      const finish = (cause) => {
        if (attached && !ended) {
          ended = true
          listener.disconnect(cause)
        }
      }
      const data = (buffer) => {
        if (!attached || ended) return
        try {
          let p = 0
          while (p < buffer.length) {
            const lf = buffer.indexOf(10, p)
            const part = buffer.subarray(p, lf < 0 ? buffer.length : lf)
            size += part.length
            if (size > 32 * 1024 * 1024) throw Error('MCP stdio frame exceeds 32 MiB')
            if (part.length) chunks.push(part)
            if (lf < 0) break
            const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)).trim()
            chunks = []
            size = 0
            if (line) listener.message(JSON.parse(line))
            p = lf + 1
          }
        } catch (cause) {
          finish(cause)
          void owner.close()
        }
      }
      child.stdout.on('data', data)
      void owner.exited.then((result) =>
        finish(new Error('MCP process closed (' + (result.code ?? result.signal) + ')')),
      )
      return () => {
        attached = false
        child.stdout.off('data', data)
      }
    },
    send(frame, _version, signal) {
      signal.throwIfAborted()
      return new Promise((resolve, reject) =>
        child.stdin.write(JSON.stringify(frame) + '\n', (cause) => (cause ? reject(cause) : resolve())),
      )
    },
    async close() {
      await owner.close()
    },
  }
}

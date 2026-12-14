import path from 'node:path'
import { stat, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { terminalFollower } from './terminal-follower.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const failure = (code, message) => Object.assign(new Error(message), { code, publicMessage: message })
const lost = () => failure('TERMINAL_UNAVAILABLE', '原終端機已不在這個視窗。')
function dimensions(cols, rows) {
  if (
    !Number.isSafeInteger(cols) ||
    !Number.isSafeInteger(rows) ||
    cols < 2 ||
    rows < 1 ||
    cols > 1200 ||
    rows > 800
  )
    throw failure('INVALID_TERMINAL_SIZE', '無法使用這個終端機尺寸。')
}
const systemVariables = new Set([
  'path',
  'pathext',
  'comspec',
  'systemroot',
  'windir',
  'systemdrive',
  'programfiles',
  'programfiles(x86)',
  'programw6432',
  'programdata',
  'allusersprofile',
  'commonprogramfiles',
  'commonprogramfiles(x86)',
  'commonprogramw6432',
  'appdata',
  'localappdata',
  'userprofile',
  'username',
  'userdomain',
  'computername',
  'homedrive',
  'homepath',
  'home',
  'shell',
  'temp',
  'tmp',
  'tmpdir',
  'lang',
  'psmodulepath',
  'term',
  'colorterm',
])
function shellEnvironment() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toLowerCase()
    if (value !== undefined && (systemVariables.has(name) || name.startsWith('lc_'))) env[key] = value
  }
  env.TERM = 'xterm-256color'
  return env
}

/** The Desktop window owns these human-operated PTYs. A model turn never receives this service. */
export function manualTerminals(workspace, directoryId, emit) {
  const entries = new Map(),
    closed = new Set()
  let shuttingDown = false
  function get(sessionId, id) {
    const entry = entries.get(id)
    if (!entry || entry.sessionId !== sessionId) throw lost()
    return entry
  }
  function flush(entry, operation) {
    return new Promise((resolve, reject) => {
      if (entry.disposed) return reject(lost())
      entry.screen.write('', () => {
        try {
          resolve(operation())
        } catch (e) {
          reject(e)
        }
      })
    })
  }
  async function start(sessionId, id, cols = 80, rows = 24, canOpen = () => true, onCreate) {
    if (!uuid.test(id) || closed.has(id) || shuttingDown) throw lost()
    dimensions(cols, rows)
    if (entries.has(id)) {
      get(sessionId, id)
      return { id }
    }
    const physical = await realpath(workspace),
      info = await stat(physical, { bigint: true })
    if (
      path.relative(workspace, physical) !== '' ||
      !info.isDirectory() ||
      createHash('sha256')
        .update(info.dev + ':' + info.ino)
        .digest('hex') !== directoryId
    )
      throw failure('WORKSPACE_CHANGED', '工作區已變更，請重新開啟。')
    const [{ default: pty }, { default: headless }, { default: serialize }] = await Promise.all([
      import('node-pty'),
      import('@xterm/headless'),
      import('@xterm/addon-serialize'),
    ])
    if (shuttingDown || closed.has(id)) throw lost()
    if (!canOpen()) throw failure('VIEW_REPLACED', '請先開啟終端機所在的會話。')
    if (entries.has(id)) {
      get(sessionId, id)
      return { id }
    }
    const windows = process.platform === 'win32'
    const shell = windows
      ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
      : process.env.SHELL || '/bin/sh'
    const screen = new headless.Terminal({ cols, rows, scrollback: 4000, allowProposedApi: true })
    const serializer = new serialize.SerializeAddon()
    screen.loadAddon(serializer)
    let proc
    try {
      proc = pty.spawn(shell, windows ? ['-NoLogo', '-NoProfile'] : [], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: physical,
        env: shellEnvironment(),
        ...(windows && { useConptyDll: true }),
      })
    } catch (cause) {
      screen.dispose()
      throw failure('TERMINAL_START_FAILED', '終端機啟動失敗。' + (cause.code ?? ''))
    }
    const done = Promise.withResolvers()
    const e = {
      id,
      sessionId,
      proc,
      screen,
      serializer,
      done: done.promise,
      offset: 0,
      queued: 0,
      paused: false,
      exited: false,
      disposed: false,
    }
    entries.set(id, e)
    onCreate?.()
    proc.onData((data) => {
      if (e.disposed) return
      e.queued += data.length
      if (!e.stopping && !e.paused && e.queued >= 262144) {
        proc.pause()
        e.paused = true
      }
      screen.write(data, () => {
        if (e.disposed) return
        const from = e.offset
        e.offset += data.length
        e.follower?.data(from, e.offset, data)
        e.queued -= data.length
        if (e.paused && !e.exited && e.queued <= 65536) {
          e.paused = false
          proc.resume()
        }
      })
    })
    proc.onExit(({ exitCode, signal }) => {
      e.exited = true
      e.exitCode = exitCode
      e.signal = signal
      void flush(e, () => {
        e.finished = true
        e.follower?.finish({ type: 'terminal/exit', end: e.offset, exitCode, signal })
      }).then(done.resolve, done.reject)
    })
    return { id }
  }
  async function stop(sessionId, id) {
    const e = entries.get(id)
    if (!e) {
      if (uuid.test(id)) return
      throw lost()
    }
    if (e.sessionId !== sessionId) throw lost()
    if (!e.exited) {
      e.stopping = true
      if (e.paused) {
        e.paused = false
        e.proc.resume()
      }
      try {
        e.proc.kill()
      } catch (cause) {
        e.stopping = false
        throw cause
      }
    }
    let timer
    try {
      await Promise.race([
        e.done,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(failure('TERMINAL_CLOSE_UNCONFIRMED', '終端機尚未回報結束。')),
            6000,
          )
        }),
      ])
    } catch (cause) {
      e.stopping = false
      throw cause
    } finally {
      clearTimeout(timer)
    }
    if (!e.disposed) {
      e.disposed = true
      e.screen.dispose()
      entries.delete(id)
      closed.add(id)
    }
  }
  return {
    start,
    leaveView() {
      for (const entry of entries.values()) entry.follower = undefined
    },
    async attach(sessionId, id, watch) {
      if (!uuid.test(watch)) throw lost()
      const e = get(sessionId, id)
      const follower = terminalFollower({ sessionId, id, watch }, emit)
      e.follower = follower
      return flush(e, () => {
        if (e.follower !== follower) throw lost()
        follower.begin(e.offset)
        return {
          id,
          cols: e.screen.cols,
          rows: e.screen.rows,
          screen: e.serializer.serialize(),
          end: e.offset,
          exited: Boolean(e.finished),
          exitCode: e.finished ? e.exitCode : undefined,
          pid: e.proc.pid,
          cwd: workspace,
        }
      })
    },
    acknowledge(sessionId, id, watch, end) {
      const e = entries.get(id)
      if (e?.sessionId === sessionId && e.follower?.watch === watch && Number.isSafeInteger(end))
        e.follower.acknowledge(end)
    },
    detach(sessionId, id, watch) {
      const e = entries.get(id)
      if (e?.sessionId === sessionId && e.follower?.watch === watch) e.follower = undefined
    },
    write(sessionId, id, watch, data) {
      const e = get(sessionId, id)
      if (e.exited || !e.follower?.active || e.follower.watch !== watch || !uuid.test(watch)) throw lost()
      if (typeof data !== 'string') throw failure('INVALID_TERMINAL_INPUT', '請輸入終端機文字。')
      e.proc.write(data)
    },
    async resize(sessionId, id, watch, cols, rows) {
      dimensions(cols, rows)
      const e = get(sessionId, id)
      if (e.exited || !e.follower?.active || e.follower.watch !== watch) return
      if (e.screen.cols === cols && e.screen.rows === rows) return
      return flush(e, () => {
        if (e.exited || !e.follower?.active || e.follower.watch !== watch) return
        e.proc.resize(cols, rows)
        e.screen.resize(cols, rows)
      })
    },
    stop,
    async close() {
      shuttingDown = true
      const results = await Promise.allSettled([...entries.values()].map((e) => stop(e.sessionId, e.id)))
      const failed = results.filter((r) => r.status === 'rejected')
      if (failed.length)
        throw new AggregateError(
          failed.map((r) => r.reason),
          '終端機清理未完成。',
          { cause: failed[0].reason },
        )
    },
  }
}

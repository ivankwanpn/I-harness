// Drives the real packaged Desktop worker on a local synthetic adapter.
import path from 'node:path'
import { fork } from 'node:child_process'
export async function desktopReply({
  product,
  env,
  workspace,
  home,
  propose,
  inputId,
  text,
  compareAfterRestart = false,
}) {
  const child = fork(path.join(product, 'resources/app/src/worker.mjs'), [], {
    execPath: path.join(product, 'resources/node/node.exe'),
    execArgv: ['--no-experimental-sqlite'],
    cwd: workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  })
  const pending = new Map(),
    terminal = Promise.withResolvers()
  const exited = new Promise((resolve) => child.once('close', resolve))
  let seq = 0,
    closing = false
  const fail = (e) => {
    for (const op of pending.values()) op.reject(e)
    pending.clear()
    if (!closing) terminal.reject(e)
  }
  void terminal.promise.catch(() => {})
  child.stdout.resume()
  child.stderr.resume()
  child.on('error', fail)
  child.on('disconnect', () => {
    if (!closing) fail(Error('Local Desktop worker disconnected'))
  })
  child.on('message', (msg) => {
    if (msg.event) {
      const f = msg.event.record?.fact
      if (f?.inputId === inputId) {
        if (f.type === 'turn/end') terminal.resolve()
        if (['turn/failed', 'turn/interrupted', 'turn/stopped'].includes(f.type))
          terminal.reject(Error('Local model did not finish.'))
      }
      return
    }
    const op = pending.get(msg.id)
    if (!op) return
    pending.delete(msg.id)
    if (msg.ok) op.resolve(msg.value)
    else op.reject(Error(msg.error?.code ?? 'Local Desktop request failed'))
  })
  function rpc(kind, value) {
    const id = ++seq,
      op = Promise.withResolvers()
    pending.set(id, op)
    child.send(kind === 'init' ? { id, kind, config: value } : { id, kind, params: value }, (err) => {
      if (err) fail(err)
    })
    return op.promise
  }
  const timer = setTimeout(() => {
    fail(Error('Local request timed out'))
    child.kill()
  }, 45000)
  try {
    await rpc('init', { workspace, home, runtime: path.join(product, 'resources/gateway'), propose })
    if (compareAfterRestart) {
      const p = await rpc('usage/cache-comparison', {})
      if (!p.enabled) await rpc('usage/configure-comparison', { action: 'enable', expected: p.revision })
    }
    await rpc('open', { sessionId: 'book' })
    await rpc('submit', {
      sessionId: 'book',
      inputId,
      text,
      mode: propose ? 'proposal' : 'read',
      approval: 'scoped',
    })
    await terminal.promise
  } finally {
    closing = true
    try {
      if (child.connected) await rpc('shutdown', {})
    } finally {
      clearTimeout(timer)
      await exited
    }
  }
}

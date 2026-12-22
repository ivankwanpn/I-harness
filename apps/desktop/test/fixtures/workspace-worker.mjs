import { fork } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'

// Each launch owns exactly one child. The caller controls the temporary root,
// so a crash and a fresh process can use the same durable workspace.
export function startWorkspaceWorker(root, env = {}) {
  const runtime = process.env.IH_AUDIT_GATEWAY
  const home = path.join(root, 'state')
  const child = fork(new URL('../../src/worker.mjs', import.meta.url), [], {
    cwd: root,
    execArgv: ['--no-experimental-sqlite'],
    env: {
      IH_CONFIG_DIR: path.join(root, 'config'),
      IH_NEO_HOME: home,
      HOME: root,
      USERPROFILE: root,
      TEMP: root,
      TMP: root,
      TMPDIR: root,
      SystemRoot: process.env.SystemRoot,
      ...env,
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  })
  const exited = once(child, 'close')
  const events = []
  const pending = new Map()
  child.on('message', (msg) => {
    if (msg.event) return events.push(msg)
    const key = JSON.stringify([msg.channel, msg.id])
    const task = pending.get(key)
    pending.delete(key)
    if (msg.ok) task?.resolve(msg.value)
    else task?.reject(msg.error)
  })
  child.on('close', () => {
    for (const task of pending.values()) task.reject(Error('Worker closed before replying'))
  })
  function client(channel) {
    let serial = 0
    return (kind, data = {}) => {
      const id = ++serial
      const task = Promise.withResolvers()
      pending.set(JSON.stringify([channel, id]), task)
      const payload = kind === 'init' ? { config: { home, runtime, ...data } } : { params: data }
      child.send({ channel, kind, id, ...payload }, (err) => {
        if (err) task.reject(err)
      })
      return task.promise
    }
  }
  return { root, child, exited, events, client }
}

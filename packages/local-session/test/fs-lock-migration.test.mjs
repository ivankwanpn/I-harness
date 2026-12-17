import { spawn } from 'node:child_process'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { acquireSessionLock } from '@ih-neo/fs-lock'
import { providerSettings } from '../src/provider-settings.mjs'

const holderPath = fileURLToPath(new URL('./helpers/fs-lock-holder.mjs', import.meta.url))

function startHolder(lockPath) {
  const child = spawn(process.execPath, [holderPath, lockPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const exited = new Promise((resolve, reject) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
    child.once('error', reject)
  })
  exited.catch(() => {})
  return {
    child,
    async command(text) {
      child.stdin.write(text + '\n')
      const next = await lines.next()
      if (next.done) throw new Error(`Lock holder exited before replying (${stderr})`)
      return JSON.parse(next.value)
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.stdin.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500)
      try {
        await exited
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

it(
  'waits on the static Neo lock for provider settings across processes and releases it after abort',
  async () => {
    const scratch = await mkdtempDisposable(join(tmpdir(), 'neo-local-session-fs-lock-'))
    onTestFinished(() => scratch.remove())
    const settingsPath = join(scratch.path, 'config', 'settings.json')
    const lockPath = join(scratch.path, 'config', '.neo-provider-changes.lock')
    const holder = startHolder(lockPath)
    try {
      expect(await holder.command('acquire exclusive 0')).toMatchObject({
        ok: true,
        event: 'acquired',
        held: true,
      })
      const loaded = []
      async function load(name) {
        loaded.push(name)
        if (name === 'fs-lock') throw new Error('fs-lock must not load through the legacy runtime')
        if (name === 'settings') return { resolveSettingsPath: () => settingsPath }
        throw new Error('Unexpected runtime entry: ' + name)
      }
      load.signal = AbortSignal.abort()

      let settled = false
      const pending = providerSettings(load).change({
        action: 'credential',
        id: 'fixture-provider',
        revision: 'unused',
        value: 'fixture-only',
      })
      pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      const waitUntil = Date.now() + 5000
      while (!loaded.includes('settings') && Date.now() < waitUntil) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(loaded).toEqual(['settings'])
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(settled).toBe(false)
      expect(loaded).toEqual(['settings'])

      expect(await holder.command('release')).toMatchObject({
        ok: true,
        event: 'released',
        held: false,
      })
      const error = await pending.catch((failure) => failure)
      expect(error?.name).toBe('AbortError')
      expect(settled).toBe(true)
      expect(loaded).toEqual(['settings'])

      const reacquired = await acquireSessionLock({
        lockPath,
        deadlineMs: 1000,
        retryMs: 5,
        retryMaxMs: 15,
      })
      try {
        expect(reacquired.held).toBe(true)
      } finally {
        await reacquired.release()
      }
    } finally {
      await holder.stop()
    }
  },
  20000,
)

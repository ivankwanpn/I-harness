import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { requireValid } from './files.mjs'

export const maxWrappedBytes = 16 * 1024
const helper = fileURLToPath(new URL('./dpapi-worker.mjs', import.meta.url))

// Keep NCK1 and its current-user DPAPI context. The short-lived worker contains native
// allocations we cannot clear from JS. Accept the response only after that process has closed.
export async function dpapi(protect, context, bytes) {
  requireValid(process.platform === 'win32' && context.length === 64)
  requireValid(protect ? bytes.length === 32 : bytes.length > 0 && bytes.length <= maxWrappedBytes)
  const input = Buffer.concat([Buffer.of(protect ? 1 : 2), context, bytes])
  const output = Buffer.alloc(protect ? maxWrappedBytes : 32)
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [helper], {
        cwd: path.dirname(helper),
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot },
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
      })
      let size = 0,
        failed = false
      const stop = () => {
        if (failed) return
        failed = true
        child.stdin?.destroy()
        child.stdout?.destroy()
        if (child.pid !== undefined) child.kill()
      }
      const timer = setTimeout(stop, 10000)
      child.on('error', stop)
      child.stdin?.on('error', stop)
      child.stdout?.on('error', stop)
      child.stdout?.on('data', (chunk) => {
        try {
          if (size + chunk.length > output.length) stop()
          else size += chunk.copy(output, size)
        } finally {
          chunk.fill(0)
        }
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        if (!failed && code === 0 && size > 0 && (protect || size === 32))
          resolve(Buffer.from(output.subarray(0, size)))
        else reject(new Error())
      })
      child.stdin?.end(input)
    })
  } finally {
    input.fill(0)
    output.fill(0)
  }
}

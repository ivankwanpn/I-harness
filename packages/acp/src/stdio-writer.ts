import { createWriteStream } from 'node:fs'
import type { Writable } from 'node:stream'

// This process only owns the inherited stdout copy and the private IPC channel.
// On Windows process.stdout.write() would block its event loop on a full pipe.
// A write stream over fd 1 uses async fs writes and handles partial writes.
const stdout: Writable =
  process.platform === 'win32' ? createWriteStream('', { fd: 1, autoClose: false }) : process.stdout

// The parent sends one complete frame at a time, waiting for this acknowledgement.
process.once('disconnect', () => process.exit(0))
stdout.once('error', () => process.exit(1))
process.on('message', (line: string) => {
  stdout.write(line, 'utf8', (error) => {
    if (error) process.exit(1)
    if (process.connected) process.send?.(true)
  })
})

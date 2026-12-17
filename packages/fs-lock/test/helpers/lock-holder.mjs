import { createInterface } from 'node:readline'
import { acquireSessionLock } from '../../dist/index.js'

const lockPath = process.argv[2]
if (!lockPath) throw new Error('lock path required')

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
let lease

for await (const line of lines) {
  const [command, mode = 'exclusive', deadline = '0'] = line.trim().split(/\s+/)
  if (command === 'acquire') {
    try {
      lease = await acquireSessionLock({
        lockPath,
        mode,
        deadlineMs: Number(deadline),
        retryMs: 5,
        retryMaxMs: 15,
      })
      send({ ok: true, event: 'acquired', held: lease.held })
    } catch (error) {
      send({ ok: false, event: 'error', name: error?.name, message: error?.message })
    }
  } else if (command === 'release') {
    try {
      await lease?.release()
      send({ ok: true, event: 'released', held: lease?.held ?? false })
      lease = undefined
    } catch (error) {
      send({ ok: false, event: 'error', name: error?.name, message: error?.message })
    }
  } else if (command === 'exit') {
    process.exit(0)
  }
}

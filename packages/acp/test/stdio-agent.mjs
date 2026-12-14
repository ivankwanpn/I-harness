import { startAcpStdio } from '@ih-neo/acp'

// A standalone consumer using only the package export and the process pipes.
let live = 0
const connection = startAcpStdio({
  workspace: import.meta.dirname,
  openSession() {
    live++
    let turns = 0
    return {
      async prompt({ text, emit, signal }) {
        if (text === 'bulk') {
          signal.addEventListener('abort', () => process.stderr.write('aborted\n'), { once: true })
          await emit('x'.repeat(4 * 1024 * 1024))
          process.stderr.write(signal.aborted ? 'interrupted\n' : 'delivered\n')
          signal.throwIfAborted()
          return 'end_turn'
        }
        await emit(`turn ${++turns}\n`)
        if (text === 'wait') {
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
          signal.throwIfAborted()
        }
        await emit(text)
        return 'end_turn'
      },
      dispose() {
        live--
        process.stderr.write('disposed\n')
      },
    }
  },
})

if (process.connected) process.once('message', () => { void connection.dispose() })
try {
  await connection.done
  process.stderr.write('done\n')
} catch {
  process.stderr.write('failed\n')
  process.exitCode = 2
}
if (process.connected) process.disconnect()
if (live !== 0) process.exitCode = 1

// A display attachment owns the IPC backlog. Dropping it never stops the underlying PTY.
const maxPendingBytes = 2 * 1024 * 1024
const batchBytes = 64 * 1024

export function terminalFollower(owner, emit) {
  const frames = []
  let bytes = 0,
    inFlight,
    started = false,
    stale = false,
    exit

  function pump() {
    if (!started || stale || inFlight) return
    if (!frames.length) {
      if (exit) {
        const event = exit
        exit = undefined
        emit({ ...owner, ...event })
      }
      return
    }
    let count = 1,
      charge = frames[0].bytes
    while (count < frames.length && charge + frames[count].bytes <= batchBytes)
      charge += frames[count++].bytes
    const batch = frames.splice(0, count),
      first = batch[0].event,
      end = batch.at(-1).event.end
    inFlight = { end, bytes: charge }
    emit(batch.length === 1 ? first : { ...first, end, data: batch.map((f) => f.event.data).join('') })
  }
  return {
    watch: owner.watch,
    get active() {
      return !stale
    },
    begin(end) {
      started = true
      inFlight = { end, bytes: 0 } // The client's emulator acknowledges its restored screen before deltas.
    },
    data(from, end, data) {
      if (!started || stale || end === from) return
      const event = { ...owner, type: 'terminal/data', from, end, data }
      const charge = Buffer.byteLength(JSON.stringify(event))
      if (charge > maxPendingBytes - bytes) {
        stale = true
        frames.length = 0
        inFlight = exit = undefined
        bytes = 0
        emit({ ...owner, type: 'terminal/resync', end, reason: 'display-backlog' })
        return
      }
      bytes += charge
      frames.push({ event, bytes: charge })
      pump()
    },
    acknowledge(end) {
      if (!inFlight || inFlight.end !== end || stale) return
      bytes -= inFlight.bytes
      inFlight = undefined
      pump()
    },
    finish(event) {
      if (started && !stale) {
        exit = event
        pump()
      }
    },
  }
}

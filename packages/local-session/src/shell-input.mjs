import { createProcessInputChannel } from '@ih-neo/process-input'
import { localFailure } from './resource.mjs'

const unavailable = () =>
  localFailure('PROCESS_INPUT_CLOSED', '原工作已結束、已停止接收輸入或由另一個主機控制。')
const activeStages = new Set(['running', 'output'])
const failures = {
  PROCESS_INPUT_CANCELLED: '送入前已取消。原程序不受影響。',
  PROCESS_INPUT_CONFLICT: '這個輸入編號已用於不同內容。',
  PROCESS_INPUT_BUSY: '請先等候上一筆輸入確認。',
  PROCESS_INPUT_INVALID: '每次輸入最多 4096 個 UTF-8 位元組。請提供文字或結束輸入。',
}

// These capabilities have no constructor in the renderer. Only the supervisor can attach a
// live writer. A cold job lookup, even with all the public IDs, never recreates one.
export function shellInputs() {
  const live = new Map()
  function attach(job, port, signal, record) {
    const binding = { sessionId: job.sessionId, birth: job.birth, jobId: job.id, runId: port.runId }
    if (signal.aborted || live.has(job.id)) throw unavailable()
    const closing = new Set()
    const channel = createProcessInputChannel(binding, async (request, lease) => {
      const ack = await port.send(request, AbortSignal.any([signal, lease]))
      return (
        ack?.requestId === request.requestId &&
        ack.bytes === Buffer.byteLength(request.text) &&
        ack.eof === request.eof
      )
    })
    const written = new WeakMap()
    const release = () => {
      if (live.get(job.id) === handle) live.delete(job.id)
      channel.close()
    }
    async function publish(request, requestSignal) {
      const ack = await channel.dispatch(request, requestSignal)
      if (!written.has(ack))
        written.set(
          ack,
          record({ requestId: ack.requestId, bytes: ack.bytes, eof: ack.eof, confirmed: ack.confirmed }),
        )
      try {
        await written.get(ack)
      } catch {
        release()
        throw localFailure('PROCESS_INPUT_UNCONFIRMED', '輸入可能已送達，未能保存收據。請勿重送。')
      }
      return ack
    }
    const handle = {
      binding,
      send(request, requestSignal) {
        const receipt = publish(request, requestSignal)
        closing.add(receipt)
        const done = () => closing.delete(receipt)
        void receipt.then(done, done)
        return receipt
      },
    }
    live.set(job.id, handle)
    signal.addEventListener('abort', release, { once: true })
    return async () => {
      signal.removeEventListener('abort', release)
      release()
      await Promise.allSettled([...closing])
    }
  }
  async function write(id, request, jobs, signal) {
    const { jobId, runId, requestId, text, eof } = request ?? {}
    if (
      typeof jobId !== 'string' ||
      typeof runId !== 'string' ||
      Object.keys(request).some((k) => !['jobId', 'runId', 'requestId', 'text', 'eof'].includes(k))
    )
      throw unavailable()
    signal.throwIfAborted()
    const owner = live.get(jobId)
    if (!owner || owner.binding.sessionId !== id || owner.binding.runId !== runId) throw unavailable()
    const job = await jobs.get(id, jobId)
    signal.throwIfAborted()
    if (
      !job?.owned ||
      job.kind !== 'project_shell' ||
      job.runId !== runId ||
      job.birth !== owner.binding.birth ||
      !job.interactive ||
      job.stopRequested ||
      !activeStages.has(job.status) ||
      live.get(jobId) !== owner
    )
      throw unavailable()
    try {
      const receipt = await owner.send(
        {
          sessionId: id,
          birth: job.birth,
          jobId,
          runId,
          requestId,
          text,
          eof,
        },
        signal,
      )
      return receipt
    } catch (e) {
      if (e.publicMessage) throw e
      if (Object.hasOwn(failures, e.code)) throw localFailure(e.code, failures[e.code])
      throw unavailable()
    }
  }
  return { attach, write }
}

import { StringDecoder } from 'node:string_decoder'
import { openOutputStore } from '@ih-neo/output-retention'
import { localFailure, withResource } from './resource.mjs'

const streams = ['stdout', 'stderr']
const unavailable = () =>
  localFailure('COMMAND_OUTPUT_UNAVAILABLE', '找不到這項工作的原始輸出，或輸出已變更。')
function clean(text) {
  return text.replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
    '�',
  )
}
function open(root, scope, job) {
  return openOutputStore({ root, workspaceId: scope, sessionId: job.birth + '.' + job.id })
}
export async function readCommandOutput(root, scope, job, args, signal) {
  if (!['node_script', 'project_shell'].includes(job?.kind) || !streams.includes(args.stream))
    throw unavailable()
  const receipt = job.result?.outputRefs?.[args.stream]
  if (!receipt) throw unavailable()
  return withResource(await open(root, scope, job), async (store) => {
    const data = await store.read(receipt.ref, { offset: args.offset, limitBytes: args.limitBytes, signal })
    if (data.totalBytes !== receipt.bytes) throw unavailable()
    const observed = job.result.streams?.[args.stream]
    const prefixVerified =
      observed?.eof === true &&
      observed.retainedBytes === receipt.bytes &&
      observed.retainedSha256 === receipt.sha256
    const complete =
      prefixVerified &&
      !observed.truncated &&
      observed.sha256 === receipt.sha256 &&
      observed.bytes === receipt.bytes
    return {
      ...data,
      text: clean(data.text),
      stream: args.stream,
      sha256: receipt.sha256,
      jobId: job.id,
      revision: job.revision,
      status: job.status,
      streamVerified: complete,
      retainedVerified: prefixVerified,
      capturedBytes: observed?.bytes ?? null,
      truncated: observed?.truncated ?? null,
      evidence: 'diagnostic-only',
    }
  })
}

// Stream bytes are untrusted. Early tails are transient; only the terminal job points to saved output.
export async function captureCommandOutput(root, scope, job, notify, run) {
  return withResource(await open(root, scope, job), async (store) => {
    const states = new Map(
      streams.map((stream) => [
        stream,
        {
          writer: store.begin(),
          decoder: new StringDecoder('utf8'),
          text: '',
          bytes: 0,
          buffer: Buffer.allocUnsafe(65536),
          used: 0,
        },
      ]),
    )
    let writes = Promise.resolve(),
      error,
      timer,
      sequence = 0
    const tail = () =>
      Object.freeze({
        sequence,
        ...Object.fromEntries(
          streams.map((stream) => {
            const s = states.get(stream)
            return [stream, Object.freeze({ text: clean(s.text).toWellFormed(), bytes: s.bytes })]
          }),
        ),
      })
    function flush(s) {
      if (!s.used) return
      const chunk = Buffer.from(s.buffer.subarray(0, s.used))
      s.used = 0
      writes = writes
        .then(() => (error ? undefined : s.writer.write(chunk)))
        .catch((e) => {
          error = e
        })
    }
    function append(event) {
      const s = states.get(event.stream)
      if (!s || event.seq !== sequence + 1) {
        error = unavailable()
        return
      }
      sequence = event.seq
      s.text = (s.text + s.decoder.write(event.bytes)).slice(-2048)
      s.bytes += event.bytes.byteLength
      if (s.used + event.bytes.length > s.buffer.length) flush(s)
      s.buffer.set(event.bytes, s.used)
      s.used += event.bytes.length
      if (s.used === s.buffer.length) flush(s)
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined
          notify(tail())
        }, 80)
    }
    let result
    try {
      result = await run(append)
    } finally {
      clearTimeout(timer)
      for (const s of states.values()) flush(s)
      await writes
      for (const s of states.values()) s.text += s.decoder.end()
    }
    const outputRefs = {}
    try {
      if (error) throw error
      for (const [stream, s] of states) {
        if (!s.bytes) {
          await s.writer.abort()
          continue
        }
        const saved = await s.writer.finish()
        outputRefs[stream] = saved
        const observed = result.streams?.[stream]
        if (
          saved.bytes !== s.bytes ||
          (observed && (observed.retainedBytes !== saved.bytes || observed.retainedSha256 !== saved.sha256))
        )
          throw unavailable()
      }
    } catch {
      await Promise.allSettled(Object.values(outputRefs).map((r) => store.remove(r.ref)))
      return { ...result, preview: tail(), outputIssue: 'COMMAND_OUTPUT_UNAVAILABLE' }
    }
    return { ...result, outputRefs, preview: tail() }
  })
}

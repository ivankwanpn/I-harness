// Reads a recorded local-command or managed run_command receipt for the Shell
// card. The input is the display preview: `errorCode · {json}` or `{json}`,
// possibly shortened with a trailing ellipsis. Nothing here executes or reads
// files.

const PREFIX = /^([A-Z][A-Z0-9_]*) · /

function fieldAt(text, name) {
  const key = '"' + name + '":'
  const at = text.indexOf(key)
  if (at < 0) return undefined
  let i = at + key.length
  while (text[i] === ' ' || text[i] === '\t') i += 1
  return i
}

function readString(text, at) {
  if (text[at] !== '"') return undefined
  let i = at + 1
  let escaped = false
  for (; i < text.length; i += 1) {
    const ch = text[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') break
  }
  const closed = i < text.length
  let raw = text.slice(at + 1, closed ? i : text.length)
  // A shortened preview ends inside the string, sometimes with `…` or half an
  // escape sequence. Drop those before decoding.
  if (!closed) raw = raw.replace(/…$/, '').replace(/\\u[0-9a-fA-F]{0,3}$|\\$/, '')
  try {
    return JSON.parse('"' + raw + '"')
  } catch {
    return raw.replace(/\\(.)/g, '$1')
  }
}

function recover(text) {
  const result = {}
  const exitAt = fieldAt(text, 'exitCode')
  if (exitAt !== undefined) {
    const match = /^(-?\d+|null)/.exec(text.slice(exitAt))
    if (match) result.exitCode = JSON.parse(match[0])
  }
  const signalAt = fieldAt(text, 'signal')
  if (signalAt !== undefined) {
    const value = readString(text, signalAt)
    if (value !== undefined) result.signal = value
  }
  for (const name of ['stdout', 'stderr']) {
    const at = fieldAt(text, name)
    if (at !== undefined) {
      const value = readString(text, at)
      if (value !== undefined) result[name] = value
    }
  }
  for (const name of ['truncated', 'stdoutTruncated', 'stderrTruncated']) {
    const at = fieldAt(text, name)
    if (at === undefined) continue
    const match = /^(true|false)/.exec(text.slice(at))
    if (match) result[name] = match[1] === 'true'
  }
  const statusAt = fieldAt(text, 'status')
  if (statusAt !== undefined) {
    const value = readString(text, statusAt)
    if (value !== undefined) result.status = value
  }
  const jobIdAt = fieldAt(text, 'jobId')
  if (jobIdAt !== undefined) {
    const value = readString(text, jobIdAt)
    if (value !== undefined) result.jobId = value
  }
  const errorCodeAt = fieldAt(text, 'errorCode')
  if (errorCodeAt !== undefined) {
    const value = readString(text, errorCodeAt)
    if (value !== undefined) result.errorCode = value
  }
  return result
}

/**
 * @param {unknown} output recorded tool output text
 * @returns {{ exitCode?: number | null, signal?: string, stdout: string, stderr: string, truncated: boolean, status?: string, jobId?: string, errorCode?: string } | undefined}
 */
export function shellResult(output) {
  if (typeof output !== 'string') return undefined
  let text = output
  let errorCode
  const prefix = PREFIX.exec(text)
  if (prefix) {
    errorCode = prefix[1]
    text = text.slice(prefix[0].length)
  }
  if (!text.startsWith('{')) return undefined
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = recover(text)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const exitCode = typeof parsed.exitCode === 'number' ? parsed.exitCode : parsed.exitCode === null ? null : undefined
  const signal = typeof parsed.signal === 'string' && parsed.signal ? parsed.signal : undefined
  const stdout = typeof parsed.stdout === 'string' ? parsed.stdout : ''
  const stderr = typeof parsed.stderr === 'string' ? parsed.stderr : ''
  const jobId = typeof parsed.jobId === 'string' && parsed.jobId ? parsed.jobId : undefined
  const embeddedErrorCode =
    typeof parsed.errorCode === 'string' && parsed.errorCode ? parsed.errorCode : undefined
  const resolvedErrorCode = errorCode ?? embeddedErrorCode
  if (exitCode === undefined && signal === undefined && !stdout && !stderr && typeof parsed.status !== 'string')
    return undefined
  return {
    ...(exitCode !== undefined && { exitCode }),
    ...(signal !== undefined && { signal }),
    stdout,
    stderr,
    // run_local_command records one combined `truncated` flag; a managed
    // run_command receipt records separate stdoutTruncated/stderrTruncated.
    truncated: parsed.truncated === true || parsed.stdoutTruncated === true || parsed.stderrTruncated === true,
    ...(typeof parsed.status === 'string' && { status: parsed.status }),
    ...(jobId !== undefined && { jobId }),
    ...(resolvedErrorCode && { errorCode: resolvedErrorCode }),
  }
}

/**
 * Whether a recorded shell receipt represents a failed command result.
 * A signal termination or a receipt without a numeric exit code is a failure.
 * Running, timed-out, cancelled and unconfirmed outcomes use wait states.
 * @param {{ exitCode?: number | null, signal?: string, status?: string } | undefined} result
 */
export function shellFailed(result) {
  if (!result) return false
  if (typeof result.signal === 'string' && result.signal) return true
  if (result.status === 'failed' || result.status === 'spawn-failed') return true
  if (
    result.status === 'running' ||
    result.status === 'timed-out' ||
    result.status === 'cancelled' ||
    result.status === 'cancelled-before-spawn' ||
    result.status === 'cleanup-unconfirmed' ||
    result.status === 'outcome-unknown'
  )
    return false
  return typeof result.exitCode !== 'number' || result.exitCode !== 0
}

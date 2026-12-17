// Reads a recorded local-command result for the Shell card. The input is the
// display preview: `errorCode · {json}` or `{json}`, possibly shortened with a
// trailing ellipsis. Nothing here executes or reads files.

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
  for (const name of ['stdout', 'stderr']) {
    const at = fieldAt(text, name)
    if (at !== undefined) {
      const value = readString(text, at)
      if (value !== undefined) result[name] = value
    }
  }
  const truncatedAt = fieldAt(text, 'truncated')
  if (truncatedAt !== undefined) {
    const match = /^(true|false)/.exec(text.slice(truncatedAt))
    if (match) result.truncated = match[1] === 'true'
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
  return result
}

/**
 * @param {unknown} output recorded tool output text
 * @returns {{ exitCode?: number | null, stdout: string, stderr: string, truncated: boolean, status?: string, jobId?: string, errorCode?: string } | undefined}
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
  const stdout = typeof parsed.stdout === 'string' ? parsed.stdout : ''
  const stderr = typeof parsed.stderr === 'string' ? parsed.stderr : ''
  const jobId = typeof parsed.jobId === 'string' && parsed.jobId ? parsed.jobId : undefined
  if (exitCode === undefined && !stdout && !stderr && typeof parsed.status !== 'string') return undefined
  return {
    ...(exitCode !== undefined && { exitCode }),
    stdout,
    stderr,
    truncated: parsed.truncated === true,
    ...(typeof parsed.status === 'string' && { status: parsed.status }),
    ...(jobId !== undefined && { jobId }),
    ...(errorCode && { errorCode }),
  }
}

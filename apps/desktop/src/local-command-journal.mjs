import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { terminalCommandStatus } from './local-background.mjs'

const exec = promisify(execFile)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hex = /^[a-f0-9]{64}$/
const validId = /^[a-f0-9]{32}$/
const save = (file, value) => writeFileSync(file, value, { flag: 'wx', mode: 0o600, flush: true })
const notFound = () => ({ errorCode: 'LOCAL_COMMAND_NOT_FOUND', content: 'No such background local command in this conversation.' })

// An immutable admission precedes spawn. A shell records its own Windows
// creation time before the user's first instruction, even if the desktop exits
// between spawn and attachment. Neither the command nor its output is persisted.
function windowsPrelude(file, proof) {
  const location = Buffer.from(file, 'utf8').toString('base64')
  return [
    '& { try {',
    " $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + location + "'));",
    " $b=[Text.Encoding]::UTF8.GetBytes('" + proof + ":'+$PID+':'+[Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().Ticks);",
    " $f=[IO.File]::Open($p,'CreateNew','Write','None');",
    ' try { $f.Write($b,0,$b.Length); $f.Flush($true) } finally { $f.Dispose() }',
    ' } catch { exit 126 } };',
  ].join('')
}
function linuxStart(pid) {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (!['Z','X'].includes(fields[0]) && /^\d+$/.test(fields[19]))
      return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + '-' + fields[19]
  } catch { /* Process exited or inspection denied. */ }
}

// Batch read-only queries. A PID alone never implies identity or authority
// to signal a process. A missing process alone never proves its exit code.
async function inspect(items) {
  const live = new Map()
  if (!items.length) return live
  if (process.platform === 'linux') {
    for (const { pid } of items) live.set(pid, linuxStart(pid))
  } else if (process.platform === 'win32') {
    const binary = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    for (let i = 0; i < items.length; i += 128) {
      const ids = items.slice(i, i + 128).map(item => item.pid)
      const script = [
        'foreach ($n in @(' + ids.join(',') + ')) { try {',
        '$p=[Diagnostics.Process]::GetProcessById($n);',
        "if (!$p.HasExited) { [Console]::WriteLine([string]$n+':'+$p.StartTime.ToUniversalTime().Ticks) }",
        // A missing final PID sets $? to false in Windows PowerShell.
        // Do not discard other confirmed observations from the same batch.
        '} catch {} }; exit 0',
      ].join(' ')
      try {
        const { stdout } = await exec(binary, ['-NoProfile','-NonInteractive','-NoLogo','-Command',script],
          { windowsHide: true, timeout: 5000, maxBuffer: 8192 })
        for (const row of stdout.trim().split(/\r?\n/)) {
          const match = /^(\d+):(\d+)$/.exec(row)
          if (match) live.set(Number(match[1]), match[2])
        }
      } catch { /* No confirmation. */ }
    }
  }
  return live
}

function read(file) {
  try {
    const stat = lstatSync(file)
    if (stat.isFile() && stat.nlink === 1 && stat.size <= 2048 && !path.relative(file, realpathSync.native(file)))
      return readFileSync(file, 'utf8')
  } catch { /* Missing, unreadable or interrupted evidence. */ }
}
function json(file) {
  try { return JSON.parse(read(file)) } catch { return undefined }
}
function exists(file) {
  try {
    lstatSync(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}
function identity(file, proof) {
  const [token, pid, started, extra] = read(file)?.split(':') ?? []
  if (token !== proof || extra !== undefined || !/^[1-9]\d{0,9}$/.test(pid) ||
    !/^(?:[a-f0-9-]{36}-)?\d{1,24}$/.test(started)) return
  return { pid: Number(pid), started }
}

export function localCommandJournal({ stateRoot, scope, directoryId }) {
  if (!stateRoot || !directoryId) return
  const ownerKey = ({ sessionId, birth }) => digest(['local-command/1', scope, directoryId, sessionId, birth])
  function directory(key, create = false) {
    let dir = path.resolve(stateRoot)
    for (const name of ['local-commands', key]) {
      dir = path.join(dir, name)
      if (create) {
        try { mkdirSync(dir, { mode: 0o700 }) }
        catch (error) { if (error.code !== 'EEXIST') throw error }
      }
      if (!lstatSync(dir).isDirectory() || path.relative(dir, realpathSync.native(dir))) throw Error('Invalid command directory')
    }
    return dir
  }
  function operationKey(owner, ctx) {
    if (!owner.sessionId || !owner.birth || !ctx?.inputId || !ctx.callId ||
        (ctx.sessionId !== undefined && ctx.sessionId !== owner.sessionId) ||
        !Number.isSafeInteger(ctx.start) || !Number.isSafeInteger(ctx.request)) return
    const key = ownerKey(owner)
    return digest([key, ctx.inputId, ctx.start, ctx.request, ctx.outerCallId, ctx.callId])
  }
  function claim(owner, ctx, args) {
    const operation = operationKey(owner, ctx)
    if (!operation) throw Error('Missing command operation identity')
    const key = ownerKey(owner)
    const id = operation.slice(0, 32)
    const file = path.join(directory(key, true), id)
    const request = digest([args.command, args.timeoutMs ?? null, args.run_in_background === true])
    const admission = {
      key, operation, request, salt: randomBytes(16).toString('hex'),
      startedAt: Date.now(), background: args.run_in_background === true,
    }
    const proof = digest(admission)
    function duplicate() {
      const prior = json(file + '.json')
      const conflict = prior?.operation !== operation || prior.request !== request
      return { id, refusal: {
        errorCode: conflict ? 'LOCAL_COMMAND_ID_CONFLICT' : 'LOCAL_COMMAND_ALREADY_ACCEPTED',
        outcomeUnknown: true,
        content: JSON.stringify({ id, status: 'unconfirmed', note: 'No new process was started. Check the original operation before doing anything else.' }),
      } }
    }
    // A lost admission file is not evidence of an unstarted operation.
    if (['.pid', '.end', '.bg'].some(suffix => exists(file + suffix))) return duplicate()
    try {
      save(file + '.json', JSON.stringify(admission))
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      return duplicate()
    }
    return {
      id,
      windowsPrelude: windowsPrelude(file + '.pid', proof),
      promote: () => save(file + '.bg', proof),
      refused() {
        try { save(file + '.end', JSON.stringify({ proof, notStarted: true })) }
        catch { /* A lost refusal must not masquerade as an exit receipt. */ }
      },
      observe(pid, handle) {
        if (!Number.isSafeInteger(pid)) return
        if (process.platform === 'linux') {
          const started = linuxStart(pid)
          if (started) {
            try { save(file + '.pid', proof + ':' + pid + ':' + started) } catch { /* Unknown. */ }
          }
        }
        // Register before the caller can lose its in-memory runner handle.
        void handle.done.then(result => {
          const origin = identity(file + '.pid', proof)
          if (origin?.pid !== pid || result.outcomeUnknown) return
          const payload = JSON.parse(result.content)
          const status = terminalCommandStatus(payload)
          if (!status) return
          const value = {
            proof, ...origin, status, finishedAt: Date.now(),
            exitCode: Number.isSafeInteger(payload.exitCode) ? payload.exitCode : null,
            ...(payload.cleanup && { cleanup: payload.cleanup }),
          }
          save(file + '.end', JSON.stringify(value))
        }).catch(() => { /* No valid terminal receipt. Do not invent one. */ })
      },
    }
  }

  async function inspectRows(owner, exclude = new Set(), wanted, operation) {
    if (!owner.sessionId || !owner.birth || (wanted !== undefined && !validId.test(wanted))) return []
    const key = ownerKey(owner)
    let dir, names
    try {
      dir = directory(key)
      names = wanted ? [wanted] : new Set((await readdir(dir))
        .filter(name => /^[a-f0-9]{32}\.(json|pid|end|bg)$/.test(name))
        .map(name => name.slice(0, 32)))
    } catch { return [] }
    const results = [], pending = []
    for (const id of names) {
      if (exclude.has(id)) continue
      const file = path.join(dir, id)
      const admission = json(file + '.json')
      if (!admission) {
        if (operation) continue
        if (!wanted || ['.json', '.pid', '.end', '.bg'].some(suffix => exists(file + suffix)))
          results.push({ id, recovered: true, status: 'unconfirmed' })
        continue
      }
      if (admission?.key !== key || typeof admission.operation !== 'string' || !hex.test(admission.operation) ||
        !admission.operation.startsWith(id) || !hex.test(admission.request) ||
        !Number.isSafeInteger(admission.startedAt) || !Number.isFinite(new Date(admission.startedAt).valueOf()) ||
        !validId.test(admission.salt)) continue
      const proof = digest(admission)
      if (operation ? admission.operation !== operation : !admission.background && read(file + '.bg') !== proof) continue
      const origin = identity(file + '.pid', proof)
      const done = json(file + '.end')
      // A refused launch is evidence for the exact operation only. It never
      // became a background job and cannot release the admission for replay.
      if (!origin && done?.proof === proof && done.notStarted === true) {
        if (!operation) continue
        if (Object.keys(done).length === 2 && !exists(file + '.pid') && !exists(file + '.bg')) {
          results.push({ id, status: 'not-started' })
          continue
        }
      }
      const result = { id, recovered: true, status: 'unconfirmed', startedAt: admission.startedAt }
      results.push(result)
      if (!origin) continue
      if (done) {
        if (done.proof === proof && done.pid === origin.pid && done.started === origin.started &&
            done.status && done.status === terminalCommandStatus(done) && Number.isSafeInteger(done.finishedAt) &&
            done.finishedAt >= result.startedAt) {
          result.status = done.status
          result.durationMs = done.finishedAt - result.startedAt
          result.exitCode = done.exitCode
        }
      } else pending.push({ ...origin, result })
    }
    const live = await inspect(pending)
    for (const item of pending) {
      if (live.get(item.pid) === item.started) item.result.status = 'running'
    }
    return results.sort((a,b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  }

  const list = (owner, exclude, wanted) => inspectRows(owner, exclude, wanted)

  // Unlike an activity listing, an exact operation lookup also accepts a
  // foreground shell that exited before its core result could be committed.
  async function receipt(owner, context) {
    const operation = operationKey(owner, context)
    if (!operation) return
    const [row] = await inspectRows(owner, undefined, operation.slice(0, 32), operation)
    if (!row) return
    return { id: row.id, status: row.status, ...(Number.isSafeInteger(row.exitCode) && { exitCode: row.exitCode }) }
  }

  function summary(row) {
    if (!row) return null
    return {
      ...row, running: row.status === 'unconfirmed' ? null : row.status === 'running',
      startedAt: row.startedAt === undefined ? null : new Date(row.startedAt).toISOString(),
      outputAvailable: false,
      note: 'Read-only recovery. A saved process identity is not a control handle. Output is unavailable. Do not retry uncertain operations.',
    }
  }
  async function lookup(owner, id, stop = false) {
    const [row] = await list(owner, undefined, id)
    if (!row) return notFound()
    const value = summary(row)
    const blocked = stop && value.running !== false
    return {
      ...(blocked && { errorCode: 'LOCAL_COMMAND_NOT_OWNED' }),
      content: JSON.stringify({ ...value, ...(blocked && { note: 'No process was signalled. The original command handle is unavailable.' }) }),
    }
  }
  return { claim, list, receipt, summary, lookup }
}

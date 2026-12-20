import { createHash } from 'node:crypto'
import type { AxNode, AxSnapshot, AxState } from '@ih-neo/computer-use'
import type { ComputerUseSession, ObserveCommand } from './types.ts'
import { ComputerUseHostError } from './errors.ts'

type TreeRequest = Extract<ObserveCommand, { action: 'getAccessibilityTree' }>
type Item = { path: string; id: string; role: string; name: string; states?: readonly AxState[] }
type Prior = { scope: string; marks: Map<string, string>; revision: number }
const MAX_MARKS = 2048
const MAX_MATCHES = 40
const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase()

function flatten(nodes: readonly AxNode[], rows: Item[], parent = ''): void {
  for (const [index, node] of nodes.entries()) {
    const path = parent + index
    rows.push({ path, id: node.id, role: node.role, name: node.name, ...(node.states && { states: node.states }) })
    if (node.children) flatten(node.children, rows, path + '.')
  }
}

function fingerprint(row: Item) {
  // Windows issues new element ids on every read. Identity is local to the
  // current observation. A path is only for comparison, never for dispatch.
  return createHash('sha256').update(JSON.stringify([row.role, row.name, row.states])).digest('base64')
}

function match(rows: Item[], query: string, state?: AxState) {
  const needle = normalize(query)
  return rows.filter((row) => (!state || row.states?.includes(state)) &&
    (normalize(row.name).includes(needle) || normalize(row.role).includes(needle)))
}

function check(signal: AbortSignal) {
  if (signal.aborted) throw new ComputerUseHostError('CUA_CANCELLED')
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}

// Model-facing projection only. The session retains the complete, verified
// latest element ownership map. No screen text, images or handles are put on disk.
export function treeObservations() {
  const prior = new WeakMap<ComputerUseSession, Prior>()
  const pending = new WeakMap<ComputerUseSession, AbortController>()
  const lifetime = new AbortController()
  let revision = 0

  function interrupt(session: ComputerUseSession) {
    pending.get(session)?.abort()
    pending.delete(session)
  }

  async function read(session: ComputerUseSession, command: TreeRequest, signal?: AbortSignal) {
    // A newer observation or input must not be followed by a stale poll.
    interrupt(session)
    const local = new AbortController()
    pending.set(session, local)
    const active = AbortSignal.any([local.signal, lifetime.signal, ...(signal ? [signal] : [])])
    const { input, query, waitForMs = 0 } = command
    const scope = JSON.stringify([input.appHandle, input.windowId, input.maxElements, input.maxDepth])
    const previous = prior.get(session)
    const base = previous?.scope === scope ? previous : undefined
    prior.delete(session)
    const stop = performance.now() + waitForMs
    let samples = 0
    try {
      for (;;) {
        check(active)
        // Always capture a full tree from the authorized provider, even when
        // only a delta or a few matches will be returned to the model.
        const snapshot: AxSnapshot = await session.getAccessibilityTree(
          input.showDiff ? { ...input, showDiff: false } : input, active,
        )
        check(active)
        samples++
        const rows: Item[] = []
        flatten(snapshot.nodes, rows)
        const complete = !snapshot.truncated && !snapshot.hasUnreadableElements
        const marks = complete && rows.length <= MAX_MARKS
          ? new Map(rows.map((row) => [row.path, fingerprint(row)])) : undefined
        const found = query ? match(rows, query, command.state) : undefined
        const changes = input.showDiff && base && marks
          ? rows.filter((row) => base.marks.get(row.path) !== marks.get(row.path)) : undefined
        const removed = changes && base && marks
          ? [...base.marks.keys()].filter((key) => !marks.has(key)) : []
        const waiting = found ? !found.length : !!changes && !changes.length && !removed.length
        const left = stop - performance.now()
        if (complete && waiting && left > 0 && samples < 7) {
          await delay(Math.min(left, 100 * 2 ** Math.min(samples - 1, 3)), active)
          continue
        }
        const current = ++revision
        if (marks) prior.set(session, { scope, marks, revision: current })
        if (!query && !input.showDiff) return snapshot

        const meta = {
          revision: current, samples, total: rows.length, previousIdsValid: false,
          ...(waitForMs && waiting && complete ? { timedOut: true } : {}),
          ...(snapshot.truncated && { truncated: true }),
          ...(snapshot.hasUnreadableElements && { hasUnreadableElements: true }),
        }
        if (found) return {
          mode: 'matches', ...meta, count: found.length, matches: found.slice(0, MAX_MATCHES),
          ...(found.length > MAX_MATCHES ? { more: found.length - MAX_MATCHES } : {}),
        }
        if (changes && base) {
          const diff = { mode: 'diff', ...meta, baseRevision: base.revision, changes, removed }
          if (!changes.length || JSON.stringify(diff).length < JSON.stringify(snapshot).length) return diff
        }
        return { mode: 'full', ...meta, ...snapshot }
      }
    } catch (error) {
      if (pending.get(session) === local) prior.delete(session)
      check(active)
      throw error
    } finally {
      if (pending.get(session) === local) pending.delete(session)
    }
  }
  return { read, interrupt, dispose: () => lifetime.abort() }
}

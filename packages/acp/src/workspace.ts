import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, normalize, parse, sep } from 'node:path'
import { check, type Fields } from './protocol.ts'

function key(path: unknown): string | undefined {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return
  if (sep === '\\' && parse(path).root.length === 1) return
  if (path.split(sep === '\\' ? /[\\/]/ : '/').includes('..')) return
  const normalized = normalize(path)
  const name = normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized
  return sep === '\\' ? name.toLowerCase() : name
}

function pin(path: string) {
  const alias = key(path)
  if (alias === undefined) throw new TypeError('Expected an absolute workspace directory')
  const canonical = realpathSync.native(path)
  const identity = statSync(canonical, { bigint: true })
  if (!identity.isDirectory()) throw new TypeError('Expected a workspace directory')
  const physical = key(canonical)
  return {
    canonical,
    matches: (candidate: string) => candidate === alias || candidate === physical,
    current() {
      // Only inspect host-supplied paths, even when the client supplies an absolute path.
      try {
        if (realpathSync.native(path) !== canonical) return false
        const now = statSync(canonical, { bigint: true })
        return now.isDirectory() && now.dev === identity.dev && now.ino === identity.ino
      } catch {
        return false
      }
    },
  }
}

export function workspaces(workspace: string, additional: readonly string[] = []) {
  const primary = pin(workspace)
  const approved = additional.map(pin).filter((root) => root.canonical !== primary.canonical)
  return {
    capabilities: approved.length ? { additionalDirectories: {} } : {},
    select(params: Fields) {
      const { cwd, additionalDirectories = [], mcpServers, systemPrompt } = params
      check(Array.isArray(mcpServers) && mcpServers.length === 0, 'Expected an empty mcpServers list')
      check(systemPrompt == null, 'System prompts are not supported')
      const requested = key(cwd)
      check(
        requested !== undefined && primary.matches(requested) && primary.current(),
        'Workspace unavailable',
      )
      check(Array.isArray(additionalDirectories))
      const selected = new Set<string>()
      for (const path of additionalDirectories) {
        const candidate = key(path)
        const root = candidate === undefined ? undefined : approved.find((entry) => entry.matches(candidate))
        check(root && (selected.has(root.canonical) || root.current()), 'Additional workspace unavailable')
        selected.add(root.canonical)
      }
      return { workspace: primary.canonical, additionalWorkspaces: [...selected] }
    },
  }
}

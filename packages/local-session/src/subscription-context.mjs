import { randomUUID } from 'node:crypto'
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { localFailure } from './resource.mjs'

// The provider directory records the effective context, not which value
// the operator chose. Never infer an opt-in by comparing two catalog dates.
// This small file contains no account identity, tokens or server responses.
export async function subscriptionContexts(settingsPath, account) {
  const file = join(dirname(settingsPath), '.neo-codex-context.json')
  const unavailable = () =>
    localFailure('CATALOG_CONTEXT_UNAVAILABLE', '無法讀取或儲存訂閱模型的上下文設定。')
  let previous
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 1024 * 1024) throw unavailable()
    previous = JSON.parse(await readFile(file, 'utf8'))
    if (
      previous?.version !== 1 ||
      !Array.isArray(previous.choices) ||
      !/^[a-f0-9]{64}$/.test(previous.account)
    )
      throw unavailable()
  } catch (error) {
    if (error.code !== 'ENOENT') throw unavailable()
  }
  const saved = new Map()
  if (previous?.account === account) {
    for (const entry of previous.choices) {
      if (
        !entry ||
        typeof entry.id !== 'string' ||
        !Number.isSafeInteger(entry.tokens) ||
        entry.tokens <= 0 ||
        saved.has(entry.id)
      )
        throw unavailable()
      saved.set(entry.id, entry.tokens)
    }
  }
  const next = []
  return {
    select(offer, current, mode) {
      const { id, contextWindow: standard, maximumContextWindow: maximum } = offer
      if (!standard || !maximum || mode === 'default') return standard
      const chosen = mode === 'maximum' ? maximum : saved.get(id)
      if (!chosen || (mode !== 'maximum' && current !== chosen)) return standard
      const tokens = Math.min(chosen, maximum)
      if (tokens <= standard) return standard
      next.push({ id, tokens })
      return tokens
    },
    // Caller holds the same cross-window lock as the provider update. A
    // partially saved preference can never increase a different local value.
    async save() {
      if (!next.length && !saved.size) return
      next.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const value = JSON.stringify({ version: 1, account, choices: next })
      if (value === JSON.stringify(previous)) return
      const temp = file + '.' + randomUUID()
      let created = false
      try {
        await writeFile(temp, value, { flag: 'wx', mode: 0o600, flush: true })
        created = true
        await rename(temp, file)
      } catch {
        if (created) await unlink(temp).catch(() => {})
        throw unavailable()
      }
    },
  }
}

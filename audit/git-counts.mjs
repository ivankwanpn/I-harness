// Opt in as a Vitest setup file. Record only command names, counts, and elapsed ms.
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { afterEach, afterAll } from 'vitest'
const stats = new Map()
function record({ process: p }) {
  const start = Date.now()
  p.once('spawn', () => {
    if (!/^(?:.*[\\/])?git(?:\.exe)?$/i.test(p.spawnfile)) return
    const name =
      p.spawnargs.find((x) =>
        [
          'rev-parse',
          'for-each-ref',
          'cat-file',
          'log',
          'diff',
          'ls-tree',
          'write-tree',
          'read-tree',
          'check-attr',
          'merge-base',
          'commit-tree',
          'update-ref',
          'hash-object',
          'config',
          'rev-list',
        ].includes(x),
      ) ?? 'other'
    p.once('close', () => {
      const row = stats.get(name) ?? [0, 0]
      row[0]++
      row[1] += Date.now() - start
      stats.set(name, row)
    })
  })
}
subscribe('child_process', record)
afterEach(() => {
  if (stats.size) console.info('git samples', JSON.stringify(Object.fromEntries(stats)))
  stats.clear()
})
afterAll(() => unsubscribe('child_process', record))

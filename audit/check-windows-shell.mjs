// Time the first Windows PowerShell start separately from the ordered approval exchange.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposable, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openLocalRunner } from '../apps/desktop/src/local-command.mjs'

const parent = await realpath(tmpdir())
const temp = await mkdtempDisposable(path.join(parent, 'ih-shell-'))
const id = await stat(temp.path, { bigint: true })
try {
  const directoryId = createHash('sha256').update(id.dev + ':' + id.ino).digest('hex')
  const runner = await openLocalRunner({ workspace: temp.path, directoryId })
  assert.equal(runner?.shell, 'powershell')
  const request = { command: 'Write-Output "desktop-fixture"' }
  const start = performance.now()
  const response = await runner.run(request, new AbortController().signal, () => true)
  const elapsedMs = Math.round(performance.now() - start)
  const result = JSON.parse(response.content)
  console.log(JSON.stringify({ shell: runner.shell, elapsedMs, exitCode: result.exitCode, error: response.errorCode }))
  assert.equal(response.errorCode, undefined)
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout.trim(), 'desktop-fixture')
} finally {
  const current = await stat(temp.path, { bigint: true })
  assert(current.dev === id.dev && current.ino === id.ino && path.dirname(await realpath(temp.path)) === parent)
  await temp.remove()
}

import { EventEmitter } from 'node:events'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { nodeTestTool } from '@ih-neo/proposal-verifier'

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), realpath: vi.fn() }))
vi.mock('node:child_process', async (original) => ({ ...(await original()), spawn: mocks.spawn }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original()
  return { ...fs, realpath: mocks.realpath.mockImplementation(fs.realpath) }
})
vi.mock('../src/vitest-platform.mjs', async (original) => ({
  ...(await original()),
  mapVerificationPaths: async () => ['/guest', '/node'],
}))

const revision = 'a'.repeat(40)
const proposal = { capture: async () => ({ revision, repositoryId: 'repo', ref: 'proposal', files: [] }) }
function verify(control) {
  // Only hash this fixture. Neither a native runtime nor a WSL distribution is needed.
  const tool = nodeTestTool(proposal, {
    node: import.meta.filename,
    workspace: path.join(import.meta.dirname, '../src'),
  })
  return tool.execute({ revision }, { signal: control.signal })
}

it('reports a stop during runtime path resolution without claiming a guest exit', async () => {
  const control = new AbortController()
  mocks.spawn.mockClear()
  mocks.realpath.mockImplementationOnce(async () => {
    control.abort()
    control.signal.throwIfAborted()
  })
  const out = await verify(control)
  expect(mocks.spawn).not.toHaveBeenCalled()
  expect(out.errorCode).toBe('VERIFY_STOPPED')
  expect(JSON.parse(out.content)).toEqual({
    recipe: 'node:test-v1',
    revision,
    verdict: 'stopped',
    launched: false,
    stopRequested: true,
    terminalReason: 'stopped-before-start',
  })
})

it.each([false, true])('keeps a missing stop receipt unconfirmed with launched=%s', async (launched) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  mocks.spawn.mockReturnValueOnce(child)
  const control = new AbortController()
  child.stdin.once('data', (data) => {
    const { runId } = JSON.parse(data)
    const send = (event) => child.stdout.write(JSON.stringify({ runId, ...event }) + '\n')
    send({ kind: 'ready' })
    if (launched) {
      send({ kind: 'launched' })
      send({ kind: 'exited', exitCode: 0 })
    }
    control.abort()
    child.emit('close', 1, null)
  })
  const out = await verify(control)
  expect(out.errorCode).toBe('VERIFY_UNCONFIRMED')
  expect(JSON.parse(out.content)).toMatchObject({
    launched,
    stopRequested: true,
    verdict: 'unconfirmed',
    exitCode: launched ? 0 : null,
    treeDrained: false,
    transportExit: { code: 1, signal: null },
    diagnostic: 'VERIFY_RECEIPT_MISSING',
  })
})

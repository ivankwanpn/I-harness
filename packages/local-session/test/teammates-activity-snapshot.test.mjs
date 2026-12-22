import { expect, it, vi } from 'vitest'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as journal from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { readTeamActivity } from '../src/teammates-delivery.mjs'

const changed = Object.assign(Error('append'), { code:'DIAGNOSTIC_GENERATION_UNSTABLE' })

it('retries the passive roster header when a completion appends during its first capture', async () => {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-roster-'))
  try {
    const project = path.join(temp.path, 'project')
    await mkdir(project)
    await withResource(await localWorkspace(project, { home: path.join(temp.path, 'home') }), async ws => {
      const birth = await withResource(await ws.location('lead').writer(false), log => log.records()[0].digest)
      const capture = vi.spyOn(journal, 'readDiagnosticTextGeneration').mockRejectedValueOnce(changed)
      try {
        expect(await ws.passiveSessionHeader('lead')).toMatchObject({ birth })
        expect(capture).toHaveBeenCalledTimes(2)
      } finally { capture.mockRestore() }
    })
  } finally { await temp.remove() }
})

it('reopens an unstable snapshot and checks access before each new read', async () => {
  const stable = { revision:4 }
  const read = vi.fn().mockRejectedValueOnce(changed).mockRejectedValueOnce(changed).mockResolvedValue(stable)
  const check = vi.fn()
  expect(await readTeamActivity(read, check)).toBe(stable)
  expect(read).toHaveBeenCalledTimes(3)
  expect(check).toHaveBeenCalledTimes(2)
  expect(check.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[1])
})

it('preserves a denied or replaced transcript, honors cancellation and bounds retries', async () => {
  const denied = Object.assign(Error('unavailable'), { code:'DIAGNOSTIC_GENERATION_UNAVAILABLE' })
  const immediate = vi.fn().mockRejectedValue(denied)
  await expect(readTeamActivity(immediate,vi.fn())).rejects.toBe(denied)
  expect(immediate).toHaveBeenCalledOnce()
  const replaced = vi.fn().mockRejectedValue(changed)
  await expect(readTeamActivity(replaced,async()=>{throw denied})).rejects.toBe(denied)
  expect(replaced).toHaveBeenCalledOnce()
  const churn = vi.fn().mockRejectedValue(changed)
  await expect(readTeamActivity(churn,vi.fn())).rejects.toBe(changed)
  expect(churn).toHaveBeenCalledTimes(4)
  const controller = new AbortController()
  controller.abort()
  await expect(readTeamActivity(churn,vi.fn(),controller.signal)).rejects.toMatchObject({name:'AbortError'})
  expect(churn).toHaveBeenCalledTimes(4)
})

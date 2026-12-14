import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const gateway = process.env.IH_AUDIT_GATEWAY

it.skipIf(!gateway)(
  'drives two real streamed turns into JSONL and verifies cold recovery with SQLite disabled',
  () => {
    const script = fileURLToPath(new URL('../../audit/probe-event-turn.mjs', import.meta.url))
    const run = spawnSync(process.execPath, ['--no-experimental-sqlite', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 80_000,
    })
    expect(run.error).toBeUndefined()
    expect(run.status, run.stderr).toBe(0)
    const r = JSON.parse(run.stdout)
    expect(r).toMatchObject({
      sqliteDisabled: true,
      providerCalls: ['chat', 'messages'],
      committedTurns: 2,
      coldProcessReplay: true,
      tornTailReadPreserved: true,
      writerRecoveredPrefix: true,
      partialEndWasNotCommitted: true,
      completeCorruptionRejected: true,
      secondWriterRefused: true,
      abruptChildExit: 23,
      interruptedTurn: 'started',
      recoveryCalls: ['chat'],
    })
    console.log('NEO_EVENT_TURN', JSON.stringify(r))
  },
  85_000,
)

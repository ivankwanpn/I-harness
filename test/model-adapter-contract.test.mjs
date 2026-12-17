import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const gateway = process.env.IH_AUDIT_GATEWAY
it.skipIf(!gateway)('consumes all shipped Neo model adapters and isolates an incomplete Messages stream', () => {
  const probe = fileURLToPath(new URL('../audit/probe-model-adapters.mjs', import.meta.url))
  const run = spawnSync(process.execPath, [probe, gateway], { encoding: 'utf8', windowsHide: true, timeout: 45_000 })
  expect(run.error).toBeUndefined()
  expect(run.status, run.stderr).toBe(0)
  expect(JSON.parse(run.stdout)).toMatchObject({
    calls: ['chat', 'messages', 'gemini', 'bedrock', 'messages', 'chat'], missingTerminalRejected: true, otherAdapterRecovered: true,
  })
}, 50_000)

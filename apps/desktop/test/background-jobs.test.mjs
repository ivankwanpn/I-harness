import { expect, it } from 'vitest'
import { qualifyBackgroundShell } from '../../../audit/probe-background-shell.mjs'
it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'completes an ordinary prompt and stops another foreground request while the same OS shell runs independently',
  async () => {
    const report = await qualifyBackgroundShell()
    expect(report).toMatchObject({
      foregroundWasOrdinaryInput: true,
      primaryStarts: 1,
      terminalEvents: 1,
      exitCode: 0,
      explicitSecondJobStop: 'stopped',
    })
    expect(report.events.slice(0, 4).map((e) => e.pid)).toEqual(Array(4).fill(report.pid))
  },
  30000,
)

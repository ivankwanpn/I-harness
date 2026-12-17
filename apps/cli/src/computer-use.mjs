import { parseArgs } from 'node:util'
import {
  createComputerUseRegistry,
  localFailure,
  normalizeInputGap,
} from '@ih-neo/local-session'

export const computerUseHelp = `ih-neo computer-use status [--json]
Reports the experimental computer-use policy core boundary. No native provider, tool, REPL, UI or automation is enabled.`

export async function runComputerUse(args) {
  if (args.includes('--help')) return console.log(computerUseHelp)
  let parsed
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { json: { type: 'boolean' } },
    })
  } catch {
    throw localFailure('INVALID_ARGUMENT', computerUseHelp)
  }
  const { values, positionals } = parsed
  if (positionals.length !== 1 || positionals[0] !== 'status') {
    throw localFailure('INVALID_ARGUMENT', computerUseHelp)
  }

  // Inspect a fresh exclusive provider slot only. Status never registers or
  // starts a provider, opens a workspace, loads a runtime or touches the OS.
  const registry = createComputerUseRegistry()
  const registeredProvider = registry.provider ?? null
  const inputGap = normalizeInputGap()
  const report = {
    package: '@ih-neo/computer-use',
    foundation: 'policy-core',
    experimental: true,
    nativeProvider: registeredProvider !== null,
    registeredProvider,
    toolsEnabled: false,
    replEnabled: false,
    uiEnabled: false,
    automationAvailable: false,
    inputGap,
  }
  if (values.json) {
    process.stdout.write(JSON.stringify(report) + '\n')
  } else {
    console.log(
      [
        'computer-use: experimental policy core (foundation only)',
        'native provider: ' + (report.nativeProvider ? registeredProvider : 'none'),
        'tools: disabled · REPL: disabled · UI: disabled · automation: unavailable',
        'input gap defaults: quiet ' + inputGap.quietForMs + ' ms · max wait ' + inputGap.maxWaitMs + ' ms · events ' + inputGap.events,
      ].join('\n'),
    )
  }
  return report
}

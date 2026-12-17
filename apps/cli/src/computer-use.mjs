import { parseArgs } from 'node:util'
import {
  createComputerUseHost,
  createComputerUseToolPackage,
  createComputerUseRegistry,
  localFailure,
  normalizeInputGap,
} from '@ih-neo/local-session'

export const computerUseHelp = `ih-neo computer-use status [--json]
Reports this default-off status probe only. This command starts no native provider or tools. Opt-in modes: ih-neo ask --computer-use read|control on an interactive TTY, or Desktop Settings → workspace tools (read-only observation/screenshots; separate controlled operations requiring per-call approval).`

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
  // Exercise the injected host boundary through local-session's public
  // re-export without a native provider, presenter or registration. The host
  // refuses all work in this state and the gated tool package factory must
  // decline to offer tools.
  const host = createComputerUseHost()
  const toolPackage = createComputerUseToolPackage({ host })
  const report = {
    package: '@ih-neo/computer-use',
    foundation: 'policy-core',
    experimental: true,
    statusProbeOnly: true,
    productionModes: {
      read: { cli: 'ih-neo ask --computer-use read', desktopExtension: 'computer-use', requiresTtyForCli: true },
      control: {
        cli: 'ih-neo ask --computer-use control',
        desktopExtension: 'computer-use-control',
        requiresTtyForCli: true,
      },
    },
    hostAvailable: typeof host.openSession === 'function' && typeof host.dispose === 'function',
    providerAvailable: host.providerAvailable,
    presenterAvailable: host.presenterAvailable,
    toolPackageOffered: toolPackage !== undefined,
    nativeProvider: registeredProvider !== null,
    registeredProvider,
    toolsEnabled: false,
    replEnabled: false,
    uiEnabled: false,
    automationAvailable: false,
    inputGap,
  }
  await host.dispose()
  if (values.json) {
    process.stdout.write(JSON.stringify(report) + '\n')
  } else {
    console.log(
      [
        'computer-use: status probe only (this command starts no provider or tools)',
        'host boundary: available · provider: none · presenter: none · tool package offered: no',
        'native provider: ' + (report.nativeProvider ? registeredProvider : 'none'),
        'this probe: no tools · opt-in CLI: ih-neo ask --computer-use read|control (TTY)',
        'Desktop opt-in: Settings → workspace tools → read-only observation/screenshots; separate controlled operations require per-call approval',
        'input gap defaults: quiet ' + inputGap.quietForMs + ' ms · max wait ' + inputGap.maxWaitMs + ' ms · events ' + inputGap.events,
      ].join('\n'),
    )
  }
  return report
}

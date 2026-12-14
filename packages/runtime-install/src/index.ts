import { checked, fail } from './errors.ts'
import { destination, inNewDirectory } from './files.ts'
import { measure, reopen } from './inspection.ts'
import { resolveRelease, selection, verifiedArchive } from './release.ts'
import type { NodeInstallHost, NodeInstaller, NodeInstallPlan } from './types.ts'

export { NodeInstallError } from './errors.ts'
export { unpackNodeTarGzip } from './tar-gzip.ts'
export type {
  InspectedNode,
  NodeArch,
  NodeArchive,
  NodeInstallation,
  NodeInstaller,
  NodeInstallHost,
  NodeInstallPlan,
  NodeInstallRequest,
  NodeRelease,
  NodeSource,
} from './types.ts'

export function createNodeInstaller(host: NodeInstallHost): NodeInstaller {
  return {
    async prepare(request, signal) {
      signal.throwIfAborted()
      const { info, source, directory } = selection(request)
      const parent = await destination(directory, signal)
      const release = await checked(signal, 'INVALID_RELEASE', () => resolveRelease(host, info, signal))
      let used = false
      const plan: NodeInstallPlan = {
        directory,
        source,
        release,
        async install(confirmedVersion, signal) {
          signal.throwIfAborted()
          if (used || confirmedVersion !== release.version) fail('CONFIRMATION_REQUIRED')
          used = true
          await destination(directory, signal, parent)
          const archive = await verifiedArchive(host, source, release, signal)
          return inNewDirectory(directory, parent, signal, async () => {
            await checked(signal, 'UNPACK_FAILED', () => host.unpack({ archive, release, directory }, signal))
            const candidate = await measure(host, directory, release, signal)
            if (!host.probe) return candidate
            const observed = await checked(signal, 'PROBE_FAILED', () => host.probe!(candidate, signal))
            if (
              observed?.runtimeSha256 !== candidate.node.sha256 ||
              observed.platform !== 'linux' ||
              observed.arch !== release.arch ||
              observed.version !== release.version ||
              observed.npmVersion !== release.npmVersion
            )
              fail('PROBE_FAILED')
            return reopen(host, candidate, signal)
          })
        },
      }
      return Object.freeze(plan)
    },
    reopen: (saved, signal) => reopen(host, saved, signal),
  }
}

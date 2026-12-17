const hosts = new WeakMap()

export function getModelRuntimeHost(load) {
  return load && (typeof load === 'object' || typeof load === 'function') ? hosts.get(load) : undefined
}

export function registerModelRuntimeHost(load, host) {
  if (load && (typeof load === 'object' || typeof load === 'function')) hosts.set(load, host)
}

export function deleteModelRuntimeHost(load) {
  if (load && (typeof load === 'object' || typeof load === 'function')) hosts.delete(load)
}

export async function closeModelRuntimeHosts(load) {
  const host = getModelRuntimeHost(load)
  if (!host) return
  if (host.closing) return host.closing
  const run = (async () => {
    const failures = []
    for (const [directory, codex] of [...host.codex.entries()]) {
      try {
        await codex.close?.()
        host.codex.delete(directory)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) {
      host.failed = true
      throw failures.length === 1
        ? failures[0]
        : new AggregateError(failures, 'Model runtime host cleanup failed')
    }
    host.failed = false
    deleteModelRuntimeHost(load)
  })()
  host.closing = run
  try {
    await run
  } finally {
    if (host.closing === run) host.closing = undefined
  }
}

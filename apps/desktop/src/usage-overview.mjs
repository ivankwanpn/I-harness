// Keep at most one read-only collection for a settings pane. Changing filters
// shares only the source read, never the result of another selector.
export function usageOverview(workspace, lifetime) {
  let current
  function close() {
    current?.controller.abort()
    current = undefined
  }
  lifetime.addEventListener('abort', close, { once: true })
  async function read({ viewId, query, release } = {}) {
    if (typeof viewId !== 'string' || !viewId || viewId.length > 128)
      throw Object.assign(Error('用量檢視識別無效。'), { code: 'INVALID_USAGE_VIEW' })
    if (release === true) {
      if (current?.id === viewId) close()
      return true
    }
    lifetime.throwIfAborted()
    if (current?.id !== viewId) {
      close()
      const controller = new AbortController()
      current = { id: viewId, controller, read: workspace.openUsageOverview(controller.signal) }
    }
    const source = current
    let project
    try {
      project = await source.read
    } catch (error) {
      if (source === current) close()
      throw error
    }
    source.controller.signal.throwIfAborted()
    return project(query === undefined ? {} : query)
  }
  return { read, close }
}

const unavailable = () => ({ kind: 'unavailable', reason: 'unavailable' })
/** Only the mounted output panel in this view may retain a frozen query index. */
export function outputBrowser(workspace) {
  const panels = new WeakMap()
  function release(view, key) {
    const p = panels.get(view)
    if (!p || p.key !== key) return
    panels.delete(view)
    view.fileReads.signal.removeEventListener('abort', p.stop)
    p.owner.abort()
    void p.ready.then(
      (s) => s.dispose(),
      () => {},
    )
  }
  return {
    close(view, key) {
      if (view) release(view, key)
    },
    async page(view, id, p) {
      if (
        !view ||
        view.id !== id ||
        !view.birth ||
        p.birth !== view.birth ||
        typeof p.readerId !== 'string' ||
        !/^[-a-zA-Z0-9_]{1,100}$/.test(p.readerId)
      )
        return unavailable()
      view.fileReads.signal.throwIfAborted()
      let panel = panels.get(view)
      if (!panel || panel.key !== p.readerId || p.refresh === true) {
        if (panel) release(view, panel.key)
        const owner = new AbortController()
        const signal = AbortSignal.any([owner.signal, view.fileReads.signal])
        panel = {
          key: p.readerId,
          owner,
          stop: () => release(view, p.readerId),
          ready: workspace.outputs.open(id, { birth: view.birth, cursor: p.query?.cursor }, signal),
        }
        panels.set(view, panel)
        view.fileReads.signal.addEventListener('abort', panel.stop, { once: true })
      }
      const saved = await panel.ready
      panel.owner.signal.throwIfAborted()
      const result = await saved.page(p.query, panel.owner.signal)
      panel.owner.signal.throwIfAborted()
      view.fileReads.signal.throwIfAborted()
      return result
    },
  }
}

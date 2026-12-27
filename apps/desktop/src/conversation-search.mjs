import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { localFailure } from '@ih-neo/local-session'

const stale = () => localFailure('STALE_SEARCH', '這次搜尋已更新。')
const changed = () => localFailure('WORKSPACE_CHANGED', '工作區資料夾已變更，請重新選取。')
function searchWorker(config, progress) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(systemroot|windir|programfiles|home|userprofile|homedrive|homepath|tmp|temp|tmpdir)$/i.test(name),
    ),
  )
  const worker = new Worker(new URL('./conversation-search-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: {
      home: config.home ?? process.env.IH_NEO_HOME,
    },
    env: { ...env, IH_COMMIT_SCAN_CACHE: '0' },
  })
  const pending = new Map()
  let serial = 0,
    stopped = false
  const failed = () => localFailure('SEARCH_WORKER_UNAVAILABLE', '搜尋程序已結束，請重新搜尋。')
  const exited = new Promise((resolve) =>
    worker.once('exit', () => {
      stopped = true
      for (const waiter of pending.values()) waiter.reject(failed())
      pending.clear()
      resolve()
    }),
  )
  worker.on('error', () => {
    for (const waiter of pending.values()) waiter.reject(failed())
    pending.clear()
  })
  worker.on('message', ({ key, value, error, progress: status }) => {
    if (status) {
      progress?.(status)
      return
    }
    const waiter = pending.get(key)
    if (!waiter) return
    pending.delete(key)
    if (error && waiter.kind === 'catalog') {
      waiter.reject(
        error === 'WORKSPACE_CHANGED' ? changed() : localFailure(error, '無法讀取會話清單，請重試。'),
      )
      return
    }
    if (error)
      waiter.reject(
        error === 'STALE_SEARCH'
          ? stale()
          : localFailure(
              error,
              error === 'STALE_HISTORY_CURSOR' || error === 'WORKSPACE_CHANGED'
                ? '搜尋結果的來源已變更，請重新搜尋。'
                : '搜尋未完成，請重新搜尋。',
            ),
      )
    else waiter.resolve(value)
  })
  return {
    get stopped() {
      return stopped
    },
    request(kind, params) {
      if (stopped) throw failed()
      const key = ++serial,
        wait = Promise.withResolvers()
      pending.set(key, { kind, resolve: wait.resolve, reject: wait.reject })
      try {
        worker.postMessage({ key, kind, params })
      } catch (error) {
        pending.delete(key)
        throw error
      }
      return wait.promise
    },
    close() {
      if (!stopped) worker.postMessage({ kind: 'shutdown' })
      return exited
    },
  }
}
const identifier = (id) => typeof id === 'string' && id.length > 0 && id.length <= 128

/** Expanded folders share a reader without opening a conversation or owning a search dialog. */
export function workspaceSessionLists(config, resolve) {
  let channel,
    retiring,
    idle,
    active = 0,
    closed = false
  const unknown = () => localFailure('WORKSPACE_UNKNOWN', '這個工作區尚未加入導覽。')
  function ensureOpen() {
    if (closed) throw localFailure('HOST_CLOSED', 'The desktop host closed.')
  }
  function retire() {
    clearTimeout(idle)
    if (channel) {
      retiring = channel.close()
      channel = undefined
    }
    return retiring
  }
  return {
    async list(folderId, withBirth = false) {
      ensureOpen()
      if (!identifier(folderId)) throw unknown()
      clearTimeout(idle)
      active++
      try {
        const folder = await resolve(folderId)
        // A new expansion may arrive while the previous worker is still exiting.
        if (retiring) await retiring
        ensureOpen()
        if (!folder) throw unknown()
        const { id, path: workspace, directoryId } = folder
        if (
          id !== folderId ||
          typeof workspace !== 'string' ||
          !path.isAbsolute(workspace) ||
          !identifier(directoryId)
        )
          throw changed()
        if (!channel || channel.stopped) channel = searchWorker(config)
        return await channel.request('catalog', {
          folder: { id, path: workspace, directoryId },
          withIssues: true,
          withBirth,
        })
      } finally {
        active--
        // A pin, rename and refresh often arrive one after another. Keep the
        // worker warm briefly, never its results or the resolved folder.
        if (!active && channel && !closed) {
          idle = setTimeout(retire, 2000)
          idle.unref()
        }
      }
    },
    async close() {
      closed = true
      await retire()
    },
  }
}

export function conversationFinder(config, ws, navigation, emit) {
  let channel, owner, dialog
  const self = ws && { id: ws.sessionScope, path: ws.workspace, directoryId: ws.directoryId }
  function reader() {
    if (!channel || channel.stopped)
      channel = searchWorker(config, (progress) => {
        if (owner?.id === progress.id) emit({ type: 'search/progress', dialog, ...progress })
      })
    return channel
  }
  const retiring = new Set()
  function retire() {
    const old = channel
    channel = undefined
    owner = undefined
    dialog = undefined
    if (!old) return
    const done = old.close()
    retiring.add(done)
    void done.finally(() => retiring.delete(done))
    return done
  }
  async function deliver(started, response) {
    const page = await response
    if (owner !== started) throw stale()
    for (const hit of page.hits) started.hits.add(JSON.stringify([hit.folderId, hit.sessionId, hit.anchor]))
    return page
  }
  return {
    async list(withIssues, withBirth = false) {
      if (!self) throw localFailure('WORKSPACE_REQUIRED', '請先開啟工作區。')
      const instance = reader()
      try {
        return await instance.request('catalog', { folder: self, withIssues, withBirth })
      } finally {
        if (channel === instance && !dialog) void retire()
      }
    },
    async request(kind, p) {
      if (!identifier(p.dialog)) throw stale()
      if (kind === 'search/close') {
        if (p.dialog === dialog) await retire()
        return
      }
      if (kind === 'search/cancel') {
        if (owner?.id === p.id && dialog === p.dialog) {
          owner = undefined
          await channel?.request('cancel', { id: p.id })
        }
        return
      }
      if (kind === 'search/more') {
        if (!owner || owner.id !== p.id || dialog !== p.dialog || !identifier(p.cursor)) throw stale()
        return deliver(owner, channel.request('more', { id: p.id, cursor: p.cursor }))
      }
      if (kind === 'search/resolve') {
        const started = owner
        if (
          !started ||
          p.dialog !== dialog ||
          p.id !== started.id ||
          !started.hits.has(JSON.stringify([p.folderId, p.sessionId, p.anchor]))
        )
          throw stale()
        const folder = started.folders.find((row) => row.id === p.folderId)
        await channel.request('verify', { id: p.id, folder, sessionId: p.sessionId, anchor: p.anchor })
        if (owner !== started) throw stale()
        return { folder, sessionId: p.sessionId, anchor: p.anchor }
      }
      const limit = p.limit ?? 30
      if (
        kind !== 'search/start' ||
        !identifier(p.id) ||
        typeof p.query !== 'string' ||
        !p.query.trim() ||
        p.query.length > 512 ||
        !['session', 'workspace', 'project', 'all'].includes(p.scope) ||
        (p.scope === 'session' && (!identifier(p.sessionId) || typeof p.birth !== 'string' ||
          !/^[a-f0-9]{64}$/.test(p.birth))) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw localFailure('INVALID_SEARCH', '請輸入 1 至 512 字的搜尋文字並選擇範圍。')
      if (dialog && dialog !== p.dialog) void retire()
      const started = { id: p.id, hits: new Set(), folders: [] }
      owner = started
      dialog = p.dialog
      if (!self && p.scope !== 'all') throw localFailure('SEARCH_SCOPE_UNAVAILABLE', '請選擇工作區。')
      let folders = [self]
      if (p.scope === 'all' || p.scope === 'project') {
        const state = await navigation?.list()
        if (!state) throw localFailure('SEARCH_SCOPE_UNAVAILABLE', '此工作區沒有專案目錄。')
        if (p.scope === 'all') folders = state.folders
        else {
          const project = state.folders.find((f) => f.id === self.id)?.project
          if (!project) throw localFailure('SEARCH_SCOPE_UNAVAILABLE', '此工作區尚未加入專案。')
          folders = state.folders.filter((f) => f.project === project)
        }
      }
      if (owner !== started) throw stale()
      started.folders = folders
      return deliver(started, reader().request('start', {
        id: p.id, query: p.query, folders, limit,
        ...(p.scope === 'session' && { target: { sessionId: p.sessionId, birth: p.birth } }),
      }))
    },
    async close() {
      retire()
      await Promise.all([...retiring])
    },
  }
}

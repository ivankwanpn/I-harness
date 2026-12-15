import { isDeepStrictEqual } from 'node:util'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
import { fetchProvider, searchProvider } from './search-provider.mjs'
import { webCredentials } from './web-credentials.mjs'

const defaults = {
  searchProvider: 'off',
  fetchProvider: 'off',
  count: 10,
  maxUses: 5,
  searchBilling: 'auto',
  fetchBilling: 'auto',
}
const changed = () => localFailure('WEB_SEARCH_CHANGED', '網頁搜尋設定已變更，請重新整理。')
const invalid = () => localFailure('WEB_SEARCH_INVALID', '請檢查網頁搜尋、讀頁及計費連線設定。')

function preference(input) {
  const { searchProvider, fetchProvider, count, maxUses, searchBilling, fetchBilling } = input ?? {}
  if (
    !['off', 'auto', 'deepseek', 'messages'].includes(searchProvider) ||
    !['off', 'http', 'deepseek'].includes(fetchProvider) ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 50 ||
    !Number.isInteger(maxUses) ||
    maxUses < 1 ||
    maxUses > 10 ||
    typeof searchBilling !== 'string' ||
    typeof fetchBilling !== 'string'
  )
    throw invalid()
  return { searchProvider, fetchProvider, count, maxUses, searchBilling, fetchBilling }
}

export function webSearchSettings(storage, root, scope, assertWorkspace, load) {
  const journal = featureJournal(storage, root, scope, { kind: 'ih-neo/web-providers', schema: 1, scope })
  function snapshot(rows, decode) {
    const value = rows.length ? preference(decode(rows.at(-1))) : defaults
    return { revision: rows.length, ...value }
  }
  async function read() {
    await assertWorkspace()
    const { accounts, hasEnvKey } = await webCredentials(load)
    return { ...(await journal.read(snapshot)), accounts, hasEnvKey }
  }
  async function save(input) {
    const value = preference(input)
    const { revision } = input
    if (!Number.isSafeInteger(revision) || revision < 0) throw changed()
    await assertWorkspace()
    const { accounts, hasEnvKey } = await webCredentials(load)
    for (const id of [value.searchBilling, value.fetchBilling]) {
      if (id !== 'auto' && id !== 'env' && !accounts.some((a) => a.id === id)) throw invalid()
    }
    if (!(await journal.append(revision, value, assertWorkspace))) throw changed()
    return { revision: revision + 1, ...value, accounts, hasEnvKey }
  }

  function launcher(bound, billing, route, profile) {
    const check = (current) => {
      if (!isDeepStrictEqual(current, bound)) throw changed()
    }
    return async (signal, start) => {
      let apiKey
      if (route) {
        await assertWorkspace()
        check(await journal.read(snapshot))
        const current = await webCredentials(load, profile)
        apiKey = await current.resolve(billing, route, signal)
      }
      // A save can win while resolving a key. Serialize the last check and synchronous dispatch only.
      let pending
      await journal.change(async (rows, decode) => {
        check(snapshot(rows, decode))
        await assertWorkspace()
        signal.throwIfAborted()
        pending = start(apiKey)
        void pending.catch(() => {})
      }, assertWorkspace)
      return pending
    }
  }

  async function providers(profile) {
    await assertWorkspace()
    const bound = await journal.read(snapshot)
    const { searchBilling, fetchBilling } = bound
    let credentials
    if (bound.searchProvider !== 'off' || bound.fetchProvider === 'deepseek')
      credentials = await webCredentials(load, profile).catch(() => undefined)
    const search = bound.searchProvider === 'off' ? undefined : credentials?.select(searchBilling)
    const page = bound.fetchProvider === 'deepseek' ? credentials?.select(fetchBilling) : undefined
    return {
      searchBilling: search?.id,
      fetchBilling: page?.id,
      search: search && searchProvider(bound, launcher(bound, searchBilling, search, profile)),
      fetch:
        page || bound.fetchProvider === 'http'
          ? fetchProvider(bound, launcher(bound, fetchBilling, page, profile))
          : undefined,
    }
  }
  return { settings: { read, save }, providers }
}

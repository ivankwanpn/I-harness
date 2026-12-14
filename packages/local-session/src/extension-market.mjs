import { createHash } from 'node:crypto'
import {
  parseMarketplace,
  prepareMarketSkillPin,
  diffMarketSkillPins,
  replayMarketSkillEvents,
} from '@ih-neo/extension-market'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
const sources = Object.freeze({
  claude: {
    title: 'Claude Code 官方市集',
    slug: 'anthropics/claude-plugins-official',
    format: 'claude-code',
    path: '.claude-plugin/marketplace.json',
    manifest: '.claude-plugin/plugin.json',
  },
  codex: {
    title: 'Codex 官方市集',
    slug: 'openai/plugins',
    format: 'codex',
    path: '.agents/plugins/marketplace.json',
    manifest: '.codex-plugin/plugin.json',
  },
})
const sha = (b) => createHash('sha256').update(b).digest('hex')
const error = (code, msg) => {
  throw localFailure(code, msg)
}
const revision = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v)
const safe = (p) =>
  typeof p === 'string' &&
  p
    .split('/')
    .every((x) => x && x !== '.' && x !== '..' && x.toLowerCase() !== '.git' && !/[\\:\0-\x1f]/.test(x))
const encoded = (p) => p.split('/').map(encodeURIComponent).join('/')
async function fetchBytes(url, signal, limit) {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    redirect: 'error',
    credentials: 'omit',
    headers: { 'user-agent': 'I-Harness-market', accept: '*/*' },
  })
  if (!response.ok) error('MARKET_FETCH_FAILED', '無法讀取此版本的官方目錄（HTTP ' + response.status + '）。')
  if (Number(response.headers.get('content-length')) > limit)
    error('MARKET_DOCUMENT_TOO_LARGE', '來源超出目前可讀取的大小。')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) error('MARKET_DOCUMENT_TOO_LARGE', '來源超出目前可讀取的大小。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
export function extensionMarket(storage, root, id, authorize, signal, readBytes = fetchBytes) {
  const lib = featureJournal(storage, root, 'library', {
    kind: 'ih-neo/market-skills',
    schema: 1,
    workspace: id,
  })
  const sourcesFor = (key) => {
    const def = sources[key]
    if (!Object.hasOwn(sources, key) || !def) error('MARKET_UNKNOWN', '請選擇已登記的市集。')
    return def
  }
  const catalogFor = (key) =>
    featureJournal(storage, root, 'catalog-' + key, {
      kind: 'ih-neo/market-catalog',
      schema: 1,
      workspace: id,
      source: key,
    })
  const last = (rows, decode) => (rows.length ? decode(rows.at(-1)) : null)
  const doc = (key, commit, path, bytes) => ({ sourceId: key, revision: 'git:' + commit, path, bytes })
  const asset = (s, commit, file) =>
    'https://raw.githubusercontent.com/' + s.slug + '/' + commit + '/' + encoded(file)
  const saved = (key) => catalogFor(key).read(last)
  const registry = () => Object.entries(sources).map(([key, s]) => ({ key, title: s.title, repo: s.slug }))
  async function browse(key, query = '', offset = 0) {
    sourcesFor(key)
    const state = await saved(key)
    if (!Number.isSafeInteger(offset) || offset < 0 || typeof query !== 'string')
      error('MARKET_QUERY_INVALID', '市集查詢無效。')
    const q = query.trim().toLowerCase(),
      filtered = (state?.entries ?? []).filter(
        (v) => !q || [v.name, v.title, v.description, v.category].some((t) => t?.toLowerCase().includes(q)),
      )
    return {
      sources: registry(),
      key,
      revision: state?.commit ?? null,
      total: filtered.length,
      sourceCount: state?.entries.length ?? 0,
      rejected: state?.rejected ?? 0,
      rows: filtered.slice(offset, offset + 35),
      next: offset + 35 < filtered.length ? offset + 35 : null,
    }
  }
  async function refresh(key) {
    const source = sourcesFor(key),
      before = await saved(key)
    const head = JSON.parse(
        (
          await readBytes('https://api.github.com/repos/' + source.slug + '/commits/HEAD', signal, 3000000)
        ).toString(),
      ),
      latest = head.sha,
      tree = head.commit?.tree?.sha
    if (!revision(latest) || !revision(tree)) error('MARKET_REVISION_UNKNOWN', '無法核對市集版本。')
    const bytes = await readBytes(asset(source, latest, source.path), signal, 16000000),
      catalog = parseMarketplace(source.format, doc(key, latest, source.path, bytes))
    const entries = catalog.entries.map((e) => ({
      name: e.name,
      title: e.title,
      description: e.description ?? '',
      category: e.category ?? '',
      version: e.version ?? null,
      source: e.source,
      capabilities: e.capabilities.map((c) => ({ field: c.field, neo: c.neo })),
      policy: e.policy?.installation ?? null,
    }))
    const state = {
      commit: latest,
      tree,
      hash: sha(bytes),
      entries,
      rejected: catalog.rejectedEntries.length,
    }
    await catalogFor(key).change((rows, decode) => {
      const current = last(rows, decode)
      if (current?.commit === latest && current.hash === state.hash) return
      if (current?.commit !== before?.commit) error('MARKET_REFRESH_RACED', '市集已由另一個視窗更新。')
      return state
    }, authorize)
    return browse(key)
  }
  const trees = new Map()
  async function detail(key, name, commit) {
    const s = sourcesFor(key),
      stored = await saved(key),
      entry = stored?.entries.find((e) => e.name === name)
    if (!revision(commit) || stored?.commit !== commit || !entry)
      error('MARKET_REVISION_CHANGED', '目錄已更新，請重新選取外掛。')
    const base = {
      name,
      title: entry.title,
      description: entry.description,
      commit,
      capabilities: entry.capabilities,
      skills: [],
      rawRuntime: false,
    }
    if (entry.source.kind !== 'local' || entry.policy === 'NOT_AVAILABLE') return base
    const prefix = entry.source.path === '.' ? '' : entry.source.path.replace(/^\.\//, '') + '/'
    if (prefix && !safe(prefix.slice(0, -1))) return base
    const tag = key + '/' + commit
    let tree = trees.get(tag)
    if (!tree) {
      const json = JSON.parse(
        (
          await readBytes(
            'https://api.github.com/repos/' + s.slug + '/git/trees/' + stored.tree + '?recursive=1',
            signal,
            32000000,
          )
        ).toString(),
      )
      if (json.truncated || !Array.isArray(json.tree) || json.sha !== stored.tree)
        error('MARKET_TREE_INCOMPLETE', '這個版本的目錄樹無法完整核對。')
      tree = new Set(
        json.tree
          .filter((v) => v.type === 'blob' && ['100644', '100755'].includes(v.mode) && safe(v.path))
          .map((v) => v.path),
      )
      trees.clear()
      trees.set(tag, tree)
    }
    const manifest = prefix + s.manifest
    if (!tree.has(manifest)) return base
    const files = [...tree].filter(
      (p) =>
        p.startsWith(prefix + 'skills/') &&
        /^[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md$/.test(p.slice((prefix + 'skills/').length)),
    )
    return { ...base, manifest, skills: files.map((p) => ({ name: p.split('/').at(-2), path: p })) }
  }
  async function preview(key, name, commit, skill) {
    const s = sourcesFor(key),
      entry = await detail(key, name, commit),
      selected = entry.skills.find((e) => e.name === skill)
    if (!selected || !entry.manifest)
      error('MARKET_SKILL_UNAVAILABLE', '這個外掛沒有可由 Neo 匯入的指定技能。')
    const catBytes = await readBytes(asset(s, commit, s.path), signal, 16000000),
      cat = parseMarketplace(s.format, doc(key, commit, s.path, catBytes))
    const snapshot = await saved(key)
    if (snapshot?.commit !== commit || snapshot?.hash !== sha(catBytes))
      error('MARKET_REVIEW_CHANGED', '目前的市集目錄與先前選取的版本不符。')
    const manifest = doc(
      key,
      commit,
      entry.manifest,
      await readBytes(asset(s, commit, entry.manifest), signal, 1000000),
    )
    const bytes = await readBytes(asset(s, commit, selected.path), signal, 2000000),
      digest = sha(bytes)
    const pin = prepareMarketSkillPin({
      catalog: cat,
      plugin: name,
      manifest,
      skill: doc(key, commit, selected.path, bytes),
      review: { name: skill, sha256: digest, description: entry.description || entry.title },
    })
    const { current, expectedPinSha256, afterRemoval } = await lib.read((rows, decode) => {
      const current = fold(rows, decode).get(pin.id)
      return {
        current,
        expectedPinSha256: installedKey(current),
        afterRemoval: lastRemoval(rows, decode, pin.id),
      }
    })
    const review = diffMarketSkillPins(current?.pin ?? null, pin)
    return {
      id: pin.id,
      source: key,
      plugin: name,
      skill,
      commit,
      path: selected.path,
      sha256: digest,
      description: pin.description,
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      pin,
      review: {
        ...review,
        kind: current && !current.pin ? 'reconfirm' : review.kind,
        expectedPinSha256,
        afterRemoval,
      },
    }
  }
  // A legacy file digest cannot stand in for review of a manifest. Its opaque identity permits
  // explicit removal or re-review only. Reading the library never upgrades an existing grant.
  function installedKey(record) {
    if (!record) return null
    return (
      record.pin?.pinSha256 ??
      sha(JSON.stringify(['legacy-skill', record.id, record.commit, record.path, record.sha256]))
    )
  }
  // An old install confirmation must not become valid again after explicit removal.
  function lastRemoval(rows, decode, id) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const e = decode(rows[i])
      if (e.type === 'remove' && e.id === id)
        return sha(JSON.stringify(['removed-skill', id, rows[i].digest]))
    }
    return null
  }
  function checkReview(current, change) {
    const prior = current?.pin
    replayMarketSkillEvents([
      ...(prior
        ? [{ type: 'install', pin: prior, reviewedPinSha256: prior.pinSha256, expectedPinSha256: null }]
        : []),
      change,
    ])
  }
  const fold = (rows, decode) => {
    const map = new Map()
    for (const r of rows) {
      const e = decode(r)
      if (e.type === 'install') {
        const r = e.record
        if (r.pin) {
          const p = r.pin
          if (
            r.id !== p.id ||
            r.source !== p.source ||
            r.plugin !== p.plugin ||
            r.skill !== p.skill ||
            r.path !== p.path ||
            'git:' + r.commit !== p.revision ||
            r.description !== p.description ||
            r.sha256 !== p.sha256 ||
            sha(r.text) !== p.sha256
          )
            error('MARKET_PIN_INVALID', '技能內容與核對紀錄不符。')
          checkReview(map.get(r.id), {
            type: 'install',
            pin: p,
            reviewedPinSha256: e.reviewedPinSha256,
            expectedPinSha256: e.expectedPinSha256,
          })
        }
        map.set(r.id, r)
      } else if (e.type === 'remove') {
        // Older clients wrote {type:'remove',id}. Respect revocation even after a newer install.
        if (map.get(e.id)?.pin && Object.hasOwn(e, 'expectedPinSha256')) checkReview(map.get(e.id), e)
        map.delete(e.id)
      } else error('MARKET_PIN_INVALID', '技能操作紀錄不完整。')
    }
    return map
  }
  const list = () =>
    lib.read((rows, decode) =>
      [...fold(rows, decode).values()].map(({ text, ...r }) => ({
        ...r,
        installedKey: installedKey(r),
        afterRemoval: lastRemoval(rows, decode, r.id),
      })),
    )
  const read = (id) => lib.read((rows, decode) => fold(rows, decode).get(id) ?? null)
  async function install(p) {
    const { review, ...rec } = await preview(p.source, p.plugin, p.commit, p.skill)
    if (rec.sha256 !== p.sha256 || rec.pin.pinSha256 !== p.reviewedPinSha256)
      error('MARKET_REVIEW_CHANGED', '目錄、能力宣告或技能內容已變更，請重新確認。')
    await lib.change(
      (rows, decode) => {
        const old = fold(rows, decode).get(rec.id)
        if (old?.pin?.pinSha256 === p.reviewedPinSha256) return
        if (
          installedKey(old) !== p.expectedPinSha256 ||
          lastRemoval(rows, decode, rec.id) !== (p.afterRemoval ?? null)
        )
          error('MARKET_REVIEW_CHANGED', '技能曾變更或移除，請重新確認。')
        const expectedPinSha256 = old?.pin?.pinSha256 ?? null
        checkReview(old, {
          type: 'install',
          pin: rec.pin,
          reviewedPinSha256: p.reviewedPinSha256,
          expectedPinSha256,
        })
        return { type: 'install', record: rec, reviewedPinSha256: p.reviewedPinSha256, expectedPinSha256 }
      },
      async () => {
        await authorize()
        const latest = await saved(p.source)
        if (latest?.commit !== p.commit || latest.hash !== rec.pin.catalog.sha256)
          error('MARKET_REVIEW_CHANGED', '市集在確認期間已更新，請重新預覽。')
      },
    )
    return list()
  }
  async function remove(id, digest, expectedPinSha256, afterRemoval = null) {
    await lib.change((rows, decode) => {
      const old = fold(rows, decode).get(id)
      if (!old) return
      if (
        old.sha256 !== digest ||
        installedKey(old) !== expectedPinSha256 ||
        lastRemoval(rows, decode, id) !== afterRemoval
      )
        error('MARKET_REVIEW_CHANGED', '技能已變更。')
      const event = { type: 'remove', id, expectedPinSha256 }
      if (old.pin) checkReview(old, event)
      return event
    }, authorize)
    return list()
  }
  return { registry, browse, refresh, detail, preview, install, remove, list, read }
}

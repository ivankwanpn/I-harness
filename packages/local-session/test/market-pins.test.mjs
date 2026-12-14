import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { extensionMarket } from '../src/extension-market.mjs'
import { featureJournal } from '../src/feature-journal.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const json = (value) => Buffer.from(JSON.stringify(value))
const changed = { code: 'MARKET_REVIEW_CHANGED' }
const source = 'codex'
const plugin = 'editor'
const skill = 'proofread'
const id = sha([source, plugin, skill].join('\0'))
const commit = 'a'.repeat(40)
const manifestPath = 'plugins/editor/.codex-plugin/plugin.json'
const path = 'plugins/editor/skills/proofread/SKILL.md'
const description = 'Review spelling'
const text = '# Proofread\r\nCheck spelling.\r\n'
const sha256 = sha(text)
const original = { id, source, plugin, skill, commit, path, description, sha256 }

function confirm({ source, plugin, commit, skill, sha256, pin, review }) {
  return {
    source,
    plugin,
    commit,
    skill,
    sha256,
    reviewedPinSha256: pin.pinSha256,
    expectedPinSha256: review.expectedPinSha256,
    afterRemoval: review.afterRemoval,
  }
}

async function fixture({ legacy = false } = {}) {
  const parent = process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()
  const root = await mkdtemp(join(parent, 'neo-market-pins-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const load = await openRuntime(gateway)
  onTestFinished(() => load.close())
  const storage = await load('session-commit-log')
  const workspace = sha('market fixture')
  const library = featureJournal(storage, root, 'library', {
    kind: 'ih-neo/market-skills',
    schema: 1,
    workspace,
  })
  // Write the old event directly so the fixture never gets an implicit review.
  if (legacy) await library.append(0, { type: 'install', record: { ...original, text } })

  const entry = { name: plugin, source: './plugins/editor', description, version: '1.0' }
  const files = { commit, catalog: { name: 'sample', plugins: [entry] }, manifest: { name: plugin }, text }
  const tree = 'b'.repeat(40)
  const api = 'https://api.github.com/repos/openai/plugins/'
  async function readBytes(url) {
    const raw = 'https://raw.githubusercontent.com/openai/plugins/' + files.commit + '/'
    if (url === api + 'commits/HEAD') return json({ sha: files.commit, commit: { tree: { sha: tree } } })
    if (url === api + 'git/trees/' + tree + '?recursive=1')
      return json({
        sha: tree,
        tree: [manifestPath, path].map((path) => ({ path, type: 'blob', mode: '100644' })),
      })
    if (url === raw + '.agents/plugins/marketplace.json') return json(files.catalog)
    if (url === raw + manifestPath) {
      await files.beforeManifest?.()
      return json(files.manifest)
    }
    if (url === raw + path) return Buffer.from(files.text)
    throw new Error('Unexpected market request ' + url)
  }

  const open = () => extensionMarket(storage, root, workspace, () => {}, load.signal, readBytes)
  const market = open()
  await market.refresh(source)
  const preview = (host = market) => host.preview(source, plugin, files.commit, skill)
  const writes = () => library.read((rows) => rows.length)
  return { market, open, files, preview, writes, library }
}

describe.skipIf(!gateway)('market pins with the native journal', () => {
  it('prevents an old confirmation from restoring a removed skill and honors an older client revocation', async () => {
    const { market, preview, library, open } = await fixture()
    const first = await preview()
    await market.install(confirm(first))
    await market.remove(id, first.sha256, first.pin.pinSha256)
    await expect(market.install(confirm(first))).rejects.toMatchObject(changed)
    const fresh = await preview()
    expect(fresh.review.expectedPinSha256).toBeNull()
    expect(fresh.review.afterRemoval).toMatch(/^[0-9a-f]{64}$/)
    await market.install(confirm(fresh))
    await expect(market.remove(id, first.sha256, first.pin.pinSha256)).rejects.toMatchObject(changed)
    await library.append(3, { type: 'remove', id })
    expect(await open().list()).toEqual([])
    await expect(market.install(confirm(fresh))).rejects.toMatchObject(changed)
    await market.install(confirm(await preview()))
    expect((await open().list())[0].pin).toEqual(first.pin)
  })
  it('rejects replacement of the pinned catalog while reading the manifest', async () => {
    const { market, preview, files, writes } = await fixture()
    const first = await preview()
    files.beforeManifest = async () => {
      files.catalog.plugins[0].version = 'another'
      await market.refresh(source)
    }
    await expect(market.install(confirm(first))).rejects.toMatchObject(changed)
    expect(await writes()).toBe(0)
  })
  it.each([
    [
      'catalog metadata',
      (files) => {
        files.catalog.plugins[0].version = '1.1'
      },
    ],
    [
      'manifest permissions',
      (files) => {
        files.manifest.interface = { capabilities: ['Write'] }
      },
    ],
  ])('rejects prior approval after a change to %s at the same commit', async (_, mutate) => {
    const { market, files, preview, writes } = await fixture()
    const first = await preview()
    expect(first).toMatchObject({
      ...original,
      text,
      review: { kind: 'install', expectedPinSha256: null },
      pin: {
        id,
        sha256,
        scope: 'skill-text',
        neoRuntime: 'unsupported',
        catalog: { sha256: sha(json(files.catalog)) },
        manifest: { sha256: sha(json(files.manifest)) },
        pinSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    })
    const request = confirm(first)
    mutate(files)
    await expect(market.install(request)).rejects.toMatchObject(changed)

    // The catalog now matches the saved snapshot. The old approval must still fail.
    await market.refresh(source)
    const fresh = await preview()
    expect(fresh).toMatchObject({ ...original, text })
    expect(fresh.pin.pinSha256).not.toBe(first.pin.pinSha256)
    await expect(market.install(request)).rejects.toMatchObject(changed)
    expect(await market.list()).toEqual([])
    expect(await market.read(id)).toBeNull()
    expect(await writes()).toBe(0)
  })

  it('reopens exact reviewed bytes and appends only once for repeated installation', async () => {
    const { market, files, open, preview, writes } = await fixture()
    files.text = '\uFEFF' + text
    const first = await preview()
    expect(first).toMatchObject({ text: files.text, sha256: sha(files.text) })
    const request = confirm(first)
    await expect(market.install({ ...request, sha256 })).rejects.toMatchObject(changed)
    await market.install(request)
    const reopened = open()
    const again = await preview(reopened)
    expect(again.pin).toEqual(first.pin)
    expect(again.review).toMatchObject({ kind: 'unchanged', expectedPinSha256: first.pin.pinSha256 })
    await reopened.install(request)
    await reopened.install(confirm(again))
    expect(await writes()).toBe(1)
    const list = await reopened.list()
    expect(list).toMatchObject([
      { ...original, sha256: first.sha256, pin: first.pin, installedKey: first.pin.pinSha256 },
    ])
    expect(list[0]).not.toHaveProperty('text')
    expect(await reopened.read(id)).toMatchObject({ text: files.text, pin: first.pin, sha256: first.sha256 })
  })

  it('requires explicit approval for a capability-only update and rejects stale removal', async () => {
    const { market, open, files, preview, writes } = await fixture()
    const first = await preview()
    await market.install(confirm(first))
    const other = open()
    files.manifest.hooks = './hooks.json'
    const next = await preview(other)
    expect(next).toMatchObject({
      ...original,
      text,
      pin: { capabilities: [{ declaredIn: 'manifest', field: 'hooks', neo: 'unsupported' }] },
      review: { kind: 'update', expectedPinSha256: first.pin.pinSha256 },
    })
    expect(next.pin.pinSha256).not.toBe(first.pin.pinSha256)
    const update = confirm(next)
    const staleReview = { ...update, reviewedPinSha256: first.pin.pinSha256 }
    await expect(other.install(staleReview)).rejects.toMatchObject(changed)
    await expect(other.install({ ...update, expectedPinSha256: null })).rejects.toMatchObject(changed)
    const wrongPrior = { ...update, expectedPinSha256: next.pin.pinSha256 }
    await expect(other.install(wrongPrior)).rejects.toMatchObject(changed)
    expect(await market.read(id)).toMatchObject({ pin: first.pin, text })
    expect(await writes()).toBe(1)

    await other.install(update)
    await expect(market.remove(id, sha256, first.pin.pinSha256)).rejects.toMatchObject(changed)
    await expect(market.remove(id, sha256)).rejects.toMatchObject(changed)
    await expect(market.remove(id, sha('wrong file'), next.pin.pinSha256)).rejects.toMatchObject(changed)
    const reopened = open()
    expect(await reopened.list()).toMatchObject([{ ...original, pin: next.pin }])
    expect(await reopened.read(id)).toMatchObject({ pin: next.pin, text })
    expect(await writes()).toBe(2)

    await reopened.remove(id, sha256, next.pin.pinSha256)
    await expect(other.install(update)).rejects.toMatchObject(changed)
    const revoked = open()
    expect(await revoked.list()).toEqual([])
    expect(await revoked.read(id)).toBeNull()
    expect((await preview(revoked)).review).toMatchObject({ kind: 'install', expectedPinSha256: null })
    expect(await writes()).toBe(3)
  })

  it('keeps the active pin across a catalog refresh until the new revision is confirmed', async () => {
    const { market, files, preview, open } = await fixture()
    const first = await preview()
    await market.install(confirm(first))
    files.commit = 'c'.repeat(40)
    await market.refresh(source)
    const next = await preview()
    expect(next).toMatchObject({
      ...original,
      commit: files.commit,
      text,
      review: { kind: 'update', expectedPinSha256: first.pin.pinSha256 },
    })
    expect(next.pin.pinSha256).not.toBe(first.pin.pinSha256)
    expect(await market.read(id)).toMatchObject({ commit, pin: first.pin })
    await market.install(confirm(next))
    expect(await open().read(id)).toMatchObject({ commit: files.commit, text, pin: next.pin })
  })

  it('preserves legacy text without granting a pin until explicit reconfirmation', async () => {
    const { market, preview, open, writes } = await fixture({ legacy: true })
    const [item] = await market.list()
    expect(item).toMatchObject({ ...original, installedKey: expect.any(String) })
    expect(item.pin ?? null).toBeNull()
    const next = await preview()
    expect(next.review).toMatchObject({ kind: 'reconfirm', expectedPinSha256: item.installedKey })
    const request = confirm(next)
    await expect(market.install({ ...request, expectedPinSha256: null })).rejects.toMatchObject(changed)
    await expect(market.install({ ...request, reviewedPinSha256: sha256 })).rejects.toMatchObject(changed)
    const before = await open().read(id)
    expect(before).toMatchObject({ ...original, text })
    expect(before.pin ?? null).toBeNull()
    expect(await writes()).toBe(1)

    await market.install(request)
    const reopened = open()
    await expect(reopened.remove(id, sha256, item.installedKey)).rejects.toMatchObject(changed)
    expect(await reopened.read(id)).toMatchObject({ ...original, text, pin: next.pin })
    expect((await preview(reopened)).review.kind).toBe('unchanged')
    expect(await writes()).toBe(2)
  })

  it('revokes a legacy entry with its installed key without importing it again', async () => {
    const { market, open, writes } = await fixture({ legacy: true })
    const [item] = await market.list()
    await expect(market.remove(id, sha256, null)).rejects.toMatchObject(changed)
    await open().remove(id, sha256, item.installedKey)
    expect(await open().list()).toEqual([])
    expect(await open().read(id)).toBeNull()
    expect(await writes()).toBe(2)
  })
})

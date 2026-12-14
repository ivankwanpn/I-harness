import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'vitest'
import {
  MarketParseError,
  diffMarketSkillPins,
  parseMarketplace,
  prepareMarketSkillPin,
  replayMarketSkillEvents,
} from '@ih-neo/extension-market'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const revision = 'git:' + 'ab'.repeat(20)
const nextRevision = 'git:' + 'cd'.repeat(20)

function fixture({
  sourceId = 'codex',
  rev = revision,
  root = 'plugins/book',
  entry = {},
  metadata = {},
  text = '# Synthetic instructions\r\n',
  claude = false,
} = {}) {
  const doc = (path, value) => ({
    path,
    sourceId,
    revision: rev,
    bytes: new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)),
  })
  const catalog = parseMarketplace(
    claude ? 'claude-code' : 'codex',
    doc(claude ? '.claude-plugin/marketplace.json' : '.agents/plugins/marketplace.json', {
      name: 'books',
      owner: { name: 'Test publisher' },
      plugins: [{ name: 'book', source: './' + root, ...entry }],
    }),
  )
  const manifest = doc(root + (claude ? '/.claude-plugin/plugin.json' : '/.codex-plugin/plugin.json'), {
    name: 'book',
    ...metadata,
  })
  const skill = doc(root + '/skills/proof/SKILL.md', text)
  const review = { name: 'proof', sha256: hash(skill.bytes), description: 'Review a chapter' }
  return { catalog, plugin: 'book', manifest, skill, review }
}

const prepare = (options) => prepareMarketSkillPin(fixture(options))
const install = (pin, current = null) => ({
  type: 'install',
  pin,
  reviewedPinSha256: pin.pinSha256,
  expectedPinSha256: current?.pinSha256 ?? null,
})
const remove = (pin) => ({ type: 'remove', id: pin.id, expectedPinSha256: pin.pinSha256 })

test('pins reviewed text separately from publisher declarations and the stable library key', () => {
  const input = fixture({
    entry: { version: '1', skills: './skills', policy: { installation: 'INSTALLED_BY_DEFAULT' } },
    metadata: {
      version: '1.2',
      skills: './skills',
      hooks: { command: 'hook-canary' },
      mcpServers: { demo: { env: { TOKEN: 'secret-canary' } } },
      interface: { capabilities: ['Write'] },
    },
  })
  const pin = prepareMarketSkillPin(input)
  assert.equal(pin.scope, 'skill-text')
  assert.equal(pin.neoRuntime, 'unsupported')
  assert.equal(pin.id, hash('codex\0book\0proof'))
  assert.equal(pin.revision, revision)
  assert.equal(pin.catalog.sha256, input.catalog.provenance.sha256)
  assert.equal(pin.manifest.sha256, hash(input.manifest.bytes))
  assert.equal(pin.sha256, hash(input.skill.bytes))
  assert.equal(pin.path, input.skill.path)
  assert.equal(pin.pluginVersion, '1')
  assert.equal(pin.manifest.version, '1.2')
  assert.match(pin.pinSha256, /^[a-f0-9]{64}$/u)
  assert.notEqual(pin.pinSha256, pin.sha256)
  assert.deepEqual(pin.capabilities, [
    { declaredIn: 'catalog', field: 'skills', neo: 'skill-review-required' },
    { declaredIn: 'manifest', field: 'skills', neo: 'skill-review-required' },
    { declaredIn: 'manifest', field: 'hooks', neo: 'unsupported' },
    { declaredIn: 'manifest', field: 'mcpServers', neo: 'unsupported' },
    { declaredIn: 'manifest', field: 'interface.capabilities', label: 'Write', neo: 'unknown' },
  ])
  assert.doesNotMatch(JSON.stringify(pin), /canary|Synthetic instructions/u)
  assert.deepEqual(prepareMarketSkillPin(input), pin)
  assert.equal(replayMarketSkillEvents([]).size, 0)
})

test('uses the Claude catalog key even when the manifest has another name and skills are implicit', () => {
  const pin = prepare({ sourceId: 'claude', claude: true, metadata: { name: 'book-tools' } })
  assert.equal(pin.plugin, 'book')
  assert.equal(pin.manifest.name, 'book-tools')
  assert.equal(pin.id, hash('claude\0book\0proof'))
  assert.deepEqual(pin.capabilities, [])
  assert.throws(() => diffMarketSkillPins(pin, prepare()), MarketParseError)
})

test('rejects unreviewed, mismatched, unavailable, remote and DSH items before proposing an import', () => {
  const input = fixture()
  const dsh = parseMarketplace('dsh-v1', {
    ...input.manifest,
    path: 'index.json',
    bytes: new TextEncoder().encode(
      JSON.stringify({
        format: 1,
        title: 'DSH',
        plugins: [
          {
            name: 'book',
            versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' } }],
          },
        ],
      }),
    ),
  })
  for (const change of [
    { review: { ...input.review, sha256: 'a'.repeat(64) } },
    { skill: { ...input.skill, path: 'plugins/elsewhere/skills/proof/SKILL.md' } },
    { skill: { ...input.skill, revision: nextRevision } },
    { manifest: { ...input.manifest, sourceId: 'other' } },
    { catalog: dsh },
    fixture({ entry: { policy: { installation: 'NOT_AVAILABLE' } } }),
    fixture({ entry: { source: { source: 'npm', package: 'book' } } }),
  ]) {
    assert.throws(() => prepareMarketSkillPin({ ...input, ...change }), MarketParseError)
  }
})

test('shows declaration provenance and metadata changes even if the reviewed file is identical', () => {
  const first = prepare({ entry: { skills: './skills' }, metadata: { hooks: { command: 'one' } } })
  const second = prepare({
    rev: nextRevision,
    root: 'next/book',
    metadata: { version: '2', skills: './skills', mcpServers: './mcp.json' },
  })
  assert.equal(diffMarketSkillPins(null, first).kind, 'install')
  assert.equal(diffMarketSkillPins(first, first).kind, 'unchanged')
  assert.equal(first.id, second.id)
  assert.notEqual(first.pinSha256, second.pinSha256)
  const diff = diffMarketSkillPins(first, second)
  assert.equal(diff.kind, 'update')
  assert.equal(diff.expectedPinSha256, first.pinSha256)
  assert.equal(diff.contentChanged, false)
  assert.ok(diff.revisionChanged && diff.catalogChanged && diff.manifestChanged)
  assert.ok(diff.versionChanged && diff.pathChanged)
  assert.deepEqual(diff.removedCapabilities, first.capabilities)
  assert.deepEqual(diff.addedCapabilities, second.capabilities)
  const inline = prepare({ entry: { skills: './skills' }, metadata: { hooks: { command: 'two' } } })
  const changed = diffMarketSkillPins(first, inline)
  assert.ok(changed.manifestChanged && !changed.contentChanged && !changed.catalogChanged)
  assert.deepEqual(changed.addedCapabilities, [])
  assert.equal(changed.kind, 'update')
})

test('binds each document independently, including raw UTF-8 bytes and hidden metadata changes', () => {
  const pin = prepare()
  const catalogOnly = prepare({ entry: { category: 'Writing' } })
  const bytesOnly = prepare({ text: '\uFEFF# Synthetic instructions\r\n' })
  const manifestOnly = prepare({ metadata: { description: 'A different summary' } })
  const candidates = [pin, catalogOnly, bytesOnly, manifestOnly]
  assert.equal(new Set(candidates.map((p) => p.id)).size, 1)
  assert.equal(new Set(candidates.map((p) => p.pinSha256)).size, candidates.length)
  assert.deepEqual(
    candidates.map((p) => {
      const diff = diffMarketSkillPins(pin, p)
      return [diff.catalogChanged, diff.contentChanged, diff.manifestChanged]
    }),
    [
      [false, false, false],
      [true, false, false],
      [false, true, false],
      [false, false, true],
    ],
  )
})

test('replays explicit import, replacement and removal by exact pin, scoped to one library item', () => {
  const a = prepare()
  const b = prepare({ rev: nextRevision })
  const other = prepare({ sourceId: 'other' })
  assert.equal(a.sha256, b.sha256)
  assert.equal(b.sha256, other.sha256)
  const events = [install(a), install(other), install(b, a)]
  const reordered = JSON.parse(JSON.stringify(events), (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse())
      : value,
  )
  assert.deepEqual([...replayMarketSkillEvents(reordered).values()], [b, other])
  assert.deepEqual([...replayMarketSkillEvents([...events, remove(b)]).values()], [other])
  assert.deepEqual([...replayMarketSkillEvents(events).values()], [b, other])
  for (const stale of [remove(a), install(a), install(a, a), { ...remove(b), expectedPinSha256: b.sha256 }]) {
    assert.throws(() => replayMarketSkillEvents([...events, stale]), MarketParseError)
  }
})

test('rejects stale previews, tampered pins, missing grants and unknown operations on replay', () => {
  const a = prepare()
  const b = prepare({ rev: nextRevision })
  for (const event of [
    { ...install(b), reviewedPinSha256: a.pinSha256 },
    { ...install(a), reviewedPinSha256: a.sha256 },
    { ...install(a), expectedPinSha256: undefined },
    { type: 'install', pin: a, expectedPinSha256: null },
    { type: 'install', record: { id: a.id, sha256: a.sha256 } },
    install({ ...a, id: '0'.repeat(64) }),
    install({ ...a, revision: nextRevision }),
    install({ ...a, manifest: b.catalog }),
    install({ ...a, scope: 'hooks' }),
    install({ ...a, capabilities: [{ field: 'hooks', declaredIn: 'manifest', neo: 'unsupported' }] }),
    { type: 'enable', id: a.id },
    remove(a),
  ]) {
    assert.throws(() => replayMarketSkillEvents([event]), MarketParseError)
  }
})

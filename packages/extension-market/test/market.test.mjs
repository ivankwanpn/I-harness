import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test, vi, afterEach } from 'vitest'
import {
  MarketParseError,
  materializeReviewedLocalSkill,
  parseLocalPluginManifest,
  parseMarketplace,
  parsePluginManifest,
} from '@ih-neo/extension-market'

const revision = 'git:' + '95'.repeat(20)
const otherRevision = 'git:' + 'bd'.repeat(20)
const claudeCatalogPath = '.claude-plugin/marketplace.json'
const codexCatalogPath = '.agents/plugins/marketplace.json'
const claudePluginPath = 'plugins/outline/.claude-plugin/plugin.json'
const codexPluginPath = 'plugins/style-check/.codex-plugin/plugin.json'
const dshPath = 'discovery/index.json'
const encoder = new TextEncoder()

function raw(path, text) {
  return { sourceId: 'garden/tools', revision, path, bytes: encoder.encode(text) }
}

function document(path, data) {
  return raw(path, JSON.stringify(data))
}

function claudeCatalog(plugins) {
  return document(claudeCatalogPath, {
    name: 'garden-tools',
    owner: { name: 'Garden Team' },
    metadata: { description: 'Writing tools', version: '2026.12', pluginRoot: './plugins' },
    plugins,
  })
}

function codexCatalog(plugins, path = codexCatalogPath) {
  return document(path, { name: 'book-tools', interface: { displayName: 'Book Tools' }, plugins })
}

function dshIndex(plugins) {
  return document(dshPath, {
    format: 1,
    title: { en: 'Botany tools', 'zh-hk': '植物工具' },
    description: 'Community bundles',
    plugins,
  })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function rejectsAt(fn, path) {
  assert.throws(fn, (error) => error instanceof MarketParseError && error.path === path)
}

test('browses a Claude catalog in publisher order and links a manifest by package path and snapshot', () => {
  const input = claudeCatalog([
    { name: 'outline', source: 'outline', displayName: 'Outline notes', description: 'Structure notes' },
    {
      name: 'field-journal',
      source: { source: 'github', repo: 'garden/journal', ref: 'winter', sha: '34'.repeat(20) },
    },
    { name: 'seed-kit', source: { source: 'git-subdir', url: 'garden/lab', path: 'packages/seeds' } },
  ])
  const catalog = parseMarketplace('claude-code', input)
  assert.deepEqual(
    catalog.entries.map(({ name }) => name),
    ['outline', 'field-journal', 'seed-kit'],
  )
  assert.deepEqual(catalog.entries[0], {
    name: 'outline',
    title: 'Outline notes',
    description: 'Structure notes',
    source: { kind: 'local', path: 'plugins/outline', revision },
    capabilities: [],
    neoRuntime: 'unsupported',
  })
  assert.equal(catalog.description, 'Writing tools')
  assert.equal(catalog.version, '2026.12')
  assert.equal(catalog.provenance.sha256, sha256(input.bytes))
  assert.deepEqual(catalog.entries[1].source, {
    kind: 'git',
    locator: 'garden/journal',
    ref: 'winter',
    revision: 'git:' + '34'.repeat(20),
  })
  assert.deepEqual(catalog.entries[2].source, { kind: 'git', locator: 'garden/lab', path: 'packages/seeds' })
  const manifest = parseLocalPluginManifest(
    catalog,
    'outline',
    document(claudePluginPath, {
      name: 'outline-notes',
      displayName: 'Outline',
      description: 'Structure long notes',
      version: '1.4.0',
      skills: ['./skills/'],
    }),
  )
  assert.equal(manifest.name, 'outline-notes')
  assert.equal(manifest.title, 'Outline')
  assert.equal(manifest.description, 'Structure long notes')
  assert.equal(manifest.version, '1.4.0')
  assert.equal(manifest.provenance.path, claudePluginPath)
  assert.deepEqual(manifest.capabilities, [
    { field: 'skills', declaredIn: 'manifest', neo: 'skill-review-required' },
  ])
})

test('parses native Codex source descriptors and preserves publisher policy as data', () => {
  const catalog = parseMarketplace(
    'codex',
    codexCatalog([
      {
        name: 'style-check',
        source: { source: 'local', path: './plugins/style-check' },
        policy: { installation: 'INSTALLED_BY_DEFAULT', authentication: 'ON_USE', products: ['CODEX'] },
        category: 'Writing',
      },
      {
        name: 'proof',
        source: {
          source: 'git-subdir',
          url: 'https://git.example.org/books/edit.git',
          path: './proof',
          ref: 'preview',
        },
      },
      { name: 'font-notes', source: { source: 'url', url: 'https://git.example.org/books/font-notes' } },
      { name: 'binder', source: { source: 'npm', package: '@books/binder', version: '2.1.0' } },
    ]),
  )
  assert.equal(catalog.title, 'Book Tools')
  assert.deepEqual(catalog.entries[0].policy, {
    installation: 'INSTALLED_BY_DEFAULT',
    authentication: 'ON_USE',
    products: ['CODEX'],
  })
  assert.equal(catalog.entries[0].neoRuntime, 'unsupported')
  assert.deepEqual(catalog.entries[1].source, {
    kind: 'git',
    locator: 'https://git.example.org/books/edit.git',
    path: 'proof',
    ref: 'preview',
  })
  assert.equal(catalog.entries[2].source.kind, 'git')
  assert.deepEqual(catalog.entries[3].source, { kind: 'npm', package: '@books/binder', version: '2.1.0' })
  const plugin = parseLocalPluginManifest(
    catalog,
    'style-check',
    document(codexPluginPath, {
      name: 'style-check',
      interface: { displayName: 'Style Check', shortDescription: 'Review prose' },
      version: '0.4.0',
      apps: './.app.json',
      mcpServers: './.mcp.json',
      hooks: './hooks/hooks.json',
    }),
  )
  assert.equal(plugin.title, 'Style Check')
  assert.equal(plugin.description, 'Review prose')
  assert.equal(plugin.version, '0.4.0')
  assert.deepEqual(
    plugin.capabilities.map(({ field, neo }) => [field, neo]),
    [
      ['hooks', 'unsupported'],
      ['mcpServers', 'unsupported'],
      ['apps', 'unsupported'],
    ],
  )
})

test('recognizes explicitly supplied Codex alternative catalog paths and leaves absent policies absent', () => {
  for (const path of ['.agents/plugins/api_marketplace.json', claudeCatalogPath]) {
    const catalog = parseMarketplace('codex', codexCatalog([{ name: 'same-root', source: '.' }], path))
    assert.equal(catalog.entries[0].source.path, '.')
    assert.equal(catalog.entries[0].policy, undefined)
  }
  rejectsAt(
    () => parseMarketplace('codex', document('marketplace.json', { name: 'x', plugins: [] })),
    '$input.path',
  )
})

test('parses Agent Plugins 1.0.0 metadata and reports unknown extension namespaces', () => {
  const catalog = parseMarketplace(
    'codex',
    codexCatalog([{ name: 'style-check', source: { source: 'local', path: './plugins/style-check' } }]),
  )
  const plugin = parseLocalPluginManifest(
    catalog,
    'style-check',
    document('plugins/style-check/plugin.json', {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'style-check',
      version: '1.0.0',
      extensions: {
        'com.openai': {
          interface: { displayName: 'Portable Style Check', capabilities: ['Read'] },
          onboardingSkill: './skills/setup/SKILL.md',
          hooks: ['./hooks/start.json'],
        },
        'org.garden.foreign': { command: 'local-executable' },
      },
    }),
  )
  assert.equal(plugin.format, 'agent-plugins')
  assert.equal(plugin.packageRoot, 'plugins/style-check')
  assert.equal(plugin.title, 'Portable Style Check')
  assert.deepEqual(plugin.capabilities, [
    { field: 'extensions.com.openai.hooks', declaredIn: 'manifest', neo: 'unsupported' },
    { field: 'extensions.com.openai.onboardingSkill', declaredIn: 'manifest', neo: 'unsupported' },
    {
      field: 'extensions.com.openai.interface.capabilities',
      label: 'Read',
      declaredIn: 'manifest',
      neo: 'unknown',
    },
    { field: 'extensions.org.garden.foreign', declaredIn: 'manifest', neo: 'unknown' },
  ])
  rejectsAt(() => parsePluginManifest(document('plugin.json', { name: 'example' })), '$.$schema')
})

test('rejects malformed Claude and Codex rows with diagnostics while keeping valid siblings', () => {
  const claude = parseMarketplace(
    'claude-code',
    claudeCatalog([
      { name: 'outline', source: './plugins/outline' },
      null,
      { name: 'escape', source: './plugins/../outside' },
      { name: 'encoded', source: './plugins/%2e%2e' },
      { name: 'secret', source: { source: 'url', url: 'https://user:password@git.example.org/repo' } },
      { name: 'outline', source: './plugins/another' },
      { name: 'valid-last', source: './plugins/valid-last' },
    ]),
  )
  assert.deepEqual(
    claude.entries.map(({ name }) => name),
    ['outline', 'valid-last'],
  )
  assert.deepEqual(
    claude.rejectedEntries.map(({ index, path }) => [index, path]),
    [
      [1, '$.plugins[1]'],
      [2, '$.plugins[2].source'],
      [3, '$.plugins[3].source'],
      [4, '$.plugins[4].source.url'],
      [5, '$.plugins[5].name'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(claude), /password/u)
  const codex = parseMarketplace(
    'codex',
    codexCatalog([
      { name: 'bad', source: { type: 'local', path: './plugins/bad' } },
      {
        name: 'policy-error',
        source: { source: 'local', path: './plugins/a' },
        policy: { installation: 'ALWAYS' },
      },
      { name: 'route', source: { source: 'local', path: './plugins/route' } },
    ]),
  )
  assert.deepEqual(
    codex.entries.map(({ name }) => name),
    ['route'],
  )
  assert.deepEqual(
    codex.rejectedEntries.map(({ path }) => path),
    ['$.plugins[0].source.source', '$.plugins[1].policy.installation'],
  )
})

test('requires original bytes, a pinned snapshot and documented manifest paths', () => {
  const input = claudeCatalog([])
  rejectsAt(() => parseMarketplace('claude-code', { ...input, revision: 'main' }), '$input.revision')
  rejectsAt(() => parseMarketplace('claude-code', { ...input, bytes: '{}' }), '$input.bytes')
  rejectsAt(
    () => parseMarketplace('claude-code', { ...input, bytes: new Uint8Array([0xff]) }),
    '$input.bytes',
  )
  rejectsAt(() => parseMarketplace('claude-code', raw(claudeCatalogPath, '{')), '$')
  rejectsAt(
    () => parseMarketplace('claude-code', document(claudeCatalogPath, { name: 'x', plugins: [] })),
    '$.owner',
  )
  rejectsAt(
    () => parsePluginManifest(document('C:/elsewhere/.codex-plugin/plugin.json', { name: 'x' })),
    '$input.path',
  )
  rejectsAt(
    () => parsePluginManifest(document('symlink/../.codex-plugin/plugin.json', { name: 'x' })),
    '$input.path',
  )
  rejectsAt(() => parsePluginManifest(document('about.json', { name: 'x' })), '$input.path')
  rejectsAt(
    () => parsePluginManifest(document(codexPluginPath, { name: 'x', skills: ['./../skills'] })),
    '$.skills[0]',
  )
  const compact = document('.claude-plugin/plugin.json', { name: 'outline' })
  const spaced = raw(compact.path, '{ "name": "outline" }')
  assert.notEqual(
    parsePluginManifest(compact).provenance.sha256,
    parsePluginManifest(spaced).provenance.sha256,
  )
})

test('rejects a manifest from a different source, revision, root, or Codex plugin identity', () => {
  const catalog = parseMarketplace(
    'codex',
    codexCatalog([
      { name: 'style-check', source: { source: 'local', path: './plugins/style-check' } },
      { name: 'remote', source: { source: 'url', url: 'https://git.example.org/team/remote' } },
    ]),
  )
  const manifest = document(codexPluginPath, { name: 'style-check' })
  for (const mismatch of [{ revision: otherRevision }, { sourceId: 'other/tools' }]) {
    rejectsAt(
      () => parseLocalPluginManifest(catalog, 'style-check', { ...manifest, ...mismatch }),
      '$input.revision',
    )
  }
  rejectsAt(
    () =>
      parseLocalPluginManifest(catalog, 'style-check', {
        ...manifest,
        path: 'other/.codex-plugin/plugin.json',
      }),
    '$input.path',
  )
  rejectsAt(
    () => parseLocalPluginManifest(catalog, 'style-check', document(codexPluginPath, { name: 'lookalike' })),
    '$.name',
  )
  rejectsAt(() => parseLocalPluginManifest(catalog, 'remote', manifest), '$entry')
})

test('keeps foreign capability declarations inert and drops executable and credential payloads', (context) => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(() => assert.fail('parser attempted to fetch'))

  const dangerous = "throw new Error('side-effect-canary')"
  const secret = 'sensitive-canary'
  const catalog = parseMarketplace(
    'claude-code',
    claudeCatalog([
      {
        name: 'external',
        source: { source: 'command', command: 'node -e ' + dangerous },
        headersHelper: dangerous,
      },
      {
        name: 'archive',
        source: {
          source: 'archive',
          url: 'https://packages.example.org/plugin.zip',
          sha256: '71'.repeat(32),
        },
      },
    ]),
  )
  assert.deepEqual(catalog.entries[0].source, { kind: 'command' })
  assert.deepEqual(
    catalog.entries[0].capabilities.map(({ field, neo }) => [field, neo]),
    [
      ['headersHelper', 'unsupported'],
      ['source.command', 'unsupported'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(catalog), /side-effect-canary/u)
  const plugin = parsePluginManifest(
    document(claudePluginPath, {
      name: 'outline',
      commands: { run: { content: dangerous } },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: dangerous }] }] },
      mcpServers: { demo: { command: dangerous, env: { TOKEN: secret } } },
      lspServers: './.lsp.json',
      userConfig: { token: { sensitive: true, default: secret } },
      extensions: { 'org.example.unknown': { run: dangerous } },
    }),
  )
  assert.equal(plugin.neoRuntime, 'unsupported')
  assert.deepEqual(
    plugin.capabilities.map(({ field, neo }) => [field, neo]),
    [
      ['commands', 'unsupported'],
      ['hooks', 'unsupported'],
      ['mcpServers', 'unsupported'],
      ['lspServers', 'unsupported'],
      ['userConfig', 'unsupported'],
      ['extensions.org.example.unknown', 'unknown'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(plugin), /canary/u)
  assert.equal(fetch.mock.calls.length, 0)
  assert.deepEqual(parsePluginManifest(document(codexPluginPath, { name: 'style-check' })).capabilities, [])
})

test('parses a DSH v1 discovery index with npm and Git versions and no Neo compatibility', () => {
  const catalog = parseMarketplace(
    'dsh-v1',
    dshIndex([
      {
        name: '@garden/seed-calendar',
        title: { en: 'Seed Calendar', fr: 'Calendrier' },
        description: 'List planting dates',
        versions: [
          {
            version: '1.0.0',
            publishTimestamp: 1791000000,
            source: { type: 'npm', registry: 'https://npm.example.org' },
            engines: { dsh: '^0.3.0' },
          },
          {
            version: '1.1.0-rc.1+git',
            publishTimestamp: 1792000000,
            source: {
              type: 'git',
              url: 'https://git.example.org/garden/seed-tools',
              commit: '73'.repeat(20),
              path: 'packages/calendar',
            },
          },
        ],
      },
      {
        name: 'weather-bundle',
        versions: [{ version: '2.1.0', publishTimestamp: 1791500000, source: { type: 'npm' } }],
      },
    ]),
  )
  assert.equal(catalog.title, 'Botany tools')
  assert.equal(catalog.name, 'garden/tools')
  assert.deepEqual(
    catalog.entries.map(({ title }) => title),
    ['Seed Calendar', 'weather-bundle'],
  )
  const bundle = catalog.entries[0]
  assert.equal(bundle.neoRuntime, 'incompatible-dsh-bundle')
  assert.equal(bundle.capabilities[0].neo, 'unsupported')
  assert.equal(bundle.versions[0].dshEngine, '^0.3.0')
  assert.deepEqual(bundle.versions[0].source, {
    kind: 'npm',
    package: '@garden/seed-calendar',
    version: '1.0.0',
    registry: 'https://npm.example.org',
  })
  assert.deepEqual(bundle.versions[1].source, {
    kind: 'git',
    locator: 'https://git.example.org/garden/seed-tools',
    path: 'packages/calendar',
    revision: 'git:' + '73'.repeat(20),
  })
})

test('rejects invalid DSH v1 data as a document', () => {
  const version = { version: '1.0.0', publishTimestamp: 1791000000, source: { type: 'npm' } }
  const plugin = { name: 'garden-plugin', versions: [version] }
  const parse = (plugins) => parseMarketplace('dsh-v1', dshIndex(plugins))
  rejectsAt(
    () => parseMarketplace('dsh-v1', document(dshPath, { format: '1', title: 'Garden', plugins: [] })),
    '$.format',
  )
  rejectsAt(() => parse([plugin, plugin]), '$.plugins[1].name')
  rejectsAt(() => parse([{ ...plugin, title: { fr: 'Jardin' } }]), '$.plugins[0].title.en')
  rejectsAt(() => parse([{ ...plugin, versions: [version, version] }]), '$.plugins[0].versions[1].version')
  for (const [patch, suffix] of [
    [{ version: '1.0.0-01' }, '.version'],
    [{ version: '^1.0.0' }, '.version'],
    [{ publishTimestamp: 1791000000000 }, '.publishTimestamp'],
    [{ source: { type: 'archive' } }, '.source.type'],
    [
      { source: { type: 'git', url: 'https://git.example.org/garden/seed-tools', commit: 'main' } },
      '.source.commit',
    ],
  ]) {
    rejectsAt(
      () => parse([{ ...plugin, versions: [{ ...version, ...patch }] }]),
      '$.plugins[0].versions[0]' + suffix,
    )
  }
})

test('materializes only reviewed skill metadata under the pinned plugin directory', () => {
  const plugin = parsePluginManifest(document(codexPluginPath, { name: 'style-check' }))
  const skill = raw(
    'plugins/style-check/skills/proofread/SKILL.md',
    '---\nname: proofread\ndescription: Review prose\n---\nInternal content canary\n',
  )
  const review = { name: 'proofread', description: 'Review prose', sha256: sha256(skill.bytes) }
  assert.deepEqual(materializeReviewedLocalSkill(plugin, skill, review), {
    kind: 'reviewed-local-skill',
    name: 'proofread',
    description: 'Review prose',
    pluginName: 'style-check',
    packageRoot: 'plugins/style-check',
    relativePath: 'skills/proofread/SKILL.md',
    provenance: { sourceId: skill.sourceId, revision, path: skill.path, sha256: review.sha256 },
    neo: 'metadata-only',
  })
  rejectsAt(
    () => materializeReviewedLocalSkill(plugin, { ...skill, revision: otherRevision }, review),
    '$input.revision',
  )
  rejectsAt(
    () => materializeReviewedLocalSkill(plugin, { ...skill, bytes: encoder.encode('changed') }, review),
    '$review.sha256',
  )
  rejectsAt(
    () =>
      materializeReviewedLocalSkill(plugin, { ...skill, path: 'other/skills/proofread/SKILL.md' }, review),
    '$input.path',
  )
  rejectsAt(() => materializeReviewedLocalSkill(plugin, skill, { ...review, name: '..' }), '$review.name')
})

afterEach(() => vi.restoreAllMocks())

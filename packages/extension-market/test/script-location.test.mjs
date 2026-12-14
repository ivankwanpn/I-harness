import assert from 'node:assert/strict'
import { test } from 'vitest'
import { MarketParseError, pluginScriptLocation } from '@ih-neo/extension-market'

const claude = '.claude-plugin/plugin.json'
const codex = '.codex-plugin/plugin.json'
const skill = 'skills/design/SKILL.md'
const entry = 'skills/design/scripts/Check.v1.mjs'

function rejects(target, files, path, detail) {
  assert.throws(
    () => pluginScriptLocation(target, files),
    (error) => error instanceof MarketParseError && error.path === path && detail.test(error.detail),
  )
}

test('returns only the exact root Codex paths without changing the supplied file set', () => {
  const paths = [codex, skill, entry, 'skills/design/scripts/other.mjs']
  const files = new Set(paths)
  assert.deepEqual(pluginScriptLocation(entry, files), {
    packageRoot: '.',
    manifestPath: codex,
    skillPath: skill,
    entry,
  })
  assert.deepEqual([...files], paths)
})

test('binds a nested design script to its own Claude manifest and ignores other roots and dialects', () => {
  const root = 'apps/zcode-cli/packages/design-plugin'
  const target = root + '/skills/design/scripts/adapt-canvas.mjs'
  const manifestPath = root + '/' + claude
  const skillPath = root + '/' + skill
  const files = new Set([target, manifestPath, skillPath, root + '/.zcode-plugin/plugin.json', codex, skill])
  assert.deepEqual(pluginScriptLocation(target, files), {
    packageRoot: root,
    manifestPath,
    skillPath,
    entry: target,
  })
})

test('leaves ordinary scripts and skills without a same-root manifest unclassified', () => {
  const target = 'packages/inspector/skills/inspector-trace/scripts/captures.mjs'
  const files = new Set([
    target,
    'packages/inspector/skills/inspector-trace/SKILL.md',
    'packages/inspector/plugin.json',
    'packages/other/' + claude,
    codex,
  ])
  assert.equal(pluginScriptLocation(target, files), null)
  for (const name of ['build.mjs', 'tools/build.mjs', entry]) {
    assert.equal(pluginScriptLocation(name, new Set([name])), null)
  }
})

test('does not reserve manifest directories in ordinary projects without a manifest', () => {
  for (const prefix of ['', 'packages/tools/']) {
    const target = prefix + 'skills/a/scripts/check.mjs'
    for (const name of [
      '.codex-plugin',
      '.claude-plugin',
      '.CODEX-plugin/readme.md',
      '.Claude-plugin/plugin.json.bak',
    ]) {
      assert.equal(pluginScriptLocation(target, new Set([target, prefix + name])), null)
    }
  }
})

test('still rejects disguised manifest paths and ambiguous entries when no exact manifest exists', () => {
  const target = 'packages/tools/' + entry
  for (const name of [
    '.ＣＯＤＥＸ-plugin/plugin.json',
    '.claude-plugin/PLUGIN.JSON',
    '.codex-plugin\\plugin.json',
    '.claude-plugin/plugin.json/child',
    entry.toLowerCase(),
  ]) {
    rejects(target, new Set([target, 'packages/tools/' + name]), '$files', /conflict/u)
  }
})

test('checks conflicts on the requested paths without applying entry restrictions to unrelated assets', () => {
  const paths = [entry, 'docs/C#/50%.md']
  assert.equal(pluginScriptLocation(entry, new Set([...paths, 'skills/design/skill.md'])), null)
  assert.equal(pluginScriptLocation(entry, new Set([...paths, claude, skill])).manifestPath, claude)
  rejects('build.mjs', new Set(['build.mjs', 'BUILD.mjs']), '$files', /conflict/u)
})

test('does not infer a plugin from directory lookalikes, deeper scripts or other extensions', () => {
  for (const target of [
    'my-skills/design/scripts/check.mjs',
    'skills/design/scripts-old/check.mjs',
    'skills/design/extra/scripts/check.mjs',
    'skills/design/scripts/sub/check.mjs',
    'skills/design/scripts/check.js',
    'skills/design/scripts/check.mjs.txt',
    'skills/design/scripts/.mjs',
  ]) {
    assert.equal(pluginScriptLocation(target, new Set([target, claude, skill])), null)
  }
})

test('rejects a missing exact target even if a different script exists or there is no manifest', () => {
  rejects(entry, new Set([codex, skill, entry.toLowerCase()]), '$entry', /missing/u)
  rejects('build.mjs', new Set(), '$entry', /missing/u)
})

test('refuses a missing sibling SKILL.md or competing manifests instead of falling back', () => {
  for (const manifest of [claude, codex]) {
    rejects(entry, new Set([entry, manifest, 'skills/other/SKILL.md']), '$files', /SKILL\.md/u)
  }
  rejects(entry, new Set([entry, skill, claude, codex]), '$files', /multiple/u)
})

test('rejects aliases and file-directory conflicts on the candidate paths in either order', () => {
  for (const conflict of [
    'skills/design/scripts',
    'skills/design/scripts/check.v1.mjs',
    'skills/design/ＳＫＩＬＬ.md',
    'Skills/design/other.txt',
    entry + '/child',
    '.codex-plugin',
    codex + '/child',
  ]) {
    const files = [entry, skill, codex, conflict]
    rejects(entry, new Set(files), '$files', /conflict/u)
    rejects(entry, new Set(files.reverse()), '$files', /conflict/u)
  }
  rejects(entry, new Set([entry, skill, '.Claude-plugin/plugin.json']), '$files', /conflict/u)
})

test('treats literal hashes as Git filename characters, never URL fragments', () => {
  const name = 'skills/design/scripts/summary#1.mjs'
  assert.equal(pluginScriptLocation(name, new Set([name])), null)
  assert.equal(pluginScriptLocation(name, new Set([claude, skill, name]))?.entry, name)
})
test('refuses empty and nonportable paths without trimming, decoding or rewriting separators', () => {
  for (const target of [
    null,
    undefined,
    '',
    '  ',
    './' + entry,
    '../' + entry,
    '/' + entry,
    'C:/' + entry,
    entry.replaceAll('/', '\\'),
    'aux/' + entry,
    'a//b/' + entry,
    '%2e%2e/' + entry,
    entry + '\0',
  ]) {
    rejects(target, new Set([target]), '$entry', /expected/u)
  }
  rejects(entry, new Set([entry, skill, '.codex-plugin\\plugin.json']), '$files', /conflict/u)
  for (const files of [null, undefined, []]) rejects(entry, files, '$files', /set/u)
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
const { test } = process.env.VITEST ? await import('vitest') : await import('node:test')
import { findFilesTool, searchTextTool } from '@ih-neo/workspace-tools'
import { comparePromptShape, comparePublicRequests, readBaselinePrompt } from './check-prompt-shape.mjs'

test('the pinned Neo baseline is only the original shared paragraph', () => {
  assert.equal(
    hash('sha256', readBaselinePrompt()),
    'ee6095643ed77271eeb24ea74bcbaacba464deb761ae487ad59d6986d503b62d',
  )
})

test('the CLI can compare against the pinned paragraph without Git or repository history', () => {
  const args = ['audit/check-prompt-shape.mjs', 'audit/fixtures/neo-prompt-v1.txt']
  const result = spawnSync(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    env: { PATH: '', GIT_DIR: './missing.git' },
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.baseline, './fixtures/neo-prompt-v1.txt')
  assert.equal(report.previous.systemPromptBytes, 289)
  assert.deepEqual(report.comparison.changedFields, [])
})

test('identical prompts preserve the two prior tool exchanges and every paired request', async () => {
  const prompt = readBaselinePrompt()
  const report = await comparePromptShape(prompt, prompt)
  const { previous, current, comparison } = report
  assert.equal(report.boundary, 'IhStreamClient')
  assert.equal(report.model, 'fixture')
  assert.equal(report.protocol, 'openai-compatible')
  assert.equal(report.sessionType, 'readonly')
  assert.deepEqual(previous, current)
  assert.equal(previous.systemPromptBytes, 289)
  assert.equal(previous.staticPrefixBytes, previous.systemPromptBytes + previous.toolsJsonBytes)
  assert.deepEqual(previous.tools.map((t) => t.name), ['read_file', 'find_files', 'search_text'])
  assert.equal(previous.duplicateToolDefinitions, 0)
  assert.equal(previous.requestJsonBytes.length, 5)
  assert.equal(previous.replay.previousMessages, 5)
  assert.equal(previous.replay.currentMessages, 9)
  assert.equal(previous.replay.sharedMessages, 5)
  assert.ok(previous.replay.sharedSerializedBytes > 0)
  assert.equal(previous.replay.previousPrefixPreserved, true)
  assert.deepEqual(comparison.replay, previous.replay)
  assert.deepEqual(comparison.changedFields, [])
  assert.equal(comparison.sharedStaticPrefixBytes, previous.staticPrefixBytes)
  assert.deepEqual(comparison.requestJsonDeltaBytes, [0, 0, 0, 0, 0])
  assert.equal(comparison.previousPrefixPreserved, true)
  assert.equal(report.providerUsage, null)
  assert.equal(report.cacheHit, null)
  assert.equal(report.payment, null)
})

test('equal UTF-8 lengths and identical public history cannot conceal a changed prompt', async () => {
  const a = '合成😀X'
  const b = '合成😁X'
  const { previous, current, comparison } = await comparePromptShape(a, b)
  assert.equal(previous.systemPromptBytes, Buffer.byteLength(a))
  assert.equal(current.systemPromptBytes, previous.systemPromptBytes)
  assert.equal(comparison.staticPrefixDeltaBytes, 0)
  assert.deepEqual(comparison.requestJsonDeltaBytes, [0, 0, 0, 0, 0])
  assert.deepEqual(comparison.changedFields, ['baseInstructions', 'systemPrompt'])
  assert.equal(comparison.sharedSystemPromptBytes, Buffer.byteLength('合成') + 3)
  assert.equal(comparison.sharedStaticPrefixBytes, comparison.sharedSystemPromptBytes)
  assert.equal(comparison.sharedMessages, 9)
  assert.equal(comparison.previousPrefixPreserved, false)
  assert.equal(comparison.replay.sharedMessages, 5)
  assert.equal(comparison.replay.currentMessages, 9)
  assert.equal(comparison.replay.previousPrefixPreserved, false)
  assert.equal(current.replay.previousPrefixPreserved, true)
})

test('separates raw UTF-8, public JSON escaping, exact tool references and copied specifications', async () => {
  const { name, description, inputSchema } = findFilesTool(() => {}).definition
  const original = 'synthetic-only'
  const extra = [
    '\r',
    '"' + name + '" ' + name + ' ' + name + '_other pre-' + name,
    description,
    JSON.stringify(inputSchema),
    '',
  ].join('\n')
  const result = await comparePromptShape(original, original + extra)
  const { previous, current, comparison } = result
  const tool = current.tools.find((t) => t.name === name)
  assert.equal(tool.nameMentions, 2)
  assert.equal(tool.descriptionCopies, 1)
  assert.equal(tool.schemaCopies, 1)
  assert.equal(current.duplicateToolDefinitions, 0)
  assert.equal(comparison.sharedStaticPrefixBytes, previous.systemPromptBytes)
  assert.equal(comparison.staticPrefixDeltaBytes, Buffer.byteLength(extra))
  const encodedDelta = Buffer.byteLength(JSON.stringify(extra)) - 2
  assert.deepEqual(comparison.requestJsonDeltaBytes, Array(5).fill(encodedDelta))
  assert.ok(!JSON.stringify(result).includes(original))
})

test('the public comparator rejects different routes and session types even on identical text', () => {
  const input = {
    protocol: 'openai-compatible',
    model: 'fixture',
    sessionType: 'readonly',
    systemPrompt: 'Synthetic',
    tools: [],
    messages: [{ role: 'user', content: 'Hello' }],
  }
  for (const key of ['protocol', 'model', 'sessionType'])
    assert.throws(() => comparePublicRequests(input, { ...input, [key]: 'other' }), /route|session/i)
})

test('schema changes, duplicate definitions and non-prefix matches are visible', () => {
  const a = findFilesTool(() => {}).definition
  const b = searchTextTool(() => {}).definition
  const item = (content) => ({ role: 'user', content })
  const first = item('共用')
  const before = { systemPrompt: 'A', baseInstructions: 'A', tools: [a, b], messages: [first, item('x'), first] }
  for (const tools of [[b, a], [a, { ...b, inputSchema: a.inputSchema }], [a, a, b]]) {
    const change = comparePublicRequests(before, { ...before, tools })
    assert.deepEqual(change.changedFields, ['tools'])
    assert.equal(change.previousPrefixPreserved, false)
    assert.equal(change.sharedMessages, 3)
  }
  const change = comparePublicRequests(before, { ...before, messages: [first, item('y'), first] })
  assert.equal(change.sharedMessages, 1)
  assert.equal(change.sharedSerializedBytes, Buffer.byteLength(JSON.stringify(first)))
  assert.equal(change.previousPrefixPreserved, false)
  const shorter = comparePublicRequests(before, { ...before, messages: [first] })
  assert.equal(shorter.previousPrefixPreserved, false)
  const baseOnly = comparePublicRequests(before, { ...before, baseInstructions: 'B' })
  assert.deepEqual(baseOnly.changedFields, ['baseInstructions'])
  assert.equal(baseOnly.previousPrefixPreserved, false)
})

test('invalid prompts and invalid UTF-8 cannot silently become equal inputs', async () => {
  for (const value of [undefined, ' \n', '\ud800']) {
    await assert.rejects(comparePromptShape(value, 'candidate'), /prompt/i)
    await assert.rejects(comparePromptShape('baseline', value), /prompt/i)
  }
  const run = (input) =>
    spawnSync(process.execPath, ['check-prompt-shape.mjs', '-'], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      input,
    })
  const bad = run(Buffer.from([0xff]))
  assert.equal(bad.status, 1)
  assert.equal(bad.stdout, '')
  const text = 'synthetic CLI\r\n'
  const good = run(text)
  assert.equal(good.status, 0, good.stderr)
  const report = JSON.parse(good.stdout)
  assert.equal(report.previous.systemPromptBytes, 289)
  assert.equal(report.current.systemPromptBytes, Buffer.byteLength(text))
  assert.ok(!good.stdout.includes('synthetic CLI'))
})

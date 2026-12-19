import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (relative) => readFileSync(path.join(root, relative), 'utf8')

const providerVocabulary =
  /\b(?:openai|anthropic|gemini|bedrock|xai|deepseek|tool_search|tool_search_call|tool_search_output|defer_loading|allowed_callers|programmatic_tool_calling|server_tool_use|tool_reference|openai-hosted|anthropic-server-regex|anthropic-server-bm25|anthropic-hosted-code-execution)\b/i

it('keeps portable contracts free of provider names, modes and wire schema names', () => {
  const source = read('packages/contracts/src/index.ts')
  expect(source).toContain('export interface ModelExtensionPort')
  expect(source).toContain('bind(candidates: readonly ToolDefinition[], lookup: ModelExtensionLookup, options?: ModelExtensionOptions): ModelExtensionRequest')
  expect(source.match(providerVocabulary)).toBeNull()
})

it('keeps core sources free of provider modes and provider-native wire vocabulary', () => {
  const directory = path.join(root, 'packages/core/src')
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith('.ts'))) {
    expect(read(`packages/core/src/${name}`).match(providerVocabulary), name).toBeNull()
  }
})

it('keeps legacy provider-live extension fields and branches out of core and portable contracts', () => {
  const legacy = /\bnative(?:ToolSearch|Programmatic)\b|\blegacyProgrammatic\b|\bprogrammaticOnly\b|\bexplicitDirect\b/
  expect(read('packages/contracts/src/index.ts').match(legacy)).toBeNull()
  const directory = path.join(root, 'packages/core/src')
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith('.ts'))) {
    expect(read(`packages/core/src/${name}`).match(legacy), name).toBeNull()
  }
})

it('does not let the text-model wrapper orchestrate provider client search or inspect continuation dialects', () => {
  const source = read('packages/ih-text-model/src/index.ts')
  expect(source).not.toMatch(
    /tool_search_call|onClientToolSearch|nativeSearchMode|anthropicServerSearch|MODEL_CLIENT_TOOL_SEARCH_LIMIT|carriedClientHistory|clientSearches|openai-hosted|anthropic-server-regex|anthropic-hosted-code-execution|defer_loading|allowed_callers/,
  )
})

it('keeps the text-model bridge free of legacy provider-live request fields', () => {
  const source = read('packages/ih-text-model/src/index.ts')
  expect(source).not.toMatch(/\bnative(?:ToolSearch|Programmatic)\b|\blegacyProgrammatic\b/)
})

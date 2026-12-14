// node audit/check-prompt-shape.mjs [PREVIOUS.txt] CURRENT.txt
// Either file can be "-" for stdin. Without PREVIOUS, read only Neo's pinned common paragraph.
import { readFileSync } from 'node:fs'
import { openTextSession } from '@ih-neo/core'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { findFilesTool, searchTextTool, workspaceReadTool } from '@ih-neo/workspace-tools'

const baseline = './fixtures/neo-prompt-v1.txt'
const binding = { version: 1, model: 'fixture', profile: null, fingerprint: null }
const route = { protocol: 'openai-compatible', model: binding.model, sessionType: 'readonly' }

class ShapeError extends Error {}
function check(condition, message) {
  if (!condition) throw new ShapeError(message)
}

export function readBaselinePrompt() {
  return readPrompt(new URL(baseline, import.meta.url))
}

function journal() {
  const records = []
  const listeners = new Set()
  return {
    sessionId: 'synthetic-ledger',
    supportsToolFacts: true,
    supportsModelBindings: true,
    async read() {
      return records.slice()
    },
    async append(after, fact) {
      check(after === records.length, 'Unexpected synthetic journal revision.')
      const record = { revision: after + 1, fact }
      records.push(record)
      for (const listener of listeners) listener(record)
      return record
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

const files = new Map([
  ['north.txt', '藍'],
  ['south.txt', '綠'],
])
const callId = 'call_reused'

async function fixtureTools() {
  // Only take public definitions. The read factory stats the audit directory, never a user file.
  const { definition } = await workspaceReadTool(import.meta.dirname)
  function unexpected() {
    throw new ShapeError('Unexpected synthetic search.')
  }
  return [
    {
      definition,
      effect: 'read',
      requiresLiveAdmission: false,
      async execute({ path }) {
        check(files.has(path), 'Unknown synthetic source.')
        return { content: JSON.stringify({ content: files.get(path) }) }
      },
    },
    findFilesTool(unexpected),
    searchTextTool(unexpected),
  ]
}

// As in check-tool-wire-prefix, compare requests 3 and 5, after two calls with a colliding ID.
// Here the observation point is Neo's public client, before any provider-specific serialization.
async function capture(instructions, tools) {
  const sent = []
  const sources = [...files.keys()]
  async function* stream({ sessionId, baseInstructions, systemPrompt, tools, messages, promptCache }) {
    check(promptCache?.mode === 'off', 'Unexpected cache routing.')
    sent.push(structuredClone({ ...route, sessionId, baseInstructions, systemPrompt, tools, messages }))
    const n = sent.length
    if (n === 1 || n === 3) {
      const path = sources[(n - 1) / 2]
      yield { type: 'tool_call', call: { id: callId, name: 'read_file', args: { path } } }
    } else if (n === 2 || n === 4) {
      const result = messages.at(-1)
      const text = files.get(sources[n / 2 - 1])
      check(
        result.role === 'tool' && result.toolCallId === callId && JSON.parse(result.content).content === text,
        'Live tool reply mismatch.',
      )
      yield { type: 'text/chunk', text }
    } else {
      check(n === 5, 'Unexpected extra request.')
      yield { type: 'text/chunk', text: 'Two records.' }
    }
    yield { type: 'end' }
  }
  const client = {
    protocol: route.protocol,
    stream,
    async prepare(request) {
      return { stream: () => stream(request) }
    },
  }
  // The ordinary workspace turn has no proposal, preset, project guidance or extra instructions.
  // local-session uses an empty adapter base and injects its shared text via request.instructions.
  const adapter = ihTextModel(client, '', undefined, { namespace: 'synthetic', disabled: true })
  const model = {
    prepare: (request) => adapter.prepare({ ...request, instructions }),
    generate: (request, emit) => adapter.generate({ ...request, instructions }, emit),
  }
  const session = await openTextSession(journal(), model, { tools })
  try {
    const turns = [...sources.map((path) => 'Read ' + path), 'Count the records.']
    for (const [i, text] of turns.entries()) {
      const id = 'input-' + i
      await session.submit(id, text, { selected: { binding, model }, allowLiveTools: false })
      const result = await session.settled(id)
      check(
        result.status === 'completed' && result.binding?.model === binding.model,
        'Synthetic turn failed or changed model.',
      )
    }
  } finally {
    await session.close()
  }

  check(sent.length === 5, 'Expected five public requests.')
  const definitions = JSON.stringify(tools.map((t) => t.definition))
  for (const r of sent) {
    check(r.sessionId && r.sessionId === sent[0].sessionId, 'Synthetic session changed.')
    check(r.baseInstructions === instructions && r.systemPrompt === instructions, 'Prompt injection mismatch.')
    check(JSON.stringify(r.tools) === definitions, 'Tool declarations changed or were duplicated.')
  }
  const history = sent[4].messages
  const calls = history.flatMap((m) => m.toolCalls ?? [])
  const replies = history.filter((m) => m.role === 'tool')
  check(
    calls.length === 2 && calls[0].id !== calls[1].id && replies.length === 2 &&
      calls.every((c, i) => c.id === replies[i].toolCallId && c.args.path === sources[i]),
    'Replayed tool identities differ from their results.',
  )
  return sent
}

function sharedBytes(a, b) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  let i = 0
  while (i < left.length && i < right.length && left[i] === right[i]) i++
  return i
}

/** Compare public projections. A supplied protocol, model or sessionType must match on both sides.
 * Count only whole leading messages in sharedSerializedBytes, without array punctuation.
 * The static byte count uses raw systemPrompt then tools JSON, with a boundary between the fields.
 * baseInstructions is checked separately and never counted twice. */
export function comparePublicRequests(previous, current) {
  for (const key of ['protocol', 'model', 'sessionType'])
    check(previous[key] === current[key], 'Cannot compare different routes or session types.')
  const sharedSystemPromptBytes = sharedBytes(previous.systemPrompt, current.systemPrompt)
  const oldTools = JSON.stringify(previous.tools)
  const newTools = JSON.stringify(current.tools)
  const sameSystem = previous.systemPrompt === current.systemPrompt
  const changedFields = []
  if (previous.baseInstructions !== current.baseInstructions) changedFields.push('baseInstructions')
  if (!sameSystem) changedFields.push('systemPrompt')
  if (oldTools !== newTools) changedFields.push('tools')
  const sameStaticPrefix = changedFields.length === 0
  const previousMessages = previous.messages.length
  const currentMessages = current.messages.length
  let sharedMessages = 0
  let sharedSerializedBytes = 0
  while (sharedMessages < Math.min(previousMessages, currentMessages)) {
    const message = JSON.stringify(previous.messages[sharedMessages])
    if (message !== JSON.stringify(current.messages[sharedMessages])) break
    sharedMessages++
    sharedSerializedBytes += Buffer.byteLength(message)
  }
  if (sharedMessages !== previousMessages || sharedMessages !== currentMessages) changedFields.push('messages')
  return {
    changedFields,
    sameStaticPrefix,
    sharedSystemPromptBytes,
    sharedStaticPrefixBytes: sharedSystemPromptBytes + (sameSystem ? sharedBytes(oldTools, newTools) : 0),
    previousMessages,
    currentMessages,
    sharedMessages,
    sharedSerializedBytes,
    previousPrefixPreserved: sameStaticPrefix && sharedMessages === previousMessages,
  }
}

function summarize(sent) {
  const { systemPrompt, tools } = sent[0]
  const systemPromptBytes = Buffer.byteLength(systemPrompt)
  const toolsJsonBytes = Buffer.byteLength(JSON.stringify(tools))
  const identifiers = systemPrompt.match(/[a-zA-Z0-9_-]+/g) ?? []
  const copies = (text) => (text ? systemPrompt.split(text).length - 1 : 0)
  const replay = comparePublicRequests(sent[2], sent[4])
  check(
    replay.previousMessages === 5 && replay.currentMessages === 9 && replay.previousPrefixPreserved,
    'Earlier public replay changed.',
  )
  return {
    systemPromptBytes,
    toolsJsonBytes,
    staticPrefixBytes: systemPromptBytes + toolsJsonBytes,
    duplicateToolDefinitions: tools.length - new Set(tools.map((t) => t.name)).size,
    tools: tools.map(({ name, description, inputSchema }) => ({
      name,
      nameMentions: identifiers.filter((id) => id === name).length,
      descriptionCopies: copies(description),
      schemaCopies: copies(JSON.stringify(inputSchema)),
    })),
    // Only this projection includes JSON framing and escapes. Never serialize callbacks or routing state.
    requestJsonBytes: sent.map(({ systemPrompt, tools, messages }) =>
      Buffer.byteLength(JSON.stringify({ systemPrompt, tools, messages })),
    ),
    replay,
  }
}

/** Two public, fully rendered shared prompts. Run identical synthetic foreground sessions in memory. */
export async function comparePromptShape(previousPrompt, currentPrompt) {
  for (const prompt of [previousPrompt, currentPrompt])
    check(typeof prompt === 'string' && prompt.trim() && prompt.isWellFormed(), 'Expected nonempty UTF-8 prompt.')
  const tools = await fixtureTools()
  const before = await capture(previousPrompt, tools)
  const after = await capture(currentPrompt, tools)
  const previous = summarize(before)
  const current = summarize(after)
  check(before[0].sessionId === after[0].sessionId, 'Paired session routes differ.')
  for (const [i, request] of before.entries())
    check(
      JSON.stringify(request.messages) === JSON.stringify(after[i].messages),
      'Paired requests have different synthetic histories.',
    )
  return {
    version: 1,
    boundary: 'IhStreamClient',
    ...route,
    previous,
    current,
    comparison: {
      // Same step across versions (5 → 5), then a continuation across the change (3 → 5).
      ...comparePublicRequests(before[4], after[4]),
      replay: comparePublicRequests(before[2], after[4]),
      staticPrefixDeltaBytes: current.staticPrefixBytes - previous.staticPrefixBytes,
      requestJsonDeltaBytes: current.requestJsonBytes.map((n, i) => n - previous.requestJsonBytes[i]),
    },
    providerUsage: null,
    cacheHit: null,
    payment: null,
  }
}

function readPrompt(file) {
  try {
    const bytes = readFileSync(file === '-' ? 0 : file)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new ShapeError('Cannot read public prompt as UTF-8.')
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  try {
    check(
      (args.length === 1 || args.length === 2) && args.filter((p) => p === '-').length <= 1,
      'Usage: node audit/check-prompt-shape.mjs [PREVIOUS.txt] CURRENT.txt',
    )
    const previous = args.length === 1 ? readBaselinePrompt() : readPrompt(args[0])
    const report = await comparePromptShape(previous, readPrompt(args.at(-1)))
    console.log(JSON.stringify({ baseline: args.length === 1 ? baseline : 'provided', ...report }))
  } catch (error) {
    console.error(error instanceof ShapeError ? error.message : 'Cannot run the offline Neo prompt check.')
    process.exitCode = 1
  }
}

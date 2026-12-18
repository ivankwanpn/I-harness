import { validateAnthropicCodeExecutionItem, validateAnthropicToolSearchItems, validateAnthropicToolUseCaller, validationCollector } from '@ih-neo/model-wire'
import type { ResolvedAnthropicToolSearch } from './native-search.ts'
import type { ResolvedAnthropicProgrammatic } from './native-programmatic.ts'
type Checks = ReturnType<typeof validationCollector>
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const name = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(v)
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0
function extras(value: Record<string, unknown>, fields: readonly string[], check: Checks) {
  if (Object.keys(value).some(key => !fields.includes(key))) check.gap('extension-unchecked')
}
export function validateAnthropicCache(value: unknown, check: Checks): void {
  if (value === undefined) return
  if (!record(value) || value.type !== 'ephemeral' || value.ttl !== undefined && !['5m', '1h'].includes(value.ttl as string)) check.issue('shape', 'request')
  else extras(value, ['type', 'ttl'], check)
}
function media(block: Record<string, unknown>, check: Checks) {
  const source = block.source
  if (!record(source)) { check.issue('shape', 'media'); return }
  if (source.type === 'base64') {
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(source.media_type as string) || !id(source.data)) check.issue('shape', 'media')
    extras(source, ['type', 'media_type', 'data'], check)
  } else if (source.type === 'url') {
    if (!id(source.url)) check.issue('shape', 'media')
    check.gap('remote-input-unavailable')
  } else check.gap('extension-unchecked')
}
function simple(block: unknown, check: Checks): void {
  if (!record(block) || !id(block.type)) { check.issue('shape', 'messages'); return }
  validateAnthropicCache(block.cache_control, check)
  if (block.type === 'text') {
    if (typeof block.text !== 'string') check.issue('shape', 'messages')
    extras(block, ['type', 'text', 'cache_control', 'citations'], check)
  } else if (block.type === 'image') {
    media(block, check); extras(block, ['type', 'source', 'cache_control'], check)
  } else check.gap('extension-unchecked')
}
/** Messages has next-user-message closure and result-before-prose rules. This
 * state is independent of historical provenance and tool registry membership. */
export function validateAnthropicMessages(value: unknown, check: Checks, native?: ResolvedAnthropicToolSearch, programmatic?: ResolvedAnthropicProgrammatic): void {
  if (!Array.isArray(value)) { check.issue('shape', 'messages'); return }
  if (!value.length) check.gap('protocol-contract-unavailable')
  const pending = new Set<string>()
  const openRuns = new Set<string>()
  const pendingProgrammatic = new Set<string>()
  for (const message of value) {
    if (!record(message) || !['user', 'assistant'].includes(message.role as string)) { check.issue('shape', 'messages'); continue }
    extras(message, ['role', 'content'], check)
    if (pending.size && message.role !== 'user') check.issue('tool-group', 'messages', 'message-order')
    if (pendingProgrammatic.size && message.role !== 'user') check.issue('native-replay', 'native', 'native-replay')
    const onlyProgrammaticResults = pendingProgrammatic.size > 0
    if (typeof message.content === 'string') {
      if (pending.size) check.issue('tool-group', 'messages', 'message-order')
      if (onlyProgrammaticResults) check.issue('native-replay', 'native', 'native-replay')
      continue
    }
    if (!Array.isArray(message.content) || !message.content.length) { check.issue('shape', 'messages'); continue }
    let ordinary = false
    const ids = new Set<string>()
    let pendingSearchUse: Record<string, unknown> | undefined
    for (const block of message.content) {
      if (!record(block) || !id(block.type)) { check.issue('shape', 'messages'); continue }
      validateAnthropicCache(block.cache_control, check)
      if (pendingSearchUse && block.type !== 'tool_search_tool_result') {
        check.issue('native-replay', 'native', 'native-replay')
        pendingSearchUse = undefined
      }
      if (block.type === 'tool_result') {
        if (message.role !== 'user' || ordinary || !id(block.tool_use_id) || !pending.delete(block.tool_use_id)) check.issue('tool-id', 'messages', 'message-order')
        if (onlyProgrammaticResults) {
          if (typeof block.content !== 'string' && (!Array.isArray(block.content) || block.content.some(part => !record(part) || part.type !== 'text' || typeof part.text !== 'string' || Object.keys(part).some(key => key !== 'type' && key !== 'text'))))
            check.issue('native-replay', 'native', 'native-replay')
          pendingProgrammatic.delete(block.tool_use_id as string)
        }
        if (block.is_error !== undefined && typeof block.is_error !== 'boolean') check.issue('shape', 'messages')
        if (block.content !== undefined && typeof block.content !== 'string') {
          if (!Array.isArray(block.content)) check.issue('shape', 'messages')
          else for (const part of block.content) {
            if (record(part) && part.type === 'tool_reference') {
              if (!native) check.issue('unsupported-parameter', 'native', 'unsupported-parameter')
              else {
                validateAnthropicCache(part.cache_control, check)
                if (!name(part.tool_name) || !native.authorized.has(part.tool_name as string) ||
                  Object.keys(part).some(key => !['type', 'tool_name', 'cache_control'].includes(key)))
                  check.issue('native-replay', 'native', 'native-replay')
              }
            } else simple(part, check)
          }
        }
        extras(block, ['type', 'tool_use_id', 'content', 'is_error', 'cache_control'], check)
        continue
      }
      ordinary = true
      if (onlyProgrammaticResults) check.issue('native-replay', 'native', 'native-replay')
      if (pending.size && message.role === 'user') check.issue('tool-group', 'messages', 'message-order')
      if (block.type === 'tool_use') {
        if (message.role !== 'assistant' || !id(block.id) || ids.has(block.id)) check.issue('tool-id', 'messages', 'message-order')
        else { ids.add(block.id); pending.add(block.id) }
        if (!name(block.name) || !record(block.input)) check.issue('shape', 'messages')
        if (Object.hasOwn(block, 'caller')) {
          if (!programmatic) check.issue('unsupported-parameter', 'native', 'unsupported-parameter')
          else {
            const parsed = validateAnthropicToolUseCaller(block.caller)
            if (!parsed.ok) check.issue('native-replay', 'native', 'native-replay')
            else if (parsed.caller.type === 'code_execution_20260120') {
              if (!openRuns.has(parsed.caller.tool_id)) check.issue('native-replay', 'native', 'native-replay')
              if (typeof block.id === 'string' && block.id.length) pendingProgrammatic.add(block.id)
            }
          }
        }
        extras(block, ['type', 'id', 'name', 'input', 'cache_control', ...(programmatic ? ['caller'] : [])], check)
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        check.native()
        if (message.role !== 'assistant' || (block.type === 'thinking' ? typeof block.thinking !== 'string' || !id(block.signature) : !id(block.data))) check.issue('native-replay', 'native', 'native-replay')
        extras(block, block.type === 'thinking' ? ['type', 'thinking', 'signature'] : ['type', 'data'], check)
      } else if (block.type === 'server_tool_use') {
        if (programmatic) {
          if (message.role !== 'assistant' || Object.keys(block).some(key => !['type', 'id', 'name', 'input'].includes(key)) ||
            validateAnthropicCodeExecutionItem(block) !== undefined || openRuns.has(block.id as string))
            check.issue('native-replay', 'native', 'native-replay')
          else openRuns.add(block.id as string)
        } else if (!native || message.role !== 'assistant') {
          check.gap('native-contract-unavailable'); check.issue('unsupported-parameter', 'native', 'unsupported-parameter')
        } else if (pendingSearchUse) check.issue('native-replay', 'native', 'native-replay')
        else pendingSearchUse = block
      } else if (block.type === 'tool_search_tool_result') {
        if (programmatic) check.issue('unsupported-parameter', 'native', 'unsupported-parameter')
        else if (!native || message.role !== 'assistant') {
          check.gap('native-contract-unavailable'); check.issue('unsupported-parameter', 'native', 'unsupported-parameter')
        } else if (!pendingSearchUse) check.issue('native-replay', 'native', 'native-replay')
        else {
          if (validateAnthropicToolSearchItems([pendingSearchUse, block], { mode: native.mode, authorized: native.authorized }))
            check.issue('native-replay', 'native', 'native-replay')
          pendingSearchUse = undefined
        }
      } else if (block.type === 'code_execution_tool_result') {
        if (!programmatic || message.role !== 'assistant') {
          check.gap('native-contract-unavailable'); check.issue('unsupported-parameter', 'native', 'unsupported-parameter')
        } else if (validateAnthropicCodeExecutionItem(block) !== undefined || !openRuns.has(block.tool_use_id as string))
          check.issue('native-replay', 'native', 'native-replay')
        else openRuns.delete(block.tool_use_id as string)
      } else if (block.type.endsWith('_tool_result')) {
        check.gap('native-contract-unavailable'); check.issue('unsupported-parameter', 'native', 'unsupported-parameter')
      } else simple(block, check)
    }
    if (pendingSearchUse) check.issue('native-replay', 'native', 'native-replay')
    if (message.role === 'user' && pending.size) check.issue('tool-group', 'messages', 'message-order')
    if (message.role === 'user' && pendingProgrammatic.size) check.issue('native-replay', 'native', 'native-replay')
  }
  if (pending.size) check.issue('tool-group', 'messages', 'message-order')
  if (pendingProgrammatic.size) check.issue('native-replay', 'native', 'native-replay')
}
export function validateAnthropicTools(value: unknown, check: Checks, native?: ResolvedAnthropicToolSearch, programmatic?: ResolvedAnthropicProgrammatic): void {
  if (value === undefined) return
  if (!Array.isArray(value)) { check.issue('shape', 'tools'); return }
  if (programmatic) {
    const first = value[0]
    if (!record(first) || first.type !== programmatic.serverTool.type || first.name !== programmatic.serverTool.name ||
      Object.keys(first).some(key => key !== 'type' && key !== 'name'))
      check.issue('shape', 'tools')
    for (const [index, tool] of value.entries()) {
      if (!record(tool) || !name(tool.name)) { check.issue('shape', 'tools'); continue }
      if (index === 0) {
        if (tool.type !== programmatic.serverTool.type || tool.name !== programmatic.serverTool.name || Object.keys(tool).some(key => key !== 'type' && key !== 'name'))
          check.issue('shape', 'tools')
        continue
      }
      if (tool.type === programmatic.serverTool.type || tool.name === programmatic.serverTool.name || tool.type === 'tool_search_tool_regex_20251119' || tool.type === 'tool_search_tool_bm25_20251119' || tool.name === 'tool_search_tool_regex' || tool.name === 'tool_search_tool_bm25') {
        check.issue('native-replay', 'native', 'native-replay'); continue
      }
      if (!programmatic.tools.some(expected => expected.name === tool.name) || Object.hasOwn(tool, 'defer_loading') || Object.hasOwn(tool, 'strict') ||
        tool.type !== undefined && tool.type !== 'custom' || Object.hasOwn(tool, 'code_execution') || !record(tool.input_schema) || tool.description !== undefined && typeof tool.description !== 'string') {
        check.issue('unsupported-parameter', 'native', 'unsupported-parameter'); continue
      }
      const expected = programmatic.tools.find(value => value.name === tool.name)!
      if (JSON.stringify(tool.allowed_callers) !== JSON.stringify(expected.allowed_callers)) {
        check.issue('native-replay', 'native', 'native-replay'); continue
      }
      extras(tool, ['name', 'description', 'input_schema', 'cache_control', 'type', 'allowed_callers'], check)
    }
    return
  }
  if (native) {
    const expected = native.serverTool
    const first = value[0]
    if (!record(first) || first.type !== expected.type || first.name !== expected.name ||
      Object.keys(first).some(key => key !== 'type' && key !== 'name'))
      check.issue('shape', 'tools')
  }
  for (const [index, tool] of value.entries()) {
    if (!record(tool) || !name(tool.name)) { check.issue('shape', 'tools'); continue }
    if (native) {
      if (index === 0) {
        if (tool.type !== native.serverTool.type || tool.name !== native.serverTool.name)
          check.issue('shape', 'tools')
        continue
      }
      if (tool.type === native.serverTool.type || tool.type === 'tool_search_tool_regex_20251119' ||
        tool.type === 'tool_search_tool_bm25_20251119' || tool.name === native.serverTool.name ||
        tool.name === 'tool_search_tool_regex' || tool.name === 'tool_search_tool_bm25')
        { check.issue('native-replay', 'native', 'native-replay'); continue }
      if (Object.hasOwn(tool, 'allowed_callers') || Object.hasOwn(tool, 'code_execution') ||
        tool.type !== undefined && tool.type !== 'custom' || tool.code_execution !== undefined)
        { check.issue('unsupported-parameter', 'native', 'unsupported-parameter'); continue }
      const deferred = native.authorized.has(tool.name)
      if (deferred ? tool.defer_loading !== true : tool.defer_loading !== undefined ||
        !record(tool.input_schema) || tool.description !== undefined && typeof tool.description !== 'string') {
        check.issue('shape', 'tools'); continue
      }
      extras(tool, ['name', 'description', 'input_schema', 'cache_control', 'type', 'strict', 'defer_loading'], check)
      continue
    }
    validateAnthropicCache(tool.cache_control, check)
    if (tool.strict !== undefined && typeof tool.strict !== 'boolean') check.issue('shape', 'tools')
    if (tool.type !== undefined && tool.type !== 'custom') { check.gap('extension-unchecked'); continue }
    if (!record(tool.input_schema) || tool.description !== undefined && typeof tool.description !== 'string') check.issue('shape', 'tools')
    extras(tool, ['name', 'description', 'input_schema', 'cache_control', 'type', 'strict'], check)
  }
}

import { describe, expect, it } from 'vitest'
import {
  AgentPresetError,
  parseAgentPreset,
  previewAgentPreset,
  selectAgentPreset,
} from '@ih-neo/agent-preset'

const guide = { name: '檢閱', instructions: '  保留原文。\r\n\t{{turn}} ${workspace} 🧩\n' }
const model = { profile: 'team', model: 'demo', reasoningEffort: 'low' }

function catalog() {
  return {
    models: [
      { profile: 'team', model: 'demo', reasoningEfforts: ['low'], label: 'Example' },
      { profile: 'other', model: 'demo', reasoningEfforts: ['high'] },
      { profile: null, model: 'demo' },
    ],
    allowedTools: ['search_text', 'read_file', 'list_directory'],
  }
}

function refuses(call, code) {
  expect(call).toThrowError(expect.objectContaining({ name: 'AgentPresetError', code, message: code }))
}

describe('preparing one new session', () => {
  it('preserves literal guidance and exports a deterministic request independent of host presentation', () => {
    const input = {
      tools: ['search_text', 'write', 'read_file', 'search_text', 'READ_FILE'],
      model: { reasoningEffort: 'low', model: 'demo', profile: 'team' },
      instructions: guide.instructions,
      name: guide.name,
    }
    const expected = { version: 1, ...guide, model, tools: ['READ_FILE', 'read_file', 'search_text', 'write'] }
    const host = catalog()
    const preview = previewAgentPreset(input, host)
    expect(preview).toStrictEqual({
      preset: expected,
      allowedTools: ['read_file', 'search_text'],
      unavailableTools: ['READ_FILE', 'write'],
      rejection: null,
    })
    input.model.profile = 'other'
    input.tools.push('list_directory')
    host.models.reverse()
    host.allowedTools.reverse()
    expect(JSON.stringify(preview.preset)).toBe(JSON.stringify(expected))
    expect(JSON.stringify(parseAgentPreset(JSON.stringify(expected)))).toBe(JSON.stringify(expected))
    const selected = selectAgentPreset(preview, host)
    expect(selected).toStrictEqual({ version: 1, ...guide, model, tools: ['read_file', 'search_text'] })
    expect(JSON.stringify(selectAgentPreset(preview, host))).toBe(JSON.stringify(selected))
    for (const value of [
      preview,
      preview.allowedTools,
      preview.unavailableTools,
      preview.preset,
      preview.preset.tools,
      preview.preset.model,
      selected,
      selected.tools,
      selected.model,
    ]) {
      expect(Object.isFrozen(value)).toBe(true)
    }
  })

  it('reopens the selected JSON against fresh grants without restoring previously dropped tools', () => {
    const request = { ...guide, tools: ['read_file', 'write'] }
    const initial = catalog()
    const saved = JSON.stringify(selectAgentPreset(previewAgentPreset(request, initial), initial))
    const reopened = catalog()
    reopened.allowedTools.push('write')
    const next = previewAgentPreset(saved, reopened)
    expect(next.unavailableTools).toEqual([])
    expect(JSON.stringify(selectAgentPreset(next, reopened))).toBe(saved)
    reopened.allowedTools = ['write']
    const restricted = previewAgentPreset(saved, reopened)
    expect(restricted.unavailableTools).toEqual(['read_file'])
    expect(selectAgentPreset(restricted, reopened)).toStrictEqual({ version: 1, ...guide, tools: [] })
  })

  it('keeps an absent model unset and never turns an empty tool selection into all tools', () => {
    const host = catalog()
    for (const request of [guide, { ...guide, tools: [] }, { ...guide, tools: ['missing'] }]) {
      const selected = selectAgentPreset(previewAgentPreset(request, host), host)
      expect(selected).toStrictEqual({ version: 1, ...guide, tools: [] })
    }
    const direct = { ...guide, model: { profile: null, model: 'demo' } }
    expect(selectAgentPreset(previewAgentPreset(direct, host), host).model).toStrictEqual(direct.model)
  })

  it('uses only the exact intersection for every combination of three tool names', () => {
    const names = ['a', 'b', 'toString']
    const subset = (mask) => names.filter((_, i) => mask & (1 << i))
    for (let requested = 0; requested < 8; requested++) {
      for (let grants = 0; grants < 8; grants++) {
        const host = { models: [], allowedTools: subset(grants) }
        const preview = previewAgentPreset({ ...guide, tools: subset(requested) }, host)
        expect(preview.unavailableTools).toEqual(subset(requested & ~grants))
        expect(selectAgentPreset(preview, host).tools).toEqual(subset(requested & grants))
      }
    }
  })
})

describe('all-or-nothing selection', () => {
  it.each([
    [{ ...model, profile: 'missing' }, 'MODEL_UNAVAILABLE'],
    [{ ...model, model: 'missing' }, 'MODEL_UNAVAILABLE'],
    [{ ...model, reasoningEffort: 'high' }, 'REASONING_EFFORT_UNAVAILABLE'],
    [{ ...model, profile: null }, 'REASONING_EFFORT_UNAVAILABLE'],
  ])('reports a rejected route %j alongside unavailable tools without falling back', (choice, code) => {
    const host = catalog()
    const preview = previewAgentPreset({ ...guide, model: choice, tools: ['read_file', 'write'] }, host)
    expect(preview.rejection).toBe(code)
    expect(preview.unavailableTools).toEqual(['write'])
    refuses(() => selectAgentPreset(preview, host), code)
  })

  it('requires a new preview if a model disappears, loses its effort, or becomes available', () => {
    const host = catalog()
    const preview = previewAgentPreset({ ...guide, model }, host)
    const route = host.models.shift()
    refuses(() => selectAgentPreset(preview, host), 'MODEL_UNAVAILABLE')
    const blocked = previewAgentPreset(preview.preset, host)
    host.models.push({ ...route, reasoningEfforts: [] })
    refuses(() => selectAgentPreset(preview, host), 'REASONING_EFFORT_UNAVAILABLE')
    host.models.pop()
    host.models.push(route)
    refuses(() => selectAgentPreset(blocked, host), 'PREVIEW_CHANGED')
    host.models.push({ ...route })
    refuses(() => previewAgentPreset(preview.preset, host), 'INVALID_CATALOG')
  })

  it('does not silently add or remove a requested tool during confirmation', () => {
    const host = catalog()
    const preview = previewAgentPreset({ ...guide, tools: ['read_file', 'write'] }, host)
    host.allowedTools.push('write')
    refuses(() => selectAgentPreset(preview, host), 'PREVIEW_CHANGED')
    host.allowedTools = []
    refuses(() => selectAgentPreset(preview, host), 'PREVIEW_CHANGED')
    const refreshed = previewAgentPreset(preview.preset, host)
    expect(selectAgentPreset(refreshed, host).tools).toEqual([])
  })

  it('cancels without returning a partial replacement or leaking the abort reason', () => {
    const host = catalog()
    const before = parseAgentPreset({ ...guide, tools: ['list_directory'] })
    let session = before
    const pending = previewAgentPreset({ ...guide, name: 'Next', model, tools: ['search_text'] }, host)
    const controller = new AbortController()
    controller.abort(new Error('internal detail'))
    refuses(() => {
      session = selectAgentPreset(pending, host, controller.signal)
    }, 'CANCELLED')
    expect(session).toBe(before)
    const retry = selectAgentPreset(pending, host, new AbortController().signal)
    expect(retry.tools).toEqual(['search_text'])
    expect(retry.model).toEqual(model)
  })

  it('recomputes grants and revalidates data even when given a reconstructed preview', () => {
    const host = catalog()
    const preview = previewAgentPreset({ ...guide, tools: ['read_file', 'write'] }, host)
    const forged = { ...preview, allowedTools: ['read_file', 'write'], unavailableTools: [] }
    refuses(() => selectAgentPreset(forged, host), 'PREVIEW_CHANGED')
    const changed = { ...preview, preset: { ...guide, approval: 'always' } }
    refuses(() => selectAgentPreset(changed, host), 'UNEXPECTED_FIELD')
    refuses(() => selectAgentPreset({ ...preview, program: 'noop' }, host), 'INVALID_PREVIEW')
  })
})

describe('strict data boundary', () => {
  it('rejects duplicate JSON keys including escaped aliases without interpreting quoted punctuation', () => {
    const shadowed = '{"model":{"apiKey":"synthetic"},"mo\\u0064el":{"profile":null,"model":"demo"}}'
    const nested = '{"model":{"profile":"team","profile":"other","model":"demo"}}'
    for (const fields of [shadowed, nested, '{"tools":[],"tools":["read_file"]}']) {
      const text = '{"name":"demo","instructions":"Read",' + fields.slice(1)
      refuses(() => parseAgentPreset(text), 'DUPLICATE_FIELD')
    }
    const input = { ...guide, instructions: 'Read "a:b": {"key":"value"}\\', model, tools: ['tool:read'] }
    expect(parseAgentPreset(JSON.stringify(input))).toStrictEqual(parseAgentPreset(input))
  })

  it('rejects extra fields at every preset level without reflecting input in errors', () => {
    for (const key of [
      'apiKey', 'credentials', 'headers', 'baseUrl', 'approval', 'permissions', 'network', 'command',
      'plugins', 'env', 'allowedTools', 'createdAt', '__proto__', 'constructor',
    ]) {
      const extra = { [key]: 'synthetic detail' }
      refuses(() => parseAgentPreset(JSON.stringify({ ...guide, ...extra })), 'UNEXPECTED_FIELD')
      refuses(() => parseAgentPreset({ ...guide, model: { ...model, ...extra } }), 'UNEXPECTED_FIELD')
    }
    expect(() => parseAgentPreset(null)).toThrow(AgentPresetError)
    refuses(() => parseAgentPreset('{"credentials":"synthetic detail"'), 'INVALID_PRESET')
  })

  it('rejects invalid or incomplete declarations without inferring missing names or routes', () => {
    for (const input of [undefined, null, [], '[]', 'null', true]) {
      refuses(() => parseAgentPreset(input), 'INVALID_PRESET')
    }
    refuses(() => parseAgentPreset({ ...guide, version: 2 }), 'UNSUPPORTED_VERSION')
    refuses(() => parseAgentPreset({ ...guide, name: ' ' }), 'INVALID_NAME')
    for (const instructions of ['', ' \n', 'a\0b', '\ud800', ['file'], { path: 'test.md' }]) {
      refuses(() => parseAgentPreset({ ...guide, instructions }), 'INVALID_INSTRUCTIONS')
    }
    for (const route of [null, 'demo', { model: 'demo' }, { profile: 'team' }, { ...model, reasoningEffort: 2 }]) {
      refuses(() => parseAgentPreset({ ...guide, model: route }), 'INVALID_MODEL')
    }
    for (const tools of [null, 'read', ['*'], [' read'], [null], Array(1), [{ name: 'read' }]]) {
      refuses(() => parseAgentPreset({ ...guide, tools }), 'INVALID_TOOLS')
    }
  })

  it('does not call getters, proxy traps or conversion hooks on supplied records and arrays', () => {
    let calls = 0
    const hook = () => {
      calls++
      return 'read_file'
    }
    const accessor = { enumerable: true, get: hook }
    const invalid = [
      Object.create(guide),
      new Proxy(guide, { ownKeys: hook, get: hook, getPrototypeOf: hook }),
      Object.defineProperty({ ...guide }, 'instructions', accessor),
      { ...guide, model: Object.defineProperty({ ...model }, 'model', accessor) },
      { ...guide, tools: Object.defineProperty([], '0', accessor) },
      { ...guide, tools: new Proxy([], { get: hook }) },
      { ...guide, tools: Object.assign([], { extra: true }) },
      { ...guide, tools: [{ toString: hook }] },
      { ...guide, [Symbol('hidden')]: hook },
      { ...guide, toJSON: hook },
      Object.defineProperty({ ...guide }, 'credentials', { value: hook }),
    ]
    for (const input of invalid) expect(() => parseAgentPreset(input)).toThrow(AgentPresetError)
    const host = catalog()
    const preview = previewAgentPreset(guide, host)
    const signal = Object.defineProperty({}, 'aborted', accessor)
    refuses(() => selectAgentPreset(preview, host, signal), 'INVALID_SIGNAL')
    const row = Object.defineProperty({ ...model }, 'reasoningEfforts', accessor)
    refuses(() => previewAgentPreset({ ...guide, model }, { ...host, models: [row] }), 'INVALID_CATALOG')
    expect(calls).toBe(0)
  })
})

import { describe, expect, it } from 'vitest'
import { parseCatalogPage } from '@ih-neo/model-catalog'

describe('one page from the selected protocol', () => {
  it.each(['openai-completions', 'openai-responses'])('reads %s without trusting unrelated fields', (protocol) => {
    expect(parseCatalogPage(protocol, {
      object: 'list',
      data: [
        { id: 'first', object: 'model', max_tokens: 456, created: 5 },
        { id: 'org/chat:free', name: 'Chat', context_length: 9000, architecture: {
          input_modalities: ['text', 'image', 'TEXT', null],
        }, supported_reasoning_efforts: ['low', '', 2, 'high', 'high'], settings: { enabled: false } },
        { id: 'later', context_window: 1024, supported_endpoint_types: ['new-protocol'] },
        { id: 'not-chat', supported_endpoint_types: ['embeddings', 'openai'] },
        { id: 'unsupported', object: 'message' },
        null, 'string', 2, {}, { id: ' ' }, { id: false },
        { id: 'first', name: 'First', contextWindow: 8000, inputModalities: ['text'] },
      ],
      models: { count: 9 },
      nextPageToken: 'unrelated',
    })).toStrictEqual({ models: [
      { id: 'first', name: 'First', contextWindow: 8000, inputModalities: ['text'] },
      { id: 'org/chat:free', name: 'Chat', contextWindow: 9000, inputModalities: ['text', 'image'],
        reasoningEfforts: ['low', 'high'] },
      { id: 'later', name: 'later', contextWindow: 1024 },
    ] })
  })

  it('recognizes compatible catalogs without confusing a display name with an ID', () => {
    expect(parseCatalogPage('openai-responses', {
      models: [{ slug: 'alpha', id: 'internal', display_name: 'Alpha' }, { id: 'b' }, { name: 'models/c' }, { name: 'Label' }],
    })).toEqual({ models: [{ id: 'alpha', name: 'Alpha' }, { id: 'b', name: 'b' }, { id: 'c', name: 'c' }] })
    for (const value of [-1, 0, 1.2, '1024', Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseCatalogPage('openai-completions', { data: [{ id: 'x', context_window: value, max_tokens: 50 }] }))
        .toStrictEqual({ models: [{ id: 'x', name: 'x' }] })
    }
  })

  it('uses Anthropic model capabilities and the server page boundary', () => {
    const body = {
      data: [{ type: 'model', id: 'a', display_name: 'Claude', max_input_tokens: 100000, max_tokens: 2048,
        capabilities: {
          effort: { supported: true, high: { supported: true }, low: { supported: true }, max: { supported: false } },
          image_input: { supported: true }, pdf_input: { supported: false },
        } },
      { id: 'invalid', type: 'error' }],
      has_more: true, last_id: 'server-cursor', first_id: 'a',
    }
    const models = [{ id: 'a', name: 'Claude', contextWindow: 100000, inputModalities: ['text', 'image'],
      reasoningEfforts: ['low', 'high'] }]
    expect(parseCatalogPage('anthropic-messages', body)).toEqual({ models, next: 'server-cursor' })
    expect(parseCatalogPage('anthropic-messages', { ...body, has_more: false })).toStrictEqual({ models })
    expect(parseCatalogPage('anthropic-messages', { ...body, last_id: null })).toStrictEqual({ models })
  })

  it('accepts ordinary Gemini resource names and bare IDs while keeping page tokens opaque', () => {
    expect(parseCatalogPage('gemini', {
      models: [
        { name: 'models/gemini-001', baseModelId: 'gemini', displayName: 'Gemini', inputTokenLimit: 50000,
          outputTokenLimit: 500, supportedGenerationMethods: ['generateContent'] },
        { name: 'proxy-id', supportedGenerationMethods: null },
        { name: 'models/' }, { name: null }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
      ],
      nextPageToken: 'AA+/==',
    })).toEqual({ models: [
      { id: 'gemini-001', name: 'Gemini', contextWindow: 50000 },
      { id: 'proxy-id', name: 'proxy-id' },
    ], next: 'AA+/==' })
    expect(parseCatalogPage('gemini', { models: [], nextPageToken: 'more' })).toEqual({ models: [], next: 'more' })
    expect(parseCatalogPage('gemini', { data: [{ id: 'models/g' }], nextPageToken: '' }))
      .toStrictEqual({ models: [{ id: 'g', name: 'g' }] })
  })

  it('reads Bedrock control plane summaries and preserves colon-qualified IDs', () => {
    const page = parseCatalogPage('bedrock', {
      modelSummaries: [
        { modelId: 'org.family-v1:0', modelName: 'Family', inputModalities: ['TEXT', 'IMAGE'], modelArn: 'ignored' },
        { modelId: 'other' }, { id: 'invalid' },
      ], nextToken: 'ignored',
    })
    expect(page).toEqual({ models: [
      { id: 'org.family-v1:0', name: 'Family', inputModalities: ['text', 'image'] },
      { id: 'other', name: 'other' },
    ] })
    expect(parseCatalogPage('bedrock', { data: [{ id: 'wrong' }] })).toEqual({ models: [] })
  })

  it('retains all available Astra metadata, including audio and newer effort values', () => {
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
    const model = { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list',
      minimal_client_version: '0.177.0', supported_in_api: true, context_window: 272000, max_context_window: 872000,
      input_modalities: ['text', 'image', 'audio'], supported_reasoning_levels: efforts.map(effort => ({ effort })) }
    expect(parseCatalogPage('openai-codex', { models: [
      model, { ...model, slug: 'hidden', visibility: 'hide' }, { ...model, slug: 'off', supported_in_api: false },
      { ...model, slug: 'later', minimal_client_version: '0.177.10' },
      { ...model, slug: 'private', allow_only_chatgpt_workspace_executor: true },
      { ...model, slug: 'disabled', disabled: true }, { ...model, slug: 'not-enabled', enabled: false },
      { ...model, slug: 'not-available', is_available: false },
      { ...model, slug: 'unavailable', available: false }, 'other', { slug: 'unknown' }, { visibility: 'list' },
    ] })).toStrictEqual({ models: [{
      id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', contextWindow: 272000, maximumContextWindow: 872000,
      inputModalities: ['text', 'image', 'audio'], reasoningEfforts: efforts,
    }] })
  })

  it('only accepts an explicit safe Codex maximum at least as large as the default', () => {
    const row = { slug: 'demo', id: 'internal', visibility: 'list', context_window: 1024 }
    const expected = { id: 'demo', name: 'demo', contextWindow: 1024 }
    for (const max of [undefined, null, -1, 0, 1023, 1024.5, '4096', Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseCatalogPage('openai-codex', { models: [{
        ...row, max_context_window: max, maximumContextWindow: 8192, max_tokens: 4096, enabled: true,
      }] })).toStrictEqual({ models: [expected] })
    }
    expect(parseCatalogPage('openai-codex', [{ ...row, max_context_window: 1024 }]))
      .toStrictEqual({ models: [{ ...expected, maximumContextWindow: 1024 }] })
  })

  it('preserves the Codex window fallback without inferring a maximum from a default', () => {
    expect(parseCatalogPage('openai-codex', { models: {
      defaultOnly: { visibility: 'list', context_window: 1024 },
      maximumOnly: { visibility: 'list', max_context_window: 4096 },
    } })).toStrictEqual({ models: [
      { id: 'defaultOnly', name: 'defaultOnly', contextWindow: 1024 },
      { id: 'maximumOnly', name: 'maximumOnly', contextWindow: 4096, maximumContextWindow: 4096 },
    ] })
  })

  it('keeps the lowest Codex maximum for a listed ID and rejects conflicting windows', () => {
    const row = { slug: 'demo', visibility: 'list', context_window: 1024 }
    const expected = { id: 'demo', name: 'demo', contextWindow: 1024 }
    const rows = [
      { ...row, max_context_window: 8192 }, { ...row, max_context_window: 4096 }, row,
      { ...row, visibility: 'hide', max_context_window: 2048 },
    ]
    for (const models of [rows, rows.toReversed()]) {
      expect(parseCatalogPage('openai-codex', { models }))
        .toStrictEqual({ models: [{ ...expected, maximumContextWindow: 4096 }] })
      expect(parseCatalogPage('openai-codex', { models: [...models, { ...row, max_context_window: 512 }] }))
        .toStrictEqual({ models: [expected] })
    }
  })

  it('keeps the existing window rules for other protocols without importing a Codex maximum', () => {
    const row = { id: 'a', modelId: 'a', visibility: 'list', max_context_window: 4096, maximumContextWindow: 8192 }
    const rows = [row, { ...row, id: 'b', modelId: 'b', context_window: 1024 }]
    for (const protocol of ['openai-completions', 'openai-responses', 'anthropic-messages', 'gemini', 'bedrock']) {
      expect(parseCatalogPage(protocol, { data: rows, models: rows, modelSummaries: rows })).toStrictEqual({
        models: [{ id: 'a', name: 'a', contextWindow: 4096 }, { id: 'b', name: 'b', contextWindow: 1024 }],
      })
    }
  })

  it('requires explicit list visibility in alternate Codex envelopes too', () => {
    const visible = { id: 'visible', visibility: 'list', minimal_client_version: '0.99.0' }
    const blocked = { id: 'hidden', visibility: 'hide' }
    const rows = [blocked, visible, { id: 'other' }]
    for (const body of [rows, { data: rows }, { items: rows }, { models: { visible: { visibility: 'list' }, blocked } }])
      expect(parseCatalogPage('openai-codex', body)).toEqual({ models: [{ id: 'visible', name: 'visible' }] })
  })

  it('never imports an error envelope or an error row as models or continuation', () => {
    const row = { id: 'leak', modelId: 'leak', name: 'models/leak', slug: 'leak', visibility: 'list' }
    const rows = [row]
    const list = { data: rows, models: rows, modelSummaries: rows, nextPageToken: 'next', last_id: 'x', has_more: true }
    for (const protocol of ['openai-completions', 'openai-responses', 'anthropic-messages', 'openai-codex', 'gemini', 'bedrock']) {
      for (const failure of [{ error: {} }, { errors: ['denied'] }, { type: 'error' }, { object: 'error' },
        { status: 'failed' }, { statusCode: 403 }, { __type: 'AccessDeniedException' }, { code: '429' },
        { status: 'ERROR' }, { type: 'invalid_request_error' }, { code: 'PERMISSION_DENIED' },
        { success: false }, { ok: false }]) {
        expect(parseCatalogPage(protocol, { ...list, ...failure })).toStrictEqual({ models: [] })
        const bad = [{ ...row, ...failure }]
        expect(parseCatalogPage(protocol, { data: bad, models: bad, modelSummaries: bad })).toEqual({ models: [] })
      }
      for (const body of [null, 'bad gateway', 429, { message: 'invalid', id: 'request' }])
        expect(parseCatalogPage(protocol, body)).toEqual({ models: [] })
    }
  })
})

import { describe, expect, it } from 'vitest'
import { catalogTargets, codexCatalogVersion, nextCatalogUrl } from '@ih-neo/model-catalog'

const origin = 'https://gateway.example:8443'
const anthropic = 'anthropic-messages'

describe('ordered model listing targets', () => {
  it.each([
    ['openai-completions', 'https://api.openai.com/v1/models'],
    ['openai-responses', 'https://api.openai.com/v1/models'],
    [anthropic, 'https://api.anthropic.com/v1/models'],
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000'],
    ['bedrock', 'https://bedrock.us-east-1.amazonaws.com/foundation-models'],
    ['openai-codex', 'https://chatgpt.com/backend-api/codex/models?client_version=0.177.4'],
  ])('derives the default for %s', (protocol, url) => {
    expect(catalogTargets({ protocol })).toEqual([url])
  })

  it('keeps the tenant, version and query on full request endpoints', () => {
    for (const tail of ['chat/completions', 'responses', 'messages', 'models']) {
      const baseURL = origin + '/team/v1/' + tail + '/?api-version=1'
      expect(catalogTargets({ protocol: anthropic, baseURL })).toEqual([origin + '/team/v1/models?api-version=1'])
    }
    const baseURL = 'http://127.0.0.1:9900/api/coding/paas/v4'
    expect(catalogTargets({ protocol: 'openai-completions', baseURL: baseURL + '/' })).toEqual([
      baseURL + '/models', baseURL + '/v1/models',
    ])
    expect(catalogTargets({ protocol: 'openai-responses', baseURL: origin + '/v10/responses' }))
      .toEqual([origin + '/v10/models', origin + '/v10/v1/models'])
    expect(catalogTargets({ protocol: 'openai-responses', baseURL: origin + '/rev1' }))
      .toEqual([origin + '/rev1/v1/models'])
  })

  it('only strips a complete compatibility suffix and tries the longest one first', () => {
    const root = origin + '/tenant'
    for (const suffix of ['/api/claudecode', '/api/anthropic', '/api/coding', '/claudecode',
      '/anthropic', '/step_plan', '/coding', '/claude']) {
      const baseURL = root + suffix
      expect(catalogTargets({ protocol: anthropic, baseURL })).toEqual([
        baseURL + '/v1/models', root + '/v1/models', root + '/models',
      ])
    }
    expect(catalogTargets({ protocol: anthropic, baseURL: root + '/apps/anthropic/v1/messages' })).toEqual([
      root + '/apps/anthropic/v1/models', root + '/v1/models', root + '/models',
      root + '/compatible-mode/v1/models',
    ])
    expect(catalogTargets({ protocol: anthropic, baseURL: root + '/my-claude' }))
      .toEqual([root + '/my-claude/v1/models'])
  })

  it('keeps native endpoints on the configured origin', () => {
    for (const suffix of ['', '/v1', '/v1beta/', '/v1beta/models', '/v1beta/models/demo:generateContent']) {
      expect(catalogTargets({ protocol: 'gemini', baseURL: origin + '/team' + suffix }))
        .toEqual([origin + '/team/v1beta/models?pageSize=1000'])
    }
    expect(codexCatalogVersion).toBe('0.177.4')
    for (const suffix of ['', '/backend-api', '/backend-api/codex/', '/backend-api/codex/responses']) {
      expect(catalogTargets({ protocol: 'openai-codex', baseURL: origin + suffix }))
        .toEqual([origin + '/backend-api/codex/models?client_version=0.177.4'])
    }
    expect(catalogTargets({ protocol: 'bedrock', region: 'ap-northeast-1' }))
      .toEqual(['https://bedrock.ap-northeast-1.amazonaws.com/foundation-models'])
    expect(catalogTargets({ protocol: 'bedrock', baseURL: origin + '/team/' }))
      .toEqual([origin + '/team/foundation-models'])
    expect(catalogTargets({ protocol: 'bedrock', baseURL: 'https://bedrock-runtime.us-east-1.amazonaws.com' }))
      .toEqual([])
    expect(catalogTargets({ protocol: 'bedrock', region: 'x.example/path' })).toEqual([])
  })

  it('keeps only the explicit same-origin list endpoint and rejects unsafe overrides', () => {
    const source = { protocol: anthropic, baseURL: origin + '/anthropic' }
    for (const prefix of ['', origin]) {
      expect(catalogTargets({ ...source, modelsURL: prefix + '/list?limit=25' }))
        .toEqual([origin + '/list?limit=25'])
    }
    expect(catalogTargets({ ...source, modelsURL: '  ' })).toEqual(catalogTargets(source))
    for (const modelsURL of ['https://gateway.example/list', 'http://gateway.example:8443/list',
      '//other.example/list', 'file:///list', 'https://user@gateway.example:8443/list',
      'https://[', '/list#fragment', '/list\ninvalid', 'not a URL', null]) {
      expect(catalogTargets({ ...source, modelsURL })).toEqual([])
    }
    expect(catalogTargets({ protocol: 'openai-responses', modelsURL: origin + '/list' })).toEqual([])
    expect(catalogTargets({ protocol: 'unknown', baseURL: origin, modelsURL: '/list' })).toEqual([])
    expect(catalogTargets({ protocol: 'gemini', baseURL: null })).toEqual([])
    for (const baseURL of ['invalid', 'ftp://other.example', 'https://user@example.org', origin + '/#frag'])
      expect(catalogTargets({ protocol: 'gemini', baseURL })).toEqual([])
  })
})

describe('opaque pagination', () => {
  it('preserves Gemini page parameters and encodes the entire cursor as one value', () => {
    const url = origin + '/v1beta/models?pageSize=8&filter=stable&pageToken=old'
    const next = 'https://other.example/list?foo=1&filter=changed+/%#x'
    const page = new URL(nextCatalogUrl('gemini', url, next))
    expect(page.origin).toBe(origin)
    expect(page.pathname).toBe('/v1beta/models')
    expect([...page.searchParams]).toEqual([['pageSize', '8'], ['filter', 'stable'], ['pageToken', next]])
    expect(nextCatalogUrl('gemini', page.href, next)).toBeUndefined()
  })

  it('replaces conflicting Anthropic cursors and stops on invalid or unpaged requests', () => {
    const url = origin + '/v1/models?limit=50&before_id=start&after_id=old'
    const next = nextCatalogUrl(anthropic, url, 'page&limit=1')
    expect(next).toBe(origin + '/v1/models?limit=50&after_id=page%26limit%3D1')
    expect(nextCatalogUrl(anthropic, next, 'page&limit=1')).toBeUndefined()
    for (const protocol of ['openai-completions', 'openai-responses', 'bedrock', 'openai-codex'])
      expect(nextCatalogUrl(protocol, url, 'next')).toBeUndefined()
    for (const cursor of [undefined, null, '', ' ', { next: 'bad' }])
      expect(nextCatalogUrl('gemini', url, cursor)).toBeUndefined()
    for (const target of ['file:///models', '/models', 'https://name@example.org/models', 'invalid'])
      expect(nextCatalogUrl(anthropic, target, 'next')).toBeUndefined()
  })
})

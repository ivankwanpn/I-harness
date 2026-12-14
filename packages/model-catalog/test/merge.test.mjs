import { describe, expect, it } from 'vitest'
import { catalogTargets, mergeCatalog, nextCatalogUrl, parseCatalogPage } from '@ih-neo/model-catalog'

describe('refreshing a single provider', () => {
  it('keeps order, case, settings and manual values while filling gaps across pages', () => {
    const saved = [
      { id: 'local', name: 'Local', protocol: 'openai-responses', options: { enabled: false } },
      { id: 'a', name: 'Pinned', contextWindow: 8192, inputModalities: ['text'], maxTokens: 1000 },
      { id: 'B', reasoningEfforts: [] },
    ]
    const first = parseCatalogPage('openai-responses', { data: [
      { id: 'new' }, { id: 'a', name: 'Remote', context_length: 100000, input_modalities: ['text', 'image'] },
    ] })
    const second = parseCatalogPage('openai-responses', { data: [
      { id: 'new', name: 'New', context_length: 12345 }, { id: 'a', reasoning_efforts: ['high'] },
      { id: 'B', name: 'Bravo', reasoning_efforts: ['low', 'high'] }, { id: 'b' },
    ] })
    const incoming = [...first.models, ...second.models]
    const merged = mergeCatalog(saved, incoming)
    expect(merged).toStrictEqual([
      saved[0],
      { ...saved[1], reasoningEfforts: ['high'] },
      { ...saved[2], name: 'Bravo' },
      { id: 'new', name: 'New', contextWindow: 12345 },
      { id: 'b', name: 'b' },
    ])
    const reopened = JSON.parse(JSON.stringify(merged))
    expect(mergeCatalog(reopened, incoming)).toStrictEqual(merged)
    expect(mergeCatalog(reopened, [])).toStrictEqual(merged)
  })

  it('combines complementary remote metadata but keeps deliberate local choices even for an ID label', () => {
    const local = [{ id: 'a', name: 'a', inputModalities: ['text'] }]
    const page = parseCatalogPage('openai-responses', { data: [
      { id: 'a', input_modalities: ['text'], reasoning_efforts: ['low'] },
      { id: 'a', name: 'Remote', input_modalities: ['image'], reasoning_efforts: ['low', 'high'] },
    ] })
    expect(page.models).toStrictEqual([
      { id: 'a', name: 'Remote', inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'high'] },
    ])
    expect(mergeCatalog(local, page.models)).toStrictEqual([
      { ...local[0], reasoningEfforts: ['low', 'high'] },
    ])
  })

  it('uses the smallest compatible maximum across pages without changing local choices', () => {
    const saved = [{ id: 'a', name: 'Local', contextWindow: 2048, options: { enabled: false } }]
    const model = { id: 'a', name: 'Remote', contextWindow: 1024, enabled: true }
    const small = { ...model, maximumContextWindow: 4096 }
    const large = { ...model, maximumContextWindow: 8192 }
    const expected = [{ ...saved[0], maximumContextWindow: 4096 }]
    for (const incoming of [[small, large], [large, small]]) {
      expect(mergeCatalog(saved, incoming)).toStrictEqual(expected)
      expect(mergeCatalog(expected, incoming)).toStrictEqual(expected)
      expect(mergeCatalog(saved, [...incoming, { ...model, contextWindow: 6144 }])).toStrictEqual(saved)
    }
    expect(mergeCatalog(saved, [{ ...model, maximumContextWindow: 1024 }])).toStrictEqual(saved)
    expect(mergeCatalog(expected, [large])).toStrictEqual(expected)
    expect(mergeCatalog(expected, [{ ...model, contextWindow: 6144 }])).toStrictEqual(saved)
  })

  it('leaves the persisted configuration untouched when a refresh is cancelled or rejected', () => {
    const saved = [{ id: 'a', name: 'A', settings: { enabled: true } }]
    const persisted = JSON.stringify(saved)
    const [target] = catalogTargets({ protocol: 'gemini' })
    const page = parseCatalogPage('gemini', {
      models: [{ name: 'models/b', inputModalities: ['text'] }], nextPageToken: 'p2',
    })
    const draft = mergeCatalog(saved, page.models)
    draft[0].settings.enabled = false
    draft[1].inputModalities.push('image')
    expect(page.models[0].inputModalities).toEqual(['text'])
    expect(JSON.stringify(saved)).toBe(persisted)
    expect(nextCatalogUrl('gemini', target, page.next)).toContain('pageToken=p2')
    const rejected = parseCatalogPage('gemini', { error: { code: 403 }, models: [{ name: 'models/c' }] })
    expect(mergeCatalog(saved, rejected.models)).toStrictEqual(JSON.parse(persisted))
    expect(catalogTargets({ protocol: 'gemini' })).toEqual([target])
    expect(mergeCatalog(saved, page.models)).toEqual([...saved, ...page.models])
  })

  it('retains every ID over a large refresh and never imports host options from the wire', () => {
    const entries = Array.from({ length: 1500 }, (_, i) => ({ id: 'org/' + i, name: 'Model ' + i, enabled: true }))
    const models = mergeCatalog([{ id: 'org/799', enabled: false }], entries)
    expect(models).toHaveLength(1500)
    expect(models[0]).toEqual({ id: 'org/799', name: 'Model 799', enabled: false })
    expect(models.at(-1)).toEqual({ id: 'org/1499', name: 'Model 1499' })
    expect(new Set(models.map(({ id }) => id))).toEqual(new Set(entries.map(({ id }) => id)))
  })
})

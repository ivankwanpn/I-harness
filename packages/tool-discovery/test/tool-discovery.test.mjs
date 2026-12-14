import { describe, expect, it } from 'vitest'
import { createToolCatalog } from '../src/index.ts'

const metadata = (name, description = '') => ({ name, description })
const names = (page) => page.items.map(({ name }) => name)

describe('deferred tool catalog', () => {
  it('only projects public metadata for exact names allowed in the scope', () => {
    const publicTool = {
      ...metadata('issue_lookup', 'Find issue details.'),
      get inputSchema() {
        throw new Error('The catalog should never inspect a schema.')
      },
      get execute() {
        throw new Error('The catalog should never inspect a handler.')
      },
    }
    const denied = {
      name: 'issue_admin',
      get description() {
        throw new Error('Denied metadata should never be inspected.')
      },
    }
    const catalog = createToolCatalog({
      tools: [publicTool, denied, denied, metadata('ISSUE_LOOKUP', 'Private variant.')],
      allowedNames: new Set(['issue_lookup', 'missing']),
    })

    expect(catalog.search('issue')).toEqual({
      total: 1,
      items: [metadata('issue_lookup', 'Find issue details.')],
    })
    expect(catalog.read('issue_lookup')).toEqual(metadata('issue_lookup', 'Find issue details.'))
    for (const name of ['ISSUE_LOOKUP', 'issue_admin', 'missing', ' issue_lookup ', 'issue']) {
      expect(catalog.read(name)).toBeUndefined()
    }
    expect(catalog.search('issue_admin')).toEqual(catalog.search('missing'))
  })

  it('orders exact names, name terms, and description matches deterministically', () => {
    const tools = [
      metadata('a_reference', 'Find issue owner.'),
      metadata('getIssue', 'Return the issue owner.'),
      metadata('a_issue_ownership'),
      metadata('issue.owner'),
      metadata('ISSUE_OWNER'),
      metadata('issue_owner'),
      metadata('b_reference', 'Issue ID.'),
    ]
    const allowedNames = tools.map(({ name }) => name)
    const catalog = createToolCatalog({ tools, allowedNames })
    const reversed = createToolCatalog({
      tools: [...tools].reverse(),
      allowedNames: [...allowedNames].reverse(),
    })

    const expected = [
      'issue_owner',
      'ISSUE_OWNER',
      'issue.owner',
      'a_issue_ownership',
      'getIssue',
      'a_reference',
    ]
    expect(names(catalog.search('issue_owner'))).toEqual(expected)
    expect(reversed.search('issue_owner')).toEqual(catalog.search('issue_owner'))

    const first = catalog.search('issue_owner', { limit: 3 })
    const second = catalog.search('issue_owner', { offset: first.nextOffset, limit: 3 })
    expect(names(first).concat(names(second))).toEqual(expected)
    expect(first).toMatchObject({ total: 6, nextOffset: 3 })
    expect(second).toEqual({ items: catalog.search('issue_owner').items.slice(3), total: 6 })
    expect(names(catalog.search('owner issue issue'))).toEqual([
      'ISSUE_OWNER',
      'issue.owner',
      'issue_owner',
      'a_issue_ownership',
      'getIssue',
      'a_reference',
    ])
  })

  it('matches namespaced, camel-case, and Unicode terms while preserving canonical identity', () => {
    const tools = [
      metadata('archive.HTTPExport', 'Export older records.'),
      metadata('records.索引', '查找 記錄 detail.'),
      metadata('record+fetch', 'Read one record.'),
    ]
    const catalog = createToolCatalog({ tools, allowedNames: tools.map(({ name }) => name) })

    expect(names(catalog.search('ＨＴＴＰ exp'))).toEqual(['archive.HTTPExport'])
    expect(names(catalog.search('索引 記錄'))).toEqual(['records.索引'])
    expect(names(catalog.search('RECORD+FETCH'))).toEqual(['record+fetch'])
    expect(catalog.read('RECORD+FETCH')).toBeUndefined()
    expect(catalog.read('record+fetch')).toEqual(tools[2])
    expect(catalog.search('?!')).toEqual({ items: [], total: 0 })
    expect(catalog.search('old export')).toEqual({ items: [], total: 0 })
  })

  it('snapshots metadata and visibility so repeated reads remain stable for the same turn', () => {
    const visible = metadata('note_read', 'Read project notes.')
    const privateTool = metadata('note_edit', 'Edit project notes.')
    const tools = [visible, privateTool]
    const allowedNames = new Set([visible.name])
    const oldView = createToolCatalog({ tools, allowedNames })

    visible.description = 'Changed description.'
    allowedNames.delete('note_read')
    allowedNames.add(privateTool.name)
    const newView = createToolCatalog({ tools, allowedNames })

    const result = oldView.search('notes')
    expect(result.items).toEqual([metadata('note_read', 'Read project notes.')])
    expect(Object.isFrozen(result.items[0])).toBe(true)
    expect(oldView.read('note_edit')).toBeUndefined()
    expect(names(newView.search('notes'))).toEqual(['note_edit'])
    expect(newView.read('note_read')).toBeUndefined()
  })

  it('browses and pages large catalogs without a total tool limit', () => {
    const tools = Array.from({ length: 137 }, (_, i) => metadata('board_' + String(i).padStart(3, '0')))
    const catalog = createToolCatalog({
      tools: [...tools].reverse(),
      allowedNames: tools.map(({ name }) => name),
    })
    const first = catalog.search('')
    const second = catalog.search('  ', { offset: first.nextOffset, limit: 125 })
    const third = catalog.search('', { offset: second.nextOffset, limit: 125 })

    expect(first).toMatchObject({ total: 137, nextOffset: 10 })
    expect(second).toMatchObject({ total: 137, nextOffset: 135 })
    expect(third).toEqual({ items: tools.slice(135), total: 137 })
    expect([...first.items, ...second.items, ...third.items]).toEqual(tools)
    expect(catalog.search('', { limit: 137 })).toEqual({ items: tools, total: 137 })
    expect(catalog.search('board', { offset: 200 })).toEqual({ items: [], total: 137 })
  })

  it('rejects ambiguous allowed names and invalid paging while supporting an empty scope', () => {
    const tools = [metadata('status'), metadata('status', 'Other tool.')]
    expect(() => createToolCatalog({ tools, allowedNames: ['status'] })).toThrow(
      /Duplicate allowed tool name/,
    )
    expect(() => createToolCatalog({ tools: [metadata('s')], allowedNames: 'status' })).toThrow(TypeError)
    const empty = createToolCatalog({ tools, allowedNames: [] })
    expect(empty.read('status')).toBeUndefined()
    expect(empty.search('')).toEqual({ items: [], total: 0 })

    for (const options of [{ limit: 0 }, { limit: 1.5 }, { offset: -1 }, { offset: Infinity }]) {
      expect(() => empty.search('', options)).toThrow(RangeError)
    }
  })
})

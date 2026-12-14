import { describe, expect, it } from 'vitest'
import { discoverSkills, openSkill } from '../src/index.ts'

function newSource(identity = { kind: 'workspace', root: 'project-a' }) {
  const files = new Map()
  const directories = new Map()
  const lists = []
  const reads = []
  const signal = new AbortController().signal
  let version = 0

  function put(folder, name, text) {
    const path = folder + '/' + name + '/SKILL.md'
    if (!directories.has(folder)) directories.set(folder, [])
    const entries = directories.get(folder)
    if (!entries.some((entry) => entry.name === name)) entries.push({ name, kind: 'directory' })
    files.set(path, { bytes: Buffer.from(text), version: String(++version) })
    return path
  }

  const source = {
    ...identity,
    async list(folder, receivedSignal) {
      expect(receivedSignal).toBe(signal)
      lists.push(folder)
      return directories.get(folder)
    },
    async read(path, offset, maxBytes, expected, receivedSignal) {
      expect(receivedSignal).toBe(signal)
      reads.push({ path, offset, maxBytes, expected })
      const file = files.get(path)
      if (!file) return
      const { bytes, version } = file
      if (expected !== undefined && expected !== version) {
        throw Object.assign(new Error('File was updated.'), { code: 'FILE_CHANGED' })
      }
      const limit = Math.min(offset + maxBytes, bytes.length)
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(offset, limit),
        { stream: limit < bytes.length },
      )
      const end = offset + Buffer.byteLength(content)
      return {
        path,
        offset,
        version,
        totalBytes: bytes.length,
        content,
        ...(end < bytes.length && { nextOffset: end }),
      }
    },
  }

  return { source, files, directories, lists, reads, signal, put }
}

const agents = '.agents/skills'
const neo = '.ih-neo/skills'
const document = (name, body = 'Apply the project workflow.\n') =>
  '---\nname: ' + name + '\ndescription: A project workflow.\n---\n' + body

describe('project skill discovery and explicit open', () => {
  it('parses a bounded YAML prefix and opens only the selected complete Markdown body', async () => {
    const { source, signal, reads, put } = newSource()
    const body = '\r\n# Runbook 測試\r\n' + '🙂'.repeat(20_000) + '\r\n'
    const path = put(
      neo,
      'release',
      '\uFEFF---\r\nname: release\r\n' +
        '# ' +
        '界'.repeat(700) +
        '\r\n' +
        'description: >-\r\n  Prepare a release: verify tags\r\n  and record the result.\r\n' +
        'metadata: { team: "Tools" }\r\n---\r\n' +
        body,
    )
    put(agents, 'format', document('format', 'Format body.\n'))

    const catalog = await discoverSkills(source, { signal })
    expect(catalog.diagnostics).toEqual([])
    expect(catalog.skills.map((skill) => skill.name)).toEqual(['format', 'release'])
    const skill = catalog.skills[1]
    expect(skill).toEqual({
      id: expect.any(String),
      name: 'release',
      description: 'Prepare a release: verify tags and record the result.',
      manualOnly: false,
      provenance: {
        kind: 'workspace',
        root: 'project-a',
        scope: '.',
        path,
        baseDir: neo + '/release',
        version: '1',
      },
    })
    expect(reads.filter((read) => read.path === path)).toHaveLength(3)
    expect(reads.every(({ maxBytes }) => maxBytes <= 1024)).toBe(true)
    expect(JSON.stringify(catalog)).not.toContain('Runbook')

    reads.length = 0
    expect(await openSkill(catalog, skill.id, { signal })).toEqual({ ...skill, body })
    expect(reads).toHaveLength(2)
    expect(reads.every((read) => read.path === path && read.expected === '1')).toBe(true)
  })

  it('chooses the nearest valid skill, then Neo over Agents, and reports each losing path', async () => {
    const { source, signal, put, lists } = newSource()
    const root = put(neo, 'release', document('release', 'Root'))
    const parent = put('services/' + neo, 'release', document('release', 'Parent'))
    const shared = put('services/api/' + agents, 'release', document('release', 'Shared'))
    const local = put('services/api/' + neo, 'release', document('release', 'Local'))
    put('services/worker/' + neo, 'private', document('private'))
    put('services/api/' + neo, 'lint', '---\nname: wrong-name\ndescription: Bad.\n---')
    const lint = put(agents, 'lint', document('lint'))

    const catalog = await discoverSkills(source, { directory: 'services/api', signal })
    expect(lists).toEqual([
      'services/api/' + neo,
      'services/api/' + agents,
      'services/' + neo,
      'services/' + agents,
      neo,
      agents,
    ])
    expect(catalog.skills.map(({ provenance }) => provenance.path)).toEqual([lint, local])
    expect(catalog.diagnostics).toEqual([
      { path: 'services/api/' + neo + '/lint/SKILL.md', code: 'SKILL_INVALID_METADATA' },
      ...[shared, parent, root].map((path) => ({ path, code: 'SKILL_DUPLICATE', winnerPath: local })),
    ])
    expect((await openSkill(catalog, catalog.skills[1].id, { signal })).body).toBe('Local')
  })

  it('probes only exact project paths and declines unsafe scope paths and directory entries', async () => {
    const { source, signal, put, directories, lists, reads } = newSource()
    put('~/' + agents, 'private', document('private'))
    put('.claude/skills', 'compat', document('compat'))
    put(agents + '/folder', 'nested', document('nested'))
    const valid = put(agents, 'build', document('build'))
    directories
      .get(agents)
      .push(
        { name: '../../private', kind: 'directory' },
        { name: 'linked', kind: 'other' },
        { name: 'flat.md', kind: 'file' },
        { name: 'build', kind: 'directory' },
      )

    for (const directory of [
      '',
      '../project',
      '/project',
      'K:/project',
      'api\\private',
      'api//web',
      'api/CON',
      'api/\uD800',
    ]) {
      await expect(discoverSkills(source, { directory, signal })).rejects.toThrow(TypeError)
    }
    expect(lists).toEqual([])
    const catalog = await discoverSkills(source, { signal })
    expect(lists).toEqual([neo, agents])
    expect(reads.map(({ path }) => path)).toEqual([valid])
    expect(catalog.diagnostics).toEqual([{ path: agents, code: 'SKILL_INVALID_LIST' }])
    await expect(openSkill(catalog, valid, { signal })).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' })
    await expect(openSkill({ ...catalog }, catalog.skills[0].id, { signal })).rejects.toMatchObject({
      code: 'SKILL_NOT_FOUND',
    })
    expect(reads).toHaveLength(1)
  })

  it('requires manual selection for a manual-only skill and a new selection after changes', async () => {
    const { source, signal, put, reads, files } = newSource()
    const path = put(
      neo,
      'deploy',
      '---\nname: deploy\ndescription: "Deploy # manually"\n' +
        'disable-model-invocation: true\n---\nOriginal\n',
    )
    const catalog = await discoverSkills(source, { signal })
    const { id, manualOnly, description } = catalog.skills[0]
    expect({ manualOnly, description }).toEqual({ manualOnly: true, description: 'Deploy # manually' })
    const readsBeforeOpen = reads.length

    await expect(openSkill(catalog, id, { signal })).rejects.toMatchObject({ code: 'SKILL_MANUAL_ONLY' })
    expect(reads).toHaveLength(readsBeforeOpen)
    expect((await openSkill(catalog, id, { invocation: 'manual', signal })).body).toBe('Original\n')

    put(neo, 'deploy', document('deploy', 'Updated\n'))
    await expect(openSkill(catalog, id, { invocation: 'manual', signal })).rejects.toMatchObject({
      code: 'SKILL_CHANGED',
    })
    const updated = await discoverSkills(source, { signal })
    await expect(openSkill(updated, id, { signal })).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' })
    expect((await openSkill(updated, updated.skills[0].id, { signal })).body).toBe('Updated\n')
    files.delete(path)
    await expect(openSkill(updated, updated.skills[0].id, { signal })).rejects.toMatchObject({
      code: 'SKILL_CHANGED',
    })
  })

  it('keeps proposal discovery and open tied to the original root and revision', async () => {
    const proposal = newSource({ kind: 'proposal', root: 'repo', revision: 'committed-first' })
    const next = newSource({ kind: 'proposal', root: 'repo', revision: 'committed-next' })
    proposal.put(agents, 'audit', document('audit', 'Original revision'))
    next.put(agents, 'audit', document('audit', 'Later revision'))
    const catalog = await discoverSkills(proposal.source, { signal: proposal.signal })
    const nextCatalog = await discoverSkills(next.source, { signal: next.signal })
    const { id, provenance } = catalog.skills[0]
    expect(provenance).toMatchObject({ kind: 'proposal', root: 'repo', revision: 'committed-first' })
    await expect(openSkill(nextCatalog, id, { signal: next.signal })).rejects.toMatchObject({
      code: 'SKILL_NOT_FOUND',
    })
    expect((await openSkill(catalog, id, { signal: proposal.signal })).body).toBe('Original revision')
    proposal.source.revision = 'committed-next'
    await expect(openSkill(catalog, id, { signal: proposal.signal })).rejects.toMatchObject({
      code: 'SKILL_SOURCE_CHANGED',
    })
    await expect(discoverSkills({ ...next.source, revision: '' }, { signal: next.signal })).rejects.toThrow(
      TypeError,
    )
  })

  it('reports malformed metadata and bounded reads while retaining valid entries', async () => {
    const { source, signal, put } = newSource()
    const malformed = {
      alias: '---\nname: alias\ninfo: &s alias-text\ndescription: *s\n---',
      duplicate: '---\nname: duplicate\ndescription: first\ndescription: second\n---',
      flag: '---\nname: flag\ndescription: OK\ndisable-model-invocation: "true"\n---',
      long: '---\nname: long\ndescription: ' + 'a'.repeat(1025) + '\n---',
      oversize: '---\nname: oversize\ndescription: fine\n# ' + 'a'.repeat(16384) + '\n---',
      separator: '---\nname: separator\ndescription: fine\n---tail\n',
      yaml: '---\nname: yaml\ndescription: [unclosed\n---',
    }
    const paths = Object.entries(malformed).map(([name, text]) => put(neo, name, text))
    const large = put(agents, 'large', document('large', 'x'.repeat(256 * 1024)))
    put(agents, 'valid', '---\nname: valid\ndescription: "Valid: # text"\n---')

    const catalog = await discoverSkills(source, { signal })
    expect(catalog.skills.map(({ name }) => name)).toEqual(['valid'])
    expect(catalog.diagnostics).toEqual([
      ...paths.map((path) => ({ path, code: 'SKILL_INVALID_METADATA' })),
      { path: large, code: 'SKILL_TOO_LARGE' },
    ])
    expect((await openSkill(catalog, catalog.skills[0].id, { signal })).body).toBe('')
  })

  it('rejects a false delimiter at the page boundary and pages with inconsistent byte accounting', async () => {
    const { source, signal, put } = newSource()
    const before = '---\nname: cut\ndescription: valid\n# '
    const cut = put(neo, 'cut', before + 'x'.repeat(1024 - before.length - 4) + '\n---not-a-delimiter\n')
    const wrongPath = put(neo, 'redirect', document('redirect'))
    put(neo, 'good', document('good', 'x'.repeat(70_000)))
    const read = source.read
    source.read = async (...args) => {
      const page = await read(...args)
      return args[0] === wrongPath ? { ...page, path: 'elsewhere.md' } : page
    }
    const catalog = await discoverSkills(source, { signal })
    expect(catalog.diagnostics).toEqual([
      { path: cut, code: 'SKILL_INVALID_METADATA' },
      { path: wrongPath, code: 'SKILL_INVALID_PAGE' },
    ])
    const id = catalog.skills[0].id

    source.read = async (...args) => {
      const page = await read(...args)
      return args[1] > 0 ? { ...page, content: page.content.slice(1) } : page
    }
    await expect(openSkill(catalog, id, { signal })).rejects.toMatchObject({ code: 'SKILL_INVALID_PAGE' })

    source.read = async (...args) => {
      const page = await read(...args)
      return args[1] > 0 ? { ...page, version: 'later' } : page
    }
    await expect(openSkill(catalog, id, { signal })).rejects.toMatchObject({ code: 'SKILL_CHANGED' })
  })

  it('reports a failed collection and preserves cancellation from source operations', async () => {
    const { source, signal, put } = newSource()
    const list = source.list
    source.list = async (folder, requestSignal) => {
      if (folder === neo) throw new Error('Permission denied for an internal absolute path.')
      return list(folder, requestSignal)
    }
    put(agents, 'verify', document('verify'))
    const catalog = await discoverSkills(source, { signal })
    expect(catalog.skills.map(({ name }) => name)).toEqual(['verify'])
    expect(catalog.diagnostics).toEqual([{ path: neo, code: 'SKILL_SOURCE_UNAVAILABLE' }])

    const controller = new AbortController()
    const reason = Error('Request was cancelled')
    source.list = async () => {
      controller.abort(reason)
      return []
    }
    await expect(discoverSkills(source, { signal: controller.signal })).rejects.toBe(reason)
    await expect(openSkill(catalog, catalog.skills[0].id, { signal: controller.signal })).rejects.toBe(reason)
  })
})

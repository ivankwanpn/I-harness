import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkspaceMemory } from '../src/index.ts'

function memoryStore() {
  const projects = new Map()
  const read = (workspaceId, id) => projects.get(workspaceId)?.get(id)
  return {
    read: vi.fn(async (workspaceId, id) => structuredClone(read(workspaceId, id))),
    list: vi.fn(async (workspaceId) => structuredClone([...(projects.get(workspaceId)?.values() ?? [])])),
    commit: vi.fn(async ({ workspaceId, id, expectedRevision, next }) => {
      if ((read(workspaceId, id)?.revision ?? null) !== expectedRevision) return false
      const notes = projects.get(workspaceId) ?? new Map()
      if (next === null) notes.delete(id)
      else notes.set(id, structuredClone(next))
      projects.set(workspaceId, notes)
      return true
    }),
  }
}

const user = { kind: 'user', reference: 'Review decision' }
const project = { kind: 'project', reference: 'docs/operations.md' }
const draft = (id, title = 'Release steps', body = 'Run the smoke checks.') => ({
  id,
  title,
  body,
  provenance: user,
})
const mount = (store, workspaceId = 'release-project') => createWorkspaceMemory({ workspaceId, store })

afterEach(() => vi.restoreAllMocks())

describe('workspace note library', () => {
  it('mounts and reads an empty workspace without committing data', async () => {
    const store = memoryStore()
    const notes = mount(store)
    expect(store.read).not.toHaveBeenCalled()
    expect(store.list).not.toHaveBeenCalled()
    expect(await notes.read('unknown')).toBeUndefined()
    expect(await notes.list()).toEqual([])
    expect(await notes.search('release')).toEqual([])
    expect(store.commit).not.toHaveBeenCalled()
  })

  it('creates, edits, and removes a note with stable identity and explicit provenance', async () => {
    const store = memoryStore()
    const notes = mount(store)
    const body = '  Preserve Markdown indentation\n'
    const created = await notes.create(draft('release', '  Release steps  ', body))
    expect(created).toMatchObject({
      status: 'saved',
      note: {
        id: 'release',
        workspaceId: 'release-project',
        title: 'Release steps',
        body,
        origin: user,
        lastEdit: user,
      },
    })
    const edited = await notes.edit('release', {
      expectedRevision: created.note.revision,
      title: 'Release checklist',
      provenance: project,
    })
    expect(edited).toMatchObject({
      status: 'saved',
      note: {
        id: 'release',
        workspaceId: 'release-project',
        title: 'Release checklist',
        body,
        origin: user,
        lastEdit: project,
        createdAt: created.note.createdAt,
      },
    })
    expect(edited.note.revision).not.toBe(created.note.revision)
    expect(edited.note.updatedAt).toBeGreaterThanOrEqual(created.note.updatedAt)
    expect(await mount(store).read('release')).toEqual(edited.note)
    expect(await notes.remove('release', edited.note.revision)).toEqual({ status: 'removed' })
    expect(await notes.read('release')).toBeUndefined()
    expect(await notes.list()).toEqual([])
  })

  it('lists stable summaries and searches title and body using case-insensitive literal text', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
    const notes = mount(memoryStore())
    await notes.create(draft('z-old', 'Runbook', 'Use the [SMOKE] task.'))
    await notes.create(draft('a-old', 'Smoke tests', 'Café environment'))
    clock.mockReturnValue(200)
    await notes.create(draft('new', 'Release notes'))
    expect((await notes.list()).map((note) => note.id)).toEqual(['new', 'a-old', 'z-old'])
    expect((await notes.search(' SMOKE ')).map((note) => note.id)).toEqual(['new', 'a-old', 'z-old'])
    expect((await notes.search('[smoke]')).map((note) => note.id)).toEqual(['z-old'])
    expect((await notes.search('CAFE\u0301')).map((note) => note.id)).toEqual(['a-old'])
    expect(await notes.search('unmatched')).toEqual([])
    expect((await notes.search('SMOKE')).every((note) => !Object.hasOwn(note, 'body'))).toBe(true)
    expect((await notes.read('a-old')).body).toBe('Café environment')
  })

  it('scopes list, search, read, and conditional writes to the mounted workspace', async () => {
    const store = memoryStore()
    const a = mount(store, 'workspace-a')
    const b = mount(store, 'workspace-b')
    const first = await a.create(draft('same-id', 'A-only decision', 'Use alpha.'))
    expect(await b.read('same-id')).toBeUndefined()
    expect(await b.search('alpha')).toEqual([])
    expect(await b.remove('same-id', first.note.revision)).toEqual({ status: 'not-found' })
    const second = await b.create(draft('same-id', 'B-only decision', 'Use beta.'))
    expect(
      await b.edit('same-id', {
        title: 'Attempted cross-workspace change',
        expectedRevision: first.note.revision,
        provenance: user,
      }),
    ).toEqual({ status: 'conflict' })
    expect(await a.search('beta')).toEqual([])
    expect(await a.list()).toEqual([expect.objectContaining({ title: 'A-only decision' })])
    expect(await b.read('same-id')).toEqual(second.note)
  })

  it('rejects wrong-scope records and wrong IDs from an adapter before returning note data', async () => {
    const store = memoryStore()
    const { note: local } = await mount(store).create(draft('different-id'))
    const { note: foreign } = await mount(store, 'other-project').create(draft('release'))
    store.list.mockResolvedValue([local, foreign])
    store.read.mockResolvedValueOnce(foreign).mockResolvedValueOnce(local)
    const notes = mount(store)
    await expect(notes.list()).rejects.toThrow('different workspace')
    await expect(notes.search('release')).rejects.toThrow('different workspace')
    await expect(notes.read('release')).rejects.toThrow('different workspace')
    await expect(notes.read('release')).rejects.toThrow('different note ID')
    expect(store.commit).toHaveBeenCalledTimes(2)
  })

  it('does not overwrite duplicate IDs or use stale revisions after edit and recreation', async () => {
    const notes = mount(memoryStore())
    const original = await notes.create(draft('deployment'))
    expect(await notes.create(draft('deployment', 'Duplicate'))).toEqual({ status: 'conflict' })
    const next = await notes.edit('deployment', {
      expectedRevision: original.note.revision,
      body: 'Current steps',
      provenance: project,
    })
    expect(await notes.remove('deployment', original.note.revision)).toEqual({ status: 'conflict' })
    expect(await notes.remove('deployment', next.note.revision)).toEqual({ status: 'removed' })
    const recreated = await notes.create(draft('deployment', 'New deployment'))
    expect(
      await notes.edit('deployment', {
        expectedRevision: next.note.revision,
        body: 'Late stale change',
        provenance: project,
      }),
    ).toEqual({ status: 'conflict' })
    expect(await notes.read('deployment')).toEqual(recreated.note)
  })

  it('allows only one concurrent writer at a note revision', async () => {
    const store = memoryStore()
    const notes = mount(store)
    const { note } = await notes.create(draft('concurrent'))
    const edits = await Promise.all(
      ['Editor A', 'Editor B'].map((title) =>
        mount(store).edit(note.id, {
          expectedRevision: note.revision,
          title,
          provenance: user,
        }),
      ),
    )
    expect(edits.map((result) => result.status).sort()).toEqual(['conflict', 'saved'])
    expect(await notes.read(note.id)).toEqual(edits.find((result) => result.status === 'saved').note)
    expect(store.commit).toHaveBeenCalledTimes(3)
  })

  it('rejects invalid fields and blank queries without calling commit', async () => {
    const store = memoryStore()
    const notes = mount(store)
    expect(() => mount(store, ' ')).toThrow(TypeError)
    await expect(notes.create({ ...draft('a'), workspaceId: 'other' })).rejects.toThrow(TypeError)
    await expect(notes.create(draft('a', 'Blank body', '  '))).rejects.toThrow(TypeError)
    await expect(notes.create({ ...draft('a'), provenance: { kind: 'automatic' } })).rejects.toThrow(
      TypeError,
    )
    await expect(notes.edit('a', { expectedRevision: '', title: 'Edit', provenance: user })).rejects.toThrow(
      TypeError,
    )
    await expect(notes.edit('a', { expectedRevision: 'rev', provenance: user })).rejects.toThrow(TypeError)
    await expect(notes.search('   ')).rejects.toThrow(TypeError)
    expect(await notes.edit('a', { expectedRevision: 'rev', title: 'Edit', provenance: user })).toEqual({
      status: 'not-found',
    })
    expect(store.commit).not.toHaveBeenCalled()
  })

  it('propagates storage errors without treating them as an empty workspace or a conflict', async () => {
    const store = memoryStore()
    store.list.mockRejectedValueOnce(new Error('read failed'))
    store.commit.mockRejectedValueOnce(new Error('commit failed'))
    const notes = mount(store)
    await expect(notes.search('release')).rejects.toThrow('read failed')
    await expect(notes.create(draft('a'))).rejects.toThrow('commit failed')
    expect(await notes.read('a')).toBeUndefined()
  })
})

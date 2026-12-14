import { randomUUID } from 'node:crypto'

export interface NoteProvenance {
  readonly kind: 'user' | 'project'
  readonly reference?: string
}

export interface WorkspaceNote {
  readonly workspaceId: string
  readonly id: string
  readonly revision: string
  readonly title: string
  readonly body: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly origin: NoteProvenance
  readonly lastEdit: NoteProvenance
}

export type WorkspaceNoteSummary = Omit<WorkspaceNote, 'body'>

export interface CreateWorkspaceNote {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly provenance: NoteProvenance
}

export interface EditWorkspaceNote {
  readonly expectedRevision: string
  readonly title?: string
  readonly body?: string
  readonly provenance: NoteProvenance
}

export type WorkspaceNoteCommit = { readonly workspaceId: string; readonly id: string } & (
  | { readonly expectedRevision: string | null; readonly next: WorkspaceNote }
  | { readonly expectedRevision: string; readonly next: null }
)

export interface WorkspaceMemoryStore {
  read(workspaceId: string, id: string): Promise<WorkspaceNote | undefined>
  list(workspaceId: string): Promise<readonly WorkspaceNote[]>
  /** Compare and write durably at this workspace and ID. A null revision requires absence. */
  commit(write: WorkspaceNoteCommit): Promise<boolean>
}

type Conflict = { readonly status: 'conflict' }
type NotFound = { readonly status: 'not-found' }

export type SaveWorkspaceNoteResult = { readonly status: 'saved'; readonly note: WorkspaceNote } | Conflict
export type EditWorkspaceNoteResult = SaveWorkspaceNoteResult | NotFound
export type RemoveWorkspaceNoteResult = { readonly status: 'removed' } | Conflict | NotFound

export interface WorkspaceMemory {
  read(id: string): Promise<WorkspaceNote | undefined>
  list(): Promise<WorkspaceNoteSummary[]>
  search(query: string): Promise<WorkspaceNoteSummary[]>
  create(input: CreateWorkspaceNote): Promise<SaveWorkspaceNoteResult>
  edit(id: string, input: EditWorkspaceNote): Promise<EditWorkspaceNoteResult>
  remove(id: string, expectedRevision: string): Promise<RemoveWorkspaceNoteResult>
}

function record(value: unknown, label: string, fields?: readonly string[]): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new TypeError(`${label} must be an object`)
  }
  const data = value as Record<string, unknown>
  if (fields) {
    const extra = Object.keys(data).find((key) => !fields.includes(key))
    if (extra !== undefined) throw new TypeError(`Unknown ${label} field: ${extra}`)
  }
  return data
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must contain text`)
  return value
}

function identifier(value: unknown, label: string): string {
  const id = text(value, label)
  if (id !== id.trim() || /[\x00-\x1f\x7f]/u.test(id)) {
    throw new TypeError(`${label} must have no surrounding whitespace or control characters`)
  }
  return id
}

function time(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative epoch timestamp in milliseconds`)
  }
  return value
}

function provenance(value: unknown): NoteProvenance {
  const { kind, reference } = record(value, 'note provenance', ['kind', 'reference'])
  if (kind !== 'user' && kind !== 'project')
    throw new TypeError('Note provenance kind must be user or project')
  return reference === undefined
    ? { kind }
    : { kind, reference: text(reference, 'Provenance reference').trim() }
}

function decodeNote(value: unknown, workspaceId: string, expectedId?: string): WorkspaceNote {
  const data = record(value, 'stored note')
  if (data.workspaceId !== workspaceId)
    throw new Error('Note store returned a note from a different workspace')
  const id = identifier(data.id, 'Note ID')
  if (expectedId !== undefined && id !== expectedId)
    throw new Error('Note store returned a different note ID')
  const createdAt = time(data.createdAt, 'Note creation time')
  const updatedAt = time(data.updatedAt, 'Note update time')
  if (updatedAt < createdAt) throw new Error('Note update time precedes creation time')
  return {
    workspaceId,
    id,
    revision: identifier(data.revision, 'Note revision'),
    title: text(data.title, 'Note title').trim(),
    body: text(data.body, 'Note body'),
    createdAt,
    updatedAt,
    origin: provenance(data.origin),
    lastEdit: provenance(data.lastEdit),
  }
}

function searchable(value: string): string {
  return value.normalize('NFC').toLowerCase()
}

function summary({ body, ...metadata }: WorkspaceNote): WorkspaceNoteSummary {
  return metadata
}

/** Bind note access to an authorized, canonical workspace ID supplied by the host. */
export function createWorkspaceMemory({
  workspaceId: inputId,
  store,
}: {
  readonly workspaceId: string
  readonly store: WorkspaceMemoryStore
}): WorkspaceMemory {
  const workspaceId = identifier(inputId, 'Workspace ID')

  async function read(id: string): Promise<WorkspaceNote | undefined> {
    identifier(id, 'Note ID')
    const value = await store.read(workspaceId, id)
    return value === undefined ? undefined : decodeNote(value, workspaceId, id)
  }

  async function notes(): Promise<WorkspaceNote[]> {
    const values = await store.list(workspaceId)
    if (!Array.isArray(values)) throw new TypeError('Note store list must be an array')
    const seen = new Set<string>()
    const records = Array.from(values, (value) => {
      const note = decodeNote(value, workspaceId)
      if (seen.has(note.id)) throw new Error('Note store returned a duplicate note ID')
      seen.add(note.id)
      return note
    })
    return records.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : Number(a.id > b.id)))
  }

  async function commit(write: WorkspaceNoteCommit): Promise<boolean> {
    const applied = await store.commit(write)
    if (typeof applied !== 'boolean') throw new Error('Note store returned an invalid commit result')
    return applied
  }

  return {
    read,
    async list() {
      return (await notes()).map(summary)
    },
    async search(query) {
      const needle = searchable(text(query, 'Search query').trim())
      const all = await notes()
      return all
        .filter((note) => searchable(note.title).includes(needle) || searchable(note.body).includes(needle))
        .map(summary)
    },
    async create(input) {
      const data = record(input, 'note creation', ['id', 'title', 'body', 'provenance'])
      const id = identifier(data.id, 'Note ID')
      const title = text(data.title, 'Note title').trim()
      const body = text(data.body, 'Note body')
      const source = provenance(data.provenance)
      const now = Date.now()
      const note: WorkspaceNote = {
        workspaceId,
        id,
        revision: randomUUID(),
        title,
        body,
        createdAt: now,
        updatedAt: now,
        origin: source,
        lastEdit: { ...source },
      }
      return (await commit({ workspaceId, id, expectedRevision: null, next: note }))
        ? { status: 'saved', note }
        : { status: 'conflict' }
    },
    async edit(id, input) {
      const data = record(input, 'note edit', ['expectedRevision', 'title', 'body', 'provenance'])
      const expectedRevision = identifier(data.expectedRevision, 'Expected revision')
      const title = data.title === undefined ? undefined : text(data.title, 'Note title').trim()
      const body = data.body === undefined ? undefined : text(data.body, 'Note body')
      if (title === undefined && body === undefined) throw new TypeError('Note edit requires a title or body')
      const lastEdit = provenance(data.provenance)
      const previous = await read(id)
      if (!previous) return { status: 'not-found' }
      if (previous.revision !== expectedRevision) return { status: 'conflict' }
      const note: WorkspaceNote = {
        ...previous,
        revision: randomUUID(),
        title: title ?? previous.title,
        body: body ?? previous.body,
        updatedAt: Math.max(previous.updatedAt, Date.now()),
        lastEdit,
      }
      return (await commit({ workspaceId, id, expectedRevision, next: note }))
        ? { status: 'saved', note }
        : { status: 'conflict' }
    },
    async remove(id, expectedRevision) {
      identifier(expectedRevision, 'Expected revision')
      const previous = await read(id)
      if (!previous) return { status: 'not-found' }
      if (previous.revision !== expectedRevision) return { status: 'conflict' }
      return (await commit({ workspaceId, id, expectedRevision, next: null }))
        ? { status: 'removed' }
        : { status: 'conflict' }
    },
  }
}

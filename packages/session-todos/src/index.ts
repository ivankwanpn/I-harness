export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  readonly id: string
  readonly content: string
  readonly status: TodoStatus
}

/** One model-authored task. Host-assigned item IDs never appear here. */
export interface TodoEntry {
  readonly content: string
  readonly status: TodoStatus
}

export interface TodoCounts {
  readonly pending: number
  readonly inProgress: number
  readonly completed: number
}

export type TodoChange =
  | { readonly type: 'add'; readonly id: string; readonly content: string; readonly status?: TodoStatus }
  | { readonly type: 'edit'; readonly id: string; readonly content?: string; readonly status?: TodoStatus }
  | { readonly type: 'remove'; readonly id: string }
  | { readonly type: 'clear' }

export interface TodoUpdateRequest {
  readonly operationId: string
  readonly expectedRevision: number
  readonly changes: readonly TodoChange[]
}

/** Replace the whole list with the model's complete, ordered task list. */
export interface TodoReplaceRequest {
  readonly operationId: string
  readonly expectedRevision: number
  readonly todos: readonly TodoEntry[]
}

export type TodoRequest = TodoUpdateRequest | TodoReplaceRequest

export interface TodoSnapshot {
  readonly sessionId: string
  readonly revision: number
  readonly items: readonly TodoItem[]
}

export interface TodoReceipt {
  readonly sessionId: string
  readonly request: TodoRequest
}

export interface TodoLoad {
  readonly snapshot?: TodoSnapshot
  readonly receipt?: TodoReceipt
}

export interface TodoCommit {
  readonly expectedRevision: number
  readonly snapshot: TodoSnapshot
  readonly receipt: TodoReceipt
}

export interface TodoStore {
  /** Load the current snapshot and, when requested, the receipt from the same committed view. */
  load(sessionId: string, operationId?: string): Promise<TodoLoad>
  /** Atomically persist both values at the expected revision. False means the revision changed. */
  commit(write: TodoCommit): Promise<boolean>
}

export type TodoUpdateResult =
  | {
      readonly status: 'applied' | 'replayed'
      readonly snapshot: TodoSnapshot
      readonly committedRevision: number
    }
  | { readonly status: 'conflict' | 'operation-id-reused'; readonly snapshot: TodoSnapshot }

export interface TodoListView {
  /** Canonical tasks in list order, without host-private item IDs. */
  readonly todos: readonly TodoEntry[]
  readonly counts: TodoCounts
}

export type TodoReplaceResult = TodoUpdateResult & TodoListView

export interface SessionTodos {
  read(sessionId: string): Promise<TodoSnapshot>
  update(sessionId: string, request: TodoUpdateRequest): Promise<TodoUpdateResult>
  replace(sessionId: string, request: TodoReplaceRequest): Promise<TodoReplaceResult>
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

function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new TypeError(`${label} must be a non-empty string without surrounding whitespace`)
  }
  return value
}

function content(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError('Todo content must be a non-blank string')
  }
  return value.trim()
}

function status(value: unknown): TodoStatus {
  if (value === 'pending' || value === 'in_progress' || value === 'completed') return value
  throw new TypeError('Todo status must be pending, in_progress, or completed')
}

function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Todo revision must be a non-negative safe integer')
  }
  return value
}

function normalizeChange(value: unknown): TodoChange {
  const change = record(value, 'todo change')
  switch (change.type) {
    case 'add': {
      record(value, 'add', ['type', 'id', 'content', 'status'])
      return {
        type: 'add',
        id: identifier(change.id, 'Todo ID'),
        content: content(change.content),
        status: change.status === undefined ? 'pending' : status(change.status),
      }
    }
    case 'edit': {
      record(value, 'edit', ['type', 'id', 'content', 'status'])
      const id = identifier(change.id, 'Todo ID')
      const edit = {
        ...(change.content === undefined ? {} : { content: content(change.content) }),
        ...(change.status === undefined ? {} : { status: status(change.status) }),
      }
      if (edit.content === undefined && edit.status === undefined) {
        throw new TypeError('Todo edit requires content or status')
      }
      return { type: 'edit', id, ...edit }
    }
    case 'remove':
      record(value, 'remove', ['type', 'id'])
      return { type: 'remove', id: identifier(change.id, 'Todo ID') }
    case 'clear':
      record(value, 'clear', ['type'])
      return { type: 'clear' }
    default:
      throw new TypeError('Todo change type must be add, edit, remove, or clear')
  }
}

function normalizeChanges(value: unknown): TodoChange[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('Todo changes must be a non-empty array')
  }
  return Array.from(value, normalizeChange)
}

function normalizeUpdateRequest(value: unknown): TodoUpdateRequest {
  const data = record(value, 'todo request', ['operationId', 'expectedRevision', 'changes'])
  return {
    operationId: identifier(data.operationId, 'Operation ID'),
    expectedRevision: revision(data.expectedRevision),
    changes: normalizeChanges(data.changes),
  }
}

function normalizeEntries(value: unknown): TodoEntry[] {
  if (!Array.isArray(value)) throw new TypeError('Todo todos must be an array')
  const seen = new Set<string>()
  return Array.from(value, (raw, index) => {
    const item = record(raw, 'todo entry', ['content', 'status'])
    if (typeof item.content !== 'string' || item.content.trim().length === 0) {
      throw new TypeError(`todos[${index}].content must be a non-empty string`)
    }
    const text = item.content.trim()
    if (seen.has(text)) {
      throw new TypeError(`todos[${index}].content duplicates ${JSON.stringify(text)}`)
    }
    seen.add(text)
    return { content: text, status: status(item.status) }
  })
}

function normalizeReplaceRequest(value: unknown): TodoReplaceRequest {
  const data = record(value, 'todo request', ['operationId', 'expectedRevision', 'todos'])
  return {
    operationId: identifier(data.operationId, 'Operation ID'),
    expectedRevision: revision(data.expectedRevision),
    todos: normalizeEntries(data.todos),
  }
}

function normalizeRequest(value: unknown): TodoRequest {
  const data = record(value, 'todo request')
  return Object.hasOwn(data, 'todos') ? normalizeReplaceRequest(data) : normalizeUpdateRequest(data)
}

function indexItems(value: unknown): Map<string, TodoItem> {
  if (!Array.isArray(value)) throw new TypeError('Todo items must be an array')
  const items = new Map<string, TodoItem>()
  for (const entry of value) {
    const item = record(entry, 'todo item', ['id', 'content', 'status'])
    const id = identifier(item.id, 'Todo ID')
    if (items.has(id)) throw new TypeError(`Duplicate todo ID: ${id}`)
    items.set(id, { id, content: content(item.content), status: status(item.status) })
  }
  return items
}

function applyChanges(items: Map<string, TodoItem>, changes: readonly TodoChange[]): TodoItem[] {
  for (const change of changes) {
    switch (change.type) {
      case 'add':
        if (items.has(change.id)) throw new TypeError(`Duplicate todo ID: ${change.id}`)
        items.set(change.id, { id: change.id, content: change.content, status: change.status ?? 'pending' })
        break
      case 'edit': {
        const previous = items.get(change.id)
        if (!previous) throw new TypeError(`Unknown todo ID: ${change.id}`)
        items.set(change.id, {
          id: previous.id,
          content: change.content ?? previous.content,
          status: change.status ?? previous.status,
        })
        break
      }
      case 'remove':
        if (!items.delete(change.id)) throw new TypeError(`Unknown todo ID: ${change.id}`)
        break
      case 'clear':
        items.clear()
        break
    }
  }
  return [...items.values()]
}

/** Apply one atomic batch to an ordered list without mutating the input. */
export function applyTodoChanges(items: readonly TodoItem[], changes: readonly TodoChange[]): TodoItem[] {
  return applyChanges(indexItems(items), normalizeChanges(changes))
}

/**
 * Reconcile a complete model-authored list with the stored list. Existing tasks keep their IDs
 * when their trimmed content matches (the earliest unmatched duplicate wins), including across
 * status edits and reorders. A changed content is a removal plus an addition. New IDs are scoped
 * to the next revision so an ID is never reused later in the same session. Several items may be
 * `in_progress` at once. The inputs are never mutated.
 */
export function reconcileTodoList(
  items: readonly TodoItem[],
  todos: readonly TodoEntry[],
  nextRevision: number,
): TodoItem[] {
  if (typeof nextRevision !== 'number' || !Number.isSafeInteger(nextRevision) || nextRevision < 1) {
    throw new TypeError('Todo next revision must be a positive safe integer')
  }
  const existing = [...indexItems(items).values()]
  const entries = normalizeEntries(todos)
  const byContent = new Map<string, TodoItem[]>()
  for (const item of existing) {
    const matches = byContent.get(item.content)
    if (matches) matches.push(item)
    else byContent.set(item.content, [item])
  }
  const reserved = new Set(existing.map((item) => item.id))
  let ordinal = 0
  return entries.map((entry) => {
    const match = byContent.get(entry.content)?.shift()
    if (match) return { id: match.id, content: entry.content, status: entry.status }
    let id: string
    do {
      ordinal += 1
      id = `todo-${nextRevision}-${ordinal}`
    } while (reserved.has(id))
    reserved.add(id)
    return { id, content: entry.content, status: entry.status }
  })
}

/** Count a canonical list by the three lifecycle states. */
export function countTodos(todos: readonly TodoEntry[]): TodoCounts {
  let pending = 0,
    inProgress = 0,
    completed = 0
  for (const todo of todos) {
    if (todo.status === 'pending') pending += 1
    else if (todo.status === 'in_progress') inProgress += 1
    else completed += 1
  }
  return { pending, inProgress, completed }
}

function todoListView(snapshot: TodoSnapshot): TodoListView {
  const todos = snapshot.items.map(({ content, status }) => ({ content, status }))
  return { todos, counts: countTodos(todos) }
}

function decodeSnapshot(value: unknown, sessionId: string): TodoSnapshot {
  if (value === undefined) return { sessionId, revision: 0, items: [] }
  const data = record(value, 'stored todo snapshot')
  if (data.sessionId !== sessionId) throw new Error('Todo store returned a snapshot for another session')
  const version = revision(data.revision)
  const items = [...indexItems(data.items).values()]
  if (version === 0 && items.length > 0) throw new Error('Todo store returned items at revision zero')
  return { sessionId, revision: version, items }
}

function decodeReceipt(
  value: unknown,
  snapshot: TodoSnapshot,
  operationId?: string,
): TodoReceipt | undefined {
  if (value === undefined) return undefined
  const data = record(value, 'stored todo receipt')
  const request = normalizeRequest(data.request)
  if (data.sessionId !== snapshot.sessionId || request.operationId !== operationId) {
    throw new Error('Todo store returned a receipt for another session or operation')
  }
  if (request.expectedRevision >= snapshot.revision) {
    throw new Error('Todo store returned a receipt ahead of the snapshot')
  }
  return { sessionId: snapshot.sessionId, request }
}

function sameRequest(left: TodoRequest, right: TodoRequest): boolean {
  // Normalization gives these JSON values one field order and resolves defaults.
  return JSON.stringify(left) === JSON.stringify(right)
}

export function createSessionTodos(store: TodoStore): SessionTodos {
  async function load(sessionId: string, operationId?: string) {
    const view =
      operationId === undefined ? await store.load(sessionId) : await store.load(sessionId, operationId)
    const data = record(view, 'todo store view')
    const snapshot = decodeSnapshot(data.snapshot, sessionId)
    return { snapshot, receipt: decodeReceipt(data.receipt, snapshot, operationId) }
  }

  async function transact(
    sessionId: string,
    request: TodoRequest,
    transition: (items: readonly TodoItem[], nextRevision: number) => readonly TodoItem[],
  ): Promise<TodoUpdateResult> {
    const { operationId, expectedRevision } = request
    const current = await load(sessionId, operationId)
    if (current.receipt) {
      return sameRequest(current.receipt.request, request)
        ? { status: 'replayed', snapshot: current.snapshot, committedRevision: expectedRevision + 1 }
        : { status: 'operation-id-reused', snapshot: current.snapshot }
    }
    if (current.snapshot.revision !== expectedRevision) {
      return { status: 'conflict', snapshot: current.snapshot }
    }

    const nextRevision = revision(expectedRevision + 1)
    const snapshot: TodoSnapshot = {
      sessionId,
      revision: nextRevision,
      items: transition(current.snapshot.items, nextRevision),
    }
    const committed = await store.commit({ expectedRevision, snapshot, receipt: { sessionId, request } })
    if (typeof committed !== 'boolean') throw new Error('Todo store returned an invalid commit result')
    const after = await load(sessionId, operationId)
    if (committed) {
      if (!after.receipt || !sameRequest(after.receipt.request, request)) {
        throw new Error('Todo store acknowledged a write without its matching receipt')
      }
      if (
        after.snapshot.revision === snapshot.revision &&
        JSON.stringify(after.snapshot.items) !== JSON.stringify(snapshot.items)
      ) {
        throw new Error('Todo store acknowledged a write with different items')
      }
      return { status: 'applied', snapshot: after.snapshot, committedRevision: snapshot.revision }
    }
    if (after.snapshot.revision <= expectedRevision) {
      throw new Error('Todo store rejected the write without a newer revision')
    }
    if (after.receipt) {
      return sameRequest(after.receipt.request, request)
        ? { status: 'replayed', snapshot: after.snapshot, committedRevision: snapshot.revision }
        : { status: 'operation-id-reused', snapshot: after.snapshot }
    }
    return { status: 'conflict', snapshot: after.snapshot }
  }

  return {
    async read(sessionId) {
      return (await load(identifier(sessionId, 'Session ID'))).snapshot
    },
    async update(sessionId, input) {
      identifier(sessionId, 'Session ID')
      const request = normalizeUpdateRequest(input)
      return transact(sessionId, request, (items) => applyChanges(indexItems(items), request.changes))
    },
    async replace(sessionId, input) {
      identifier(sessionId, 'Session ID')
      const request = normalizeReplaceRequest(input)
      const result = await transact(sessionId, request, (items, nextRevision) =>
        reconcileTodoList(items, request.todos, nextRevision),
      )
      return { ...result, ...todoListView(result.snapshot) }
    },
  }
}

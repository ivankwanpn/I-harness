import { isProxy } from 'node:util/types'

export type TeamPermission = 'read' | 'propose' | 'review'

export interface TeamPolicy {
  readonly concurrency: number
  readonly diagnosisAfter?: number
  readonly requireReview?: boolean
}

export interface TeamTask {
  readonly id: string
  readonly role: string
  readonly brief: string
  readonly files: readonly string[]
  readonly dependsOn: readonly string[]
  readonly scope?: string
  readonly fingerprint?: string
}

export interface TeamPlan {
  readonly type: 'start'
  readonly roles: Readonly<Record<string, TeamPermission>>
  readonly policy: TeamPolicy
  readonly tasks: readonly TeamTask[]
  /** Default binding to a host-owned team specification. Override both fields together. */
  readonly scope?: string
  readonly fingerprint?: string
}

// Read only plain JSON fields. In particular, never call a getter while replaying a journal.
function data(object: object, key: string) {
  const field = Object.getOwnPropertyDescriptor(object, key)
  return field?.enumerable && Object.hasOwn(field, 'value') && field.value !== undefined
}

export function record(value: unknown, keys?: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || isProxy(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  return Reflect.ownKeys(value).every(
    (key) => typeof key === 'string' && (!keys || keys.includes(key)) && data(value, key),
  )
}

export function list(value: unknown): value is readonly unknown[] {
  if (
    isProxy(value) ||
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return false
  for (let i = 0; i < value.length; i++) if (!data(value, String(i))) return false
  return true
}

export function text(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.trim().length > 0
}

export function id(value: unknown): value is string {
  return text(value) && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function fileKey(file: string) {
  return file.normalize('NFC').toUpperCase()
}

export function paths(value: unknown): value is readonly string[] {
  if (!list(value) || !value.every(id) || new Set(value.map(fileKey)).size !== value.length) return false
  return value.every(
    (file) =>
      !/[\\:*?"<>|]/.test(file) &&
      file
        .split('/')
        .every(
          (part) =>
            part &&
            !/[. ]$/.test(part) &&
            part.toLowerCase() !== '.git' &&
            !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(part),
        ),
  )
}

function binding(value: { scope?: unknown; fingerprint?: unknown }) {
  return id(value.scope) && id(value.fingerprint)
}

function roleName(name: string) {
  return name !== '__proto__' && text(name) && name.trim() === name && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)
}

function validTask(value: unknown, roles: TeamPlan['roles'], hasDefault: boolean): value is TeamTask {
  if (!record(value, ['id', 'role', 'brief', 'files', 'dependsOn', 'scope', 'fingerprint'])) return false
  const { role, files, dependsOn } = value
  return (
    id(value.id) &&
    id(role) &&
    Object.hasOwn(roles, role) &&
    text(value.brief) &&
    paths(files) &&
    (roles[role] !== 'propose' || files.length > 0) &&
    list(dependsOn) &&
    dependsOn.every(id) &&
    new Set(dependsOn).size === dependsOn.length &&
    (binding(value) || (hasDefault && value.scope === undefined && value.fingerprint === undefined))
  )
}

// Iterative topological check also handles long chains of batches.
function validGraph({ tasks, roles, policy }: TeamPlan): boolean {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  if (byId.size !== tasks.length) return false
  const remaining = new Map(tasks.map((task) => [task.id, task.dependsOn.length]))
  const children = new Map(tasks.map((task) => [task.id, [] as string[]]))
  const queue: string[] = []
  const reviewed = new Set<string>()
  for (const task of tasks) {
    const review = roles[task.role] === 'review'
    if (!task.dependsOn.length) queue.push(task.id)
    for (const key of task.dependsOn) {
      const parent = byId.get(key)
      if (!parent) return false
      children.get(key)!.push(task.id)
      if (review) {
        if (roles[parent.role] === 'propose' && !parent.files.every((file) => task.files.includes(file)))
          return false
        reviewed.add(key)
      }
    }
  }
  if (
    policy.requireReview &&
    (!reviewed.size || tasks.some((task) => roles[task.role] !== 'review' && !reviewed.has(task.id)))
  )
    return false
  for (const key of queue) {
    for (const child of children.get(key)!) {
      const left = remaining.get(child)! - 1
      remaining.set(child, left)
      if (!left) queue.push(child)
    }
  }
  return queue.length === tasks.length
}

export function readPlan(input: Record<string, unknown>): TeamPlan | undefined {
  if (!record(input, ['type', 'roles', 'tasks', 'scope', 'fingerprint', 'policy'])) return
  const { roles, policy, tasks } = input
  if (
    !record(roles) ||
    !Object.entries(roles).every(
      ([name, p]) => roleName(name) && (p === 'read' || p === 'propose' || p === 'review'),
    )
  )
    return
  if (
    !record(policy, ['concurrency', 'diagnosisAfter', 'requireReview']) ||
    !positive(policy.concurrency) ||
    (policy.diagnosisAfter !== undefined && !positive(policy.diagnosisAfter)) ||
    (policy.requireReview !== undefined && typeof policy.requireReview !== 'boolean')
  )
    return
  const hasDefault = binding(input)
  if (!hasDefault && (input.scope !== undefined || input.fingerprint !== undefined)) return
  const names = Object.freeze({ ...roles }) as TeamPlan['roles']
  if (
    !list(tasks) ||
    !tasks.length ||
    !tasks.every((task): task is TeamTask => validTask(task, names, hasDefault))
  )
    return
  const plan: TeamPlan = {
    type: 'start',
    roles: names,
    policy: Object.freeze({ ...policy, concurrency: policy.concurrency }),
    tasks: Object.freeze(
      tasks.map((task) =>
        Object.freeze({
          ...task,
          files: Object.freeze([...task.files]),
          dependsOn: Object.freeze([...task.dependsOn]),
        }),
      ),
    ),
    ...(hasDefault && { scope: input.scope as string, fingerprint: input.fingerprint as string }),
  }
  if (validGraph(plan)) return Object.freeze(plan)
}

import type { ApplicationSelector, PermissionAttributes } from './types.ts'

export type ConsentDecision = 'allow' | 'deny'

/** Who is asking. A delegated subagent shares its root conversation's session decisions. */
export interface ConsentScope {
  readonly conversationId: string
  /** The root conversation a delegated subagent belongs to. */
  readonly rootConversationId?: string
  readonly delegated?: boolean
}

/** A saved, cross-conversation decision ("Always allow" or "Always deny"). */
export interface SavedDecision {
  readonly id: string
  readonly name: string
  readonly decision: ConsentDecision
  readonly attributes?: PermissionAttributes
}

/** A conversation-scoped decision made without "Remember this choice". */
export interface SessionDecision {
  readonly conversationId: string
  readonly id: string
  readonly name: string
  readonly decision: ConsentDecision
  readonly attributes: PermissionAttributes
}

export interface ConsentSnapshot {
  readonly saved: readonly SavedDecision[]
  readonly sessions: readonly SessionDecision[]
}

/** What the host reads before selecting an application, or shows as the approval card. */
export type Authorization =
  | { readonly decision: 'allow'; readonly source: 'saved' | 'session' }
  | { readonly decision: 'deny'; readonly source: 'saved' }
  | { readonly decision: 'ask' }
  | { readonly decision: 'unavailable' }

/** The operator's answer, including "Remember this choice" from the approval card. */
export type ConsentAnswer =
  | { readonly decision: 'allow' | 'deny'; readonly remember: boolean }
  | { readonly decision: 'dismissed' }

/**
 * Host port used by the facade. The host owns the approval card, its language,
 * and persistence of saved decisions; ConsentStore implements the bookkeeping.
 */
export interface CuaConsent {
  authorize(selector: ApplicationSelector, scope: ConsentScope): Authorization
  ask(selector: ApplicationSelector, scope: ConsentScope): Promise<ConsentAnswer>
  record(selector: ApplicationSelector, scope: ConsentScope, answer: ConsentAnswer): void
}

export interface ConsentStoreOptions {
  readonly saved?: readonly SavedDecision[]
  /** Called after saved decisions change so the host can persist them. */
  readonly onChange?: (saved: readonly SavedDecision[]) => void
}

function cleanValues(values: readonly string[] | undefined): readonly string[] {
  if (!values) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

function normalizeAttributes(attributes: PermissionAttributes | undefined): PermissionAttributes {
  const aumid = cleanValues(attributes?.aumid)
  const executable = cleanValues(attributes?.executable)
  return {
    ...(aumid.length ? { aumid } : {}),
    ...(executable.length ? { executable } : {}),
  }
}

interface NormalizedSelector {
  readonly id: string
  readonly name: string
  readonly attributes: PermissionAttributes
}

function normalizeSelector(selector: ApplicationSelector): NormalizedSelector {
  if (
    typeof selector !== 'object' ||
    selector === null ||
    typeof selector.id !== 'string' ||
    selector.id.length === 0 ||
    typeof selector.name !== 'string' ||
    selector.name.length === 0
  ) {
    throw new TypeError('An application selector needs a non-empty id and name.')
  }
  return { id: selector.id, name: selector.name, attributes: normalizeAttributes(selector.attributes) }
}

function sharesAttributes(
  left: PermissionAttributes | undefined,
  right: PermissionAttributes | undefined,
): boolean {
  if (!left || !right) return false
  if (left.aumid?.some((value) => right.aumid?.includes(value))) return true
  if (!left.executable?.length || !right.executable?.length) return false
  const rightPaths = new Set(right.executable.map((value) => value.toLowerCase()))
  return left.executable.some((value) => rightPaths.has(value.toLowerCase()))
}

/** Saved grants are connected by a shared authorization id or a shared attribute value. */
function sameApplication(
  left: { id: string; attributes?: PermissionAttributes | undefined },
  right: { id: string; attributes?: PermissionAttributes | undefined },
): boolean {
  return left.id === right.id || sharesAttributes(left.attributes, right.attributes)
}

function mergeAttributes(
  left: PermissionAttributes | undefined,
  right: PermissionAttributes | undefined,
): PermissionAttributes {
  const aumids = [...new Set([...(left?.aumid ?? []), ...(right?.aumid ?? [])])]
  const paths = new Map<string, string>()
  for (const value of [...(left?.executable ?? []), ...(right?.executable ?? [])]) {
    const key = value.toLowerCase()
    if (!paths.has(key)) paths.set(key, value)
  }
  return normalizeAttributes({
    ...(aumids.length ? { aumid: aumids } : {}),
    ...(paths.size ? { executable: [...paths.values()] } : {}),
  })
}

function sameAttributeList(left: PermissionAttributes, right: PermissionAttributes): boolean {
  const a = JSON.stringify(normalizeAttributes(left))
  const b = JSON.stringify(normalizeAttributes(right))
  return a === b
}

function validateScope(scope: ConsentScope): ConsentScope {
  if (typeof scope?.conversationId !== 'string' || scope.conversationId.length === 0) {
    throw new TypeError('A consent scope needs a non-empty conversationId.')
  }
  if (scope.rootConversationId !== undefined && (typeof scope.rootConversationId !== 'string' || scope.rootConversationId.length === 0)) {
    throw new TypeError('rootConversationId must be a non-empty string when present.')
  }
  return scope
}

/**
 * Bookkeeping for application consent decisions.
 *
 * - A saved decision matches a selection by authorization id or by a shared
 *   attribute value. The match also learns the selection's attribute values, so
 *   a later copy that shares only one of them still matches.
 * - An allow without "Remember" is kept for that conversation. A deny without
 *   "Remember" refuses only the request that showed the card.
 * - A delegated subagent can use saved decisions and its root conversation's
 *   session decision, but it cannot prompt; without one, authorization is
 *   `unavailable` (the DSH APP_APPROVAL_UNAVAILABLE case).
 */
export class ConsentStore {
  #saved: SavedDecision[]
  #sessions: Map<string, SessionDecision[]> = new Map()
  #onChange: ((saved: readonly SavedDecision[]) => void) | undefined

  constructor(options: ConsentStoreOptions = {}) {
    this.#saved = (options.saved ?? []).map((record) => this.#normalizeRecord(record))
    this.#onChange = options.onChange
  }

  #normalizeRecord(record: SavedDecision): SavedDecision {
    if (
      typeof record.id !== 'string' ||
      record.id.length === 0 ||
      typeof record.name !== 'string' ||
      record.name.length === 0 ||
      (record.decision !== 'allow' && record.decision !== 'deny')
    ) {
      throw new TypeError('A saved decision needs a non-empty id and name and an allow or deny decision.')
    }
    return {
      id: record.id,
      name: record.name,
      decision: record.decision,
      attributes: normalizeAttributes(record.attributes),
    }
  }

  #notify(): void {
    this.#onChange?.(this.saved())
  }

  /** The current saved decisions, in the order they were first stored. */
  saved(): readonly SavedDecision[] {
    return this.#saved.map((record) => ({ ...record, attributes: normalizeAttributes(record.attributes) }))
  }

  /** A serializable view for the host's permission page. */
  snapshot(): ConsentSnapshot {
    return {
      saved: this.saved(),
      sessions: [...this.#sessions.values()]
        .flat()
        .map((record) => ({ ...record, attributes: normalizeAttributes(record.attributes) })),
    }
  }

  /** Saved decisions and session grants that match a selection. */
  #savedMatches(selection: ApplicationSelector): SavedDecision[] {
    return this.#saved.filter((record) =>
      sameApplication(selection, { id: record.id, attributes: record.attributes }),
    )
  }

  authorize(selector: ApplicationSelector, scope: ConsentScope): Authorization {
    const selection = normalizeSelector(selector)
    validateScope(scope)
    const matches = this.#savedMatches(selection)
    if (matches.length) {
      let changed = false
      const next = this.#saved.map((record) => {
        if (!matches.includes(record)) return record
        const attributes = mergeAttributes(record.attributes, selection.attributes)
        if (sameAttributeList(attributes, record.attributes ?? {})) return record
        changed = true
        return { ...record, attributes }
      })
      if (changed) {
        this.#saved = next
        this.#notify()
      }
      // A saved denial wins over a saved grant when both match.
      if (matches.some((record) => record.decision === 'deny')) {
        return { decision: 'deny', source: 'saved' }
      }
      return { decision: 'allow', source: 'saved' }
    }
    const conversationId = scope.delegated ? scope.rootConversationId : scope.conversationId
    if (conversationId !== undefined) {
      const session = this.#sessions.get(conversationId) ?? []
      const hit = session.find((record) =>
        sameApplication(selection, { id: record.id, attributes: record.attributes }),
      )
      if (hit?.decision === 'allow') return { decision: 'allow', source: 'session' }
    }
    if (scope.delegated) return { decision: 'unavailable' }
    return { decision: 'ask' }
  }

  /**
   * Record the operator's answer. With `remember`, the decision is saved across
   * conversations and updates every matching saved record. Without it, an allow
   * applies to the conversation (and its delegated subagents); a deny applies
   * only to the request that prompted it and is not stored.
   */
  decide(
    selector: ApplicationSelector,
    scope: ConsentScope,
    decision: ConsentDecision,
    remember: boolean,
  ): void {
    const selection = normalizeSelector(selector)
    validateScope(scope)
    if (decision !== 'allow' && decision !== 'deny') {
      throw new TypeError('A consent decision must be allow or deny.')
    }
    if (typeof remember !== 'boolean') {
      throw new TypeError('remember must be a boolean.')
    }
    if (remember) {
      const matches = this.#savedMatches(selection)
      if (matches.length === 0) {
        this.#saved = [
          ...this.#saved,
          {
            id: selection.id,
            name: selection.name,
            decision,
            attributes: selection.attributes,
          },
        ]
      } else {
        this.#saved = this.#saved.map((record) =>
          matches.includes(record)
            ? {
                ...record,
                decision,
                attributes: mergeAttributes(record.attributes, selection.attributes),
              }
            : record,
        )
      }
      this.#notify()
      return
    }
    if (decision === 'deny') return
    const conversationId = scope.delegated ? scope.rootConversationId : scope.conversationId
    if (conversationId === undefined) return
    const session = [...(this.#sessions.get(conversationId) ?? [])]
    const index = session.findIndex((record) =>
      sameApplication(selection, { id: record.id, attributes: record.attributes }),
    )
    const previous = index >= 0 ? session[index] : undefined
    const entry: SessionDecision = {
      conversationId,
      id: selection.id,
      name: selection.name,
      decision: 'allow',
      attributes: mergeAttributes(previous?.attributes, selection.attributes),
    }
    if (index >= 0) session[index] = entry
    else session.push(entry)
    this.#sessions.set(conversationId, session)
  }

  /**
   * Remove the saved decisions connected to `id` (the permission page's
   * "Ask again"). Returns whether anything was removed. Session grants are
   * left intact, and no running session is interrupted.
   */
  askAgain(id: string): boolean {
    if (typeof id !== 'string' || id.length === 0) return false
    const group = this.#connectedTo(id)
    if (group.size === 0) return false
    this.#saved = this.#saved.filter((record) => !group.has(record))
    this.#notify()
    return true
  }

  #connectedTo(id: string): Set<SavedDecision> {
    const group = new Set<SavedDecision>(this.#saved.filter((record) => record.id === id))
    if (group.size === 0) return group
    let grew = true
    while (grew) {
      grew = false
      for (const record of this.#saved) {
        if (group.has(record)) continue
        for (const member of group) {
          if (sameApplication(
            { id: record.id, attributes: record.attributes },
            { id: member.id, attributes: member.attributes },
          )) {
            group.add(record)
            grew = true
            break
          }
        }
      }
    }
    return group
  }

  /** Drop a conversation's session decisions. Call it when the conversation closes. */
  closeConversation(conversationId: string): boolean {
    return this.#sessions.delete(conversationId)
  }
}

/** Connect a ConsentStore and the host's approval card to the facade's consent port. */
export function createConsentPort(
  store: ConsentStore,
  ask: (selector: ApplicationSelector, scope: ConsentScope) => Promise<ConsentAnswer>,
): CuaConsent {
  return {
    authorize: (selector, scope) => store.authorize(selector, scope),
    ask,
    record: (selector, scope, answer) => {
      if (answer.decision === 'dismissed') return
      store.decide(selector, scope, answer.decision, answer.remember)
    },
  }
}

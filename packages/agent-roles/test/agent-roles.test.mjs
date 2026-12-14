import { describe, expect, it } from 'vitest'
import { AgentRoleError, exampleTeamRoles, resolveTeamRoles } from '@ih-neo/agent-roles'

const leader = { profile: null, model: 'shared', reasoningEffort: 'low' }
const roles = { scout: { description: 'Locate relevant entry points.' } }
const direct = { profile: null, model: 'shared', protocol: 'openai-compatible', reasoningEfforts: ['low'] }
const other = { profile: 'second', model: 'shared', protocol: 'anthropic-messages', reasoningEfforts: ['high'] }
const choices = [direct, other]
const request = { leader, roles, choices }

function refuses(options, code, role) {
  let error
  try {
    resolveTeamRoles(options)
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(AgentRoleError)
  expect(error.code).toBe(code)
  expect(error.message).toBe(code)
  expect(error.role).toBe(role)
  expect(error.cause).toBeUndefined()
}

describe('host-defined team', () => {
  it('selects nothing implicitly and cannot create a role through a model override', () => {
    expect(Object.keys(resolveTeamRoles())).toEqual([])
    expect(Object.keys(resolveTeamRoles({ leader, choices }))).toEqual([])
    expect(Object.keys(resolveTeamRoles({ roles: {} }))).toEqual([])
    refuses({ leader, choices, overrides: { implementer: leader } }, 'UNKNOWN_ROLE')
    refuses({ ...request, overrides: { Scout: leader } }, 'UNKNOWN_ROLE')
  })

  it('composes literal guidance and keeps access independent of display name, text and model', () => {
    const custom = {
      name: 'implementer',
      description: 'Check the supplied links.\nKeep {references} literal.',
      handoff: 'Send broken links with locations to the editor.',
    }
    const team = resolveTeamRoles({
      ...request,
      roles: { 校對: custom, implementer: { name: 'Editor', description: 'Fix approved links.' } },
    })
    expect(Object.keys(team)).toEqual(['校對', 'implementer'])
    expect(team.校對).toMatchObject({ ...custom, role: '校對', access: 'read-only', inherited: true })
    const { promptPrefix } = team.校對
    expect(promptPrefix).toContain([custom.name, custom.description, custom.handoff].join('\n'))
    expect(promptPrefix).toContain('read-only')
    expect(promptPrefix).not.toContain(leader.model)
    expect(team.implementer).toMatchObject({ name: 'Editor', access: 'read-only' })
    expect(team.implementer.promptPrefix).toContain('Do not produce edits')
    expect(team.implementer.promptPrefix).toContain('Never write')
    expect(team.implementer.handoff).toContain('parent')
  })

  it('uses the examples only on request and inherits from the foreground, even with a coordinator override', () => {
    const coordinator = { profile: 'second', model: 'shared' }
    const team = resolveTeamRoles({ leader, roles: exampleTeamRoles, choices, overrides: { coordinator } })
    expect(Object.keys(team)).toEqual([
      'coordinator', 'architect', 'implementer', 'test_engineer', 'reviewer', 'diagnostician',
    ])
    for (const [id, role] of Object.entries(team)) {
      expect(role.role).toBe(id)
      expect(role.name).toBe(id)
      expect(role.selectionSource).toBe(id === 'coordinator' ? 'override' : 'leader')
      expect(role.inherited).toBe(id !== 'coordinator')
      expect(role.selection).toStrictEqual(id === 'coordinator' ? coordinator : leader)
      expect(role.access).toBe('read-only')
      expect(role.promptPrefix).toContain(exampleTeamRoles[id].description)
      expect(role.promptPrefix).toContain(exampleTeamRoles[id].handoff)
      expect(Object.isFrozen(exampleTeamRoles[id])).toBe(true)
    }
    expect(new Set(Object.values(team).map((item) => item.handoff)).size).toBe(6)
  })

  it('rejects capability fields, incomplete overrides and missing role instructions', () => {
    for (const extra of [
      { tools: ['write'] }, { access: 'proposal-only' }, { accessByRole: { scout: 'propose' } }, { scope: ['any'] },
    ]) {
      refuses({ ...request, roles: { scout: { ...roles.scout, ...extra } } }, 'INVALID_ROLE', 'scout')
      refuses({ ...request, overrides: { scout: { ...leader, ...extra } } }, 'INVALID_MODEL', 'scout')
    }
    for (const scout of [{ model: 'shared' }, { profile: 'second' }, { reasoningEffort: 'high' }, null]) {
      refuses({ ...request, overrides: { scout } }, 'INVALID_MODEL', 'scout')
    }
    for (const scout of [{}, { description: '   ' }, { ...roles.scout, handoff: '' }, { ...roles.scout, name: '\n' }])
      refuses({ ...request, roles: { scout } }, 'INVALID_ROLE', 'scout')
    refuses({ ...request, permissions: {} }, 'INVALID_REQUEST')
  })
})

describe('host access by exact role ID', () => {
  const author = {
    name: 'Guide author',
    description: 'Fix the example in the selected guide.',
    handoff: 'Return the result in the format requested by the parent.',
  }
  const peer = { name: 'Peer reviewer', description: 'Check the updated example.' }
  const spec = { leader, choices, roles: { author, peer } }

  it('uses the author and peer permissions from a team plan with independent model choices', () => {
    const accessByRole = { author: 'propose', peer: 'review' }
    const overrides = { peer: { profile: 'second', model: 'shared', reasoningEffort: 'high' } }
    const team = resolveTeamRoles({ ...spec, accessByRole, overrides })
    expect(team.author).toMatchObject({ ...author, access: 'proposal-only', selection: leader, inherited: true })
    expect(team.author.promptPrefix).toContain('Propose edits only within the parent-approved scope')
    expect(team.author.promptPrefix).not.toContain('read-only')
    expect(team.author.promptPrefix).toContain('Never write')
    expect(team.peer).toMatchObject({ ...peer, access: 'read-only', selection: overrides.peer, inherited: false })
    expect(team.peer.promptPrefix).toContain('read-only')
    expect(team.peer.promptPrefix).toContain('verdict')
    expect(team.peer.promptPrefix).not.toContain('Propose edits')
  })

  it('requires an explicit proposal grant even for the implementer example', () => {
    const { implementer, reviewer } = exampleTeamRoles
    const options = { leader, choices, roles: { implementer, reviewer } }
    const baseline = resolveTeamRoles(options)
    const granted = resolveTeamRoles({ ...options, accessByRole: { implementer: 'propose' } })
    expect(baseline.implementer.access).toBe('read-only')
    expect(baseline.implementer.promptPrefix).toContain('Do not produce edits')
    expect(granted.implementer.access).toBe('proposal-only')
    expect(granted.implementer.promptPrefix).not.toContain('Do not produce edits')
    expect(granted.reviewer).toStrictEqual(baseline.reviewer)
    expect(granted.implementer.selection).toStrictEqual(baseline.implementer.selection)
  })

  it('only grants proposals for an explicit propose entry, regardless of names or instructions', () => {
    const roles = {
      implementer: { name: 'editor', description: 'Produce edits.' },
      editor: { name: 'implementer', description: 'Check the brief.' },
      trace: { description: 'Investigate the problem.' },
      other: exampleTeamRoles.implementer,
    }
    const accessByRole = { implementer: 'read', editor: 'propose', trace: 'diagnose' }
    const team = resolveTeamRoles({ leader, choices, roles, accessByRole })
    expect(team.editor.access).toBe('proposal-only')
    for (const role of [team.implementer, team.trace, team.other]) {
      expect(role.access).toBe('read-only')
      expect(role.promptPrefix).toContain('Do not produce edits')
    }
    expect(team.trace.promptPrefix).toContain('failure')
    expect(team.other.promptPrefix).not.toContain('Return only the proposed edits')
  })

  it('takes a snapshot and never restores a prior proposal grant from a saved model', () => {
    const accessByRole = { author: 'propose' }
    const first = resolveTeamRoles({ ...spec, accessByRole })
    accessByRole.author = 'read'
    expect(first.author.access).toBe('proposal-only')
    expect(first.peer.access).toBe('read-only')
    const saved = JSON.stringify({ ...first.author.selection, protocol: first.author.protocol })
    const reopen = { ...spec, overrides: { author: JSON.parse(saved) } }
    expect(resolveTeamRoles({ ...reopen, accessByRole }).author.access).toBe('read-only')
    expect(resolveTeamRoles(reopen).author.access).toBe('read-only')
    expect(resolveTeamRoles({ ...reopen, accessByRole: {} }).author.access).toBe('read-only')
  })

  it('rejects unknown roles, unsupported permissions and non-data maps without reading accessors', () => {
    refuses({ accessByRole: { author: 'propose' } }, 'UNKNOWN_ROLE')
    refuses({ ...spec, accessByRole: { Author: 'propose' } }, 'UNKNOWN_ROLE')
    for (const author of ['proposal-only', 'write', 'Propose', 'constructor', null, true, {}, ['propose']])
      refuses({ ...spec, accessByRole: { author } }, 'INVALID_ACCESS', 'author')
    let reads = 0
    const getter = {
      enumerable: true,
      get() {
        reads++
        return 'propose'
      },
    }
    for (const accessByRole of [
      null, [], { author: undefined }, Object.create({ author: 'propose' }),
      Object.defineProperty({}, 'author', getter), new Proxy({ author: 'propose' }, { ownKeys() { reads++ } }),
    ]) refuses({ ...spec, accessByRole }, 'INVALID_ACCESS')
    expect(reads).toBe(0)
  })
})

describe('model defaults', () => {
  const first = { profile: null, model: 'shared' }
  const second = { profile: 'second', model: 'shared' }
  const shared = { ...second, protocol: other.protocol, reasoningEffort: 'high' }

  it('selects one complete model per role in override, role, shared, leader order', () => {
    const team = resolveTeamRoles({
      leader: { ...leader, protocol: direct.protocol },
      choices,
      roles: { ...roles, peer: roles.scout, author: roles.scout },
      defaults: { shared, byRole: { scout: first, peer: leader } },
      overrides: { peer: second },
    })
    expect(team.peer).toMatchObject({ selectionSource: 'override', inherited: false, protocol: other.protocol })
    expect(team.peer.selection).toStrictEqual(second)
    expect(team.scout).toMatchObject({ selectionSource: 'role', inherited: false, protocol: direct.protocol })
    expect(team.scout.selection).toStrictEqual(first)
    expect(team.author).toMatchObject({ selectionSource: 'shared', inherited: false, protocol: other.protocol })
    expect(team.author.selection).toStrictEqual({ ...second, reasoningEffort: 'high' })
    const inherited = resolveTeamRoles({ ...request, defaults: {} }).scout
    expect(inherited).toMatchObject({ selectionSource: 'leader', inherited: true, selection: leader })
  })

  it('uses the new connection without the leader’s effort and rechecks it on every resolution', () => {
    for (const defaults of [{ shared: second }, { byRole: { scout: second } }]) {
      const spec = { ...request, leader: { ...leader, protocol: direct.protocol }, defaults }
      const { scout } = resolveTeamRoles(spec)
      expect(scout.selection).toStrictEqual(second)
      expect(scout.protocol).toBe(other.protocol)
      refuses({ ...spec, choices: [direct, { ...other, available: false }] }, 'MODEL_UNAVAILABLE', 'scout')
      refuses({ ...spec, choices: [...choices, other] }, 'AMBIGUOUS_MODEL', 'scout')
    }
  })

  it('keeps unused custom defaults dormant and still rejects unknown overrides', () => {
    const byRole = { Scout: { profile: 'future', model: 'unlisted' } }
    const defaults = { byRole, shared: leader }
    expect(Object.keys(resolveTeamRoles({ defaults }))).toEqual([])
    const team = resolveTeamRoles({ roles, choices, defaults })
    expect(Object.keys(team)).toEqual(['scout'])
    expect(team.scout).toMatchObject({ selectionSource: 'shared', inherited: false, selection: leader })
    refuses({ ...request, defaults, overrides: { Scout: leader } }, 'UNKNOWN_ROLE')
    refuses({ roles: { Scout: roles.scout }, choices, defaults }, 'MODEL_UNAVAILABLE', 'Scout')
  })

  it('validates only the winning route and records its source even when it matches the leader', () => {
    const stale = { ...second, protocol: 'retired' }
    const defaults = { shared: stale, byRole: { scout: leader } }
    const team = resolveTeamRoles({ ...request, defaults })
    expect(team.scout).toMatchObject({ selectionSource: 'role', inherited: false, selection: leader })
    expect(Object.isFrozen(team.scout)).toBe(true)
    const overrides = { scout: first }
    const changed = { ...request, defaults: { shared: stale, byRole: { scout: stale } }, overrides }
    expect(resolveTeamRoles(changed).scout.selection).toStrictEqual(first)
  })

  it.each([
    [null, 'INVALID_MODEL'],
    [{ model: 'shared' }, 'INVALID_MODEL'],
    [{ ...second, access: 'propose' }, 'INVALID_MODEL'],
    [{ ...second, profile: 'missing' }, 'MODEL_UNAVAILABLE'],
    [{ ...second, protocol: direct.protocol }, 'PROTOCOL_CHANGED'],
    [{ ...second, reasoningEffort: 'low' }, 'REASONING_EFFORT_UNAVAILABLE'],
  ])('rejects %j without falling through to a valid lower choice', (model, code) => {
    refuses({ ...request, defaults: { shared: model } }, code, 'scout')
    refuses({ ...request, defaults: { shared, byRole: { scout: model } } }, code, 'scout')
    refuses({ ...request, defaults: { shared, byRole: { scout: first } }, overrides: { scout: model } }, code, 'scout')
  })

  it('requires advertised effort support regardless of instructions, model name or pricing', () => {
    const model = { profile: 'second', model: 'high-reasoning' }
    const defaults = { shared: { ...model, reasoningEffort: 'high' } }
    const roles = { scout: { description: 'Use high reasoning and propose edits.' } }
    const row = { ...model, protocol: other.protocol, pricing: { high: 1 } }
    refuses({ leader, roles, defaults, choices: [...choices, row] }, 'REASONING_EFFORT_UNAVAILABLE', 'scout')
  })

  it('rejects malformed defaults without reading getters or proxy traps', () => {
    let reads = 0
    const getter = { enumerable: true, get() { reads++ } }
    for (const defaults of [
      null, [], { tools: [] }, { byRole: null }, { byRole: Object.create({ scout: leader }) },
      { byRole: { scout: undefined } }, { byRole: new Proxy({}, { ownKeys() { reads++ } }) },
      Object.defineProperty({}, 'shared', getter), { byRole: Object.defineProperty({}, 'scout', getter) },
    ]) refuses({ ...request, defaults }, 'INVALID_MODEL')
    expect(reads).toBe(0)
  })
})

describe('exact routes', () => {
  it('keeps same-named models distinct across direct and named connections and arbitrary protocols', () => {
    const directory = [
      ...choices,
      { profile: 'null', model: 'shared', protocol: 'openai-responses' },
      { profile: 'third', model: 'shared', protocol: 'gemini' },
      { profile: 'fourth', model: 'shared', protocol: 'bedrock' },
      { profile: 'fifth', model: 'shared', protocol: 'local-text', reasoningEfforts: ['deep'] },
      { profile: 'sixth', model: 'shared', protocol: 'anthropic-messages', reasoningEfforts: ['low'] },
    ]
    const named = Object.fromEntries(directory.map((_, i) => ['r' + i, roles.scout]))
    const overrides = Object.fromEntries(directory.map(({ profile, model }, i) => ['r' + i, { profile, model }]))
    overrides.r5.reasoningEffort = 'deep'
    const team = resolveTeamRoles({ leader, roles: named, overrides, choices: directory.toReversed() })
    for (const [id, selection] of Object.entries(overrides)) {
      expect(team[id].inherited).toBe(false)
      expect(team[id].selection).toStrictEqual(selection)
      expect(team[id].protocol).toBe(directory[Number(id.slice(1))].protocol)
    }
    expect(team.r0.selection).not.toHaveProperty('reasoningEffort')
  })

  it('never borrows a different route’s effort or replaces a missing model', () => {
    const error = 'REASONING_EFFORT_UNAVAILABLE'
    refuses({ ...request, leader: { ...leader, reasoningEffort: 'high' } }, error, 'scout')
    refuses({ ...request, overrides: { scout: { ...leader, profile: 'second' } } }, error, 'scout')
    refuses({ ...request, choices: [{ ...direct, reasoningEfforts: [] }] }, error, 'scout')
    refuses({ ...request, choices: [other] }, 'MODEL_UNAVAILABLE', 'scout')
    refuses({ ...request, choices: [{ ...direct, available: false }, other] }, 'MODEL_UNAVAILABLE', 'scout')
    refuses({ ...request, choices: [{ ...direct, protocol: null }] }, 'MODEL_UNAVAILABLE', 'scout')
    const overrides = { missing: { profile: 'second', model: 'SHARED' } }
    refuses({ ...request, roles: { ...roles, missing: roles.scout }, overrides }, 'MODEL_UNAVAILABLE', 'missing')
  })

  it('refuses duplicate pairs before using protocol, directory order or effort to break a tie', () => {
    const conflict = { ...other, profile: null }
    const pinned = { ...leader, protocol: direct.protocol }
    for (const rows of [[direct, conflict], [conflict, direct], [direct, { ...direct }]]) {
      refuses({ ...request, leader: pinned, choices: rows }, 'AMBIGUOUS_MODEL', 'scout')
    }
  })

  it('reopens a pinned role against the live directory without switching to a new foreground or protocol', () => {
    const first = resolveTeamRoles(request).scout
    const saved = JSON.stringify({ ...first.selection, protocol: first.protocol })
    const reopen = {
      ...request,
      leader: { profile: 'second', model: 'shared' },
      overrides: { scout: JSON.parse(saved) },
    }
    const resumed = resolveTeamRoles(reopen).scout
    expect(resumed.selection).toStrictEqual(first.selection)
    expect(resumed.protocol).toBe(first.protocol)
    expect(resumed.inherited).toBe(false)
    refuses({ ...reopen, choices: [other] }, 'MODEL_UNAVAILABLE', 'scout')
    refuses({ ...reopen, choices: [{ ...direct, protocol: 'bedrock' }] }, 'PROTOCOL_CHANGED', 'scout')
    refuses({ ...reopen, choices: [{ ...direct, reasoningEfforts: [] }] }, 'REASONING_EFFORT_UNAVAILABLE', 'scout')
  })
})

describe('host data and cancellation', () => {
  it('takes frozen snapshots and drops directory metadata without reading it', () => {
    const source = structuredClone(request)
    let reads = 0
    Object.defineProperty(source.choices[0], 'providerLabel', { enumerable: true, get() { reads++ } })
    source.choices[0].extra = 'synthetic-metadata'
    const team = resolveTeamRoles(source)
    source.leader.model = 'changed'
    source.roles.scout.description = 'changed'
    source.choices[0].protocol = 'changed'
    expect(reads).toBe(0)
    expect(JSON.stringify(team)).not.toContain('synthetic-metadata')
    expect(team.scout.selection).toStrictEqual(leader)
    expect(team.scout.protocol).toBe(direct.protocol)
    expect(team.scout.description).toBe(roles.scout.description)
    for (const item of [team, team.scout, team.scout.selection]) expect(Object.isFrozen(item)).toBe(true)
  })

  it('rejects non-data inputs without invoking accessors, proxy traps or inherited overrides', () => {
    let reads = 0
    const getter = { enumerable: true, get() { reads++ } }
    const proxy = new Proxy(roles, { ownKeys() { reads++ } })
    refuses({ ...request, roles: proxy }, 'INVALID_ROLE')
    refuses({ ...request, overrides: Object.create({ scout: leader }) }, 'INVALID_MODEL')
    refuses({ ...request, roles: JSON.parse('{"__proto__":{"description":"invalid"}}') }, 'INVALID_ROLE')
    refuses({ ...request, leader: Object.defineProperty({}, 'model', getter) }, 'INVALID_MODEL', 'scout')
    for (const rows of [
      Array(1),
      [Object.defineProperty({ ...direct }, 'protocol', getter)],
      [{ ...direct, reasoningEfforts: Object.defineProperty([], 0, getter) }],
      [{ ...direct, reasoningEfforts: 'low' }],
      [{ ...direct, profile: undefined }],
    ]) refuses({ ...request, choices: rows }, 'INVALID_CATALOG')
    expect(reads).toBe(0)
  })

  it('refuses a cancelled dispatch without propagating its reason or retaining state across attempts', () => {
    const controller = new AbortController()
    const first = resolveTeamRoles({ ...request, signal: controller.signal })
    controller.abort(new Error('synthetic reason'))
    refuses({ ...request, signal: controller.signal }, 'CANCELLED')
    refuses({ ...request, signal: { aborted: false } }, 'INVALID_SIGNAL')
    expect(resolveTeamRoles({ ...request, signal: new AbortController().signal })).toStrictEqual(first)
  })
})

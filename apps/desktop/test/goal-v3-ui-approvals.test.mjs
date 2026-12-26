import { describe, expect, it } from 'vitest'
import { windowApprovals } from '../src/window-approvals.mjs'
import { toolLabel } from '../src/RecordedTool.jsx'

const birth = 'd'.repeat(64)
const signal = new AbortController().signal
const call = (name, args = {}) => ({ name, argumentsJson: JSON.stringify(args) })
const ctx = Object.freeze({
  sessionId: 'session-1',
  inputId: 'input-1',
  start: 1,
  request: 2,
  callId: 'call-1',
  signal,
})

describe('goal v3 Desktop window approvals and labels', () => {
  it('labels get_goal, create_goal and update_goal in recorded tools', () => {
    expect(toolLabel('get_goal')).toBe('讀取會話目標')
    expect(toolLabel('create_goal')).toBe('建立會話目標')
    expect(toolLabel('update_goal')).toBe('更新會話目標')
  })

  it('auto-allows only get_goal (read) and workspace create/update (write) under an existing full-access window grant', async () => {
    const lifetime = new AbortController()
    const policies = windowApprovals({
      scope: 'workspace-scope',
      runner: { shell: 'sh', run: async () => ({ content: 'ok' }) },
      lifetime: lifetime.signal,
    })
    try {
      policies.select('session-1', { policy: 'full-access', birth })
      const grant = policies.current('session-1', birth)
      expect(grant?.policy).toBe('full-access')
      const audit = async () => {}
      const base = {
        birth,
        policy: 'full-access',
        builtInGoal: true,
        proposalRef: null,
        workspaceId: 'workspace-scope',
        workspace: 'workspace-scope',
      }
      const decide = (name, args, effect, source = {}, useGrant = grant) =>
        policies.decide({
          call: call(name, args),
          ctx,
          original: {},
          effect,
          source: { ...base, ...source },
          grant: useGrant,
          audit,
        })

      expect(await decide('get_goal', {}, 'read')).toBe('allow')
      expect(await decide('create_goal', { objective: 'Ship it' }, 'write')).toBe('allow')
      expect(await decide('update_goal', { goal_id: 'g', revision: 1, action: 'complete' }, 'write')).toBe(
        'allow',
      )

      // A replacement package or model-supplied flag cannot attest to the
      // implementation, even when its name and advertised effect match.
      for (const name of ['get_goal', 'create_goal', 'update_goal']) {
        expect(await decide(name, { builtInGoal: true, builtIn: true, automatic: 'create' },
          name === 'get_goal' ? 'read' : 'write', { builtInGoal: undefined })).toBe('deny')
      }

      // Proposal / project-source / confirmEachCall contexts get no blanket goal-tool allowance.
      expect(await decide('get_goal', {}, 'read', { proposalRef: { id: 'p' } })).toBe('deny')
      expect(await decide('create_goal', { objective: 'Ship it' }, 'write', { proposalRef: { id: 'p' } })).toBe('deny')
      expect(await decide('update_goal', { goal_id: 'g', revision: 1, action: 'complete' }, 'write', { projectSource: { id: 'src' } })).toBe('deny')
      expect(await decide('get_goal', {}, 'read', { confirmEachCall: true })).toBe('deny')
      expect(await decide('create_goal', { objective: 'Ship it' }, 'write', { confirmEachCall: true })).toBe('deny')

      // Wrong effect or an old grant after the window policy changed is denied.
      expect(await decide('get_goal', {}, 'write')).toBe('deny')
      expect(await decide('create_goal', { objective: 'Ship it' }, 'read')).toBe('deny')
      expect(await decide('get_goal', {}, 'read', {}, null)).toBe('deny')
      policies.select('session-1', { policy: 'ask-all', birth })
      expect(await decide('create_goal', { objective: 'Ship it' }, 'write')).toBe('deny')
    } finally {
      lifetime.abort()
      await policies.close()
    }
  })
})

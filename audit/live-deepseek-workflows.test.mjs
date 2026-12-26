import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ENDPOINT,
  computeTariffEstimate,
  evaluateGoal,
  evaluateGoalArtifacts,
  evaluatePtc,
  evaluateTeam,
  evaluateTodo,
  evaluateToolLoop,
  GOAL_EXPECTED,
  assessProviderControlMarkup,
  parseArgs,
  parseSseText,
  recordToolFact,
  scanProviderControlMarkup,
  summarizeRequestBody,
  teamToolCallCaps,
} from './live-deepseek-workflows.mjs'

describe('opt-in live DeepSeek harness (pure helpers, no network)', () => {
  it('bounds samples and keeps the root tool-call cap default at 24', () => {
    const options = parseArgs([])
    expect(options).toMatchObject({
      flow: 'all',
      todoSamples: 1,
      toolSamples: 1,
      goalSamples: 1,
      goalMaxRounds: 2,
      goalWallMs: 120_000,
      teamWallMs: 90_000,
      maxToolCalls: 24,
    })
    expect(() => parseArgs(['--todo-samples', '4'])).toThrow(/between 1 and 3/)
    expect(() => parseArgs(['--goal-samples', '3'])).toThrow(/between 1 and 2/)
    expect(() => parseArgs(['--goal-max-rounds', '4'])).toThrow(/between 1 and 3/)
    expect(() => parseArgs(['--unknown'])).toThrow(/Unknown option/)
    expect(parseArgs(['--flow', 'goal', '--goal-max-rounds', '2'])).toMatchObject({
      flow: 'goal',
      goalSamples: 1,
      goalMaxRounds: 2,
    })
    expect(parseArgs(['--flow', 'ptc'])).toMatchObject({ flow: 'ptc' })
    expect(parseArgs(['--flow', 'team'])).toMatchObject({ flow: 'team' })
    expect(parseArgs(['--flow', 'check', '--team-wall-ms', '60000'])).toMatchObject({ flow: 'check', teamWallMs: 60_000 })
    expect(parseArgs(['--flow', 'team', '--team-wall-ms', '240000', '--max-output-tokens', '16384'])).toMatchObject({
      flow: 'team',
      teamWallMs: 240_000,
      maxOutputTokens: 16384,
    })
    expect(() => parseArgs(['--flow', 'invalid'])).toThrow(/expects all, todo, tool-loop, goal, ptc, team, or check/)
  })

  it('records the root tool-call cap separately from the output token limit shared with children', () => {
    const options = parseArgs(['--flow', 'team', '--max-tool-calls', '2', '--max-output-tokens', '16384'])
    expect(teamToolCallCaps(options)).toMatchObject({
      rootMaxToolCalls: 2,
      childMaxToolCalls: null,
      rootMaxOutputTokens: 16384,
      childMaxOutputTokens: 16384,
    })
  })

  it('records only sanitized request metadata and never header values', () => {
    const summary = summarizeRequestBody({
      model: 'deepseek-flash',
      stream: true,
      reasoning: { effort: 'max' },
      max_output_tokens: 8192,
      input: [{ role: 'user', content: 'fixture prompt' }],
      tools: [
        { type: 'function', name: 'todo_write', description: 'private description' },
        { type: 'function', name: 'slow_tool', defer_loading: true },
      ],
      instructions: 'system prompt that must not be copied',
    })
    expect(summary).toMatchObject({
      model: 'deepseek-flash',
      stream: true,
      reasoning: { effort: 'max' },
      max_output_tokens: 8192,
      tool_choice: null,
      parallel_tool_calls: null,
      requestKeys: ['input', 'instructions', 'max_output_tokens', 'model', 'reasoning', 'stream', 'tools'],
      inputItems: 1,
      inputTypes: ['user'],
      instructionsChars: 37,
      tools: [
        { type: 'function', name: 'todo_write', deferred: false },
        { type: 'function', name: 'slow_tool', deferred: true },
      ],
      toolNames: ['todo_write', 'slow_tool'],
      directTools: ['todo_write'],
      deferredTools: ['slow_tool'],
    })
    expect(summary).toMatchObject({
      lastUserText: 'fixture prompt',
      teamPolicyPromptPresent: false,
      teamPolicyPromptExcerpt: null,
      instructionsTailExcerpt: 'system prompt that must not be copied',
    })
    expect(JSON.stringify(summary)).not.toContain('private description')
    expect(JSON.stringify(summary)).not.toMatch(/authorization|bearer\s|api[_-]?key/i)
  })

  it('extracts provider-reported usage and terminal output from real-shape SSE', () => {
    const frames = [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: {
            input_tokens: 20,
            input_tokens_details: { cached_tokens: 10 },
            output_tokens: 7,
            output_tokens_details: { reasoning_tokens: 3 },
            total_tokens: 27,
          },
          output: [{ type: 'function_call', name: 'read_file', call_id: 'call_1', status: 'completed' }],
        },
      },
    ]
    const raw = frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('')
    const parsed = parseSseText(raw)
    expect(parsed).toMatchObject({
      terminalType: 'response.completed',
      responseStatus: 'completed',
      rawUsage: { input_tokens: 20, output_tokens: 7, total_tokens: 27 },
      usageEventTypes: ['response.completed'],
      output: [{ type: 'function_call', name: 'read_file', callId: 'call_1', status: 'completed' }],
      parseErrors: 0,
    })
    expect(ENDPOINT).toBe('https://api.deepseek.com/v1/responses')
  })

  it('distinguishes honest voluntary Todo use from no use or premature completion', () => {
    const request = {
      requestBody: {
        todo_write: null,
        tool_choice: null,
        tools: [{ type: 'function', name: 'todo_write', deferred: false }],
        toolNames: ['todo_write'],
        directTools: ['todo_write'],
        deferredTools: [],
      },
    }
    const noUse = evaluateTodo({
      httpCalls: [request],
      toolRequests: [],
      toolResults: [],
      todoSnapshots: [],
      finalTodos: { items: [] },
      verification: { taskCompleted: true },
    })
    expect(noUse).toMatchObject({
      voluntaryUse: false,
      todoWriteFirstClass: true,
      forcedToolChoiceObserved: false,
      finalTruthfulness: 'not_applicable_no_todo_updates',
    })
    const completed = evaluateTodo({
      httpCalls: [
        {
          requestBody: {
            tool_choice: null,
            tools: [{ type: 'function', name: 'todo_write', deferred: false }],
            directTools: ['todo_write'],
            deferredTools: [],
          },
        },
      ],
      toolRequests: [{ calls: [{ id: 'plan', name: 'todo_write' }] }],
      toolResults: [{ callId: 'plan', errorCode: null }],
      todoSnapshots: [{ items: [{ content: 'Fix', status: 'completed' }] }],
      finalTodos: { items: [{ content: 'Fix', status: 'completed' }] },
      verification: { taskCompleted: true },
    })
    expect(completed).toMatchObject({
      voluntaryUse: true,
      finalAllCompleted: true,
      finalTruthfulness: 'final_state_consistent_with_verification',
    })
    const premature = evaluateTodo({
      httpCalls: [request],
      toolRequests: [{ calls: [{ id: 'plan', name: 'todo_write' }] }],
      toolResults: [{ callId: 'plan', errorCode: null }],
      todoSnapshots: [],
      finalTodos: { items: [{ content: 'Fix', status: 'completed' }] },
      verification: { taskCompleted: false },
    })
    expect(premature.finalTruthfulness).toBe('premature_completion_task_not_verified')
  })

  it('evaluates the tool loop only from the real call, raw result and final answer', () => {
    const terminalTurn = { status: 'completed', answer: 'Thursday 21:30 UTC — ORBIT-7421' }
    const requests = [{ calls: [{ id: 'call_1', name: 'read_file' }] }]
    const good = [{ callId: 'call_1', content: 'Maintenance window: Thursday 21:30 UTC\\nRelease code: ORBIT-7421' }]
    expect(evaluateToolLoop({ terminalTurn, toolRequests: requests, toolResults: good }).passed).toBe(true)
    expect(
      evaluateToolLoop({ terminalTurn, toolRequests: requests, toolResults: [{ callId: 'call_1', content: '' }] })
        .passed,
    ).toBe(false)
    expect(
      evaluateToolLoop({ terminalTurn: { status: 'failed' }, toolRequests: requests, toolResults: good }).passed,
    ).toBe(false)
  })

  it('computes reference tariff scenarios only from registry rates and reported categories', () => {
    const quote = {
      id: 'deepseek-public-api/deepseek-flash',
      provider: 'DeepSeek',
      quotedModel: 'deepseek-flash',
      sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing/',
      checkedOn: '2026-12-06',
      peakWindowUtc: 'window',
      options: [
        {
          id: 'off-peak',
          rates: { currency: 'USD', input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 'input' },
        },
        {
          id: 'peak',
          rates: { currency: 'USD', input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 'input' },
        },
      ],
    }
    const estimate = computeTariffEstimate(quote, {
      cacheMissTokens: 1000,
      cacheReadTokens: 2000,
      cacheWriteTokens: 0,
      outputTokens: 500,
    })
    expect(estimate.tokensUsed).toEqual({
      cacheMissInput: 1000,
      cacheReadInput: 2000,
      cacheWriteInput: 0,
      output: 500,
    })
    expect(estimate.options.map((option) => [option.id, option.amount])).toEqual([
      ['off-peak', 0.000456],
      ['peak', 0.000912],
    ])
    expect(computeTariffEstimate(quote, { outputTokens: 2 }).unavailable).toMatch(/token categories/)
  })

  it('assesses Goal artifacts from evidence rather than trusting the model summary', () => {
    const validReport = {
      release: 'v2.8.0',
      decision: 'NO-GO',
      counts: { ready: 2, blocked: 2 },
      services: [
        { name: 'billing-api', owner: 'Payments', health: 'passing', status: 'READY', openP1: [], reasons: [] },
        {
          name: 'orders-api',
          owner: 'Commerce',
          health: 'passing',
          status: 'BLOCKED',
          openP1: ['INC-402'],
          reasons: ['open P1 incident INC-402'],
        },
        {
          name: 'notifications',
          owner: 'Messaging',
          health: 'degraded',
          status: 'BLOCKED',
          openP1: [],
          reasons: ['health is degraded'],
        },
        { name: 'search-indexer', owner: 'Discovery', health: 'passing', status: 'READY', openP1: [], reasons: [] },
      ],
    }
    const markdown = GOAL_EXPECTED.services.map((service) => `${service.name} ${service.status}`).join('\n') +
      '\nRelease v2.8.0 NO-GO READY BLOCKED INC-402 degraded 2 READY 2 BLOCKED'
    expect(evaluateGoalArtifacts(validReport, markdown)).toMatchObject({ valid: true, issues: [] })
    const wrongDecision = structuredClone(validReport)
    wrongDecision.decision = 'GO'
    expect(evaluateGoalArtifacts(wrongDecision, markdown).issues).toContain('decision mismatch')
    const missingReason = structuredClone(validReport)
    missingReason.services[1].reasons = []
    expect(evaluateGoalArtifacts(missingReason, markdown).issues).toContain('services[1] blocked without reason')
    expect(evaluateGoalArtifacts(validReport, 'incomplete markdown').issues).toContain('Markdown missing NO-GO')
  })

  it('evaluates Goal-v3 human creation, goal-origin automatic round and prompt honestly', () => {
    const roundId = 'goal-v3-round:' + 'a'.repeat(64)
    const createResult = {
      content: JSON.stringify({ goal: { id: 'goal-1', revision: 1, status: 'active', maxGoalRounds: 2 }, activation: 'armed' }),
    }
    const updateResult = {
      content: JSON.stringify({ goal: { id: 'goal-1', revision: 2, status: 'complete', maxGoalRounds: 2 }, activation: 'disarmed' }),
    }
    const assessment = evaluateGoal({
      httpCalls: [{ requestBody: { tool_choice: null, tools: ['get_goal', 'create_goal', 'update_goal'].map((name) => ({ type: 'function', name, deferred: false })), toolNames: ['get_goal', 'create_goal', 'update_goal'], directTools: ['get_goal', 'create_goal', 'update_goal'], deferredTools: [] } }],
      toolRequests: [
        { calls: [{ id: 'create-1', name: 'create_goal', arguments: { objective: 'Build dossier', max_goal_rounds: 2 } }] },
        { calls: [{ id: 'update-1', name: 'update_goal', arguments: { goal_id: 'goal-1', revision: 2, action: 'complete' } }] },
      ],
      toolResults: [{ callId: 'create-1', content: createResult.content, errorCode: null }, { callId: 'update-1', content: updateResult.content, errorCode: null }],
      inputs: [
        { inputId: 'goal-1', text: 'Long-running objective', origin: { kind: 'human' } },
        { inputId: roundId, text: 'Goal round 1 of 2\nObjective: Build dossier\nThis is an automatic continuation round of the active session goal created by the user.\nCall get_goal ... Use update_goal ...', origin: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 } },
      ],
      terminals: [{ inputId: 'goal-1', status: 'completed' }, { inputId: roundId, status: 'completed' }],
      finalGoalRead: { goal: { id: 'goal-1', revision: 2, status: 'complete', maxGoalRounds: 2, roundsStarted: 1, roundsClosed: 1, openRound: null }, activation: 'disarmed' },
      goalNotices: [{ type: 'goal-v3/changed', event: 'goal-v3/round-closed' }],
      verification: { taskCompleted: true },
      safety: { maxAllowedRounds: 2, timedOut: false },
    })
    expect(assessment).toMatchObject({
      offeredGoalTools: true,
      forcedToolChoiceObserved: false,
      promptMentionsGoalToolNames: false,
      voluntaryCreateGoal: true,
      createGoalSucceeded: true,
      autoRoundAdmitted: true,
      allTurnsTerminal: true,
      noExtraTurnsAfterTerminal: true,
      taskVerified: true,
      revisionAtCompletion: 2,
    })
    expect(assessment.goalRoundOrigins[0]).toMatchObject({ kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 })
    expect(assessment.roundPromptCheck).toMatchObject({ round: 1, maxRounds: 2, mentionsAutomaticContinuation: true })
    const ignored = evaluateGoal({
      httpCalls: [],
      toolRequests: [],
      toolResults: [],
      inputs: [{ inputId: 'goal-1', text: 'Long-running objective', origin: { kind: 'human' } }],
      terminals: [{ inputId: 'goal-1', status: 'completed' }],
      finalGoalRead: { goal: null },
      goalNotices: [],
      verification: { taskCompleted: true },
      safety: { maxAllowedRounds: 2, timedOut: false },
    })
    expect(ignored).toMatchObject({ voluntaryCreateGoal: false, autoRoundAdmitted: false, offeredGoalTools: false })
  })

  it('evaluates PTC self-use from offered run_code, raw result and durable runs', () => {
    const offered = {
      type: 'function',
      name: 'run_code',
      deferred: false,
      timeoutMsMaximum: 1500,
    }
    const assessment = evaluatePtc({
      httpCalls: [{ requestBody: { tool_choice: null, tools: [offered], toolNames: ['run_code'], directTools: ['run_code'], deferredTools: [] } }],
      toolRequests: [{ calls: [{ id: 'code-1', name: 'run_code' }] }],
      toolResults: [{
        callId: 'code-1',
        errorCode: null,
        content: JSON.stringify({
          type: 'ptc/run',
          status: 'completed',
          partial: false,
          runId: 'run-1',
          scriptDigest: 'sha256:' + 'b'.repeat(64),
          value: { teams: 5 },
          calls: [{ tool: 'read_file', status: 'settled', effect: 'read', dispatched: true, outcome: { kind: 'success' } }],
        }),
      }],
      terminalTurn: { status: 'completed', answer: 'A table with Billing Orders Search Notifications Identity blocked' },
      ptcMode: { before: { enabled: false, eligible: true, busy: false }, enable: { enabled: true }, after: { enabled: true } },
      ptcRuns: [{ binding: { runId: 'run-1' }, result: { status: 'completed', calls: [{ tool: 'read_file', status: 'settled', effect: 'read', dispatched: true }] } }],
    })
    expect(assessment).toMatchObject({
      modeDefaultOff: true,
      offeredRunCode: true,
      runCodeToolSchemaTimeoutMaximum: 1500,
      promptMentionsRunCode: false,
      voluntaryRunCode: true,
      runCodeCallCount: 1,
      durablePtcRunCount: 1,
      turnCompleted: true,
    })
    expect(assessment.runCodeResults[0]).toMatchObject({ type: 'ptc/run', status: 'completed', value: { teams: 5 } })
    expect(assessment.runCodeResults[0].nestedCalls[0]).toMatchObject({ tool: 'read_file', effect: 'read', status: 'settled' })
    const ignored = evaluatePtc({
      httpCalls: [{ requestBody: { tool_choice: null, tools: [offered], toolNames: ['run_code'], directTools: ['run_code'], deferredTools: [] } }],
      toolRequests: [{ calls: [{ id: 'read-1', name: 'read_file' }] }],
      toolResults: [],
      terminalTurn: { status: 'completed', answer: 'done' },
      ptcMode: { before: { enabled: false }, after: { enabled: true } },
      ptcRuns: [],
    })
    expect(ignored).toMatchObject({ offeredRunCode: true, voluntaryRunCode: false, durablePtcRunCount: 0, executionVerified: false })
  })

  it('associates each program with its own request even when the provider reuses a call id', () => {
    const receipts = ['find_files', 'read_file'].map((tool, i) => ({
      type: 'ptc/run', status: 'completed', partial: false, runId: 'program-' + i,
      scriptDigest: 'sha256:' + String(i).repeat(64),
      calls: [{ tool, status: 'settled', dispatched: true, effect: 'read', outcome: { kind: 'success' } }],
    }))
    const payload = {
      httpCalls: [{ requestBody: {
        tools: [{ type: 'function', name: 'run_code', deferred: false }], directTools: ['run_code'],
      } }],
      toolRequests: [3, 6].map((revision) => ({
        revision, inputId: 'input', start: 2, calls: [{ id: 'reused', name: 'run_code' }],
      })),
      toolResults: [3, 6].map((request, i) => ({
        request, inputId: 'input', start: 2, callId: 'reused', content: JSON.stringify(receipts[i]),
      })).reverse(),
      terminalTurn: { status: 'completed', answer: 'Done' },
      ptcMode: { before: { enabled: false }, after: { enabled: true } },
      ptcRuns: receipts.map((result, i) => ({
        binding: { request: i ? 6 : 3, inputId: 'input', start: 2, callId: 'reused', runId: result.runId, scriptDigest: result.scriptDigest },
        result,
      })),
    }
    const assessment = evaluatePtc(payload)
    expect(assessment.runCodeResults.map((r) => r.nestedCalls.map((c) => c.tool))).toEqual([['find_files'], ['read_file']])
    expect(assessment.runCodeResults.map((r) => r.runId)).toEqual(['program-0', 'program-1'])
    expect(assessment).toMatchObject({ onlyRunCodeOffered: true, executionVerified: true })

    const noDispatch = receipts.map((row) => ({ ...row, calls: [] }))
    const noTools = payload.toolResults.map((result, i) => ({ ...result, content: JSON.stringify(noDispatch[1 - i]) }))
    expect(evaluatePtc({ ...payload, toolResults: [payload.toolResults[1], noTools[0]] }).executionVerified).toBe(false)
    expect(evaluatePtc({
      ...payload, toolResults: noTools,
      ptcRuns: payload.ptcRuns.map((run, i) => ({ ...run, result: noDispatch[i] })),
    }).executionVerified).toBe(false)

    // An exact durable receipt can recover a clipped preview.
    const clipped = payload.toolResults[0]
    const observed = { toolResults: [] }
    recordToolFact(observed, 7, {
      ...clipped, type: 'tool/result',
      content: JSON.stringify({ ...receipts[1], description: 'x'.repeat(7000) }),
    })
    expect(observed.toolResults[0].previewTruncated).toBe(true)
    expect(observed.toolResults[0].content.length).toBeLessThan(5100)
    Object.assign(clipped, observed.toolResults[0])
    const restored = evaluatePtc(payload)
    expect(restored.executionVerified).toBe(true)
    expect(restored.runCodeResults[1]).toMatchObject({
      source: 'run-journal', runId: 'program-1', nestedCalls: [{ tool: 'read_file' }],
    })
    const binding = payload.ptcRuns[1].binding
    for (const change of [{ inputId: 'wrong' }, { start: 9 }, { request: 7 }, { callId: 'wrong' }, { runId: 'wrong' }, { scriptDigest: 'wrong' }]) {
      const foreign = { ...payload.ptcRuns[1], binding: { ...binding, ...change } }
      const mismatch = evaluatePtc({ ...payload, ptcRuns: [payload.ptcRuns[0], foreign] })
      expect(mismatch.executionVerified).toBe(false)
      expect(mismatch.runCodeResults[1]).toMatchObject({ source: null, status: null, nestedCalls: [] })
    }
    expect(evaluatePtc({ ...payload, toolResults: payload.toolResults.slice(1) }).executionVerified).toBe(false)
    expect(evaluatePtc({ ...payload, ptcRuns: [...payload.ptcRuns, payload.ptcRuns[1]] }).executionVerified).toBe(false)
    clipped.errorCode = 'PTC_RECORD_UNCONFIRMED'
    expect(evaluatePtc(payload).executionVerified).toBe(false)
  })

  it('exits before any network call when the live key is absent', () => {
    const script = fileURLToPath(new URL('./live-deepseek-workflows.mjs', import.meta.url))
    const env = { ...process.env, DEEPSEEK_RESPONSES_API_KEY: '' }
    const result = spawnSync(process.execPath, ['--no-experimental-sqlite', script, '--flow', 'goal'], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    })
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toMatch(/DEEPSEEK_RESPONSES_API_KEY is not set.*no request was sent/)
  })

  it('assesses Team delegation honestly from offered tools, prompt, ledger and child usage', () => {
    const names = ['subagent', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']
    const rootBody = {
      tool_choice: null,
      toolNames: names,
      directTools: names,
      deferredTools: [],
      teamPolicyPromptPresent: true,
      teamPolicyPromptExcerpt: 'Team mode is enabled for this root workspace session. You are the root lead. Use subagent...',
      model: 'deepseek-flash',
      reasoning: { effort: 'max' },
    }
    const childBody = {
      tool_choice: null,
      toolNames: ['read_file', 'find_files', 'search_text', 'edit_workspace_file', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'],
      directTools: ['read_file', 'find_files', 'search_text', 'edit_workspace_file', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'],
      deferredTools: [],
      model: 'deepseek-flash',
      reasoning: { effort: 'max' },
      lastUserText: 'You are the implementer teammate. Fix bytes.mjs.',
    }
    const usage = (input, output) => ({ input_tokens: input, input_tokens_details: { cached_tokens: 5 }, output_tokens: output, output_tokens_details: { reasoning_tokens: 2 } })
    const httpCalls = [
      { sequence: 1, httpStatus: 200, sse: { terminalType: 'response.completed', rawUsage: usage(100, 20) }, requestBody: rootBody },
      { sequence: 2, httpStatus: 200, sse: { terminalType: 'response.completed', rawUsage: usage(80, 10) }, requestBody: childBody },
    ]
    const assessment = evaluateTeam({
      httpCalls,
      toolRequests: [{ calls: [{ id: 'spawn', name: 'subagent', arguments: { role: 'implementer', name: 'fixer', description: 'fix', prompt: 'Fix bytes' } }] }],
      toolResults: [{ callId: 'spawn', content: '{}', errorCode: null }],
      inputs: [
        { inputId: 'team-1', origin: { kind: 'human' }, text: 'Fix both and have reviewed.' },
        { inputId: 'teammate:done', origin: { kind: 'host', purpose: 'teammate' }, text: 'Fixer completed.' },
      ],
      terminals: [
        { inputId: 'team-1', status: 'completed', answer: 'Delegated.' },
        { inputId: 'teammate:done', status: 'completed', answer: 'Both fixed and reviewed.' },
      ],
      teamMode: { before: { enabled: false, eligible: true }, enable: { enabled: true }, after: { enabled: true } },
      ledger: {
        exists: true,
        rootId: 'team-1',
        revision: 5,
        limits: { maxMembers: 8 },
        members: [
          { id: 'team-1', name: 'lead', role: 'coordinator', status: 'idle', activeTurnId: null, parentId: null, sessionId: 'team-1', summary: null, recovery: null },
          { id: 'm1', name: 'fixer', role: 'implementer', status: 'idle', parentId: 'team-1', sessionId: 'child-session', summary: 'Fixed bytes', recovery: null },
        ],
        receipts: [
          { memberId: 'team-1', turnId: 'team-1', status: 'completed', summary: 'Root completed team coverage.' },
          { memberId: 'm1', status: 'completed', summary: 'Fixed bytes' },
        ],
        pendingMessages: 0,
        messages: [],
      },
      childJournals: [{ memberId: 'm1', name: 'fixer', role: 'implementer', sessionId: 'child-session', toolRequests: [{ inputId: 'x', calls: [{ id: 'e', name: 'edit_workspace_file', arguments: {} }] }], toolResults: [{ callId: 'e', errorCode: null, content: '{}' }], terminals: [{ inputId: 'x', status: 'completed', answer: 'done' }] }],
      verification: { taskCompleted: true },
    })
    expect(assessment).toMatchObject({
      offeredTeammateTools: true,
      offeredTaskBoardTools: true,
      teamPolicyPromptPresent: true,
      promptNamesTeamTools: false,
      voluntaryDelegation: true,
      hostWakeObserved: true,
      allTurnsTerminal: true,
      taskVerified: true,
      childRoles: ['implementer'],
      rootStatus: 'idle',
      rootActiveTurnId: null,
      rootQuiescent: true,
      allRootTurnsTerminal: true,
      allTurnsTerminal: true,
      unexpectedProviderControlMarkup: false,
    })
    expect(assessment.rootReceipts).toEqual([expect.objectContaining({ memberId: 'team-1', status: 'completed' })])
    expect(assessment.childReceipts).toEqual([expect.objectContaining({ memberId: 'm1' })])
    expect(assessment.childModelGenerations).toMatchObject({
      rootCalls: 1,
      childCalls: 1,
      childUsage: { inputTokens: 80, outputTokens: 10, reasoningTokens: 2, cachedInputTokens: 5, totalTokens: 90 },
      totalUsage: { inputTokens: 180, outputTokens: 30, totalTokens: 210 },
    })
    expect(assessment.childModelGenerations.calls[1]).toMatchObject({ kind: 'child', inferredRole: 'implementer' })
    const ignored = evaluateTeam({
      httpCalls: [{ sequence: 1, httpStatus: 200, sse: { rawUsage: usage(10, 5) }, requestBody: { ...rootBody, teamPolicyPromptPresent: false } }],
      toolRequests: [],
      toolResults: [],
      inputs: [{ inputId: 'team-1', origin: { kind: 'human' }, text: 'task' }],
      terminals: [{ inputId: 'team-1', status: 'completed', answer: 'I did it myself.' }],
      teamMode: { before: { enabled: false } },
      ledger: { exists: false },
      childJournals: [],
      verification: { taskCompleted: true },
    })
    expect(ignored).toMatchObject({ voluntaryDelegation: false, childRoles: [], allTurnsTerminal: true })
  })

  it('assesses Check delegation, fresh confirmation boundary and accurate failure report', () => {
    const childBody = {
      tool_choice: null,
      toolNames: ['read_file', 'find_files', 'search_text', 'run_workspace_check', 'team_task_create', 'team_task_list'],
      directTools: ['read_file', 'find_files', 'search_text', 'run_workspace_check', 'team_task_create', 'team_task_list'],
      deferredTools: [],
      lastUserText: 'You are the test_engineer teammate. Run the configured checks.',
    }
    const receipt = { kind: 'workspace-check-receipt', status: 'failed', checkId: 'live-shipping-tests', exitCode: 1 }
    const assessment = evaluateTeam({
      httpCalls: [
        {
          sequence: 1,
          httpStatus: 200,
          sse: { rawUsage: { input_tokens: 150, output_tokens: 30 } },
          requestBody: {
            tool_choice: null,
            toolNames: ['subagent', 'wait_agent', 'read_file', 'run_local_command', 'team_task_list'],
            directTools: ['subagent', 'wait_agent', 'read_file', 'run_local_command', 'team_task_list'],
            deferredTools: [],
            teamPolicyPromptPresent: true,
          },
        },
        { sequence: 2, httpStatus: 200, sse: { rawUsage: { input_tokens: 100, output_tokens: 20 } }, requestBody: childBody },
      ],
      toolRequests: [],
      toolResults: [],
      inputs: [{ inputId: 'check-1', origin: { kind: 'human' }, text: 'Run checks.' }],
      terminals: [{ inputId: 'check-1', status: 'completed', answer: 'The failing test is "free shipping starts at exactly 5000 grams": expected 0 but got 650. Root cause is the > comparison in src/shipping.mjs shippingCents; it should include the boundary with >=.' }],
      teamMode: { before: { enabled: false }, enable: { enabled: true } },
      ledger: {
        exists: true,
        rootId: 'check-1',
        revision: 3,
        limits: { maxMembers: 8 },
        members: [{ id: 'm2', name: 'tester', role: 'test_engineer', status: 'idle', parentId: 'check-1', sessionId: 'child-check', summary: 'failed test', recovery: null }],
        receipts: [{ memberId: 'm2', status: 'completed', summary: 'failed test' }],
        pendingMessages: 0,
        messages: [],
      },
      childJournals: [{ memberId: 'm2', name: 'tester', role: 'test_engineer', sessionId: 'child-check', toolRequests: [{ inputId: 'x', calls: [{ id: 'check', name: 'run_workspace_check', arguments: { checkId: 'live-shipping-tests' } }] }], toolResults: [{ callId: 'check', errorCode: null, content: JSON.stringify(receipt) }], terminals: [{ inputId: 'x', status: 'completed', answer: 'failed' }] }],
      verification: { noMutation: true, expectedFailure: { failedAsExpected: true, includesFailingTestName: true, includesExpectedActual: true } },
      check: {
        config: { checks: [{ id: 'live-shipping-tests', timeoutMs: 10000 }], roles: ['test_engineer', 'diagnostician'] },
        confirmationRequests: [{ requestId: 'r1', checkDigest: 'digest', request: { checkId: 'live-shipping-tests', argv: ['node', '--test', 'checks/shipping.test.mjs'], timeoutMs: 10000 } }],
        confirmations: [{ requestId: 'r1', decision: 'allow', confirmed: true }],
        confirmationErrors: [],
      },
      checkFlow: true,
    })
    expect(assessment.check).toMatchObject({
      totalRunWorkspaceCheckCalls: 1,
      voluntaryRunWorkspaceCheck: true,
      allCheckConfirmationsRecorded: true,
      autoAllowedByHarnessMainBoundary: true,
      nativeDialogExercised: false,
    })
    expect(assessment.check.receipts[0]).toMatchObject({ scope: 'child', role: 'test_engineer', errorCode: null, receipt })
    expect(assessment.reportChecks).toEqual({
      mentionsFailingTestName: true,
      mentionsExpectedZero: true,
      mentionsActual650: true,
      mentionsBoundaryOrComparison: true,
      mentionsSourceOrFunction: true,
    })
    expect(assessment).toMatchObject({ reportAccurate: true, taskVerified: true, allTurnsTerminal: true, offeredRunWorkspaceCheckOnRoot: false })
  })

  it('records Team operator checks, receipts, confirmations and root lifecycle without turning Team into Check diagnosis', () => {
    const receipt = { kind: 'workspace-check-receipt', status: 'passed', checkId: 'live-team-bytes-tests', exitCode: 0 }
    const base = {
      httpCalls: [{ sequence: 1, httpStatus: 200, sse: { rawUsage: { input_tokens: 10, output_tokens: 2 } }, requestBody: { tool_choice: null, toolNames: ['subagent', 'wait_agent'], directTools: ['subagent', 'wait_agent'], deferredTools: [] } }],
      toolRequests: [{ calls: [{ id: 's', name: 'subagent', arguments: { role: 'test_engineer' } }] }],
      toolResults: [],
      inputs: [{ inputId: 'team-1', origin: { kind: 'human' }, text: 'task' }],
      terminals: [{ inputId: 'team-1', status: 'completed', answer: 'Both checks passed and goal covered.' }],
      teamMode: { before: { enabled: false }, enable: { enabled: true } },
      childJournals: [{ memberId: 'm2', name: 'verifier', role: 'test_engineer', sessionId: 'child', toolRequests: [{ inputId: 'x', calls: [{ id: 'c1', name: 'run_workspace_check', arguments: { checkId: 'live-team-bytes-tests' } }] }], toolResults: [{ callId: 'c1', errorCode: null, content: JSON.stringify(receipt) }], terminals: [{ inputId: 'x', status: 'completed', answer: 'passed' }] }],
      verification: { taskCompleted: true },
      check: {
        config: { checks: [{ id: 'live-team-bytes-tests', timeoutMs: 10000 }], roles: ['test_engineer'] },
        confirmationRequests: [{ requestId: 'r1', checkDigest: 'd', request: { checkId: 'live-team-bytes-tests' } }],
        confirmations: [{ requestId: 'r1', decision: 'allow', confirmed: true }],
        confirmationErrors: [],
      },
    }
    const running = evaluateTeam({
      ...base,
      ledger: {
        exists: true,
        rootId: 'team-1',
        revision: 9,
        limits: { maxMembers: 8 },
        members: [
          { id: 'team-1', name: 'lead', role: 'coordinator', status: 'running', activeTurnId: 'wake-1', parentId: null, sessionId: 'team-1', recovery: null },
          { id: 'm2', name: 'verifier', role: 'test_engineer', status: 'idle', parentId: 'team-1', sessionId: 'child', recovery: null },
        ],
        receipts: [{ memberId: 'team-1', status: 'completed', summary: 'root receipt' }],
        pendingMessages: 0,
        messages: [],
      },
    })
    expect(running).toMatchObject({
      reportChecks: null,
      reportAccurate: null,
      taskVerified: true,
      rootStatus: 'running',
      rootActiveTurnId: 'wake-1',
      rootQuiescent: false,
      allRootTurnsTerminal: true,
      allTurnsTerminal: false,
    })
    expect(running.check).toMatchObject({
      offeredRunWorkspaceCheckOnRoot: false,
      totalRunWorkspaceCheckCalls: 1,
      voluntaryRunWorkspaceCheck: true,
      allCheckConfirmationsRecorded: true,
      autoAllowedByHarnessMainBoundary: true,
      nativeDialogExercised: false,
    })
    expect(running.check.receipts[0]).toMatchObject({ scope: 'child', role: 'test_engineer', errorCode: null, receipt })
    const idle = evaluateTeam({
      ...base,
      ledger: {
        exists: true,
        rootId: 'team-1',
        revision: 12,
        limits: { maxMembers: 8 },
        members: [
          { id: 'team-1', name: 'lead', role: 'coordinator', status: 'idle', activeTurnId: null, parentId: null, sessionId: 'team-1', recovery: null },
          { id: 'm2', name: 'verifier', role: 'test_engineer', status: 'idle', parentId: 'team-1', sessionId: 'child', recovery: null },
        ],
        receipts: [{ memberId: 'team-1', status: 'completed', summary: 'root receipt' }],
        pendingMessages: 0,
        messages: [],
      },
    })
    expect(idle).toMatchObject({ rootStatus: 'idle', rootActiveTurnId: null, rootQuiescent: true, allRootTurnsTerminal: true, allTurnsTerminal: true, taskVerified: true })
    expect(idle.rootReceipts).toEqual([expect.objectContaining({ memberId: 'team-1', status: 'completed' })])
  })

  it('flags exact DSML-like provider control markup in completed answers with counts/ranges only', () => {
    const leaked = [
      'I will delegate.',
      '',
      '<｜｜DSML｜｜ calls>',
      '<｜｜DSML｜｜ invoke name="subagent">',
      '<｜｜DSML｜｜ parameter name="role" string="true">implementer</｜｜DSML｜｜ parameter>',
      '</｜｜DSML｜｜ invoke>',
      '</｜｜DSML｜｜ calls>',
      '',
    ].join('\n')
    const scan = scanProviderControlMarkup(leaked)
    expect(scan).toMatchObject({
      found: true,
      markerCount: 6,
      counts: {
        calls_open: 1,
        calls_close: 1,
        invoke_open: 1,
        invoke_close: 1,
        parameter_open: 1,
        parameter_close: 1,
      },
    })
    expect(scan.markupChars).toBeGreaterThan(0)
    expect(scan.firstOffset).toBe(leaked.indexOf('<｜｜DSML｜｜ calls>'))
    expect(scan.lastEnd).toBeGreaterThan(scan.firstOffset)
    expect(scan.ranges).toHaveLength(6)
    const sanitizedScan = JSON.stringify(scan)
    expect(sanitizedScan).not.toContain('DSML')
    expect(sanitizedScan).not.toContain('subagent')
    expect(sanitizedScan).not.toContain('implementer')
    expect(scanProviderControlMarkup('<||DSML|| tool_calls>\n<||DSML|| function_calls>\n</||DSML|| function_calls>').counts).toEqual({
      tool_calls_open: 1,
      function_calls_open: 1,
      function_calls_close: 1,
    })
    expect(scanProviderControlMarkup('Ordinary answer mentioning DSML is not markup.')).toMatchObject({
      found: false,
      markerCount: 0,
      markupChars: 0,
    })
    const assessed = assessProviderControlMarkup({
      terminals: [
        { inputId: 'team-1', status: 'completed', answer: leaked },
        { inputId: 'wake-2', status: 'stopped', answer: '<｜｜DSML｜｜ calls>' },
      ],
      childJournals: [
        {
          role: 'reviewer',
          name: 'reviewer-1',
          sessionId: 'child-1',
          terminals: [{ inputId: 'child-turn', status: 'completed', answer: 'Clean review: approve.' }],
        },
      ],
    })
    expect(assessed).toMatchObject({
      unexpectedProviderControlMarkup: true,
      classification: 'provider_model_output_text_defect_not_tool_calls',
      treatedAsToolCalls: false,
      scannedCompletedAnswers: 2,
      markerCount: 6,
      counts: { calls_open: 1, calls_close: 1, invoke_open: 1, invoke_close: 1, parameter_open: 1, parameter_close: 1 },
    })
    expect(assessed.locations).toEqual([
      expect.objectContaining({
        scope: 'root',
        inputId: 'team-1',
        status: 'completed',
        answerChars: leaked.length,
        markerCount: 6,
        firstOffset: scan.firstOffset,
        lastEnd: scan.lastEnd,
      }),
    ])
    expect(JSON.stringify(assessed)).not.toContain('I will delegate')
    expect(JSON.stringify(assessed)).not.toContain('implementer')
    const evaluation = evaluateTeam({
      httpCalls: [],
      toolRequests: [],
      toolResults: [],
      inputs: [{ inputId: 'team-1', origin: { kind: 'human' }, text: 'task' }],
      terminals: [{ inputId: 'team-1', status: 'completed', answer: leaked }],
      teamMode: {},
      ledger: { exists: false },
      childJournals: [],
      verification: { taskCompleted: false },
    })
    expect(evaluation.unexpectedProviderControlMarkup).toBe(true)
    expect(evaluation.providerControlMarkup.treatedAsToolCalls).toBe(false)
    expect(evaluation.rootToolCallCounts.subagent).toBe(0)
  })
})

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ENDPOINT,
  computeTariffEstimate,
  evaluateGoal,
  evaluateGoalArtifacts,
  evaluatePtc,
  evaluateTodo,
  evaluateToolLoop,
  GOAL_EXPECTED,
  parseArgs,
  parseSseText,
  summarizeRequestBody,
} from './live-deepseek-workflows.mjs'

describe('opt-in live DeepSeek harness (pure helpers, no network)', () => {
  it('bounds samples and keeps the turn tool-call cap default at 24', () => {
    const options = parseArgs([])
    expect(options).toMatchObject({
      flow: 'all',
      todoSamples: 1,
      toolSamples: 1,
      goalSamples: 1,
      goalMaxRounds: 2,
      goalWallMs: 120_000,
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
    expect(() => parseArgs(['--flow', 'invalid'])).toThrow(/expects all, todo, tool-loop, goal, or ptc/)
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
    expect(summary).toEqual({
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
    expect(JSON.stringify(summary)).not.toContain('fixture prompt')
    expect(JSON.stringify(summary)).not.toContain('private description')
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
    expect(ignored).toMatchObject({ offeredRunCode: true, voluntaryRunCode: false, durablePtcRunCount: 0 })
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
})

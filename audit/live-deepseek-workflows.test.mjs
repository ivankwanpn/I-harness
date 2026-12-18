import { describe, expect, it } from 'vitest'
import {
  ENDPOINT,
  computeTariffEstimate,
  evaluateTodo,
  evaluateToolLoop,
  parseArgs,
  parseSseText,
  summarizeRequestBody,
} from './live-deepseek-workflows.mjs'

describe('opt-in live DeepSeek harness (pure helpers, no network)', () => {
  it('bounds samples and keeps the turn tool-call cap default at 24', () => {
    const options = parseArgs([])
    expect(options).toMatchObject({ flow: 'all', todoSamples: 1, toolSamples: 1, maxToolCalls: 24 })
    expect(() => parseArgs(['--todo-samples', '4'])).toThrow(/between 1 and 3/)
    expect(() => parseArgs(['--unknown'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--flow', 'goal'])).toThrow(/expects all, todo, or tool-loop/)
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
})

import { expect, it } from 'vitest'
import { turnUsage, agentTurnRecords, agentUsageDetails, teamUsageDetails } from '../src/teammate-usage.mjs'
import { summarizeTeammateTurn } from '../src/teammates-actor-host.mjs'

const route = { protocol: 'openai-responses', model: 'lab', profile: 'qa' }
const receipt = (sessionId, inputTokens, outputTokens, extra = {}) => ({
  version: 1, ...route, sessionId, inputId:'same', start:2, step:2, purpose:'turn', outcome:'end',
  attempts:[{ inputTokens, outputTokens, inputTokenSemantics:'includes-cache' }], ...extra,
})
const logs = rows => ({visit: async fn => rows.forEach(fn)})
const history = {
  inputs:[{status:'completed',inputId:'same',start:2}],
  headRevision:3, entryAt: i => ({record:{fact:{type:i === 3 ? 'turn/end' : 'input/admitted',inputId:'same',start:2}}}),
}
const records = (id, ...rows) => agentTurnRecords(logs(rows),id,history)
const priced = [{...route,billing:'api',rates:{currency:'USD',input:1,cacheRead:0.1,cacheWrite:'input',output:3}}]

it('keeps a recovered request as an unpriced subtotal until its rejected original is accounted for', async () => {
  const attempts = [{ inputTokens: 1000, outputTokens: 20, cacheReadTokens: 400,
    cacheCreationTokens: 0, inputTokenSemantics: 'includes-cache' }]
  const retry = receipt('A', 0, 0, { contextRetry: 1, attempts, inputComparison: { version: 1, tools: 4, messages: 9 } })
  const rejected = receipt('A', 0, 0, { outcome: 'failed', attempts })
  const partial = await records('A', retry)
  const usage = agentUsageDetails(partial, priced)
  const team = teamUsageDetails([{ memberId: 'lead', isRoot: true, records: partial }], priced)
  for (const summary of [usage, usage.turns[0], team, team.byAgent[0]])
    expect(summary).toMatchObject({ attempts: 1, complete: false, knownTotalTokens: 1020, estimatedCosts: null })
  const wrongStep = await records('A', rejected, { ...retry, step: 4 })
  expect(agentUsageDetails(wrongStep, priced)).toMatchObject({ complete: false, estimatedCosts: null })

  const restored = agentUsageDetails(await records('A', retry, rejected), priced)
  expect(restored).toMatchObject({ complete: true, attempts: 2, knownTotalTokens: 2040,
    estimatedCosts: [{ amount: 0.0014, currency: 'USD' }] })
  expect(restored.turns[0]).toMatchObject({ lastToolCount: 4, lastMessageCount: 9 })
})

it('uses the latest step when the ledger visits ordinary receipts before context retries', async () => {
  const rejected = receipt('A', 10, 1, { outcome: 'failed' })
  const retry = receipt('A', 8, 2, { contextRetry: 1, outcome: 'tools',
    inputComparison: { version: 1, tools: 4, messages: 7 } })
  const end = receipt('A', 12, 3, { step: 4, inputComparison: { version: 1, tools: 5, messages: 9 } })
  const facts = ['input/admitted', 'turn/start', 'tool/request', 'tool/result', 'turn/end']
  const multiStep = { ...history, headRevision: facts.length,
    entryAt: i => ({ record: { fact: { type: facts[i - 1], inputId: 'same', start: 2 } } }) }
  const rows = await agentTurnRecords(logs([rejected, end, retry]), 'A', multiStep)
  expect(agentUsageDetails(rows, priced).turns[0]).toMatchObject({
    complete: true, attempts: 3, knownTotalTokens: 36, lastToolCount: 5, lastMessageCount: 9,
  })
})

it('keeps member coordinates distinct, deduplicates replay, and flags a missing lead', async () => {
  const a = receipt('A',24387,1001), b = receipt('B',25433,1133)
  const members = [
    {memberId:'lead',isRoot:true},
    {memberId:'a',isRoot:false,records:await records('A',a,structuredClone(a))},
    {memberId:'b',isRoot:false,records:await records('B',b,b)},
  ]
  const team = teamUsageDetails(members, [])
  expect(team).toMatchObject({ knownInputTokens:49820,outputTokens:2134,knownTotalTokens:51954,
    complete:false,steps:2,attempts:2,cacheReadTokens:null,cacheMissTokens:null,estimatedCosts:null })
  expect(team.byAgent.map(r=>r.knownTotalTokens)).toEqual([null,25388,26566])
  expect(team.byAgent[1].complete).toBe(true)
  expect(teamUsageDetails(members.slice(1),[]).complete).toBe(false)
  await expect(records('A',a,receipt('A',1,1))).rejects.toHaveProperty('code','MODEL_USAGE_CONFLICT')
})

it('excludes other turns, stale starts and other purposes, including collisions with the current input id', async () => {
  const main = receipt('A',10,3)
  const rows = [main, {...main, inputId:'next'}, {...main,start:1}, {...main,purpose:'aside'},
    {...main,sessionId:'B'}, structuredClone(main)]
  expect(await turnUsage(logs(rows),'A','same',2)).toMatchObject({
    knownInputTokens:10,outputTokens:3,totalTokens:13,scope:'turn',steps:1,attempts:1,
  })
  expect(await turnUsage(logs([]),'A','same',2)).toBeNull()
})

it('identifies subscription usage separately from API estimates and keeps unmeasured input unknown', async () => {
  const r = receipt('A',1,1,{attempts:[{inputTokens:1000,outputTokens:20,
    cacheReadTokens:400,cacheCreationTokens:0,inputTokenSemantics:'includes-cache'}],
    inputComparison:{version:1,tools:4,messages:9}})
  const a = agentUsageDetails(await records('A',r),priced)
  expect(a).toMatchObject({billing:'api',complete:true,knownInputTokens:1000,cacheReadTokens:400,
    cacheMissTokens:600,cacheWriteTokens:0,outputTokens:20,knownTotalTokens:1020,
    estimatedCosts:[{amount:0.0007,currency:'USD'}]})
  expect(a.turns[0]).toMatchObject({lastToolCount:4,lastMessageCount:9})
  const sub = agentUsageDetails(await records('A',{...r,billingKind:'subscription'}),priced)
  expect(sub).toMatchObject({billing:'subscription',estimatedCosts:null})
  const unknown = agentUsageDetails(await records('A',{...r,attempts:[{},...r.attempts]}),priced)
  expect(unknown).toMatchObject({ complete:false,totalReports:1,attempts:2,knownTotalTokens:1020,estimatedCosts:null })
  const missing = agentUsageDetails(await records('A'),priced)
  expect(missing).toMatchObject({complete:false,knownTotalTokens:null,estimatedCosts:null,attempts:0})
})

it('keeps a useful answer in a small receipt when text contains JSON escapes and surrogate pairs', () => {
  const original = {status:'completed',answer:'🚀"\n'.repeat(500)}
  const usage = {scope:'turn',knownInputTokens:12,outputTokens:4,totalTokens:16,attempts:1,totalReports:1}
  const text = summarizeTeammateTurn(original,usage,{maxSummaryChars:320})
  expect(text.length).toBeLessThanOrEqual(320)
  const saved = JSON.parse(text)
  expect(saved.answer).toMatch(/^🚀.*…$/s)
  expect(saved.answer.isWellFormed()).toBe(true)
  expect(saved.usage.totalTokens).toBe(16)
})

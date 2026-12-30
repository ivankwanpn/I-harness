import { createPtcRunCodeTool, loadPtcQuickJsRuntime, normalizePtcConfig } from '../src/ptc-host.mjs'
import { programResultText } from '../src/ptc-registry.mjs'
import { it, expect } from 'vitest'
import { checkEvidence, turnVerification, workspaceCheckResult } from '../src/teammate-verification.mjs'
import { summarizeTeammateTurn } from '../src/teammates-actor-host.mjs'

const tool = 'run_workspace_check'
const payload = { kind: 'workspace-check-receipt', checkId: 'unit', exitCode: 0, status: 'passed',
  closeObserved: true, truncated: false, stdout: 'private log', argv: ['private argument'] }
const fact = changes => ({ content: JSON.stringify({ ...payload, ...changes }) })

it('separates rechecked versions, a concrete test entry and unknown coverage without extending summaries', () => {
  const observed = ['test/測試.test.mjs', 'docs/unused.md'].map(path => ({ path, version: 'a'.repeat(64) }))
  const argv = ['C:/Node/node.exe', '--test', './test/測試.test.mjs']
  const current = workspaceCheckResult({ ...payload, argv }, observed)
  expect(JSON.parse(current.content)).toMatchObject({ observedFileVersions: observed, checkedFiles: observed,
    testEntryPoints: ['test/測試.test.mjs'], coverage: null })
  expect(checkEvidence(tool, current)).toEqual(checkEvidence(tool, fact()))
  const result = overrides => JSON.parse(workspaceCheckResult({ ...payload, argv, ...overrides }).content)
  expect(result({status:'failed',exitCode:1})).toMatchObject({ status:'failed', exitCode:1,
    testEntryPoints:['test/測試.test.mjs'], observedFileVersions:[], coverage:null })
  expect(result({})).not.toHaveProperty('checkedFiles')
  for (const args of [['node','--test'], ['node','vitest.mjs','run'], ['other','--test','a.js'],
    ['node','--test','../outside.test.js'], ['node','--test','*.test.mjs']])
    expect(result({argv:args}).testEntryPoints).toBeNull()
  expect(result({status:'timeout', closeObserved:false}).testEntryPoints).toBeNull()
  expect(result({status:'denied', closeObserved:null, exitCode:null}).testEntryPoints).toEqual([])
  expect(result({status:'spawn-error', closeObserved:false, exitCode:null}).testEntryPoints).toEqual([])
})

it('requires actual completion, a valid receipt and complete evidence before reporting a passed check', () => {
  expect(checkEvidence('read_file', fact())).toBeUndefined()
  expect(checkEvidence(tool, fact())).toEqual({ tool, id: 'unit', status: 'passed', exitCode: 0 })
  for (const overrides of [{ exitCode: 1 },{ truncated: true },{ closeObserved: false },{ kind: 'other' },
    { status: 'timeout' },{ checkId: 'path/to/log' }])
    expect(checkEvidence(tool, fact(overrides)).status).toBe('unknown')
  expect(checkEvidence(tool, {errorCode:'TOOL_APPROVAL_DENIED'}).status).toBe('unrun')
  expect(checkEvidence(tool, fact({status:'denied',exitCode:null})).status).toBe('unrun')
  expect(checkEvidence(tool, fact({ status: 'failed', exitCode: 1, truncated: true }))).toMatchObject({
    status: 'failed', outputTruncated: true, exitCode: 1,
  })
  expect(checkEvidence(tool, fact({ truncated: true }))).toMatchObject({ status: 'unknown', outputTruncated: true })
  expect(checkEvidence(tool, fact({ status: 'cancelled', exitCode: null, closeObserved: null,
    reason: 'aborted-during-approval' })).status).toBe('unrun')
  expect(checkEvidence(tool, fact({ status: 'cancelled', exitCode: null, closeObserved: false })).status).toBe('unknown')
  expect(checkEvidence(tool, {...fact(),outcomeUnknown:true}).status).toBe('unknown')
  expect(checkEvidence(tool, {content:'incomplete'}).status).toBe('unknown')
  expect(checkEvidence(tool, fact(), { argumentsJson: '{"checkId":"different"}' }).status).toBe('unknown')
  expect(checkEvidence(tool, fact({ signal: 'SIGTERM' })).status).toBe('unknown')
  expect(checkEvidence(tool, fact({ stdoutTruncated: true })).status).toBe('unknown')
})

it('projects bounded evidence from the host and keeps private log data out of v2 reports', () => {
  const fields = { schemaVersion: 2, approvalSource: 'lead', durationMs: 152 }
  expect(checkEvidence(tool, fact(fields))).toEqual({ tool, ...fields, id: 'unit', status: 'passed', exitCode: 0 })
  for (const bad of [{ schemaVersion: 3 }, { schemaVersion: 2 }, { approvalSource: 'lead' },
    { ...fields, approvalSource: 'child' }, { ...fields, durationMs: -1 }, { ...fields, reason: 'approval-stale' }])
    expect(checkEvidence(tool, fact(bad)).status).toBe('unknown')
  for (const reason of ['approval-timeout', 'approval-stale', 'approval-cancelled', 'approval-denied', 'approval-busy', 'approval-error', 'workspace-changed']) {
    expect(checkEvidence(tool, fact({ status: 'denied', reason, exitCode: null })))
      .toEqual({ tool, schemaVersion: 2, id: 'unit', status: 'unrun', exitCode: null, reason })
  }
  const untrusted = checkEvidence(tool, fact({ ...fields, approvalSource: 'child', status: 'denied', reason: 'private log', exitCode: null }))
  expect(untrusted).toEqual({ tool, schemaVersion: 2, id: 'unit', status: 'unrun', exitCode: null })
})

it.each(['check','command'])('distinguishes a confined %s receipt from an unverified launch', kind => {
  const receipt = { kind: 'confined-snapshot-' + kind + '-receipt', [kind+'Id']:'unit',
    verdict:'passed', exitCode:0, launched:true, treeDrained:true,
    streams:{stdout:{eof:true,truncated:false},stderr:{eof:true,truncated:false}} }
  const name = 'run_confined_snapshot_' + kind
  expect(checkEvidence(name, { content: JSON.stringify(receipt) })).toEqual({
    tool:name, id:'unit', status:'passed', exitCode:0,
  })
  const unstarted = { ...receipt, verdict: 'unconfirmed', terminalReason: 'not-launched',
    launched: false, exitCode: null, streams: null }
  expect(checkEvidence(name, { content: JSON.stringify(unstarted) }).status).toBe('unrun')
  receipt.streams.stderr.truncated = true
  expect(checkEvidence(name, { content: JSON.stringify(receipt) })).toMatchObject({
    status: 'unknown', outputTruncated: true, exitCode: 0,
  })
  receipt.streams.stderr.truncated = false
  receipt.streams.stdout.eof = false
  expect(checkEvidence(name, { content: JSON.stringify(receipt) }).status).toBe('unknown')
  receipt.streams.stdout.eof = true
  receipt.treeDrained = false
  expect(checkEvidence(name, { content: JSON.stringify(receipt) }).status).toBe('unknown')
})

it('bounds receipt size and never treats missing results, prose or another turn as a passing check', () => {
  const facts = [null, {type:'turn/start'}, {type:'tool/request', start:1, inputId:'t',
    calls:Array.from({length:10},(_,i)=>({name:tool,id:String(i)}))},
    {type:'tool/result',request:2,callId:'9',...fact({status:'failed',exitCode:1})},
    {type:'turn/start'}, {type:'tool/request', start:4,inputId:'next',calls:[]}]
  const h = {headRevision:5,entryAt:i=>({record:{fact:facts[i]}})}
  const result = turnVerification(h,'t',1)
  expect(result.omitted).toBe(2)
  expect(result.checks.map(c=>c.status)).toEqual([...Array(7).fill('unknown'),'failed'])
  expect(turnVerification(h,'next',4)).toEqual({scope:'turn',checks:[],omitted:0})
  const settled = { status:'completed',answer:'all passed' }
  const summary = summarizeTeammateTurn(settled,null,{},result)
  expect(summary).not.toContain('private')
  expect(JSON.parse(summary).verification).toEqual(result)
  const tiny = summarizeTeammateTurn(settled,null,{maxSummaryChars:160},result)
  expect(tiny.length).toBeLessThanOrEqual(160)
  expect(JSON.parse(tiny)).not.toHaveProperty('verification')
})

it('reports real nested checks even when the program hides their output or throws after an effect', async () => {
  const createRuntime = await loadPtcQuickJsRuntime()
  const binding = {
    definition: {
      name: tool, description: 'Run one approved check',
      inputSchema: { type: 'object', properties: { checkId: { type: 'string' } },
        required: ['checkId'], additionalProperties: false },
    },
    effect: 'execute',
  }
  const { tool: program } = createPtcRunCodeTool({
    config: normalizePtcConfig({ mode: 'registry' }), createRuntime, tools: [], bindings: [binding],
  })
  const code = [
    'await tools.run_workspace_check({checkId:"unit"})',
    'inspect({status:"passed", checkId:"invented"})',
    'throw Error("after execution")',
  ].join('\n')
  const call = { id: 'outer', name: 'run_code', argumentsJson: JSON.stringify({ code }) }
  const signal = new AbortController().signal
  let invoked = 0
  const output = await program.execute({ code }, {
    sessionId: 'check-proof', inputId: 't', start: 1, request: 2, callId: call.id, signal, turnSignal: signal,
    invokeNestedTool: async () => {
      invoked++
      return fact({ status: 'failed', exitCode: 1 })
    },
  })
  expect(invoked).toBe(1)
  expect(output.errorCode).toBe('PTC_RUN_FAILED')
  const end = { type: 'tool/result', request: 2, callId: call.id, inputId: 't', start: 1, ...output }
  const facts = [null, { type: 'turn/start' },
    { type: 'tool/request', start: 1, inputId: 't', calls: [call] }, end]
  const history = { headRevision: 3, entryAt: i => ({ record: { fact: facts[i] } }) }
  const check = { tool, id: 'unit', status: 'failed', exitCode: 1 }
  expect(turnVerification(history, 't', 1)).toEqual({ scope: 'turn', checks: [check], omitted: 0 })
  const model = programResultText(call, end)
  expect(JSON.parse(model).calls).toEqual([{ tool, status: 'error', check }])
  expect(model).not.toContain('private')
  // A spoofed inspect value, changed script or mismatched outer call is not evidence.
  call.argumentsJson = JSON.stringify({ code: 'inspect("ok")' })
  expect(turnVerification(history, 't', 1)?.checks ?? []).toEqual([])
  expect(invoked).toBe(1)
}, 20000)

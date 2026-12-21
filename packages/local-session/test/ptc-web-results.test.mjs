import { it, expect, vi } from 'vitest'
import { savedOutputTool } from '../src/saved-outputs.mjs'
import { programResultText } from '../src/ptc-registry.mjs'
import { sessionToolCatalog } from '../src/deferred-tools.mjs'
import { fetchProvider } from '../src/search-provider.mjs'
import { DEFAULT_PTC_HOST_CONFIG } from '../src/ptc-host.mjs'
import { parseJsonValue } from '@ih-neo/ptc-protocol'

const limits = { ...DEFAULT_PTC_HOST_CONFIG.limits, maxStructuredStringLength: 163840,
  maxFrameBytes: 262144, maxOutputBytes: 196608 }
const source = content => ({ trust: 'untrusted-web-content', url: 'https://example.test/', truncated: false, content })
const request = {runId:'run-a', callId:'c1'}
function batch(size = limits, owner) {
  const turnSignal = new AbortController().signal
  const outer = { sessionId:'session', inputId:'input', start:2, turnSignal, signal:turnSignal, request:3, callId:'outer' }
  const ctx = { ...outer, nestedCall:true, outerCallId:'outer', callId:'page', signal:new AbortController().signal }
  const read = vi.fn(() => { throw Error('active reads must not access the journal') })
  const saved = savedOutputTool({ open:true, sessionId:'session', records:read },
    () => ({status:'started',start:2}), owner, size)
  saved.begin({ signal:turnSignal, start:2, inputId:'input', isActive:()=>true })
  const run = saved.web.run(outer, size)
  const get = (ref, args = {}, c = ctx) => saved.tool.execute({kind:'read',ref,...args}, c)
  return { run, ctx, get, saved, read }
}

it('keeps exact per-field and encoded JSON byte boundaries intact', () => {
  const { run } = batch()
  const overhead = Buffer.byteLength(JSON.stringify(source('')))
  const budget = limits.maxOutputBytes - overhead
  const exactBytes = '中'.repeat(Math.floor(budget / 3)) + 'a'.repeat(budget % 3)
  for (const text of ['x'.repeat(163839), 'x'.repeat(163840), exactBytes]) {
    const original = source(text)
    expect(run.present(request, original)).toBe(original)
    expect(parseJsonValue(original, limits)).toEqual(original)
  }
  for (const text of ['x'.repeat(163841), exactBytes + 'b', '\n'.repeat(98304)]) {
    const original = source(text)
    expect(() => parseJsonValue(original, limits)).toThrow()
    const page = run.present(request, original)
    expect(page).toMatchObject({sourceTruncated:false,truncated:true,reader:'read_saved_output'})
    expect(parseJsonValue(page, limits)).toEqual(page)
    expect(page.content).toBe(text.slice(0,page.nextOffset))
    expect(run.original({ tool:'web_fetch', callId:'c1', outcome:{kind:'success',value:page} }).value).toEqual(original)
    expect(run.original({ tool:'web_fetch', callId:'c1', outcome:{kind:'cancelled'} })).toBeUndefined()
  }
  run.close()
})

it.each([limits, DEFAULT_PTC_HOST_CONFIG.limits])('round trips exact untrusted text with surrogate pairs and a provider truncation flag (%#)', async size => {
  const { run, ctx, get, saved, read } = batch(size)
  const n = size === limits ? 200000 : 13000
  const text = ('🚀\n繁體"\\\t\u0000').repeat(Math.floor(n/8)).slice(0,n).toWellFormed()
  const page = run.present(request, { ...source(text), truncated:true })
  expect(page.sourceTruncated).toBe(true)
  expect(page.content.isWellFormed()).toBe(true)
  expect(page.ref).toMatch(/^ptc-web\./)
  const pieces = [page.content]
  let next = page.nextOffset
  while (next != null) {
    const reply = JSON.parse((await get(page.ref,{offset:next})).content)
    expect(reply.offset).toBe(next)
    expect(reply.sourceTruncated).toBe(true)
    expect(reply.text.length).toBeGreaterThan(0)
    expect(reply.text.isWellFormed()).toBe(true)
    expect(parseJsonValue(reply, size)).toEqual(reply)
    pieces.push(reply.text)
    next = reply.nextOffset
  }
  expect(pieces.join('')).toBe(text)
  for (const args of [{offset:1},{offset:-1},{offset:text.length+1},{limit:1},{offset:1.5},{line:1},{kind:'find'}]) {
    expect((await get(page.ref,args)).errorCode).toBe('INVALID_RECORDED_OUTPUT_QUERY')
  }
  for (const change of [{ start:5 },{ inputId:'other' },{ sessionId:'other' },
    {outerCallId:'other'}, {turnSignal:new AbortController().signal}, {nestedCall:false}]) {
    expect((await get(page.ref,{}, {...ctx,...change})).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
  }
  expect((await get(page.ref+'a')).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
  run.close()
  expect((await get(page.ref)).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
  saved.close()
  expect(read).not.toHaveBeenCalled()
})

it('does not return a cached web page after workspace shutdown', async () => {
  const owner = new AbortController()
  const { run, get, saved } = batch(limits, owner.signal)
  const page = run.present(request, source('x'.repeat(165000)))
  expect((await get(page.ref)).errorCode).toBeUndefined()
  owner.abort()
  expect((await get(page.ref)).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
  run.close()
  saved.close()
})

it('restricts automatic companion discovery to eligible registry controls', () => {
  const web = fetchProvider({fetchProvider:'http'}, () => {}).tool
  const read = batch().saved.tool
  const lookup = (programRegistry, tools, approval) => {
    const catalog = sessionToolCatalog(tools,2,()=>false,{programRegistry}).open(true,approval)
    if (!catalog) return []
    catalog.tool.execute({names:['web_fetch']}, { signal: new AbortController().signal })
    return catalog.takeSelected().map(tool=>tool.definition.name)
  }
  expect(lookup(true,[read,web],'ask-changes')).toEqual(['web_fetch','read_saved_output'])
  expect(lookup(true,[web],'ask-changes')).toEqual(['web_fetch'])
  expect(lookup(false,[read,web],'ask-changes')).toEqual(['web_fetch'])
  expect(lookup(true,[read,web],'scoped')).toEqual([])
})

it('never fabricates a continuation for a rejected or unrelated nested call', () => {
  const value = source('do not put this in the model context')
  const good = {tool:'web_fetch',callId:'c1',status:'settled',started:true,dispatched:true,
    ignoredSettlement:false,effect:'read',outcome:{kind:'success',value}}
  const record = {type:'ptc/run',version:1,runId:'run-a',registry:true,status:'failed',partial:false,
    calls:[good, {...good,tool:'other'}, {...good,started:false}, {...good,outcome:{kind:'denied'}},
      {...good,ignoredSettlement:true}, {...good,effect:'write'}]}
  const project = row => programResultText({name:'run_code'}, {request:3,content:JSON.stringify(row)})
  const unavailable = JSON.parse(project(record))
  expect(unavailable.calls[0]).toEqual({tool:'web_fetch',status:'success'})
  const text = project({...record, webReader:true})
  expect(text).not.toContain(value.content)
  expect(JSON.parse(text).calls.map(c=>!!c.ref)).toEqual([true,false,false,false,false,false])
})

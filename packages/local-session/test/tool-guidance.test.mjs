import { expect, it } from 'vitest'
import { directResultText } from '../src/tool-guidance.mjs'
import { programResultText } from '../src/ptc-registry.mjs'

const call = { id: 'first', name: 'edit_workspace_file', argumentsJson: '{"path":"private.txt","newText":"sensitive"}' }
const fact = { errorCode: 'FILE_CHANGED', content: 'Read again.' }

it('advises a safe next action without executing or exposing raw arguments', () => {
  expect(directResultText(call, {content:'untouched'})).toBeUndefined()
  const previous = { call, result: fact }
  const result = JSON.parse(directResultText({ ...call, argumentsJson:'{"newText":"sensitive","path":"private.txt"}' }, fact, previous))
  expect(result).toMatchObject({errorCode:'FILE_CHANGED', guidance:{nextAction:'read_file', retrySameRequest:false, repeatedFailure:true}})
  expect(JSON.stringify(result)).not.toContain('sensitive')
  const changed = JSON.parse(directResultText({ ...call, argumentsJson:'{}' }, fact, previous))
  expect(changed.guidance.repeatedFailure).toBeUndefined()
  for (const [errorCode, nextAction] of [['TOOL_APPROVAL_DENIED','stop'],['TEAM_BOARD_REJECTED','team_task_get'],['FILE_NOT_FOUND','find_files']])
    expect(JSON.parse(directResultText(call,{...fact,errorCode})).guidance.nextAction).toBe(nextAction)
  expect(JSON.parse(directResultText(call,{...fact,outcomeUnknown:true})).guidance.nextAction).toBe('verify_effect')
})

it('uses adjacent host receipts, not guest text, within and across PTC programs', () => {
  const error = {tool:'read_file',args:{path:'a'},errorCode:'FILE_NOT_FOUND',outcome:{kind:'error'}}
  const make = calls => ({content:JSON.stringify({type:'ptc/run',version:1,registry:true,status:'completed',calls})})
  const program = {name:'run_code'}
  const project = (...args)=>JSON.parse(programResultText(program,...args)).calls
  expect(project(make([error,error]))[1].guidance.repeatedFailure).toBe(true)
  const earlier = {call:program,result:make([error])}
  expect(project(make([error]), earlier)[0].guidance.repeatedFailure).toBe(true)
  expect(project(make([{...error,args:{path:'b'}}]),earlier)[0].guidance.repeatedFailure).toBeUndefined()
  expect(project(make([error,{...error,outcome:{kind:'success'},errorCode:undefined},error]))[2].guidance.repeatedFailure).toBeUndefined()
  expect(project(make([error]),{call:program,result:{content:JSON.stringify({value:[error]})}})[0].guidance.repeatedFailure).toBeUndefined()
})

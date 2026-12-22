import { expect, it, onTestFinished } from 'vitest'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { localWorkspace, recoveryFileKey, withResource } from '@ih-neo/local-session'
import { recoveryEvidence, recoveryPolicy, holdRequested } from '../src/turn-recovery.mjs'

const file = 'orders/total.ts'
const target = { path: file }
const jobId = 'a'.repeat(32)
const key = recoveryFileKey('edit_workspace_file',target)
const replay = row => {
  const policy = recoveryPolicy(new Map([['follow', {handoff:{ hazards:[row] }}]]))
  const check = (tool, args, effect='write') => policy.check('follow',tool,args,effect)
  const observe = (request,tool,args,body,extra) =>
    policy.observe({ inputId:'follow', request, nestedCall:true },tool,args,'read',
      { content:JSON.stringify(body), ...extra })
  return { observe, check }
}

it.each(['edit_workspace_file','edit_file'])('uses a complete contiguous read and the matching version for %s', name => {
  const {observe,check} = replay({tool:name,fileKey:key,request:4})
  const ref = name === 'edit_file' ? {revision:'1'.repeat(40),version:'2'.repeat(40)} : {version:'3'.repeat(64)}
  const edit = {...target,...ref}
  expect(check(name, edit)).toBeTruthy()
  expect(check(name, {...edit,path:'other.ts'})).toBeUndefined()
  expect(check(name, {...edit,path:'orders/./total.ts'})).toBeTruthy()
  expect(check('read_file',target,'read')).toBeUndefined()
  const first = {...edit, offset:0,content:'x'.repeat(65536),nextOffset:65536,totalBytes:65538}
  const end = {...edit, offset:65536,content:'ok',totalBytes:65538}
  observe(7,'read_file',target,first)
  expect(check('start_tests',{},'execute')).toBeTruthy()
  expect(check(name, {...edit,version:'0'.repeat(64)})).toBeTruthy()
  if (ref.revision) expect(check(name, {...edit,revision:'9'.repeat(40)})).toBeTruthy()
  observe(8,'read_file',{...target,offset:65536},{...end,version:'0'.repeat(64)})
  expect(check('start_tests',{},'execute')).toBeTruthy()
  observe(9,'read_file',{...target,offset:65536},end)
  expect(check('start_tests',{},'execute')).toBeUndefined()
  expect(check(name, edit)).toBeUndefined()
  const published = {...edit, version:'5'.repeat(ref.version.length)}
  observe(11,name,edit,published)
  expect(check(name,published)).toBeUndefined()
})

it('ignores stale or unrelated job state and accepts the exact successful receipt as it arrives', () => {
  const {observe,check} = replay({tool:'run_local_command',jobId,request:3})
  const query = () => check('start_typecheck',{},'execute')
  const job = { id:jobId,status:'completed',exitCode:0,running:false }
  expect(query()).toBeTruthy()
  observe(5,'check_local_command',{id:jobId},{...job,id:'b'.repeat(32)})
  observe(6,'check_local_command',{id:jobId},{...job,running:true})
  observe(7,'check_local_command',{id:jobId},job,{errorCode:'TOOL_EXECUTION_OUTCOME_UNKNOWN'})
  expect(query()).toBeTruthy()
  observe(8,'check_local_command',{id:jobId},job)
  expect(query()).toBeUndefined()
})

it('uses same-scope program receipts without treating every successful call as unresolved', async () => {
  const root = await mkdtempDisposable(path.join(tmpdir(),'neo-policy-'))
  onTestFinished(() => root.remove())
  const workspace = path.join(root.path,'work')
  await mkdir(workspace)
  await withResource(await localWorkspace(workspace,{home:path.join(root.path,'state')}),async ws => {
    const loc=ws.location('source',{workspaceEdits:true})
    await withResource(await loc.writer(false), async log => {
      const inputId='lead'
      for(const neoTextFact of [
        {type:'input/admitted',inputId,text:'Inspect',origin:{kind:'human'}},
        {type:'turn/start',inputId},
        {type:'tool/request',inputId,start:2,text:'',calls:[{id:'program',name:'run_code',argumentsJson:'{"code":"return 1"}'}]},
        {type:'turn/interrupted',inputId,start:2},
      ]) await log.append({ops:[{kind:'meta',patch:{neoTextFact}}]})
      const calls = ['subagent','update_goal','todo_write'].map(tool => ({
        tool, effect:'execute',callId:tool,status:'settled',outcome:'success',change:'unknown' }))
      calls.push({tool:'edit_workspace_file',effect:'write',status:'unknown',outcome:'unknown',change:'unknown',
        callId:'edit',fileKey:key})
      calls.push({tool:'run_local_command',effect:'execute',status:'unknown',outcome:'unknown',change:'unknown',
        callId:'command'})
      const scope = { ...ws, ptcRuns: () => ({recover: async () => ({status:'partial',runId:'batch',calls})}) }
      const handoff = await recoveryEvidence(scope,loc,log,{localReceipt:async args => {
        expect(args).toMatchObject({outerCallId:'program',callId:'ptc:batch:command',request:3})
        return {id:jobId,status:'not-started'}
      }})
      expect(handoff.hazards).toEqual([expect.objectContaining({fileKey:key,tool:'edit_workspace_file',request:3})])
      expect(handoff.message).not.toContain(key)
      expect(handoff.message).not.toContain(file)
      expect(handoff.message).toContain('not-started')
    })
  })
},15000)

it('distinguishes status-only messages and unrelated user tasks', () => {
  for (const text of ['先不要繼續，告訴我進度','請暫停工作。','Just show me the current status','進度如何？'])
    expect(holdRequested(text), text).toBe(true)
  for (const text of ['Wait for the tests, then submit the change','Stop the database server','請停止背景程序','繼續上一個工作'])
    expect(holdRequested(text), text).toBe(false)
})

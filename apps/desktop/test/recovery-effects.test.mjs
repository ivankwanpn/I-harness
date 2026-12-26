import { expect, it, onTestFinished } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { localWorkspace, recoveryArgsDigest, recoveryFileKey, recoveryOperationKey, withResource } from '@ih-neo/local-session'
import { continuationRequested, recoveryEvidence, recoveryPolicy, holdRequested } from '../src/turn-recovery.mjs'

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
  expect(check(name, edit)).toBeTruthy()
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
  observe(2,'check_local_command',{id:jobId},job)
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
  for (const text of ['先不要繼續，告訴我進度','請暫停工作。','Just show me the current status','進度如何？',
    '目前進度怎麼樣？','請問目前的進度怎麼樣？','暂时不要动代码','暫時不要動代碼','先別改程式碼',
    'Please don’t change the code','目前進展如何？'])
    expect(holdRequested(text), text).toBe(true)
  for (const text of ['Wait for the tests, then submit the change','Stop the database server','請停止背景程序',
    '繼續上一個工作','目前進度怎麼樣？核對後再執行測試。','繼續按照計劃做'])
    expect(holdRequested(text), text).toBe(false)
})

it('accepts a standalone continuation without inferring authority from changes, questions or conditions', () => {
  for (const text of ['繼續按照計劃做','繼續按照計畫做。','请继续按照原计划执行！','繼續照計劃做下去',
    'Please continue as planned.','Resume the task'])
    expect(continuationRequested(text), text).toBe(true)
  for (const text of ['先不要繼續','繼續按照計劃做？','繼續按照新計劃做','請繼續按照計劃做，但改用遠端資料庫',
    '若已通過就繼續按照計劃做','Continue with the plan and deploy','Continue?', '目前進度怎麼樣？'])
    expect(continuationRequested(text), text).toBe(false)
})

it('scopes uncertain live actions to their owning input, actual target and semantic arguments', () => {
  const owner = {}
  const policy = recoveryPolicy(new Map([['lead',owner],['next',{}]]))
  const check = (tool, args) => policy.check('lead', tool, args, 'write')
  const unknown = (tool, args) => policy.observe({inputId:'lead', request:5, nestedCall:true},
    tool, args, 'execute', {outcomeUnknown:true, content:'unknown'})
  const command = { command:'publish invoice' }
  expect(unknown('run_command', command)).toBe(true)
  expect(check('run_command',{...command,timeoutMs:1000})).toBeTruthy()
  expect(check('run_local_command',{...command,run_in_background:true})).toBeTruthy()
  expect(check('run_command',{command:'inspect invoice'})).toBeUndefined()
  expect(check('create_workspace_file',{path:'notes.txt'})).toBeUndefined()
  expect(policy.check('next','run_command',command,'execute')).toBeUndefined()
  expect(unknown('send_message',{target:'alice',message:'update 1'})).toBe(true)
  expect(check('send_message',{message:'update 1',target:'alice'})).toBeTruthy()
  expect(check('send_message',{target:'alice',message:'update 2'})).toBeUndefined()
  expect(check('send_message',{message:'update 1',target:'bob'})).toBeUndefined()

  const task = { taskId:'task-1', expectedRevision:3, action:'complete' }
  expect(unknown('team_task_update',task)).toBe(true)
  expect(check('team_task_update',task)).toBeTruthy()
  expect(check('team_task_update',{...task,taskId:'task-2'})).toBeUndefined()
  const read = id => policy.observe({inputId:'lead',request:7}, 'team_task_get',{taskId:task.taskId},
    'read',{content:JSON.stringify({task:{id,revision:4}})})
  read('task-2')
  const current = {...task,expectedRevision:4}
  expect(check('team_task_update',current)).toBeTruthy()
  read(task.taskId)
  expect(check('team_task_update',task)).toBeTruthy()
  expect(check('team_task_update',current)).toBeUndefined()
  owner.progressOnly = true
  expect(check('team_task_update',current)).toContain('Do not initiate work')
  expect(policy.check('lead','team_task_get',{taskId:'task-1'},'read')).toBeUndefined()
})

it('reconciles a nested edit only with pages read after that edit within the same program', () => {
  const policy = recoveryPolicy(new Map([['lead',{}]]))
  const ctx = {inputId:'lead',request:5,nestedCall:true}
  const edit = {...target,version:'1'.repeat(64)}
  const check = () => policy.check('lead','edit_workspace_file',edit,'write')
  const page = offset => policy.observe(ctx,'read_file',{...target,offset},'read',{content:JSON.stringify({
    ...edit,offset,totalBytes:2,content:'a',...(offset === 0 && {nextOffset:1}),
  })})
  page(0)
  policy.observe(ctx,'edit_workspace_file',edit,'write',{outcomeUnknown:true,content:'unconfirmed'})
  page(1)
  expect(check()).toBeTruthy()
  page(0)
  expect(check()).toBeTruthy()
  page(1)
  expect(check()).toBeUndefined()
})

// Use the same schema and transition replay as a cold session without
// launching a shell, model, or writing a second workspace.
function conversation() {
  const sessionId = 'recovery'
  const header = turnOriginJournalHeader(sessionId)
  const records = []
  function append(op) {
    const digest = createHash('sha256').update(JSON.stringify(op)).digest('hex')
    return records.push({seq:records.length + 1,entries:[],ops:[op],digest}) - 1
  }
  append({kind:'header',value:header})
  const log = { sessionId, open:true, header:() => header, records:() => records }
  const add = neoTextFact => append({kind:'meta',patch:{neoTextFact}})
  const begin = (text, origin = {kind:'human'}) => {
    const inputId = 'input-' + records.length
    add({type:'input/admitted',inputId,origin,text,approval:'ask-changes'})
    const start = add({type:'turn/start',inputId})
    const write = fact => add({inputId,start,...fact})
    return {
      call(name, args, decision, output) {
        const callId = 'call-' + records.length
        const request = write({type:'tool/request',text:'',calls:[{id:callId,name,argumentsJson:JSON.stringify(args)}]})
        if (decision) write({type:'tool/approval',callId,request,decision})
        if (output) write({type:'tool/result',callId,request,content:JSON.stringify(output.receipt ?? {}),
          ...(output.errorCode && {errorCode:output.errorCode}), ...(output.outcomeUnknown && {outcomeUnknown:true})})
      },
      interrupt: () => write({type:'turn/interrupted'}),
      stop: () => write({type:'turn/stopped'}),
      fail: () => write({type:'turn/failed',code:'UPSTREAM_FAILURE'}),
      end: () => write({type:'turn/end',answer:'Done'}),
    }
  }
  const recover = (options, readProgram) => recoveryEvidence({
    outputs:{ref:(_,anchor) => 'ro1.' + anchor},ptcRuns:() => ({recover:readProgram}),
  },{todos:async () => null,goalV3Port:() => ({ state:async () => null })},log,options)
  return {begin,recover}
}

it.each([
  ['no approval',undefined,undefined,'not-started'],
  ['cancelled without approval',undefined,{errorCode:'TOOL_CANCELLED'},'not-started'],
  ['denied','deny',undefined,'not-started'],
  ['crash after approval','allow',undefined,'unknown'],
  ['cancelled before spawn','allow',{errorCode:'COMMAND_CANCELLED',receipt:{status:'cancelled-before-spawn'}},'not-started'],
  ['spawn failed','allow',{errorCode:'COMMAND_SPAWN_FAILED',receipt:{status:'spawn-failed'}},'not-started'],
  ['cancelled after launch','allow',{errorCode:'COMMAND_CANCELLED',receipt:{status:'cancelled'}},'failed'],
  ['nonzero exit','allow',{receipt:{status:'completed',exitCode:17}},'failed'],
  ['terminated shell','allow',{receipt:{status:'completed',exitCode:null,signal:'SIGTERM'}},'failed'],
  ['successful command','allow',{receipt:{status:'completed',exitCode:0}},'recorded'],
  ['unconfirmed outcome','allow',{errorCode:'COMMAND_CLEANUP_UNCONFIRMED'},'unknown'],
  ['conflicting markers','allow',{errorCode:'TOOL_CANCELLED_BEFORE_DISPATCH',outcomeUnknown:true},'unknown'],
])('classifies a managed command at the interruption boundary (%s)', async (_, decision, output, state) => {
  const { begin, recover } = conversation()
  const turn = begin('Publish invoice')
  const command = {command:'private invoice command'}
  turn.call('run_command',command,decision,output)
  turn.interrupt()
  const handoff = await recover({automatic:true})
  expect(handoff.message).toContain('"state":"' + state + '"')
  expect(handoff.message).not.toContain(command.command)
  expect(handoff.message).not.toContain(recoveryArgsDigest(command))
  const policy = recoveryPolicy(new Map([['next',{handoff}]]))
  const check = (name,args) => policy.check('next',name,args,'execute')
  if (state === 'unknown' || state === 'failed') {
    expect(check('run_command',{...command,timeoutMs:500})).toContain('"request":3')
    expect(check('run_local_command',command)).toBeTruthy()
  } else expect(handoff.hazards).toEqual([])
  expect(check('run_command',{command:'inspect invoice'})).toBeUndefined()
  expect(check('run_local_command',{command:'check separate report'})).toBeUndefined()
  expect(check('edit_workspace_file',target)).toBeUndefined()
  expect(check('create_workspace_file',{path:'unrelated'})).toBeUndefined()
  expect(check('start_tests',{})).toBeUndefined()
})

it('retains a guard through status, continuation and blocked attempts, then closes it for fresh human work', async () => {
  const {begin,recover} = conversation()
  const original = begin('Continue with invoice',{kind:'goal',goalId:'invoice',revision:1,round:1})
  const args = {command:'bill customer'}
  original.call('run_command',args,'allow')
  original.interrupt()
  begin('目前進度怎麼樣？').end()
  begin('繼續按照計劃做').end()
  const retry = begin('請再試')
  retry.call('run_command',args,undefined,{errorCode:'TOOL_EFFECT_UNRESOLVED'})
  retry.end()
  expect((await recover()).hazards).toHaveLength(1)
  const fresh = begin('Save notes')
  fresh.call('create_workspace_file',{path:'notes.txt'},'allow',{receipt:{path:'notes.txt',version:'6'.repeat(64)}})
  fresh.end()
  expect(await recover()).toBeNull()
  expect((await recover({automatic:true,goalId:'invoice'})).hazards).toHaveLength(1)
  expect(await recover({automatic:true,goalId:'separate'})).toBeNull()
})

it('follows the exact human owner of an automatic round across intervening user work', async () => {
  const {begin,recover} = conversation()
  const initial = begin('Open the goal')
  initial.call('run_command',{command:'publish'},'allow',{errorCode:'COMMAND_CLEANUP_UNCONFIRMED'})
  initial.end()
  begin('Separate request').end()
  expect(await recover()).toBeNull()
  const handoff = await recover({automatic:true,goalId:'invoice',humanInputId:'input-1'})
  expect(handoff.hazards).toMatchObject([{tool:'run_command',state:'unknown'}])
  expect(await recover({automatic:true,goalId:'invoice',humanInputId:'unrelated'})).toBeNull()
})

it('checks the original local job before blocking a retry and ignores mismatched jobs', async () => {
  const {begin,recover} = conversation()
  const turn = begin('Prepare the invoice')
  turn.call('run_local_command',{command:'invoice'},'allow',{receipt:{status:'running',jobId}})
  turn.interrupt()
  const job = {status:'completed',id:jobId,exitCode:0}
  const inspect = async result => (await recover({localReceipt:async () => result})).hazards
  expect(await inspect({...job,id:'0'.repeat(32)})).toHaveLength(1)
  expect(await inspect({...job,cleanup:'unconfirmed'})).toHaveLength(1)
  expect(await inspect({...job,status:'failed',exitCode:1})).toHaveLength(1)
  expect(await inspect(job)).toEqual([])
})

it.each([
  ['run_command',{status:'completed',exitCode:null,signal:'SIGTERM'},true],
  ['run_local_command',{status:'running',jobId},true],
  ['run_command',{status:'completed',exitCode:2},true],
  ['run_command',{status:'completed',exitCode:0},false],
  ['run_local_command',{exitCode:0},false],
])('matches native and legacy PTC command recovery for %s %j', async (tool,receipt,blocked) => {
  const args = {command:'demo'}
  const options = {automatic:true,localReceipt:async () => undefined}
  // Old partial PTC receipts kept only an integer exit code and could
  // label both an interrupted process and a background launch successful.
  const code = receipt.exitCode
  const step = {callId:'call1',tool,effect:'execute',operationKey:recoveryOperationKey(tool,args),
    status:'settled',change:'unknown',outcome:code ? 'failed' : 'success',
    ...(Number.isSafeInteger(code) && {exitCode:code})}
  for (const source of ['native','partial','committed']) {
    const {begin,recover} = conversation()
    const turn = begin('Inspect')
    if (source === 'native') turn.call(tool,args,'allow',{receipt})
    else turn.call('run_code',{code:'demo'},undefined,source === 'committed' ? {
      receipt:{type:'ptc/run',status:'completed',runId:'sample',calls:[
        {tool,effect:'execute',status:'settled',outcome:{kind:'success',value:receipt}},
      ]},
    } : undefined)
    turn.interrupt()
    let reads = 0
    const handoff = await recover(options,async () => {
      reads++
      return {status:source,runId:'sample',calls:[step]}
    })
    if (source === 'committed' && !blocked) expect(reads).toBe(0)
    const policy = recoveryPolicy(new Map([['follow',{handoff}]]))
    expect(Boolean(policy.check('follow',tool,args,'execute')),source).toBe(blocked)
    expect(policy.check('follow',tool,{command:'independent'},'execute')).toBeUndefined()
  }
})

it('requires a matching terminal confirmation for a nested background command', async () => {
  const {begin,recover} = conversation()
  const turn = begin('Start local work')
  turn.call('run_code',{code:'demo'})
  turn.interrupt()
  const args = {command:'background export'}
  const step = {tool:'run_local_command',effect:'execute',callId:'job',status:'unknown',
    outcome:'unknown',change:'unknown',jobId,operationKey:recoveryOperationKey('run_local_command',args)}
  const inspect = async job => (await recover({automatic:true,localReceipt:async () => job},
    async () => ({status:'partial',runId:'sample',calls:[step]}))).hazards
  const done = {id:jobId,status:'completed',exitCode:0}
  const pending = await inspect(undefined)
  expect(pending).toMatchObject([{tool:'run_local_command',jobId,state:'unknown'}])
  expect(await inspect({...done,id:'b'.repeat(32)})).toHaveLength(1)
  expect(await inspect({...done,status:'running'})).toHaveLength(1)
  expect(await inspect({...done,exitCode:9})).toHaveLength(1)
  expect(await inspect(done)).toEqual([])
  const {check,observe} = replay(pending[0])
  expect(check('run_command',args)).toBeTruthy()
  observe(7,'check_local_command',{id:jobId},{...done,running:false})
  expect(check('run_command',args)).toBeUndefined()
})

it.each(['stop','fail'])('distinguishes a cancelled process from a pre-launch refusal when a goal ends by %s', async end => {
  const args = {command:'post invoice'}
  for (const status of ['cancelled','cancelled-before-spawn']) {
    const {begin,recover} = conversation()
    const turn = begin('Post invoice',{kind:'goal',goalId:'invoice',revision:1,round:1})
    turn.call('run_command',args,'allow',{errorCode:'COMMAND_CANCELLED',
      receipt:{status,exitCode:null,cancelled:true,cleanupConfirmed:status === 'cancelled'}})
    turn[end]()
    const handoff = await recover({automatic:true,goalId:'invoice'})
    const policy = recoveryPolicy(new Map([['next',{handoff}]]))
    expect(Boolean(policy.check('next','run_command',args,'execute'))).toBe(status === 'cancelled')
    expect(policy.check('next','run_command',{command:'inspect invoice'},'execute')).toBeUndefined()
  }
})

it.each(['run_local_command', 'run_command'])('preserves a stopped %s only for an automatic follow-up to its goal', async tool => {
  const args = {command:'post invoice'}
  const code = 'await tools.' + tool + '({command:"post invoice"})'
  const receipt = {type:'ptc/run',version:1,status:'cancelled',reason:'timeout',partial:false,runId:'sample',
    scriptBytes:Buffer.byteLength(code),scriptDigest:'sha256:' + createHash('sha256').update(code).digest('hex'),
    calls:[{ tool,callId:'one',effect:'execute',args,status:'settled',dispatched:true,started:true,
      handlerInvoked:true,concurrencySafe:false,ignoredSettlement:false,
      outcome:{kind:'success',value:{status:'cancelled',cleanup:'terminated',exitCode:1}} }]}
  for (const origin of [undefined, {kind:'goal',goalId:'invoice',revision:1,round:1}]) {
    const {begin,recover} = conversation()
    const turn = begin('Post invoice',origin)
    turn.call('run_command',{command:'independent'},'allow',{receipt:{exitCode:2}})
    turn.call('run_code',{code},undefined,{receipt,errorCode:'PTC_RUN_TIMEOUT'})
    turn.end()
    const options = {automatic:true,goalId:'invoice', ...(!origin && {humanInputId:'input-1'})}
    const handoff = await recover(options)
    expect(handoff?.hazards).toMatchObject([{tool,state:'failed'}])
    const policy = recoveryPolicy(new Map([['next',{handoff}]]))
    expect(policy.check('next','run_command',args,'execute')).toBeTruthy()
    expect(policy.check('next','run_command',{command:'independent'},'execute')).toBeUndefined()
    expect(await recover({automatic:true,goalId:'other'})).toBeNull()
    expect(await recover()).toBeNull()
  }
})

it('uses the verified native PTC result when the side journal fails without trusting guest values', async () => {
  const code = 'await tools.run_command({command:"post invoice"})'
  const args = {command:'post invoice'}
  const errorCode = 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
  const receipt = {type:'ptc/run',version:1,status:'completed',partial:false,runId:'sample',
    scriptBytes:Buffer.byteLength(code),scriptDigest:'sha256:' + createHash('sha256').update(code).digest('hex'),
    value:{status:'completed',exitCode:0,command:'another command'},calls:[{
      tool:'run_command',callId:'one',effect:'execute',args,status:'settled',dispatched:true,
      started:true,handlerInvoked:true,concurrencySafe:false,ignoredSettlement:false,outcomeUnknown:true,errorCode,
      outcome:{kind:'error',error:{code:'tool-error',message:'private message'}},
    }]}
  const unavailable = async () => { throw Error('Side journal unavailable') }
  for (const valid of [true,false]) {
    const {begin,recover} = conversation()
    const turn = begin('Visit report')
    turn.call('run_code',{code},undefined,{receipt:valid ? receipt : {...receipt,scriptBytes:1},errorCode})
    turn.interrupt()
    const handoff = await recover({automatic:true},unavailable)
    expect(handoff.message).not.toMatch(/post invoice|private message|another command/)
    const policy = recoveryPolicy(new Map([['next',{handoff}]]))
    if (valid) {
      expect(handoff.hazards).toMatchObject([{tool:'run_command',state:'unknown'}])
      expect(policy.check('next','run_command',args,'execute')).toBeTruthy()
    } else {
      expect(handoff.hazards).toMatchObject([{tool:'run_code',state:'unknown'}])
      expect(policy.check('next','run_code',{code},'read')).toBeTruthy()
    }
    expect(policy.check('next','run_command',{command:'another command'},'execute')).toBeUndefined()
    expect(policy.check('next','run_code',{code:'return 2'},'read')).toBeUndefined()
    expect(policy.check('next','read_file',target,'read')).toBeUndefined()
  }
})

it('loads only unresolved programs and matches partial nested calls without exposing arguments', async () => {
  const {begin,recover} = conversation()
  const turn = begin('Inspect')
  const script = {code:'return 1'}
  for (let i = 0; i < 8; i++) {
    turn.call('run_code',script,undefined,{receipt:{type:'ptc/run',runId:'done-' + i,status:'completed',
      calls:[{effect:'read',tool:'read_file',status:'settled',outcome:{kind:'success',value:'private'}}]}})
  }
  turn.call('run_code',script,undefined,{errorCode:'TOOL_CANCELLED_BEFORE_DISPATCH'})
  turn.call('run_code',script)
  turn.interrupt()
  const args = {command:'private script'}
  const argsDigest = recoveryArgsDigest(args)
  let reads = 0
  const load = async () => {
    reads++
    return {status:'partial',runId:'unresolved',calls:[
      {tool:'team_task_update',callId:'unissued',effect:'write',status:'not-started',change:'none',outcome:'denied'},
      {tool:'run_command',callId:'issued',effect:'execute',status:'unknown',change:'unknown',outcome:'unknown',argsDigest},
    ]}
  }
  const handoff = await recover({},load)
  expect(reads).toBe(1)
  expect(handoff.message).not.toContain(argsDigest)
  expect(handoff.message).not.toContain('private')
  expect(handoff.hazards).toHaveLength(1)
  const {check} = replay(handoff.hazards[0])
  expect(check('run_command',args)).toBeTruthy()
  expect(check('run_command',{command:'other'})).toBeUndefined()
  expect(check('team_task_update',{taskId:'task-1'})).toBeUndefined()
  begin('Write the separate report').end()
  expect(await recover({},load)).toBeNull()
  expect(reads).toBe(1)
})

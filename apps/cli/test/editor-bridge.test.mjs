import { describe,it,expect } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createSession } from '@ih-neo/sdk'
import { once } from 'node:events'
import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtempDisposable,mkdir,realpath,writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import path from 'node:path'

const cliPath=fileURLToPath(new URL('../src/cli.mjs',import.meta.url))
const runtime=process.env.IH_AUDIT_GATEWAY
const cli=promisify(execFile)
const qa=async test=>{
 const dir=await mkdtempDisposable(path.join(await realpath(tmpdir()),'neo-editor-'))
 const requests=[]
 const workspace=path.join(dir.path,'workspace')
 await mkdir(workspace)
 const peer=await startLocalModels({
   handleTool({body}){requests.push(body);return {text:'答覆 '+requests.length+' 🙂'}},
   usage:()=>({prompt_tokens:128,prompt_tokens_details:{cached_tokens:96},completion_tokens:12})
 })
 const env={...process.env,IH_NEO_RUNTIME:runtime,IH_NEO_HOME:path.join(dir.path,'state'),IH_CONFIG_DIR:path.join(dir.path,'settings'),IH_NEO_PROTOCOL:'chat',IH_NEO_MODEL:'fixture',IH_NEO_BASE_URL:peer.baseUrl,IH_NEO_API_KEY:'local-demo'}
 try{
   await test({workspace,requests,env,peer})
 }finally{await peer.close();await dir.remove()}
}

describe.skipIf(!runtime)('editor bridge on local CLI',()=>{
 it('stops a held SDK turn over IPC and lets the same conversation continue',()=>qa(async({workspace,requests,env,peer})=>{
   const sessionId='cancel-test',inputId='stop-once'
   const sdk=createSession({workspace,sessionId,nodePath:process.execPath,cliPath,env,cooperativeCancel:true})
   const gate=peer.holdNextEnd(30000)
   const active=Promise.withResolvers()
   const detach=sdk.subscribe(event=>{if(event.type==='assistant/chunk')active.resolve()})
   try{
     const first=sdk.send({inputId,prompt:'stop before the end'})
     await Promise.race([active.promise,first.then(()=>{throw Error('no stream before turn ended')})])
     expect(sdk.cancel('another')).toBe(false)
     expect(sdk.cancel(inputId)).toBe(true)
     expect((await first).input.status).toBe('stopped')
     gate.release()
     const after=await sdk.history({limit:32})
     expect(after.events.at(-1).fact.type).toBe('turn/stopped')
     expect((await sdk.send({inputId:'continue',prompt:'after stop'})).input.status).toBe('completed')
     expect(requests).toHaveLength(2)
   }finally{gate.release();detach();await sdk.close()}
 }),60000)
 it('pins only selected read tools and literal instructions for the first and reopened model steps',()=>qa(async({workspace,requests,env})=>{
   const sessionId='preset-test',file=path.join(workspace,'preset.json')
   const preset={name:'Read goals',instructions:'Prefer small explanations about calendar days.',tools:['read_session_goal','unknown_tool']}
   await writeFile(file,JSON.stringify(preset))
   const args=[cliPath,'preset','--workspace',workspace,'--session',sessionId,'--file',file]
   const run=async(extra=[])=>JSON.parse((await cli(process.execPath,[...args,...extra],{env,windowsHide:true})).stdout)
   const {preview,digest}=await run()
   expect(preview).toMatchObject({allowedTools:['read_session_goal'],unavailableTools:['unknown_tool']})
   await writeFile(file,JSON.stringify({...preset,tools:['read_file']}))
   await expect(run(['--confirm',digest])).rejects.toMatchObject({stderr:expect.stringContaining('PRESET_CHANGED')})
   await writeFile(file,JSON.stringify(preset))
   expect((await run(['--confirm',digest])).preset.tools).toEqual(['read_session_goal'])
   await expect(run(['--confirm',digest])).rejects.toMatchObject({stderr:expect.stringContaining('PRESET_SESSION_EXISTS')})
   expect(requests).toHaveLength(0)
   const session=createSession({workspace,sessionId,env,nodePath:process.execPath,cliPath})
   try{
     for(const inputId of ['new','again'])await session.send({inputId,prompt:'read only'})
     expect(requests).toHaveLength(2)
     for(const request of requests){
       expect(request.tools.map(t=>t.function.name)).toEqual(['read_session_goal'])
       expect(request.messages.filter(m=>m.role==='system').map(m=>m.content).join(' ')).toContain(preset.instructions)
     }
   }finally{await session.close()}
 }),60000)
 it('persists one workflow step per explicit command and rejects stale requests after reopening',()=>qa(async({workspace,requests,env})=>{
   const sessionId='weekly'
   const session=createSession({workspace,sessionId,env,nodePath:process.execPath,cliPath})
   try{
     await session.send({inputId:'seed',prompt:'Start here'})
     const definition=path.join(workspace,'prepare.json')
     await writeFile(definition,JSON.stringify({name:'weekly',steps:[{name:'read',text:'First checkpoint'},{name:'review',text:'Finish checking'}]}))
     const invoke=async(action,params=[],runId='alpha')=>JSON.parse((await cli(process.execPath,[cliPath,'workflow',action,'--run-id',runId,'--session',sessionId,'--workspace',workspace,...params],{env,windowsHide:true})).stdout)
     const start=await invoke('start',['--file',definition])
     expect(start).toMatchObject({phase:'ready',completed:1,total:2,next:{text:'Finish checking'}})
     expect(await invoke('status')).toEqual(start)
     await expect(invoke('start',['--file',definition])).rejects.toMatchObject({stderr:expect.stringContaining('WORKFLOW_CHANGED')})
     expect(requests).toHaveLength(2)
     const last=await invoke('continue',['--version',start.version])
     expect(last).toMatchObject({phase:'completed',completed:2})
     expect(await invoke('status')).toEqual(last)
     await expect(invoke('continue',['--version',start.version])).rejects.toMatchObject({stderr:expect.stringContaining('WORKFLOW_CHANGED')})
     expect(requests).toHaveLength(3)
     expect(JSON.stringify(requests[2].messages)).toContain('First checkpoint')
     expect((await session.usage()).usage.attempts).toBe(3)
     const alt=await invoke('start',['--file',definition],'beta')
     expect(await invoke('cancel',['--version',alt.version],'beta')).toMatchObject({phase:'cancelled'})
     expect(requests).toHaveLength(4)
   }finally{await session.close()}
 }),90000)
 it('streams one prompt, reopens its receipt and exports content-free telemetry without dispatching',()=>qa(async({workspace,requests,env})=>{
   const sessionId='project-17'
   const options={workspace,sessionId,env,nodePath:process.execPath,cliPath}
   const client=createSession(options),observed=[]
   const send={inputId:'send-once',prompt:'不應上報的使用者原文'}
   client.subscribe(e=>observed.push(e))
   try{
     const result=await client.send(send)
     expect(result.input.answer).toBe('答覆 1 🙂')
     expect(observed.filter(e=>e.type==='assistant/chunk').map(e=>e.text).join('')).toBe(result.input.answer)
     expect(observed.at(-1)).toMatchObject({type:'result',inputId:send.inputId})
   }finally{await client.close()}
   const again=createSession(options)
   try{
     expect((await again.send(send)).input.status).toBe('completed')
     expect((await again.usage()).usage).toMatchObject({attempts:1,cacheReadTokens:96,cacheMissTokens:32})
     const last=await again.history({limit:1})
     expect(last.events[0].fact.type).toBe('turn/end')
     expect((await again.history({limit:12,before:last.nextBefore})).events[0].fact.type).toBe('input/admitted')
   }finally{await again.close()}
   const args=[cliPath,'telemetry','--workspace',workspace,'--session',sessionId]
   const {stdout}=await cli(process.execPath,args,{env,windowsHide:true})
   for(const s of [workspace,'local-demo','send-once',sessionId,send.prompt,'答覆','fixture'])expect(stdout).not.toContain(s)
   const rows=stdout.trimEnd().split('\n').map(line=>JSON.parse(line))
   expect(rows.map(r=>r.type)).toEqual(['input/admitted','turn/start','turn/end','diagnostics','summary'])
   expect(rows.at(-1)).toMatchObject({history:'prefix',turns:{completed:1,withoutEnd:0}})
   expect(JSON.parse((await cli(process.execPath,[...args,'--summary'],{env,windowsHide:true})).stdout)).toEqual(rows.at(-1))
   expect(requests).toHaveLength(1)
 }),60000)
 it('lets a stdio editor exchange two prompts in the same native session',()=>qa(async({workspace,requests,env})=>{
   const server=spawn(process.execPath,[cliPath,'acp','--workspace',workspace],{env,windowsHide:true,stdio:'pipe'})
   let errors=''
   server.stderr.on('data',d=>errors+=d)
   const ended=once(server,'close')
   const lines=createInterface({input:server.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
   let id=0
   const updates=[]
   const invoke=async(method,params)=>{
     ++id
     server.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n')
     for(;;){
       const row=await lines.next()
       expect(row.done,errors).toBe(false)
       const r=JSON.parse(row.value)
       if (r.method==='session/update'){updates.push(r.params);continue}
       expect(r.id).toBe(id);expect(r.error,JSON.stringify(r)).toBeUndefined()
       return r.result
     }
   }
   try{
     expect((await invoke('initialize',{protocolVersion:1,clientCapabilities:{}})).protocolVersion).toBe(1)
     const {sessionId}=await invoke('session/new',{cwd:workspace,mcpServers:[]})
     expect(requests).toHaveLength(0)
     for(const text of ['第一題','接上題']){
       expect(await invoke('session/prompt',{sessionId,prompt:[{type:'text',text}]})).toMatchObject({stopReason:'end_turn'})
     }
     expect(updates.every(e=>e.sessionId===sessionId&&e.update.sessionUpdate==='agent_message_chunk')).toBe(true)
     expect(updates.map(e=>e.update.content.text).join('')).toBe('答覆 1 🙂答覆 2 🙂')
     expect(JSON.stringify(requests[1].messages)).toContain('第一題')
     expect(requests).toHaveLength(2)
   }finally{
     server.stdin.end()
     const [code]=await ended
     expect(code,errors).toBe(0)
   }
 }),60000)
})

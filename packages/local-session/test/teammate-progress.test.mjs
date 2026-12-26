import { expect, it, vi } from 'vitest'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createTeammatesService, localWorkspace, withResource } from '@ih-neo/local-session'
import { createTeammateProgressTool } from '../src/teammate-progress.mjs'
import { BIRTH, SESSION, teammatesConfig } from './teammates-fixture.mjs'

const root = { sessionId: SESSION, birth: BIRTH }
const args = { target:'lead', message:'The fixture is missing. I can continue the static review.' }
const call = body => ({ name:'send_message', id:'progress', argumentsJson:JSON.stringify(body) })
const context = () => ({ sessionId:'review-session', inputId:'task', start:2, request:3,
  callId:'progress', liveAdmission:true, signal:new AbortController().signal })

it('binds the exact progress tool, approved context, message and child session', async () => {
  const send = vi.fn(async () => ({revision:11}))
  const {tool,approve} = createTeammateProgressTool(root,'reviewer','review-session',send)
  expect(tool.definition.inputSchema.properties.target.enum).toEqual(['lead'])
  expect(tool.effect).toBe('write')
  const ctx = context()
  for (const body of [{...args,target:'peer'}, {...args,target:'reviewer'}, {...args,actor:'lead'},
    {...args,grant:'edit'}, {...args,turnId:'fake'}, {...args,message:' '}, {message:'no target'}])
    expect(approve(call(body),ctx,'write')).toBe('deny')
  expect(approve(call(args),{...ctx,sessionId:'other'},'write')).toBe('deny')
  expect(approve(call(args),{...ctx,liveAdmission:false},'write')).toBe('deny')
  expect(approve(call(args),{...ctx,signal:AbortSignal.abort()},'write')).toBe('deny')
  expect(approve(call(args),ctx,'read')).toBe('deny')
  expect(approve(call(args),ctx,'write')).toBe('allow')
  expect((await tool.execute(args,{...ctx})).errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect((await tool.execute({...args,message:'another'},ctx)).errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect(send).not.toHaveBeenCalled()
  expect(approve(call(args),ctx,'write')).toBe('allow')
  const receipt = JSON.parse((await tool.execute(args,ctx)).content)
  expect(receipt).toEqual({accepted:true,messageId:expect.stringMatching(/^teammate-report-[a-f0-9]{32}$/),
    target:'lead',revision:11})
  expect(send).toHaveBeenCalledExactlyOnceWith('reviewer',ctx,receipt.messageId,args.message)
  expect((await tool.execute(args,ctx)).errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
})

it('retains a distinct progress report for each queued child turn even if the follow-up fails', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(),'neo-team-progress-'))
  const directory = path.join(scratch.path,'project')
  await mkdir(directory)
  const delivery = [], actions = new Map(), replies = []
  const release = Promise.withResolvers()
  const firstTerminal = Promise.withResolvers(), publish = Promise.withResolvers()
  const followUp = Promise.withResolvers()
  const rootSink = {
    async deliverMessage(effect) {
      delivery.push(effect)
      return { inputId:'teammate:' + effect.messageId, reportOnly:true }
    },
    startTurn:vi.fn(async () => ({turnId:'unexpected'})),
  }
  const modelFactory = () => ({
    binding: { version:1, profile:null, model:'fixture', fingerprint:'a'.repeat(64) },
    async generate(request, emit) {
      if (!actions.has(request.inputId)) {
        actions.set(request.inputId,actions.size)
        return {type:'tools',calls:[call(args)]}
      }
      replies.push(request.messages.at(-1))
      if (actions.get(request.inputId) > 0) {
        followUp.resolve(request.inputId)
        throw Object.assign(new Error('failed after reporting'),{code:'MODEL_TRUNCATED'})
      }
      await release.promise
      emit('First result')
      return {type:'end'}
    },
  })
  try {
    await withResource(await localWorkspace(directory,{home:path.join(scratch.path,'home')}), async workspace => {
      // Hold the first terminal fact before publication, while the real
      // child session is free to start and report on its queued input.
      const gated = { ...workspace, location(...args) {
        const loc = workspace.location(...args)
        return { ...loc, async turnUsage(log, inputId, start) {
          if (actions.get(inputId) === 0) {
            firstTerminal.resolve(inputId)
            await publish.promise
          }
          return loc.turnUsage(log, inputId, start)
        } }
      } }
      const service = await createTeammatesService({workspace:gated,root,rootSink,modelFactory,config:teammatesConfig(),
        ledgerRoot:path.join(scratch.path,'mail')})
      try {
        await service.spawn({role:'architect',name:'design',description:'Design review',prompt:'First',operationId:'start'})
        await vi.waitFor(() => expect(replies.length).toBe(1),{timeout:10000})
        await service.send({target:'design',message:'Second',messageId:'follow-up'})
        release.resolve()
        const [first, second] = await Promise.all([firstTerminal.promise, followUp.promise])
        expect(second).toBe('follow-up')
        expect((await service.listAgents()).agents.find(m => m.name === 'design').activeTurnId).toBe(first)
        publish.resolve()
        await vi.waitFor(() => expect(delivery.filter(item => item.kind === 'completion')).toHaveLength(2),
          {timeout:15000})
        expect(replies.map(r => r.errorCode)).toEqual([undefined,undefined])
        const updates = delivery.filter(item => item.kind === 'message')
        expect(new Set(updates.map(item => item.messageId)).size).toBe(2)
        expect(updates.map(item => JSON.parse(item.body).turnId)).toEqual([...actions.keys()])
        const final = delivery.filter(item => item.kind === 'completion').map(item => JSON.parse(item.body))
        expect(final).toMatchObject([{status:'completed'},{status:'failed',code:'MODEL_TRUNCATED'}])
        expect(rootSink.startTurn).not.toHaveBeenCalled()
      } finally {
        release.resolve()
        publish.resolve()
        await service.close()
      }
    })
  } finally {
    await scratch.remove()
  }
})

it('delivers an interim finding and a separate final report through the durable mailbox', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(),'neo-team-progress-'))
  const directory = path.join(scratch.path,'project')
  await mkdir(directory)
  const messages = [], requests = []
  const release = Promise.withResolvers()
  const startTurn = vi.fn(async () => ({turnId:'unexpected'}))
  const approveTool = vi.fn(async () => 'deny')
  const rootSink = {
    async deliverMessage(effect) {
      messages.push(effect)
      return { inputId:'teammate:' + effect.messageId, reportOnly:true }
    },
    startTurn,
  }
  const modelFactory = () => ({
    binding: { version:1, profile:null, model:'fixture', fingerprint:'a'.repeat(64) },
    async generate(request, emit) {
      requests.push(request)
      if (requests.length === 1)
        return {type:'tools', calls:[call({...args,target:'another'})]}
      if (requests.length === 2)
        return {type:'tools', calls:[{...call(args),id:'to-lead'}]}
      await release.promise
      emit('Final verdict with independent evidence.')
      return {type:'end'}
    },
  })
  try {
    await withResource(await localWorkspace(directory,{home:path.join(scratch.path,'home')}), async workspace => {
      const options = {workspace, root, rootSink, approveTool, modelFactory, config:teammatesConfig(),
        ledgerRoot:path.join(scratch.path,'mail')}
      const service = await createTeammatesService(options)
      try {
        await service.spawn({role:'reviewer', name:'audit', description:'Check receipt',
          prompt:'Report a blocker and finish independently.', operationId:'begin'})
        await vi.waitFor(() => expect(requests.length).toBe(3),{timeout:10000})
        expect(requests[0].tools.map(tool => tool.name)).toContain('send_message')
        for (const forbidden of ['subagent','interrupt_agent','edit_workspace_file','run_command'])
          expect(requests[0].tools.map(tool => tool.name)).not.toContain(forbidden)
        expect(requests[1].messages.at(-1)).toMatchObject({isError:true,errorCode:'TOOL_APPROVAL_DENIED'})
        expect(requests[2].messages.at(-1).content).toContain('"accepted":true')
        expect(approveTool).not.toHaveBeenCalled()
        const before = await service.inspect()
        const sender = before.agents.find(member => member.name === 'audit')
        expect(sender).toMatchObject({status:'running',lastReceipt:null})
        expect(messages).toMatchObject([{kind:'message',fromMemberId:sender.id,toMemberId:SESSION,
          sessionId:SESSION,messageId:expect.stringMatching(/^teammate-report-[a-f0-9]{32}$/)}])
        expect(JSON.parse(messages[0].body)).toEqual({kind:'progress',memberId:sender.id,name:'audit',
          role:'reviewer',turnId:sender.activeTurnId,message:args.message})
        expect(startTurn).not.toHaveBeenCalled()
        release.resolve()
        await vi.waitFor(() => expect(messages).toHaveLength(2),{timeout:10000})
        const after = await service.inspect()
        expect(messages[1]).toMatchObject({kind:'completion',fromMemberId:sender.id,toMemberId:SESSION})
        expect(JSON.parse(messages[1].body)).toMatchObject({status:'completed',answer:'Final verdict with independent evidence.'})
        expect(after.state.receipts).toMatchObject([{memberId:sender.id,turnId:sender.activeTurnId,status:'completed'}])
        expect(after.state.messages.filter(row=>row.to===SESSION).map(row=>row.delivery.reportOnly)).toEqual([true,true])
      } finally {
        release.resolve()
        await service.close()
      }
      await withResource(await createTeammatesService(options), async reopened => {
        expect((await reopened.inspect()).state.messages.filter(row=>row.to===SESSION)).toHaveLength(2)
        expect(messages).toHaveLength(2)
        expect(startTurn).not.toHaveBeenCalled()
        expect(requests).toHaveLength(3)
      })
    })
  } finally {
    await scratch.remove()
  }
})

import {expect,it,vi} from 'vitest'
import {withResource} from '@ih-neo/local-session'
import {recoveryFixture,nextBudget,sessionId} from '../packages/local-session/test/automatic-checkpoint-recovery.fixture.mjs'
import {conflictLabel} from '../apps/desktop/src/auto-summary-label.mjs'

it.skipIf(!process.env.IH_AUDIT_GATEWAY)('keeps evidence of selection at v1 after losing the control acknowledgement and a later manual switch to v2',async()=>{
 const cleanup=[]
 try{
  const f=await recoveryFixture(process.env.IH_AUDIT_GATEWAY,fn=>cleanup.push(fn));await f.restoreSnapshot()
  const lost=(h,p)=>h.kind==='ih-neo/auto-summary-control'&&p?.value?.lastSettled?.status==='applied'?{before:'lose control confirmation after application'}:undefined
  await withResource(await f.open(lost,[]),async ws=>{
    await f.foreground(ws,'recover-then-switch',nextBudget)
    const selected=(await ws.modelWork.context(sessionId)).selected
    expect(selected.version).toBe(1)
    expect((await ws.autoSummary.status(sessionId)).pending.operationId).toBe(f.intent.operationId)
    await ws.modelWork.select(sessionId,1,null)
  })
  const before=f.counts();expect(before).toEqual({foreground:1,summary:1})
  await withResource(await f.open(),async ws=>withResource(ws.backgroundJobs(),async jobs=>{
    await ws.autoSummary.reconcile(sessionId,jobs)
    const s=await ws.autoSummary.status(sessionId,jobs)
    expect(s.selectionConflict).toMatchObject({jobId:f.intent.jobId,expectedVersion:0,successorVersion:1,observedVersion:2,wasSelectedAtSuccessor:true})
    expect(s.jobEvidence.id).toBe(s.selectionConflict.jobId)
    expect(conflictLabel(s).title).toContain('該摘要曾被選用，後來選擇已變更')
    expect((await ws.modelWork.context(sessionId)).selected).toEqual({version:2,summary:null})
    expect(f.counts()).toEqual(before)
  }))
 }finally{try{for(const fn of cleanup.reverse())await fn()}finally{vi.unstubAllEnvs()}}
},35000)

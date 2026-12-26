import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  commandSucceeded, recoveryArgsDigest, recoveryOperationKey, requiresRecordedApproval, toolNotStarted,
} from '@ih-neo/local-session'

it('distinguishes the managed command approval gate from session-local task bookkeeping', () => {
  expect(requiresRecordedApproval('run_command','ask-changes')).toBe(true)
  expect(requiresRecordedApproval('team_task_update','ask-changes')).toBe(false)
  expect(requiresRecordedApproval('team_task_update','ask-all')).toBe(true)
})

it('distinguishes refusal before launch from unconfirmed effects and partial command failure', () => {
  expect(toolNotStarted('run_local_command','COMMAND_START_FAILED')).toBe(true)
  expect(toolNotStarted('run_local_command','LOCAL_COMMAND_ALREADY_ACCEPTED')).toBe(false)
  expect(toolNotStarted('run_command','COMMAND_WORKSPACE_CHANGED')).toBe(true)
  expect(toolNotStarted('run_command','COMMAND_CANCELLED',{status:'cancelled-before-spawn'})).toBe(true)
  expect(toolNotStarted('run_command','COMMAND_CANCELLED',{status:'cancelled'})).toBe(false)
  expect(toolNotStarted('run_command','COMMAND_TIMEOUT')).toBe(false)
  expect(toolNotStarted('run_command','COMMAND_FAILED',{exitCode:2})).toBe(false)
  expect(toolNotStarted('run_code','PTC_INVALID_REQUEST')).toBe(true)
  expect(toolNotStarted('run_code','PTC_RUN_TIMEOUT')).toBe(false)
  expect(toolNotStarted('run_code','TOOL_EFFECT_UNRESOLVED')).toBe(true)
})

it('requires a clean zero exit for a command, independent of tool or program success', () => {
  expect(commandSucceeded({exitCode:0})).toBe(true)
  expect(commandSucceeded({status:'completed',exitCode:0,signal:null})).toBe(true)
  for (const receipt of [{exitCode:null,signal:'SIGTERM'},{exitCode:17},{status:'running'},
    {jobId:'a'.repeat(32)},{running:true},{signal:'SIGTERM'},{cancelled:true},{timedOut:true},
    {cleanup:'unconfirmed'},{cleanupConfirmed:false},{outcomeUnknown:true}])
    expect(commandSucceeded({status:'completed',exitCode:0,...receipt})).toBe(false)
  expect(commandSucceeded({status:'completed'})).toBe(false)
})

it('matches canonical PTC argument digests and stable command or task targets', () => {
  const bytes = '{"a":[{"b":2,"z":1}],"c":"值"}'
  expect(recoveryArgsDigest({c:'值',a:[{z:1,b:2}]}))
    .toBe('sha256:' + createHash('sha256').update(bytes).digest('hex'))
  const command = recoveryOperationKey('run_command',{command:'export report',timeoutMs:3000})
  expect(command).toBe(recoveryOperationKey('run_local_command',{command:'export report',run_in_background:true}))
  expect(command).not.toBe(recoveryOperationKey('run_command',{command:'export inventory'}))
  const task = recoveryOperationKey('team_task_update',{taskId:'task-1',action:'claim'})
  expect(task).toBe(recoveryOperationKey('team_task_update',{taskId:'task-1',action:'release'}))
  expect(task).not.toBe(recoveryOperationKey('team_task_update',{taskId:'task-2',action:'claim'}))
})

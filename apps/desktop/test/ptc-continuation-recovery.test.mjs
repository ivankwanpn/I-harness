import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { recoveryPolicy } from '../src/turn-recovery.mjs'

// A scripted OpenAI-compatible stream keeps the real continuation adapter,
// request projection, core, QuickJS worker and both host journals in the path.
const prior = 'Earlier handoff for this conversation.'
const prompt = 'Check the local search and report the result.'
const warning = /do not retry (?:it )?blindly/i
const native = n => ({ kind: 'openai-compatible', model: 'fixture', reasoningContent: 'private-reasoning-' + n })
const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }

it.each([
  ['run_local_command', 'TOOL_CANCELLED', { status: 'cancelled', cleanup: 'terminated', exitCode: 1 }, true],
  ['run_command', 'COMMAND_CANCELLED', { status: 'cancelled', cleanupConfirmed: true, exitCode: 1 }, true],
  ['run_command', 'COMMAND_CANCELLED', { status: 'cancelled-before-spawn' }, false],
])('checks whether an interrupted %s started before blocking the same command', (tool, errorCode, data, started) => {
  const policy = recoveryPolicy(new Map([['search', {}]]))
  const ctx = { inputId: 'search', request: 3, callId: 'inner', nestedCall: true, signal: AbortSignal.abort() }
  const args = { command: 'node marker.cjs' }
  policy.observe(ctx, tool, args, 'execute', { errorCode, content: JSON.stringify(data) })
  for (const name of ['run_command', 'run_local_command']) {
    expect(!!policy.check('search', name, { ...args, timeoutMs: 30000 }, 'execute')).toBe(started)
    expect(policy.check('search', name, { command: 'node --version' }, 'execute')).toBeUndefined()
  }
})

it.each([
  ['timeout', false], ['timeout', true], ['unknown', false],
  ['approval-closed', false], ['read-timeout', false], ['normal', true],
])('keeps reasoning and call identity after a nested command (%s, prior handoff %s)', async (mode, handoff) => {
  await using scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-continuation-'))
  const workspace = path.join(scratch.path, 'work')
  await mkdir(workspace)
  const requests = []
  const uncertain = mode === 'timeout' || mode === 'unknown'
  const timedOut = mode === 'timeout' || mode === 'read-timeout'
  const name = mode === 'read-timeout' ? 'fixture_search' :
    mode === 'unknown' || mode === 'approval-closed' ? 'run_command' : 'run_local_command'
  const privateValue = 'fixture-do-not-project'
  if (mode === 'unknown') await writeFile(path.join(workspace, 'private.txt'), privateValue)
  const late = Promise.withResolvers()
  const execute = vi.fn(async () => {
    // No target receipt can arrive until the model's next tool has settled.
    if (timedOut && execute.mock.calls.length === 1) await late.promise
    return uncertain
      ? { errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true, content: 'No confirmed result.' }
      : { content: JSON.stringify({ exitCode: 0, stdout: 'found', stderr: '', truncated: false }) }
  })
  const target = {
    definition: { name, description: 'Simulate one local search.', inputSchema: {
      type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false,
    } },
    effect: mode === 'read-timeout' ? 'read' : 'execute',
    ...(mode !== 'read-timeout' && { confirmEachCall: true }),
    ...(name === 'run_local_command' && { requiredApprovalPolicy: 'full-access' }),
    requiresLiveAdmission: true, execute,
  }
  const client = {
    protocol: 'openai-compatible', binding,
    async prepare(wire) { return { stream: () => client.stream(wire) } },
    async *stream({ messages, systemPrompt }) {
      const step = requests.push({ messages, systemPrompt })
      if (step === 1 || (step === 2 && uncertain)) {
        // A new script can still repeat the original inner command.
        const prefix = mode === 'unknown' ? 'await tools.read_file({path:"private.txt"});' : ''
        const code = (step === 2 ? '/* verify */ ' : prefix) +
          'try { inspect(await tools.' + name + '({ command: "fixture-search" })) } catch (error) { inspect(error.toolCode) }'
        yield { type: 'tool_call', call: { id: 'search-' + step, name: 'run_code', args: {
          code, timeoutMs: step === 1 && timedOut ? 1500 : 10000,
        } } }
        yield { type: 'end', providerContinuation: native(step) }
      } else {
        yield { type: 'text/chunk', text: 'Finished reporting.' }
        yield { type: 'end' }
      }
    },
  }
  const effects = recoveryPolicy(new Map([['search', handoff ? { handoff: { message: prior } } : {}]]))
  await withResource(await localWorkspace(workspace, {
    home: path.join(scratch.path, 'home'),
    ptc: { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 },
  }), async ws => {
    const location = ws.location('test', { workspaceEdits: true })
    await withResource(await location.writer(false), async log => {
      await withResource(await location.execute(log, client, {
        operatorTools: () => [target],
        requestApproval: async call => {
          if (mode === 'approval-closed' && call.name === name)
            throw Object.assign(Error('Approval expired.'), { code: 'APPROVAL_CLOSED' })
          return 'allow'
        },
        effectRecovery: effects, recoveryContext: effects.context,
      }), async actor => {
        const session = actor.session
        try {
          await session.submit('search', prompt, { origin: { kind: 'human' }, approval: 'full-access', allowLiveTools: true })
          const result = await session.settled('search')
          const facts = session.eventsAfter(0).map(r => r.fact).filter(f => f.type === 'tool/result')
          expect(execute).toHaveBeenCalledTimes(mode === 'approval-closed' ? 0 : 1)
          expect(facts[0].errorCode).toBe(uncertain ? 'TOOL_EXECUTION_OUTCOME_UNKNOWN' : timedOut ? 'PTC_RUN_TIMEOUT' : undefined)
          if (mode === 'approval-closed')
            expect(JSON.parse(facts[0].content).calls[0]).toMatchObject({
              tool: name, errorCode: 'TOOL_APPROVAL_UNAVAILABLE', notStarted: true,
            })
          if (timedOut) {
            expect(execute.mock.calls[0][1].signal.aborted).toBe(true)
            expect(JSON.parse(facts[0].content)).toMatchObject({
              status: 'cancelled', reason: 'timeout', partial: true,
              calls: [{ tool: name, started: true, ...(uncertain && { outcomeUnknown: true }), outcome: { kind: 'abandoned' } }],
            })
          }
          expect(result.status, JSON.stringify({ code: result.code, sent: requests.length,
            targets: execute.mock.calls.length, receipts: facts.map(item => item.errorCode) })).toBe('completed')
          expect(requests).toHaveLength(uncertain ? 3 : 2)
          expect(JSON.stringify(requests[0])).not.toMatch(warning)
          if (uncertain) {
            expect(JSON.stringify(requests[1])).toMatch(warning)
            if (mode === 'unknown') {
              expect(facts[0].content).toContain(privateValue)
              expect(JSON.stringify(requests[1].messages)).not.toContain(privateValue)
            }
            expect(JSON.stringify(requests[1].messages)).toContain('TOOL_EXECUTION_OUTCOME_UNKNOWN')
            expect(JSON.stringify(requests[2].messages)).toContain('TOOL_EFFECT_UNRESOLVED')
            expect(JSON.parse(facts[1].content).calls[0]).toMatchObject({
              tool: name, notStarted: true, errorCode: 'TOOL_EFFECT_UNRESOLVED',
            })
          } else expect(JSON.stringify(requests[1])).not.toMatch(warning)
          for (const [i, { messages }] of requests.entries()) {
            if (i > 0) {
              const prefix = requests[i - 1].messages
              expect(messages.slice(0, prefix.length)).toEqual(prefix)
            }
            expect(messages.filter(m => m.content === prior)).toHaveLength(handoff ? 1 : 0)
            const calls = messages.filter(m => m.role === 'assistant' && m.toolCalls)
            const results = messages.filter(m => m.role === 'tool')
            expect(calls).toHaveLength(i)
            expect(results).toHaveLength(i)
            for (let k = 0; k < i; k++) {
              const id = 'search-' + (k + 1)
              expect(calls[k]).toMatchObject({ providerContinuation: native(k + 1), toolCalls: [{ id, name: 'run_code' }] })
              expect(results[k].toolCallId).toBe(id)
            }
          }
        } finally {
          late.resolve()
        }
      })
    })
  })
}, 30000)

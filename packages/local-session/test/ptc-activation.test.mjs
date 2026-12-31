import { expect, it } from 'vitest'
import { createPtcRunCodeTool, loadPtcQuickJsRuntime, normalizePtcConfig } from '../src/ptc-host.mjs'
import { programReceipts } from '../src/ptc-receipts.mjs'

const binding = (name, effect) => ({ effect, definition: { name, description: 'Offline probe',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false } } })

it.each(['run_command', 'run_local_command'])('limits %s launcher failures to one program, keeping terminal evidence', async launcher => {
  const saved = [], delivered = []
  const { tool } = createPtcRunCodeTool({
    config: normalizePtcConfig({ mode: 'registry', limits: { maxCalls: 12 }, execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 }),
    createRuntime: await loadPtcQuickJsRuntime(), tools: [],
    bindings: [binding(launcher, 'execute'), binding('lookup', 'read')],
    recordCall(_intent, receipt) { if (receipt) saved.push(receipt) },
  })
  const code = `await Promise.allSettled(['a','b','c','d'].map(id => tools.${launcher}({id}))); return await tools.lookup({})`
  const run = async spawnErrorCode => {
    delivered.length = saved.length = 0
    const result = await tool.execute({ code }, {
      signal: new AbortController().signal,
      async invokeNestedTool(call, { onDispatch }) {
        onDispatch('started')
        if (call.name === 'lookup') return { content: 'ok' }
        const { id } = JSON.parse(call.argumentsJson)
        delivered.push(id)
        if (id === 'b' && spawnErrorCode) {
          const local = launcher === 'run_local_command'
          return { errorCode: local ? 'COMMAND_START_FAILED' : 'COMMAND_SPAWN_FAILED',
            content: JSON.stringify({ status: local ? 'not-started' : 'spawn-failed', spawnErrorCode }) }
        }
        return { content: JSON.stringify({ exitCode: id === 'a' ? 0 : 7, stdout: '', stderr: '', truncated: false }) }
      },
    })
    expect(result.errorCode).toBeUndefined()
    expect(JSON.parse(result.content).value).toBe('ok')
    return programReceipts({ name: 'run_code', argumentsJson: JSON.stringify({ code }) }, result)
  }
  for (const type of ['ENOENT', 'EACCES', 'EPERM', 'ENOMEM']) {
    const steps = await run(type)
    expect(delivered).toEqual(['a', 'b'])
    for (const i of [2, 3]) {
      expect(saved[i]).toMatchObject({ status: 'not-started', change: 'none', errorCode: 'COMMAND_START_SUPPRESSED' })
      expect(steps[i].result).toMatchObject({ errorCode: 'COMMAND_START_SUPPRESSED', notStarted: true })
    }
  }
  for (const type of ['E2BIG', 'UNKNOWN', undefined]) {
    await run(type)
    expect(delivered).toEqual(['a', 'b', 'c', 'd'])
  }
}, 20000)

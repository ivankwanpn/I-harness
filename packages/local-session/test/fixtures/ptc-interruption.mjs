import { appendFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as native from '@ih-neo/session-commit-log'
import { localWorkspace } from '@ih-neo/local-session'

// Started only by the isolated regression fixture. The parent kills this process
// at an observed boundary, never the test runner or an existing workspace.
const [directory, stage] = process.argv.slice(2)
if (!process.send || !['approved', 'effect', 'recorded', 'committed', 'partial'].includes(stage) ||
    path.dirname(directory) !== path.resolve(tmpdir()) || !path.basename(directory).startsWith('neo-ptc-interrupt-'))
  throw new Error('Expected the PTC interruption test harness')
const workspace = path.join(directory, 'project')
const count = event => appendFile(path.join(directory, 'counts'), event + '\n')
async function at(boundary) {
  if (boundary !== stage) return
  process.send({ boundary })
  await new Promise(() => {})
}
function instrument(log) {
  const wrapper = Object.create(log)
  wrapper.append = async (...args) => {
    const saved = await log.append(...args)
    const payload = saved.ops?.[0]?.patch
    if (payload?.value?.kind === 'ih-neo/ptc-run') await at('recorded')
    if (payload?.neoTextFact?.type === 'tool/result' && payload.neoTextFact.callId === 'program') {
      await at('committed')
      await at('partial')
    }
    return saved
  }
  return wrapper
}
const storage = {
  ...native,
  async openCommitLog(options, mode) {
    const log = await native.openCommitLog(options, mode)
    return mode === 'write' ? instrument(log) : log
  },
  async createCommitLog(options, header) { return instrument(await native.createCommitLog(options, header)) },
}
const ws = await localWorkspace(workspace, {
  home: path.join(directory, 'home'), storage,
  ptc: { mode: 'registry', execution: { timeoutMs: 20000 }, maxTimeoutMs: 20000 },
})
const read = {
  definition: {
    name: 'fixture_read', description: 'Read a fixed sample.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  effect: 'read', concurrencySafe: true,
  async execute({ id }) {
    if (!['a', 'b'].includes(id)) throw new Error('Unexpected read')
    await count('read')
    return { content: await readFile(path.join(workspace, id), 'utf8') }
  },
}
const create = ws.workspaceChatTools().find(t => t.definition.name === 'create_workspace_file')
const write = {
  ...create,
  async execute(args, ctx) {
    // The real per-call approval returned. No external operation received this yet.
    await at('approved')
    await count('received')
    await count('started')
    const result = await create.execute(args, ctx)
    if (result.errorCode) throw new Error(result.errorCode)
    await count('effect')
    await at('effect')
    if (stage === 'partial')
      return { errorCode: 'COMMAND_FAILED', content: JSON.stringify({ exitCode: 1, stderr: 'post-write failure' }) }
    return result
  },
}
const code = [
  'const results = await Promise.all([tools.fixture_read({id:"a"}), tools.fixture_read({id:"b"})])',
  'await tools.create_workspace_file({path:"result.txt",content:results.join("+")})',
].join('\n')
const model = {
  async generate(req) {
    await count('model')
    if (req.step !== req.start) throw new Error('Unexpected additional model request')
    return { type: 'tools', calls: [{ name: 'run_code', id: 'program', argumentsJson: JSON.stringify({ code }) }] }
  },
}
const loc = ws.location('ptc-crash', { workspaceEdits: true })
const log = await loc.writer(false)
const actor = await loc.execute(log, model, {
  operatorTools: () => [read, write],
  requestApproval: async call => {
    if (call.name === 'create_workspace_file') await count('approved')
    return 'allow'
  },
})
await actor.submit('work', 'Run the fixture.', model, true, undefined, undefined, 'ask-changes')
const settled = await actor.session.settled('work')
throw new Error('Boundary missed: ' + [settled.status, settled.code,
  ...actor.session.eventsAfter(0).filter(r => r.fact.type === 'tool/result').map(r => r.fact.errorCode)].join(' '))

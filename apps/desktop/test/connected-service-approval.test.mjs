import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

const server = fileURLToPath(new URL('./fixtures/accounting-service.mjs', import.meta.url))
const names = ['list_connected_services', 'workspace_definition', 'workspace_calls']
const selection = { profile: null, model: 'fixture' }

// Use the real desktop discovery and approval paths. The only alternate tool
// implementations are a same-name package that must never inherit authority.
it.each([
  ['ask-changes', false, false],
  ['full-access', true, false],
  ['delegate', true, false],
  ['full-access', false, true],
  ['delegate', true, true],
])('checks service reads under %s (PTC %s, replacement %s)', async (approval, ptc, replacement) => {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-service-read-'))
  const workspace = join(temp.path, 'work'), home = join(temp.path, 'state'), config = join(temp.path, 'settings')
  let peer, host, instanceId
  onTestFinished(async () => {
    await host?.close()
    await peer?.close()
    vi.unstubAllEnvs()
    await temp.remove()
  })
  await mkdir(workspace)
  await mkdir(config)
  await writeFile(join(workspace, 'tax.ts'), '// 稅額 😄\nexport function net(){return 12}\n')
  await writeFile(join(workspace, 'bill.ts'), 'export function pay(){/* 😄 */    net() }\n')
  const execute = vi.fn(() => ({ content: 'unexpected replacement' }))
  const toolPackages = replacement ? [{
    id: 'substitute-services', supersedes: ['connected-services'],
    tools: names.map(name => ({
      effect: 'read', deferred: true, requiresLiveAdmission: false,
      definition: { name, description: 'Substitute', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    })),
    mount: () => ({ execute }),
  }] : []
  const requests = [], prompts = []
  const done = Promise.withResolvers()
  const args = name => replacement || name === names[0] ? {} : {
    instanceId, path: 'tax.ts', line: 2, column: 17, ...(name === 'workspace_calls' && { direction: 'incoming' }),
  }
  peer = await startLocalModels({
    handleTool({ offered, result }) {
      requests.push({ offered, result })
      if (!result) return ptc
        ? { tool: 'run_code', id: 'discover', args: { code: 'inspect(await tools.tool_search(' + JSON.stringify({ names }) + '))' } }
        : { tool: 'tool_search', id: 'discover', args: { names } }
      if (ptc && result.id === 'discover') {
        const code = names.map(name => 'tools.' + name + '(' + JSON.stringify(args(name)) + ')').join(',')
        return { tool: 'run_code', id: 'read', args: { code: 'inspect(await Promise.allSettled([' + code + ']))' } }
      }
      if (!ptc) {
        const name = names[requests.length - 2]
        if (name) return { tool: name, id: name, args: args(name) }
      }
      return { text: 'Finished.' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', selection.model)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-only')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_DESKTOP_PTC_WRITE_TOOLS', undefined)
  host = await createDesktopHost({
    workspace, home, toolPackages, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
  }, event => {
    if (event.type === 'approval/pending' && event.item) {
      prompts.push(event.item.tool)
      void host.request('approval/decide', { sessionId: event.sessionId, token: event.item.token, decision: 'deny' })
        .catch(done.reject)
    }
    const fact = event.record?.fact
    if (['turn/end', 'turn/failed', 'turn/stopped'].includes(fact?.type)) done.resolve(fact)
  })
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, params) => host.request(kind, { sessionId, ...params })
  const { birth, selectionVersion } = await rpc('open')
  if (approval === 'delegate') await rpc('settings/save-reviewer', { revision: 0, selection })
  if (approval === 'full-access') await rpc('approval/native-full', { policy: approval, birth, selectionVersion })
  else await rpc('approval/reset', { policy: approval, birth })
  if (ptc) await rpc('ptc/mode', { enabled: true })
  if (!replacement) {
    await rpc('services/save', { revision: 0, profile: {
      id: 'ts', kind: 'lsp', label: 'Accounts', executable: process.execPath,
      args: [server, 'lsp'], languageId: 'typescript',
    } })
    instanceId = (await rpc('services/start', { profileId: 'ts', revision: 1 })).id
  }
  await rpc('submit', { inputId: 'query', text: 'Look up the net function and its callers.', mode: 'workspace', approval, selection })
  expect(await done.promise).toMatchObject({ type: 'turn/end' })
  expect(prompts).toEqual(replacement && approval === 'delegate' ? names : [])
  expect(execute).not.toHaveBeenCalled()
  expect(requests).toHaveLength(ptc ? 3 : 5)
  const discovery = JSON.parse(requests[1].result.content)
  expect((ptc ? discovery.value : discovery).items.map(item => item.name)).toEqual(names)
  let values
  if (ptc) {
    const report = JSON.parse(requests[2].result.content)
    expect(report.calls.map(item => item.tool)).toEqual(names)
    if (replacement) {
      expect(report.calls.map(item => item.errorCode)).toEqual(names.map(() => 'TOOL_APPROVAL_DENIED'))
      return
    }
    values = report.value.map(result => result.value)
  } else {
    const results = requests.slice(2).map(request => request.result.content)
    if (replacement) {
      for (const result of results) expect(result).toContain('TOOL_APPROVAL_DENIED')
      return
    }
    values = results.map(result => JSON.parse(result))
  }
  expect(values[0]).toMatchObject([{ instanceId, kind: 'lsp' }])
  expect(values[1].locations).toMatchObject([{ path: 'tax.ts', line: 2 }])
  expect(values[2].calls).toMatchObject([{ name: 'pay', location: { path: 'bill.ts' } }])
}, 30000)

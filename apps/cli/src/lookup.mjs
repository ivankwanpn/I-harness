import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { prepareWebSearch } from '@ih-neo/web-search'
import { createCodeMode } from '@ih-neo/code-mode'
import { probeWindowsSandbox } from '@ih-neo/windows-sandbox'
import { localWorkspace, localFailure, withResource } from '@ih-neo/local-session'

export const lookupHelp = `ih-neo search --endpoint URL --query TEXT [--page N] [--confirm DIGEST]
ih-neo code-mode --file PLAN.json [--workspace DIR] [--session ID] [--confirm DIGEST --allow-step ID ...]
ih-neo windows-sandbox status
Search and code-mode show a preview first. All results are JSON. No model request.`

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const refusal = () => localFailure('INVALID_ARGUMENT', lookupHelp)
function options(args, options) {
  try {
    return parseArgs({ args, options: { ...options, json: { type: 'boolean' } } }).values
  } catch {
    throw refusal()
  }
}
const str = { type: 'string' }
async function search(args, signal) {
  const q = options(args, { query: str, page: str, endpoint: str, confirm: str })
  if (!q.query || !q.endpoint) throw refusal()
  const plan = prepareWebSearch(q.endpoint, {
    query: q.query,
    ...(q.page !== undefined && { page: Number(q.page) }),
  })
  const origin = { method: plan.method, url: plan.url, query: plan.query, page: plan.page }
  const version = digest(origin)
  if (q.confirm === undefined) return { ...origin, digest: version }
  if (q.confirm !== version) throw localFailure('SEARCH_CHANGED', '確認的查詢或目的地已變更。')
  return plan.execute(fetch, signal)
}

async function reads(args, signal) {
  const q = options(args, {
    workspace: str,
    session: str,
    file: str,
    confirm: str,
    'allow-step': { type: 'string', multiple: true },
  })
  if (
    !q.file?.trim() ||
    (q.workspace !== undefined && !q.workspace.trim()) ||
    (!q.confirm && q['allow-step'])
  )
    throw refusal()
  let raw
  try {
    raw = JSON.parse(await readFile(q.file, 'utf8'))
  } catch {
    throw refusal()
  }
  return withResource(await localWorkspace(q.workspace ?? process.cwd()), async (ws) => {
    const id = q.session ?? 'main'
    const reader = await ws.location(id).read(true)
    const selected = reader
      ? await withResource(reader, (log) => ({ birth: log.records()[0].digest, header: log.header() }))
      : { header: {} }
    const grant = new Set(q['allow-step'] ?? [])
    const tools = ['search_text', 'read_file'].filter(
      (name) => !selected.header.preset || selected.header.preset.tools?.includes(name),
    )
    const mode = createCodeMode({
      tools: tools.map((name) => ({
        name,
        effect: 'read',
        async execute(call, signal) {
          const args = { ...call.args }
          if (typeof args.inline === 'boolean') delete args.inline
          try {
            const value =
              name === 'search_text'
                ? await ws.searchText(id, false, selected.header, args, signal)
                : await ws.previewFile(id, false, selected.header, args, signal)
            return { content: JSON.stringify(value) }
          } catch (e) {
            signal.throwIfAborted()
            return { errorCode: e.code ?? 'READ_FAILED', content: e.publicMessage ?? 'Read failed.' }
          }
        },
      })),
      authorize(call, signal) {
        signal.throwIfAborted()
        return grant.has(call.id) && tools.includes(call.tool) ? 'allow' : 'deny'
      },
    })
    const plan = mode.preview(raw)
    const version = digest(['reads/v1', ws.sessionScope, id, selected.birth, plan])
    if (q.confirm === undefined)
      return {
        plan,
        digest: version,
        workspace: ws.workspace,
        source: selected.header.proposal ? 'proposal' : 'workspace',
      }
    if (q.confirm !== version) throw localFailure('PLAN_CHANGED', '計畫或工作區已改變，請重新預覽。')
    if ([...grant].some((item) => !plan.steps.some((step) => step.id === item))) throw refusal()
    return mode.run(plan, signal)
  })
}

export async function runLookup(kind, args) {
  if (args.includes('--help')) return console.log(lookupHelp)
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  try {
    if (kind === 'windows-sandbox' && (args[0] !== 'status' || args.slice(1).some((a) => a !== '--json')))
      throw refusal()
    const data =
      kind === 'windows-sandbox'
        ? await probeWindowsSandbox(controller.signal)
        : kind === 'search'
          ? await search(args, controller.signal)
          : await reads(args, controller.signal)
    console.log(JSON.stringify(data))
    if (kind === 'code-mode' && data.status && data.status !== 'completed') process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
  }
}

// A real compiler worker and an ordinary foreground conversation share a synthetic local workspace.
import fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import assert from 'node:assert/strict'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../apps/desktop/src/host.mjs'
import { startLocalModels } from './local-model-server.mjs'
const dir = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? tmpdir(), 'graph-scale-')),
  workspace = path.join(dir, 'books'),
  home = path.join(dir, 'state'),
  runtime = process.env.IH_AUDIT_GATEWAY,
  count = 32
await fs.mkdir(workspace)
const put = async (name, text) => {
  const to = path.join(workspace, name)
  await fs.mkdir(path.dirname(to), { recursive: true })
  await fs.writeFile(to, text)
}
const git = (...args) =>
  execFileSync('git', args, { cwd: workspace, encoding: 'utf8', windowsHide: true }).trim()
const cfg = {
  compilerOptions: {
    types: [],
    target: 'ES2022',
    lib: ['ES5'],
    module: 'ESNext',
    moduleResolution: 'Bundler',
    strict: true,
    composite: true,
    outDir: 'dist',
    rootDir: 'src',
  },
  include: ['src'],
}
await put(
  'tsconfig.json',
  JSON.stringify({ files: [], references: Array.from({ length: count }, (_, i) => ({ path: './b' + i })) }),
)
await put('rates/tsconfig.json', JSON.stringify(cfg))
await put('rates/src/index.ts', 'export function quote(n:number){return n+2}\n')
for (let i = 0; i < count; i++) {
  await put('b' + i + '/tsconfig.json', JSON.stringify({ ...cfg, references: [{ path: '../rates' }] }))
  await put(
    'b' + i + '/src/index.ts',
    "import {quote} from '../../rates/src/index.js'\n" +
      'export const bills = [' +
      Array.from({ length: 8 }, (_, j) => 'quote(' + (i + j) + ')').join(', ') +
      ']\n',
  )
}
git('init', '-q')
git('add', '.')
git(
  '-c',
  'user.name=Neo QA',
  '-c',
  'user.email=qa@invalid.test',
  'commit',
  '-qm',
  'Packages using the same shipping rate',
)
const revision = git('rev-parse', 'HEAD'),
  id = 'scale'
await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) =>
  withResource(await ws.location(id, { propose: true }).writer(false), () => {}),
)
const peer = await startLocalModels({
  handleTool: () => ({ text: 'The foreground conversation remains available.' }),
})
Object.assign(process.env, {
  IH_CONFIG_DIR: path.join(dir, 'isolated-config'),
  IH_NEO_PROTOCOL: 'chat',
  IH_NEO_BASE_URL: peer.baseUrl,
  IH_NEO_MODEL: 'synthetic',
  IH_NEO_API_KEY: 'local-only',
})
const seen = [],
  bus = new EventEmitter(),
  host = await createDesktopHost({ workspace, home, runtime, propose: true }, (e) => {
    seen.push(e)
    bus.emit('notice')
  }),
  req = (k, p = {}) => host.request(k, { sessionId: id, ...p })
const until = async (f) => {
  for (;;) {
    const e = seen.find(f)
    if (e) return e
    await once(bus, 'notice', { signal: AbortSignal.timeout(60000) })
  }
}
const before = process.memoryUsage.rss(),
  start = performance.now()
let peak = before
const meter = setInterval(() => {
  peak = Math.max(peak, process.memoryUsage.rss())
}, 80)
try {
  await req('open')
  const job = await req('references/start', {
    operationId: 'all',
    query: { revision, path: 'rates/src/index.ts', line: 1, column: 17, includeDeclaration: true },
  })
  const running = await until((e) => e.type === 'job' && e.job.id === job.id && e.job.status === 'running')
  assert.match(running.job.runId, /^thread-\d+$/)
  const active = performance.now()
  await req('submit', {
    inputId: 'question',
    text: 'Is the session available during the reference lookup?',
    mode: 'proposal',
    approval: 'scoped',
  })
  await until((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'question')
  const foreground = performance.now()
  const statusAtAnswer = (await req('job', { id: job.id })).status
  const end = await until(
    (e) =>
      e.type === 'job' &&
      e.job.id === job.id &&
      ['completed', 'failed', 'unconfirmed', 'stopped'].includes(e.job.status),
  )
  assert.equal(end.job.status, 'completed', end.job.code)
  const page = await req('references/page', { query: { id: job.id } })
  assert.deepEqual(
    [page.coverage.projects, page.coverage.programs, page.coverage.files],
    [count + 2, count + 1, count + 1],
  )
  assert.equal(
    statusAtAnswer,
    'running',
    'The ordinary reply must finish while the real graph worker is still running',
  )
  const rows = []
  let current = page
  for (;;) {
    rows.push(...current.matches)
    if (!current.nextCursor) break
    current = await req('references/page', { query: { id: job.id, cursor: current.nextCursor } })
  }
  assert.equal(rows.filter((h) => /^b\d+\/src\/index\.ts$/.test(h.path) && h.line === 2).length, count * 8)
  assert.equal(peer.calls.length, 1)
  const result = {
    configs: page.coverage.projects,
    programs: page.coverage.programs,
    trackedFiles: page.coverage.files,
    calls: count * 8,
    locations: page.total,
    originalWorker: running.job.runId,
    ordinaryModelRequests: peer.calls.length,
    statusAtAnswer,
    foregroundMs: Math.round(foreground - active),
    throughLastPageMs: Math.round(performance.now() - start),
    peakProcessRssIncreaseMiB: Math.ceil((peak - before) / 1048576),
  }
  await fs.writeFile(path.join(dir, 'measurement.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result))
} finally {
  clearInterval(meter)
  await host.close()
  await peer.close()
}

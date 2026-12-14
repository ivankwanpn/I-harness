import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'

const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const digest = expect.stringMatching(/^[a-f0-9]{64}$/)

// Citations require a hostname. Route any attempt to open one back to the request counter.
const loopback = 'data:text/javascript,' + encodeURIComponent(`
  import dns from 'node:dns'
  const { lookup } = dns
  dns.lookup = (_, ...args) => lookup('127.0.0.1', ...args)
`)

async function fixture() {
  const dir = await mkdtempDisposable(join(await realpath(tmpdir()), 'neo-lookup-'))
  onTestFinished(() => dir.remove())
  const root = dir.path
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: root,
    USERPROFILE: root,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    IH_CONFIG_DIR: join(root, 'settings'),
    IH_NEO_HOME: join(root, 'state'),
    IH_NEO_RUNTIME: process.env.IH_AUDIT_GATEWAY,
    NO_COLOR: '1',
  }
  async function cli(args, code = 0, error) {
    const child = spawn(process.execPath, ['--no-experimental-sqlite', '--import', loopback, entry, ...args], {
      cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
    })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', (s) => (stdout += s))
    child.stderr.setEncoding('utf8').on('data', (s) => (stderr += s))
    const [exit] = await once(child, 'close')
    expect(exit, stderr || stdout).toBe(code)
    if (error) {
      expect(stdout).toBe('')
      expect(stderr).toMatch(error)
      return
    }
    expect(stderr).toBe('')
    return JSON.parse(stdout)
  }
  return { root, cli }
}

const file = 'src/atlas.txt'
const text = 'quartz station\nOnly visible on a full read.\n'
const other = 'Distinct second document.'
const locate = { id: 'locate', tool: 'search_text', args: { pattern: 'quartz station' } }
const read = {
  id: 'inspect',
  tool: 'read_file',
  args: {
    path: { $ref: 'locate', path: ['matches', 0, 'path'] },
    version: { $ref: 'locate', path: ['matches', 0, 'version'] },
  },
}
const later = { id: 'later', tool: 'read_file', args: { path: 'other.txt' } }

async function preview(steps) {
  const { root, cli } = await fixture()
  const workspace = join(root, 'project')
  const plan = join(root, 'plan.json')
  await mkdir(join(workspace, 'src'), { recursive: true })
  await writeFile(join(workspace, file), text)
  await writeFile(join(workspace, later.args.path), other)
  await writeFile(plan, JSON.stringify({ steps }))
  const args = ['code-mode', '--file', plan, '--workspace', workspace, '--session', 'atlas']
  const result = await cli(args)
  expect(result).toEqual({ plan: { steps }, workspace, source: 'workspace', digest })
  const confirm = (ids, code, error) =>
    cli([...args, '--confirm', result.digest, ...ids.flatMap((id) => ['--allow-step', id])], code, error)
  return { plan, confirm }
}

it('reads the path and version returned by the authorized search after confirming the preview', async () => {
  const { confirm } = await preview([locate, read])
  const report = await confirm(['locate', 'inspect'])
  expect(report.status).toBe('completed')
  const search = JSON.parse(report.results.locate.content)
  expect(search.matches).toMatchObject([{ path: file, version: digest, line: 1 }])
  const { path, version } = search.matches[0]
  expect(report.steps).toMatchObject([
    { ...locate, status: 'completed', dispatched: true },
    { ...read, status: 'completed', dispatched: true, resolvedArgs: { path, version } },
  ])
  expect(JSON.parse(report.results.inspect.content)).toMatchObject({
    source: 'workspace', path, version, content: text,
  })
}, 30_000)

it('stops at the unapproved read even when another read is explicitly allowed later', async () => {
  const { confirm } = await preview([locate, read, later])
  const report = await confirm(['locate', 'later'], 1)
  expect(report.status).toBe('denied')
  expect(report.steps).toMatchObject([
    { id: 'locate', status: 'completed', dispatched: true },
    { id: 'inspect', status: 'denied', dispatched: false, code: 'APPROVAL_DENIED' },
    { id: 'later', status: 'skipped', dispatched: false },
  ])
  expect(Object.keys(report.results)).toEqual(['locate'])
  expect(JSON.parse(report.results.locate.content).matches).toMatchObject([{ path: file }])
  expect(JSON.stringify(report)).not.toContain('Only visible on a full read.')
  expect(JSON.stringify(report)).not.toContain(other)
}, 30_000)

it('rejects a changed plan under the original digest even with the same granted IDs', async () => {
  const { plan, confirm } = await preview([locate, read])
  await writeFile(plan, JSON.stringify({ steps: [locate, { ...read, args: later.args }] }))
  await confirm(['locate', 'inspect'], 1, /^PLAN_CHANGED\b/)
}, 30_000)

it('refuses to return a different file under the search hit’s version and skips the next read', async () => {
  const mismatch = { ...read, args: { path: later.args.path, version: read.args.version } }
  const { confirm } = await preview([locate, mismatch, later])
  const report = await confirm(['locate', 'inspect', 'later'], 1)
  const [hit] = JSON.parse(report.results.locate.content).matches
  expect(hit).toMatchObject({ path: file, version: digest })
  expect(report.status).toBe('failed')
  expect(report.steps).toMatchObject([
    { id: 'locate', status: 'completed', dispatched: true },
    {
      id: 'inspect', status: 'failed', dispatched: true, code: 'FILE_CHANGED',
      resolvedArgs: { path: later.args.path, version: hit.version },
    },
    { id: 'later', status: 'skipped', dispatched: false },
  ])
  expect(report.results.inspect.errorCode).toBe('FILE_CHANGED')
  expect(report.results).not.toHaveProperty('later')
  expect(JSON.stringify(report)).not.toContain(other)
}, 30_000)

it('sends only the confirmed SearXNG GET and returns the source without opening the link', async () => {
  const { cli } = await fixture()
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url })
    if (!req.url.startsWith('/meta/search?')) return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      results: [{ title: 'Tide table', url: link, content: 'Synthetic low tide', engine: 'fixture' }],
    }))
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  onTestFinished(() => server[Symbol.asyncDispose]())
  const { port } = server.address()
  const endpoint = `http://127.0.0.1:${port}/meta/search`
  const source = `tides.example.test:${port}`
  const link = `http://${source}/article#table`
  const query = 'tide & current + 潮汐'
  const args = ['search', '--endpoint', endpoint, '--query', query, '--page', '2']
  const plan = await cli(args)
  expect(requests).toEqual([])
  expect(plan).toMatchObject({ method: 'GET', query, page: 2, digest })
  const url = new URL(plan.url)
  expect(url.origin + url.pathname).toBe(endpoint)
  expect(Object.fromEntries(url.searchParams)).toEqual({
    format: 'json', categories: 'general', q: query, pageno: '2',
  })
  const wrong = (plan.digest[0] === '0' ? '1' : '0') + plan.digest.slice(1)
  await cli([...args, '--confirm', wrong], 1, /^SEARCH_CHANGED\b/)
  expect(requests).toEqual([])

  const page = await cli([...args, '--confirm', plan.digest])
  expect(requests).toEqual([{ method: 'GET', url: url.pathname + url.search }])
  expect(page).toMatchObject({
    page: 2,
    results: [{
      title: 'Tide table', url: link, source, snippet: 'Synthetic low tide',
      engines: ['fixture'], trust: 'untrusted-web-content',
    }],
  })
}, 30_000)

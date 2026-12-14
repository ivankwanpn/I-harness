import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect, createServer as createHttp2Server } from 'node:http2'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { startLocalModels } from './local-model-server.mjs'

export const sha = (data) => createHash('sha256').update(data).digest('hex')
export const json = (data) => JSON.stringify(data, null, 2) + '\n'
export const routes = {
  chat: { model: 'qa-local' },
  responses: { model: 'qa-local' },
  messages: { model: 'qa-local' },
  gemini: { model: 'gemini-2.5-flash' },
  bedrock: { model: 'amazon.nova-lite-v1:0' },
}

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(key),
  ),
)

export async function environment(dir, route, runtime) {
  const env = {
    ...inherited,
    HOME: path.join(dir, 'user'),
    USERPROFILE: path.join(dir, 'user'),
    APPDATA: path.join(dir, 'user', 'roaming'),
    LOCALAPPDATA: path.join(dir, 'user', 'local'),
    XDG_CONFIG_HOME: path.join(dir, 'user', 'config'),
    XDG_DATA_HOME: path.join(dir, 'user', 'data'),
    XDG_CACHE_HOME: path.join(dir, 'user', 'cache'),
    TEMP: path.join(dir, 'temp'),
    TMP: path.join(dir, 'temp'),
    TMPDIR: path.join(dir, 'temp'),
    IH_CONFIG_DIR: path.join(dir, 'config'),
    IH_NEO_HOME: path.join(dir, 'state'),
    IH_NEO_RUNTIME: runtime,
    IH_NEO_PROTOCOL: route,
    IH_NEO_MODEL: routes[route].model,
    IH_NEO_API_KEY: 'loopback-only',
    IH_NEO_PROMPT_CACHE: 'off',
    NO_PROXY: '127.0.0.1',
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'AKIDNEOFIXTURE',
    AWS_SECRET_ACCESS_KEY: 'loopback-only',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_CONFIG_FILE: path.join(dir, 'no-aws-config'),
    AWS_SHARED_CREDENTIALS_FILE: path.join(dir, 'no-aws-credentials'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(dir, 'no-git-config'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  }
  await Promise.all(
    [
      'HOME',
      'APPDATA',
      'LOCALAPPDATA',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'TEMP',
      'IH_CONFIG_DIR',
    ].map((name) => fs.mkdir(env[name], { recursive: true })),
  )
  return env
}

export const shortPrompt = 'Read price.mjs and report the original unit price.'
export const longPrompt =
  'In a Git proposal, change the unit price from 7 to 9. Inspect the missing inventory file, ' +
  'read the four ledgers and search the catalog before answering. Report the proposed price, the dispatch ' +
  'code at the end of alpha.txt and the code and message from the missing file read. ' +
  'Use retained tool evidence after any context reduction. Do not repeat any original tool operation.'

export const originalCalls = [
  { tool: 'read_file', id: 'call_price', args: { path: 'price.mjs' } },
  { tool: 'apply_patch', id: 'call_patch' },
  { tool: 'read_file', id: 'call_missing', args: { path: 'missing-inventory.txt' } },
  { tool: 'read_file', id: 'call_alpha', args: { path: 'alpha.txt', maxBytes: 12000 } },
  { tool: 'search_text', id: 'call_catalog', args: { pattern: 'IN_STOCK', glob: 'catalog.txt', limit: 32 } },
  ...['beta', 'gamma', 'delta'].map((name) => ({
    tool: 'read_file',
    id: 'call_' + name,
    args: { path: name + '.txt', maxBytes: 12000 },
  })),
]

export function patchArgs(read) {
  assert.equal(read.content, 'export const price = 7\n')
  assert.match(read.revision, /^[a-f0-9]{40}$/)
  assert.ok(read.version)
  return {
    revision: read.revision,
    input:
      '*** Begin Patch\n*** Update File: price.mjs\n@@\n-export const price = 7\n+export const price = 9\n*** End Patch',
    versions: { 'price.mjs': read.version },
  }
}

export async function workspace(dir, env, dispatch) {
  const repo = path.join(dir, 'work')
  const hooks = path.join(dir, 'empty-hooks')
  await Promise.all([fs.mkdir(repo), fs.mkdir(hooks)])
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=' + hooks, ...args], {
      cwd: repo,
      env: { ...env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
    }).trimEnd()
  const files = { 'price.mjs': 'export const price = 7\n', 'local.txt': 'base\n' }
  for (const name of ['alpha', 'beta', 'gamma', 'delta']) {
    files[name + '.txt'] =
      Array.from(
        { length: 82 },
        (_, i) =>
          `${name} ledger row ${i + 1} 香港 ${sha(`${name}-${i}`)} packing weight and billing reference\n`,
      ).join('') + (name === 'alpha' ? `FINAL DISPATCH CODE = ${dispatch}\n` : `${name} ledger EOF\n`)
  }
  files['catalog.txt'] = Array.from(
    { length: 32 },
    (_, i) => `IN_STOCK row ${i + 1} 香港 ${sha(`catalog-${i}`)} ${sha(`stock-${i}`)}\n`,
  ).join('')
  await Promise.all(Object.entries(files).map(([name, data]) => fs.writeFile(path.join(repo, name), data)))
  git('init', '-q', '--initial-branch=qa-source')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.hooksPath', hooks)
  git('config', 'commit.gpgSign', 'false')
  git('config', 'user.name', 'Neo QA')
  git('config', 'user.email', 'fixture@localhost')
  git('add', '.')
  git('commit', '-qm', 'Synthetic active-turn source')
  await fs.writeFile(path.join(repo, 'local.txt'), 'staged only\n')
  git('add', 'local.txt')
  await fs.writeFile(path.join(repo, 'local.txt'), 'working only\n')
  const refs = () => git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/ih-neo')
  const snapshot = async () => ({
    head: git('rev-parse', 'HEAD'),
    branch: git('symbolic-ref', 'HEAD'),
    heads: git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
    indexSha256: sha(await fs.readFile(path.join(repo, '.git', 'index'))),
    staged: git('diff', '--cached', '--binary', '--no-ext-diff'),
    working: git('diff', '--binary', '--no-ext-diff'),
    fileHashes: Object.fromEntries(
      await Promise.all(
        Object.keys(files).map(async (name) => [name, sha(await fs.readFile(path.join(repo, name)))]),
      ),
    ),
  })
  return { repo, git, refs, snapshot, files }
}

export const dispatchCode = () => 'dispatch-' + randomBytes(12).toString('hex')

export function toolSchemas(route, body) {
  switch (route) {
    case 'chat':
      return (body.tools ?? []).map((tool) => tool.function)
    case 'gemini':
      return (body.tools ?? []).flatMap((tool) => tool.functionDeclarations ?? tool.function_declarations)
    case 'bedrock':
      return (body.toolConfig?.tools ?? []).map((tool) => tool.toolSpec).filter(Boolean)
    default:
      return body.tools ?? []
  }
}

export function dialogue(route, body) {
  const messages = body.messages ?? body.input ?? body.contents
  assert.ok(Array.isArray(messages))
  const uses = []
  const results = []
  const texts = []
  for (const entry of messages) {
    // Anthropic preserves plain messages as strings and uses blocks for tool exchanges.
    if (typeof entry.content === 'string') texts.push(entry.content)
    if (route === 'chat') {
      uses.push(...(entry.tool_calls ?? []).map((call) => call.id))
      if (entry.role === 'tool') results.push(entry.tool_call_id)
    } else if (route === 'responses') {
      if (entry.type === 'function_call') uses.push(entry.call_id)
      if (entry.type === 'function_call_output') results.push(entry.call_id)
      if (typeof entry.output === 'string') texts.push(entry.output)
    }
    const blocks = entry.parts ?? entry.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (typeof block.text === 'string') texts.push(block.text)
      if (typeof block.content === 'string') texts.push(block.content)
      if (block.type === 'tool_use') uses.push(block.id)
      if (block.type === 'tool_result') results.push(block.tool_use_id)
      if (block.functionCall) uses.push(block.functionCall.id)
      if (block.functionResponse) {
        results.push(block.functionResponse.id)
        texts.push(JSON.stringify(block.functionResponse.response))
      }
      if (block.toolUse) uses.push(block.toolUse.toolUseId)
      if (block.toolResult) {
        results.push(block.toolResult.toolUseId)
        texts.push(...block.toolResult.content.map(({ text, json }) => text ?? JSON.stringify(json)))
      }
    }
  }
  assert.deepEqual(results, uses, 'wire contains orphaned or reordered tool call/results')
  assert.equal(new Set(results).size, results.length, 'wire contains duplicate tool result IDs')
  const projections = texts.flatMap((text) => {
    if (!text?.startsWith('{"projection":"active-turn-')) return []
    return [JSON.parse(text)]
  })
  return { messages, projections }
}

if (import.meta.main) {
  const { test } = await import('node:test')

  test('Messages reads a plain assistant projection after complete tool exchanges are cut', () => {
    // Captured request-09 used two plain strings. A continuation user message can follow the same marker.
    const projection = {
      projection: 'active-turn-evidence',
      reader: 'read_turn_evidence',
      fromBatch: 1,
      throughBatch: 8,
      calls: 8,
      errors: 1,
      firstRequest: 3,
      throughRevision: 18,
      recentRecorded: { request: 17, results: [{ resultRevision: 18, tool: 'read_file', isError: false }] },
    }
    const marker = { role: 'assistant', content: JSON.stringify(projection) }
    const original = { role: 'user', content: longPrompt }
    assert.deepEqual(dialogue('messages', { messages: [original, marker] }).projections, [projection])

    const continuation = { role: 'user', content: 'Continue with recorded evidence.' }
    const call = {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'call_inventory', name: 'read_turn_evidence' }],
    }
    const result = {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_inventory', content: 'Recorded batches.' }],
    }
    const messages = [original, marker, continuation, call, result]
    assert.deepEqual(dialogue('messages', { messages }).projections, [projection])
    assert.throws(() => dialogue('messages', { messages: messages.slice(0, -1) }), /orphaned or reordered/)
  })
}

export async function capturePeer(dir, route, options) {
  const bedrock = route === 'bedrock'
  const captures = []
  const errors = []
  const peer = await startLocalModels({ ...options, bedrock, onError: (error) => errors.push(error.message) })
  const upstream = new URL(bedrock ? peer.bedrockUrl : peer.baseUrl)
  const sessions = new Set()
  let upstreamSession
  // The relay saves the exact incoming bytes, including SDK serialization, before sending them on.
  async function relay(req, res) {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const packet = Buffer.concat(chunks)
      const index = captures.length + 1
      const file = `request-${String(index).padStart(2, '0')}.json`
      const body = JSON.parse(packet.toString('utf8'))
      assert.ok(req.url.startsWith('/') && !req.url.startsWith('//'))
      const target = new URL(req.url, upstream)
      assert.equal(target.origin, upstream.origin)
      const urlPath = target.pathname
      const sha256 = sha(packet)
      const entry = { index, file, bytes: packet.length, sha256, path: urlPath }
      captures.push(entry)
      await fs.writeFile(path.join(dir, file), packet)
      assert.equal(req.method, 'POST')
      const rejection = await options.reject?.({ index, body, bytes: entry.bytes, sha256 })
      if (rejection) {
        const { status, errorCode, message, inputTokens, contextLimit } = rejection
        entry.rejection = rejection
        res
          .writeHead(status, {
            'content-type': 'application/json',
            ...(status === 503 && { 'retry-after': '0' }),
            ...(bedrock && { 'x-amzn-errortype': errorCode }),
          })
          .end(
            JSON.stringify({
              message,
              inputTokens,
              contextLimit,
              error: { message, code: errorCode, type: errorCode, inputTokens, contextLimit },
            }),
          )
        return
      }
      if (bedrock) {
        const stream = upstreamSession.request({
          ':method': 'POST',
          ':path': req.url,
          'content-type': 'application/json',
          authorization: req.headers.authorization,
        })
        stream.once('response', (headers) => {
          entry.status = headers[':status']
          res.writeHead(entry.status, { 'content-type': headers['content-type'] ?? 'text/plain' })
        })
        stream.end(packet)
        await pipeline(stream, res)
      } else {
        const forwarded = request(target, { method: 'POST' })
        const received = new Promise((resolve, reject) =>
          forwarded.once('response', resolve).once('error', reject),
        )
        forwarded.end(packet)
        const response = await received
        entry.status = response.statusCode
        res.writeHead(entry.status, response.headers)
        await pipeline(response, res)
      }
    } catch (error) {
      errors.push(error.message)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  }
  const server = bedrock ? createHttp2Server({}, relay) : createServer(relay)
  server.on('session', (session) => {
    sessions.add(session)
    session.once('close', () => sessions.delete(session))
  })
  try {
    if (bedrock) {
      upstreamSession = connect(upstream)
      upstreamSession.on('error', (error) => errors.push(error.message))
    }
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  } catch (error) {
    upstreamSession?.destroy()
    await peer.close()
    throw error
  }
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    captures,
    errors,
    async close() {
      upstreamSession?.destroy()
      for (const session of sessions) session.destroy()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
      await peer.close()
      await fs.writeFile(path.join(dir, 'wire.json'), json({ captures, errors }))
    },
  }
}

export async function nativeLog(home) {
  const paths = (await fs.readdir(home, { recursive: true })).filter(
    (name) =>
      path.basename(path.dirname(name)) === 'active-turn' &&
      /^session\.v\d+\.jsonl$/.test(path.basename(name)),
  )
  assert.equal(paths.length, 1, 'expected one disk-native session log')
  const file = path.join(home, paths[0])
  const bytes = await fs.readFile(file)
  const rows = bytes
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
  const facts = rows.flatMap((row) =>
    (row.ops ?? []).flatMap((op) => {
      const fact = op.patch?.neoTextFact
      return fact ? [{ revision: row.seq - 1, fact }] : []
    }),
  )
  assert.ok(facts.length, 'expected raw Neo facts in the native commit log')
  return {
    file,
    bytes,
    facts,
    birth: rows[0].digest,
    digests: new Map(rows.map(({ seq, digest }) => [seq - 1, digest])),
  }
}

export async function nativeMeters(home, birth) {
  const files = []
  const usage = []
  const presentations = []
  for (const lane of ['usage', 'model-presentation']) {
    const dir = path.join(home, lane)
    const names = await fs.readdir(dir, { recursive: true }).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const name of names.filter((file) => /^session\.v\d+\.jsonl$/.test(path.basename(file))).sort()) {
      const file = path.join(dir, name)
      const bytes = await fs.readFile(file)
      const [first, ...rows] = bytes
        .toString('utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
      const header = first.ops.find(({ kind }) => kind === 'header')?.value
      assert.equal(header?.birth, birth)
      assert.equal(header.sessionId, 'active-turn')
      files.push({ file, bytes: bytes.length, sha256: sha(bytes) })
      for (const { ops } of rows)
        for (const { patch } of ops) {
          if (patch?.modelUsage) usage.push({ kind: header.kind, receipt: patch.modelUsage })
          if (patch?.value?.inputMeter) presentations.push({ kind: header.kind, reading: patch.value })
        }
    }
  }
  return { files, usage, presentations }
}

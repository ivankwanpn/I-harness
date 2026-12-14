import { expect, it } from 'vitest'
import { createServer } from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile),
  gateway = process.env.IH_AUDIT_GATEWAY,
  product = process.env.IH_NEO_PROTOCOL_PORTABLE
const cli = product
  ? path.join(product, 'resources/app/cli.mjs')
  : fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const node = product ? path.join(product, 'resources/node/node.exe') : process.execPath
const sig = 'bG9jYWwtZml4dHVyZQ=='
async function exercise(parts, expectFailure) {
  const stage = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-google-id-')),
    work = path.join(stage, 'work'),
    home = path.join(stage, 'state')
  await fs.mkdir(work)
  await fs.writeFile(path.join(work, 'april.txt'), 'April 30')
  await fs.writeFile(path.join(work, 'may.txt'), 'May 31')
  const bodies = [],
    server = createServer(async (req, res) => {
      try {
        let wire = ''
        for await (const b of req) wire += b
        const body = JSON.parse(wire)
        bodies.push(body)
        const first = bodies.length === 1
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          'data: ' +
            JSON.stringify({
              candidates: [
                {
                  index: 0,
                  content: {
                    role: 'model',
                    parts: first ? parts : [{ text: 'The receipts have been checked.' }],
                  },
                },
              ],
            }) +
            '\n\n',
        )
        res.end(
          'data: ' +
            JSON.stringify({
              candidates: [{ index: 0, finishReason: 'STOP' }],
              usageMetadata: {
                promptTokenCount: 130,
                cachedContentTokenCount: 80,
                candidatesTokenCount: 8,
                totalTokenCount: 138,
              },
            }) +
            '\n\n',
        )
      } catch {
        res.writeHead(500).end()
      }
    })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const env = {
    ...process.env,
    IH_NEO_HOME: home,
    IH_CONFIG_DIR: path.join(stage, 'config'),
    IH_NEO_RUNTIME: product ? path.join(product, 'resources/gateway') : gateway,
    IH_NEO_BASE_URL: 'http://127.0.0.1:' + server.address().port,
    IH_NEO_MODEL: 'gemini-2.5-flash',
    IH_NEO_PROTOCOL: 'gemini',
    IH_NEO_API_KEY: 'synthetic',
  }
  const ask = async (id) => {
    const args = [
      '--no-experimental-sqlite',
      cli,
      'ask',
      '--workspace',
      work,
      '--session',
      'book',
      '--input-id',
      id,
      '--json',
      'Check ' + id + ' and the evidence in this ledger.',
    ]
    try {
      return {
        exit: 0,
        data: JSON.parse((await run(node, args, { env, windowsHide: true, timeout: 20000 })).stdout),
      }
    } catch (e) {
      if (!e.stdout?.trim()) throw e
      return { exit: e.code, data: JSON.parse(e.stdout) }
    }
  }
  try {
    const first = await ask('first')
    const sub = path.join(home, 'sessions'),
      gen = (await fs.readdir(sub, { recursive: true })).find((p) =>
        p.endsWith(path.join('book', 'session.v15.jsonl')),
      ),
      file = path.join(sub, gen)
    const readFacts = async () =>
      (await fs.readFile(file, 'utf8'))
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l).ops[0]?.patch?.neoTextFact)
        .filter(Boolean)
    const facts = await readFacts()
    if (expectFailure) {
      expect(first.exit).not.toBe(0)
      expect(first.data.input).toMatchObject({ status: 'failed', code: 'MODEL_INVALID_TOOL_CALL' })
      expect(facts.filter((f) => f.type === 'tool/request' || f.type === 'tool/result')).toEqual([])
      expect(bodies).toHaveLength(1)
      return
    }
    expect(first.exit).toBe(0)
    expect(first.data.input.status).toBe('completed')
    expect(bodies).toHaveLength(2)
    const recorded = facts.find((f) => f.type === 'tool/request').calls,
      ids = recorded.map((c) => c.id)
    expect(new Set(ids).size).toBe(parts.length)
    for (let i = 0; i < parts.length; i++)
      if (parts[i].functionCall.id) expect(ids[i]).toBe(parts[i].functionCall.id)
      else expect(ids[i]).toMatch(/^call_neo_[a-f0-9]{32}$/)
    const unwrap = (body) => body.contents.flatMap((c) => c.parts)
    const follow = unwrap(bodies[1]),
      sent = follow.filter((p) => p.functionCall),
      results = follow.filter((p) => p.functionResponse)
    expect(sent.map((p) => p.functionCall.id)).toEqual(ids)
    expect(sent[0].thoughtSignature).toBe(sig)
    expect(results.map((p) => p.functionResponse.id)).toEqual(ids)
    expect(results.map((p) => p.functionResponse.response.content)).toEqual(['April 30', 'May 31'])
    expect(facts.filter((f) => f.type === 'tool/result').map((f) => f.callId)).toEqual(ids)
    expect(JSON.stringify(facts)).not.toContain(sig)
    const before = await fs.readFile(file)
    expect((await ask('reopen')).exit).toBe(0)
    expect(bodies).toHaveLength(3)
    const cold = unwrap(bodies[2])
    expect(cold.filter((p) => p.functionCall).map((p) => p.functionCall.id)).toEqual(ids)
    expect(cold.filter((p) => p.functionResponse).map((p) => p.functionResponse.id)).toEqual(ids)
    expect((await fs.readFile(file)).subarray(0, before.length).equals(before)).toBe(true)
  } finally {
    await new Promise((r) => server.close(r))
    server.closeAllConnections()
  }
}
const call = (file, id, signature) => ({
  functionCall: { name: 'read_file', args: { path: file }, ...(id !== undefined && { id }) },
  ...(signature && { thoughtSignature: sig }),
})
it.skipIf(!gateway).each([false, true])(
  'keeps parallel Gemini calls with optional IDs paired and preserves their original receipts after process restart (mixed=%s)',
  async (mixed) => {
    await exercise(
      [call('april.txt', undefined, true), call('may.txt', mixed ? 'provider_original' : undefined, false)],
      false,
    )
  },
  30000,
)
it.skipIf(!gateway)(
  'rejects an ambiguous supplied Gemini ID before either tool can run',
  async () => {
    await exercise([call('april.txt', 'repeated', true), call('may.txt', 'repeated', false)], true)
  },
  20000,
)

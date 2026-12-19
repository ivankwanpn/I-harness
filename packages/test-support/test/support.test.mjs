import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  GIF,
  JPEG,
  PNG,
  WEBP,
  fixture,
  patch,
  seedProjectReferences,
  seedReferences,
  startLocalModels,
} from '@ih-neo/test-support'

async function scratch(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neo-test-support-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('serves synthetic streaming replies for chat, responses, and messages', async (t) => {
  const server = await startLocalModels()
  t.after(() => server.close())
  for (const [suffix, marker] of [
    ['/v1/chat/completions', '[DONE]'],
    ['/v1/responses', 'response.completed'],
    ['/v1/messages', 'message_stop'],
  ]) {
    const response = await fetch(server.baseUrl + suffix, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'synthetic', messages: [] }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(response.headers.get('content-type'), /^text\/event-stream/)
    assert.ok(text.includes('adapter-ok'))
    assert.ok(text.includes(marker))
  }
  assert.deepEqual(server.calls, ['chat', 'responses', 'messages'])
})

test('completes a synthetic tool exchange and exposes the parsed request', async (t) => {
  const requests = []
  const server = await startLocalModels({
    handleTool(request) {
      requests.push(request)
      return request.result ? { text: 'answer:' + request.result.content } : {
        tool: 'read_file',
        args: { path: 'sample.txt' },
        id: 'call_sample',
      }
    },
  })
  t.after(() => server.close())
  const send = (messages) => fetch(server.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'synthetic', messages, tools: [{ function: { name: 'read_file' } }] }),
  }).then((response) => response.text())
  const first = await send([{ role: 'user', content: 'read the file' }])
  assert.ok(first.includes('call_sample'))
  assert.ok(first.includes('read_file'))
  const second = await send([
    { role: 'user', content: 'read the file' },
    { role: 'tool', tool_call_id: 'call_sample', content: 'sample contents' },
  ])
  assert.ok(second.includes('answer:sample contents'))
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0].offered, ['read_file'])
  assert.equal(requests[0].result, undefined)
  assert.deepEqual(requests[1].result, { id: 'call_sample', content: 'sample contents' })
  assert.match(requests[0].wireSha256, /^[a-f0-9]{64}$/)
  assert.equal(requests[0].path, '/v1/chat/completions')
  assert.equal(requests[0].awsSigned, false)
})

test('can enable the HTTP/2 Bedrock listener and hold the next terminal event', async (t) => {
  const server = await startLocalModels({ bedrock: true })
  t.after(() => server.close())
  assert.match(server.bedrockUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  const held = server.holdNextEnd(50)
  const response = await fetch(server.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const text = await response.text()
  assert.ok(text.includes('message_stop'))
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(held.expired(), true)
})

test('exports valid deterministic image samples', () => {
  for (const sample of [PNG, GIF, JPEG, WEBP]) assert.ok(Buffer.from(sample, 'base64').length > 16)
  assert.equal(Buffer.from(PNG, 'base64').subarray(1, 4).toString(), 'PNG')
  assert.equal(Buffer.from(GIF, 'base64').subarray(0, 4).toString(), 'GIF8')
  assert.deepEqual([...Buffer.from(JPEG, 'base64').subarray(0, 3)], [0xff, 0xd8, 0xff])
  assert.equal(Buffer.from(WEBP, 'base64').subarray(0, 4).toString(), 'RIFF')
})

test('seeds committed reference fixtures with deterministic queries', async (t) => {
  const root = await scratch(t)
  const references = await seedReferences(path.join(root, 'references'))
  assert.match(references.revision, /^[a-f0-9]{40}$/)
  assert.equal(references.query.path, 'domain.ts')
  assert.equal(references.files['domain.ts'], await readFile(path.join(root, 'references', 'domain.ts'), 'utf8'))

  const projects = await seedProjectReferences(path.join(root, 'projects'), {
    extraScopes: 2,
    extraCandidates: 1,
  })
  assert.match(projects.revision, /^[a-f0-9]{40}$/)
  assert.equal(projects.path, 'packages/rates/src/rate.ts')
  assert.equal(projects.consumer, 'packages/orders/src/book.ts')
  assert.ok(projects.files['sections/s1/tsconfig.json'])
  assert.ok(projects.files['detached/tsconfig.audit0.json'])
  assert.equal(projects.column, projects.files[projects.path].indexOf('quote') + 1)
  assert.equal(projects.offset, Buffer.byteLength(projects.files[projects.path].split('quote')[0]))
})

test('seeds the atomic patch repository with committed, staged, and working changes', async (t) => {
  const root = await scratch(t)
  const seeded = await fixture(root)
  assert.match(seeded.head, /^[a-f0-9]{40}$/)
  assert.ok(patch.includes('*** Move to: price.mjs'))
  const state = await seeded.localState()
  assert.equal(state.head, seeded.head)
  assert.equal(state.work, 'working only\n')
  assert.match(state.diff, /working only/)
  assert.match(state.staged, /staged only/)
  assert.ok(state.index.length > 0)
})

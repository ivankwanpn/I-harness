import { createServer } from 'node:http'
import { createServer as createHttp2Server } from 'node:http2'
import { createHash } from 'node:crypto'
import { extraProtocol, extraTools, extraResult, extraReply } from './gemini-bedrock-peer.mjs'

function stream(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  return (frame) => response.write('data: ' + JSON.stringify(frame) + '\n\n')
}

function requestTool(protocol, response, name, args, id, usage) {
  if (protocol === 'bedrock' || protocol === 'gemini')
    return extraReply(protocol, response, { tool: name, args, id }, false, usage)
  const send = stream(response),
    json = JSON.stringify(args)
  if (protocol === 'chat') {
    send({
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: json } }],
          },
          finish_reason: null,
        },
      ],
    })
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage })
    response.end('data: [DONE]\n\n')
  } else if (protocol === 'responses') {
    const item = {
      type: 'function_call',
      id: 'fc_' + id,
      call_id: id,
      name,
      arguments: json,
      status: 'completed',
    }
    send({
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, arguments: '', status: 'in_progress' },
    })
    send({ type: 'response.function_call_arguments.done', item_id: item.id, arguments: json })
    send({ type: 'response.output_item.done', output_index: 0, item })
    send({ type: 'response.completed', response: { status: 'completed', output: [item], usage } })
    response.end()
  } else {
    if (usage) send({ type: 'message_start', message: { usage } })
    send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } })
    send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } })
    send({ type: 'content_block_stop', index: 0 })
    send({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      ...(usage && { usage: { output_tokens: usage.output_tokens } }),
    })
    send({ type: 'message_stop' })
    response.end()
  }
}
function toolOutput(protocol, body) {
  if (protocol === 'bedrock' || protocol === 'gemini') return extraResult(protocol, body)
  const last = (protocol === 'responses' ? body.input : body.messages)?.at(-1)
  let result
  if (protocol === 'responses' && last?.type === 'function_call_output')
    result = { id: last.call_id, content: last.output }
  if (protocol === 'chat' && last?.role === 'tool') result = { id: last.tool_call_id, content: last.content }
  if (protocol === 'messages' && Array.isArray(last?.content)) {
    const block = last.content.find((b) => b.type === 'tool_result')
    if (block) result = { id: block.tool_use_id, content: block.content }
  }
  if (!result) return
  const content =
    typeof result.content === 'string'
      ? result.content
      : result.content?.find((b) => typeof b.text === 'string')?.text
  return { id: result.id, content }
}

/** Local SSE peer for shipped adapters. All requests and keys are synthetic. */
export async function startLocalModels(options = {}) {
  const calls = [],
    toolExchanges = []
  const settings = { truncateMessages: false, omitExtraTerminal: false }
  let nextGate
  async function handle(request, response) {
    try {
      const chunks = []
      for await (const chunk of request) if (options.readFile || options.handleTool) chunks.push(chunk)
      const url = new URL(request.url, 'http://localhost').pathname
      if (request.method === 'GET' && options.catalog && url.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(options.catalog(url)))
        return
      }
      const protocol = url.endsWith('/chat/completions')
        ? 'chat'
        : url.endsWith('/responses')
          ? 'responses'
          : url.endsWith('/messages')
            ? 'messages'
            : extraProtocol(url)
      if (!protocol) {
        response.writeHead(404).end()
        return
      }
      calls.push(protocol)
      const usage = options.usage?.(protocol)
      let answer = 'adapter-ok'
      if (options.readFile || options.handleTool) {
        const packet = Buffer.concat(chunks)
        const body = JSON.parse(packet.toString('utf8'))
        const offered =
          extraTools(protocol, body) ??
          body.tools?.map((t) => (protocol === 'chat' ? t.function?.name : t.name)) ??
          []
        const result = toolOutput(protocol, body)
        if (options.handleTool) {
          const action = await options.handleTool({
            protocol,
            offered,
            result,
            body,
            bytes: packet.length,
            wireSha256: createHash('sha256').update(packet).digest('hex'),
            path: url,
            awsSigned: request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') === true,
          })
          if (action.tool) {
            requestTool(protocol, response, action.tool, action.args, action.id, usage)
            return
          }
          answer = action.text
        } else {
          if (!offered.includes('read_file')) throw Error('read_file was not advertised')
          if (!result) {
            requestTool(protocol, response, 'read_file', { path: options.readFile }, 'call_read', usage)
            return
          }
          if (result.id !== 'call_read') throw Error('tool result identity mismatch')
          const page = JSON.parse(result.content)
          if (page.path !== options.readFile || typeof page.content !== 'string')
            throw Error('invalid file page')
          toolExchanges.push({ protocol, callId: result.id, bytes: Buffer.byteLength(page.content) })
          answer = 'Read from workspace: ' + page.content
        }
      }
      if (protocol === 'gemini' || protocol === 'bedrock')
        return extraReply(protocol, response, { text: answer }, settings.omitExtraTerminal, usage)
      const send = stream(response)
      if (protocol === 'messages' && usage) send({ type: 'message_start', message: { usage } })
      if (protocol === 'chat')
        send({ choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] })
      else if (protocol === 'responses') send({ type: 'response.output_text.delta', delta: answer })
      else send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } })
      const gate = nextGate
      nextGate = undefined
      if (gate) {
        const timer = setTimeout(() => {
          gate.expired = true
          gate.resolve()
        }, gate.timeout)
        try {
          await gate.promise
        } finally {
          clearTimeout(timer)
        }
      }
      if (protocol === 'chat') {
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })
        response.end('data: [DONE]\n\n')
      } else if (protocol === 'responses') {
        send({ type: 'response.completed', response: { status: 'completed', usage } })
        response.end()
      } else {
        if (usage)
          send({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: usage.output_tokens },
          })
        if (!settings.truncateMessages) send({ type: 'message_stop' })
        response.end()
      }
    } catch (error) {
      options.onError?.(error)
      if (!response.headersSent) response.writeHead(400)
      response.end(error.message)
    }
  }
  const server = createServer(handle)
  const sessions = new Set()
  const bedrock = options.bedrock ? createHttp2Server({}, handle) : undefined
  bedrock?.on('session', (s) => {
    sessions.add(s)
    s.once('close', () => sessions.delete(s))
  })
  if (bedrock)
    await new Promise((resolve, reject) => bedrock.once('error', reject).listen(0, '127.0.0.1', resolve))
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(options.port ?? 0, '127.0.0.1', resolve),
  )
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    ...(bedrock && { bedrockUrl: 'http://127.0.0.1:' + bedrock.address().port }),
    calls,
    toolExchanges,
    settings,
    holdNextEnd(timeout = 7000) {
      const gate = { ...Promise.withResolvers(), expired: false, timeout }
      nextGate = gate
      return { release: gate.resolve, expired: () => gate.expired }
    },
    async close() {
      for (const session of sessions) session.destroy()
      if (bedrock) await new Promise((resolve) => bedrock.close(resolve))
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

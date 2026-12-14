import { crc32 } from 'node:zlib'

// Binary event streams exercise the actual AWS SDK decoder against a loopback-only server.
function eventFrame(type, payload) {
  const fields = Object.entries({
    ':message-type': 'event',
    ':event-type': type,
    ':content-type': 'application/json',
  }).map(([name, value]) => {
    const key = Buffer.from(name),
      data = Buffer.from(value),
      length = Buffer.alloc(2)
    length.writeUInt16BE(data.length)
    return Buffer.concat([Buffer.from([key.length]), key, Buffer.from([7]), length, data])
  })
  const headers = Buffer.concat(fields),
    body = Buffer.from(JSON.stringify(payload)),
    prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(16 + headers.length + body.length)
  prelude.writeUInt32BE(headers.length, 4)
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8)
  const frame = Buffer.concat([prelude, headers, body]),
    end = Buffer.alloc(4)
  end.writeUInt32BE(crc32(frame))
  return Buffer.concat([frame, end])
}
export function extraProtocol(url) {
  if (url.endsWith(':streamGenerateContent')) return 'gemini'
  if (url.endsWith('/converse-stream')) return 'bedrock'
}
export function extraTools(protocol, body) {
  if (protocol === 'gemini')
    return (body.tools ?? []).flatMap((t) =>
      (t.functionDeclarations ?? t.function_declarations ?? []).map((f) => f.name),
    )
  if (protocol === 'bedrock') return (body.toolConfig?.tools ?? []).map((t) => t.toolSpec?.name)
}
export function extraResult(protocol, body) {
  if (protocol === 'gemini') {
    const r = body.contents?.at(-1)?.parts?.find((p) => p.functionResponse)?.functionResponse
    if (r) return { id: r.id, content: JSON.stringify(r.response) }
  } else if (protocol === 'bedrock') {
    const r = body.messages?.at(-1)?.content?.find((p) => p.toolResult)?.toolResult
    if (r) {
      const item = r.content.at(-1)
      return { id: r.toolUseId, content: item.text ?? JSON.stringify(item.json) }
    }
  }
}
export function extraReply(protocol, res, action, omitTerminal = false, usage) {
  if (protocol === 'gemini') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const part = action.tool
      ? { functionCall: { id: action.id, name: action.tool, args: action.args } }
      : { text: action.text }
    res.write(
      'data: ' +
        JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [part] } }] }) +
        '\n\n',
    )
    if (!omitTerminal)
      res.write(
        'data: ' +
          JSON.stringify({ candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: usage }) +
          '\n\n',
      )
    res.end()
  } else {
    res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' })
    const send = (type, body) => res.write(eventFrame(type, body))
    send('messageStart', { role: 'assistant' })
    if (action.tool) {
      send('contentBlockStart', {
        contentBlockIndex: 0,
        start: { toolUse: { toolUseId: action.id, name: action.tool } },
      })
      send('contentBlockDelta', {
        contentBlockIndex: 0,
        delta: { toolUse: { input: JSON.stringify(action.args) } },
      })
    } else {
      send('contentBlockDelta', { contentBlockIndex: 0, delta: { text: action.text } })
    }
    send('contentBlockStop', { contentBlockIndex: 0 })
    if (!omitTerminal) send('messageStop', { stopReason: action.tool ? 'tool_use' : 'end_turn' })
    if (usage) send('metadata', { usage, metrics: { latencyMs: 1 } })
    res.end()
  }
}

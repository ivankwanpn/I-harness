// A decoded JSON transport backed by a synthetic peer. No sockets or processes.
export const hello = (version = '2025-11-25', capabilities = { tools: {} }) => ({
  protocolVersion: version,
  capabilities,
  serverInfo: { name: 'specimen-desk', version: '1' },
})

const wire = (value) => JSON.parse(JSON.stringify(value))

export function memoryPeer(serve, dispose) {
  let listener
  const peer = {
    sent: [],
    detached: 0,
    closes: 0,
    frames(method) {
      return peer.sent.map((entry) => entry.frame).filter((frame) => frame.method === method)
    },
    deliver(frame) {
      listener?.message(wire(frame))
    },
    reply(id, result) {
      peer.deliver({ jsonrpc: '2.0', id, result })
    },
    disconnect() {
      listener?.disconnect(new Error('Fixture link lost'))
    },
    transport: {
      subscribe(next) {
        listener = next
        return () => {
          listener = undefined
          peer.detached++
        }
      },
      send(frame, version, signal) {
        const copy = wire(frame)
        peer.sent.push({ frame: copy, version })
        return serve(copy, peer, signal)
      },
      close() {
        peer.closes++
        return dispose?.()
      },
    },
  }
  return peer
}

export function toolPeer(serve = () => {}, greeting = hello(), dispose) {
  return memoryPeer((msg, peer, signal) => {
    if (msg.method === 'initialize') peer.reply(msg.id, greeting)
    else return serve(msg, peer, signal)
  }, dispose)
}

export const specimen = {
  name: 'inspect_label',
  title: 'Inspect label',
  description: 'Read a synthetic label',
  inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] },
  outputSchema: { type: 'object', properties: { count: { type: 'integer' } } },
}

export const readings = [
  { type: 'text', text: 'Blue label' },
  { type: 'image', mimeType: 'image/png', data: 'AQI=' },
  { type: 'audio', mimeType: 'audio/wav', data: 'AwQ=' },
  { type: 'resource_link', name: 'notes', uri: 'fixture://specimen/notes' },
  { type: 'resource', resource: { uri: 'fixture://specimen/label', text: 'blue' } },
]

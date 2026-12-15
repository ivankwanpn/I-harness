// Adapted from DeepSeek Harness web-fetch-http/src/{policy,provider}.ts (MIT).
// See LICENSE-DeepSeek. The standalone IH reader accepts public HTTPS only.
import { lookup } from 'node:dns'
import { get } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { BlockList, isIP } from 'node:net'
import { Buffer } from 'node:buffer'

const restricted = new BlockList()
for (const [block, prefix] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8],
  ['169.254.0.0',16], ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24],
  ['192.88.99.0',24], ['192.168.0.0',16], ['198.18.0.0',15], ['198.51.100.0',24],
  ['203.0.113.0',24], ['224.0.0.0',3],
] as const) restricted.addSubnet(block,prefix)
const unicast = new BlockList()
unicast.addSubnet('2000::',3,'ipv6')
restricted.addSubnet('2001::',23,'ipv6')
restricted.addSubnet('2001:db8::',32,'ipv6')
restricted.addSubnet('2002::',16,'ipv6')
restricted.addSubnet('3fff::',20,'ipv6')

function refused(code: string) {
  return Object.assign(new Error(code), { code })
}

function target(input: string) {
  const url = typeof input === 'string' && input.length <= 2048 && URL.parse(input)
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password ||
    !/^https:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(input) || /[\s\\\x00-\x1f\x7f]/u.test(input) ||
    !url.hostname.includes('.') || isIP(url.hostname) || /(?:^|\.)(localhost|local|internal)\.?$/i.test(url.hostname))
    throw refused('WEB_INVALID_URL')
  url.hash = ''
  return url
}

function request(url: URL, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = get(url, {
      agent: false,
      signal,
      headers: {
        accept: 'text/html, text/markdown, text/plain',
        'accept-encoding': 'identity',
        'user-agent': 'I-Harness/0.2.0',
      },
      // Check and use the very same DNS result for this socket. Keep the
      // original hostname for TLS, and never reuse a connection for another call.
      lookup(host, options, callback) {
        lookup(host, {all:true}, (error, addresses) => {
          const item = addresses?.find(({address, family}) =>
            family === 4 ? !restricted.check(address) :
              family === 6 && unicast.check(address,'ipv6') && !restricted.check(address,'ipv6'))
          if (error || !item || signal.aborted)
            return callback(refused('WEB_ADDRESS_UNAVAILABLE'), '', 0)
          if (options.all) callback(null,[item])
          else callback(null,item.address,item.family)
        })
      },
    }, resolve)
    req.once('error', reject)
  })
}

export async function fetchPublicBytes(input:string, limit:number, cancel?: AbortSignal) {
  const timeout=AbortSignal.timeout(15000)
  const signal=cancel ? AbortSignal.any([cancel,timeout]) : timeout
  let url=target(input)
  for (let hop=0;;hop++) {
    signal.throwIfAborted()
    const response=await request(url,signal)
    try {
      if ([301,302,303,307,308].includes(response.statusCode ?? 0)) {
        const location=response.headers.location
        const next=location && URL.parse(location,url.href)
        if (hop>=3 || !next || next.origin!==url.origin) throw refused('WEB_REDIRECT_BLOCKED')
        url=target(next.href)
        continue
      }
      if (response.statusCode!==200 || (response.headers['content-encoding']??'identity')!=='identity')
        throw refused('WEB_RESPONSE_UNAVAILABLE')
      if (Number(response.headers['content-length'])>limit) throw refused('WEB_RESPONSE_TOO_LARGE')
      const chunks: Buffer[]=[]
      let size=0
      for await (const chunk of response) {
        signal.throwIfAborted()
        size+=chunk.byteLength
        if (size>limit) throw refused('WEB_RESPONSE_TOO_LARGE')
        chunks.push(chunk)
      }
      signal.throwIfAborted()
      return {url:url.href, mediaType:response.headers['content-type']??'', bytes:Buffer.concat(chunks,size)}
    } finally {
      response.destroy()
    }
  }
}

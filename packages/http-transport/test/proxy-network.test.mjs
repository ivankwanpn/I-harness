import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProxyAgent } from 'undici'
import { createSystemFetch } from '@ih-neo/http-transport'
import { closedPort, recordingFetch, startTarget, startTunnelProxy } from './helpers.mjs'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('loopback-only proxy network behaviour', () => {
  it('routes a non-loopback URL through the selected local proxy and returns its response', async () => {
    const target = await startTarget((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('via-tunnel')
    })
    const proxy = await startTunnelProxy(target.port)
    const transport = createSystemFetch({
      env: () => ({ http_proxy: proxy.url }),
      platform: 'linux',
    })
    try {
      const response = await transport.fetch('http://upstream.example.test/hello')
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('via-tunnel')
      expect(proxy.hits.length).toBeGreaterThan(0)
      expect(target.requests).toHaveLength(1)
      expect(target.requests[0].url).toBe('/hello')
    } finally {
      await transport.close()
      await proxy.close()
      await target.close()
    }
  })

  it('reports a proxy connection failure without retrying the request directly', async () => {
    const deadProxyPort = await closedPort()
    const originalFetch = globalThis.fetch
    const calls = []
    const observedFetch = async (input, init) => {
      calls.push({ input, init })
      return originalFetch(input, init)
    }
    globalThis.fetch = observedFetch
    const transport = createSystemFetch({
      env: () => ({ http_proxy: `http://127.0.0.1:${deadProxyPort}` }),
      platform: 'linux',
    })
    try {
      const error = await transport
        .fetch('http://upstream.example.test/no-direct-fallback')
        .catch((caught) => caught)
      expect(error).toBeInstanceOf(Error)
      expect(error.code).toBe('PROXY_REQUEST_FAILED')
      expect(error.message).toBe(
        'The selected proxy request failed. Check the proxy connection and configuration.',
      )
      expect(error.message).not.toContain('127.0.0.1')
      expect(error.message).not.toContain(String(deadProxyPort))
      expect(calls).toHaveLength(1)
      expect(calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
      expect(calls[0].input).toBe('http://upstream.example.test/no-direct-fallback')
    } finally {
      globalThis.fetch = originalFetch
      await transport.close()
    }
  })

  it('normalizes a proxied request abort to AbortError instead of proxy redaction', async () => {
    const stub = recordingFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('raw socket teardown detail')), {
            once: true,
          })
        }),
    )
    const transport = createSystemFetch({
      env: () => ({ https_proxy: 'http://127.0.0.1:9' }),
      platform: 'linux',
    })
    try {
      const controller = new AbortController()
      const pending = transport.fetch('https://upstream.example.test/proxied-abort', {
        signal: controller.signal,
      })
      await vi.waitFor(() => expect(stub.calls).toHaveLength(1))
      expect(stub.calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(stub.calls).toHaveLength(1)
    } finally {
      stub.restore()
      await transport.close()
    }
  })
})

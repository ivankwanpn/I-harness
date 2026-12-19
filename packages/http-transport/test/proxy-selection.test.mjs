import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProxyAgent } from 'undici'
import { createSystemFetch } from '@ih-neo/http-transport'
import { recordingFetch } from './helpers.mjs'

afterEach(() => {
  vi.restoreAllMocks()
})

const CONFIG_ERROR = 'The configured proxy is invalid or unsupported. Use an HTTP or HTTPS proxy.'

describe('explicit environment proxy selection', () => {
  it('bypasses loopback destinations before considering invalid proxy settings', async () => {
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({ http_proxy: 'socks5://invalid', https_proxy: 'socks5://invalid', all_proxy: 'bad' }),
      platform: 'linux',
    })
    try {
      const urls = [
        'http://127.0.0.1:9/loopback',
        'http://127.8.9.10/loopback-range',
        'http://localhost/loopback-name',
        'http://service.localhost/loopback-subname',
        'http://[::1]/loopback-v6',
        'http://[::ffff:127.0.0.1]/loopback-mapped',
      ]
      for (const url of urls) {
        const response = await transport.fetch(url)
        expect(response.status, url).toBe(200)
      }
      expect(stub.calls).toHaveLength(urls.length)
      expect(stub.calls.every((call) => call.init.dispatcher === undefined)).toBe(true)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it.each([
    ['example.test', 'http://api.example.test/path', true],
    ['.example.test', 'http://api.example.test/path', true],
    ['*.internal.test', 'http://build.internal.test/path', true],
    ['example.test:80', 'http://example.test/path', true],
    ['example.test:8080', 'http://example.test/path', false],
    ['https://example.test', 'http://example.test/path', false],
    ['https://example.test', 'https://example.test/path', true],
    ['<local>', 'http://intranet/path', true],
    ['other.test, example.test; more.test', 'http://api.example.test/path', true],
    ['*', 'http://anything.test/path', true],
    ['nomatch.test', 'http://api.example.test/path', false],
  ])('applies no_proxy %s to %s => bypass=%s', async (noProxy, url, bypass) => {
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({ http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', no_proxy: noProxy }),
      platform: 'linux',
    })
    try {
      await transport.fetch(url)
      expect(stub.calls).toHaveLength(1)
      if (bypass) expect(stub.calls[0].init.dispatcher).toBeUndefined()
      else expect(stub.calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('reads uppercase NO_PROXY and selects protocol-specific proxies over all_proxy', async () => {
    const stub = recordingFetch()
    let env = { HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:10', ALL_PROXY: 'http://127.0.0.1:11' }
    const transport = createSystemFetch({ env: () => env, platform: 'linux' })
    try {
      await transport.fetch('http://api.example.test/a')
      expect(stub.calls.at(-1).init.dispatcher).toBeInstanceOf(ProxyAgent)
      await transport.fetch('https://api.example.test/b')
      expect(stub.calls.at(-1).init.dispatcher).toBeInstanceOf(ProxyAgent)

      env = { HTTP_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:11' }
      await transport.fetch('https://api.example.test/no-specific')
      expect(stub.calls.at(-1).init.dispatcher).toBeInstanceOf(ProxyAgent)

      env = { ALL_PROXY: 'http://127.0.0.1:11' }
      await transport.fetch('https://api.example.test/all')
      expect(stub.calls.at(-1).init.dispatcher).toBeInstanceOf(ProxyAgent)

      env = { http_proxy: 'http://127.0.0.1:9', NO_PROXY: 'api.example.test' }
      await transport.fetch('http://api.example.test/bypassed')
      expect(stub.calls.at(-1).init.dispatcher).toBeUndefined()
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('prefers lowercase proxy variables and fails closed when the preferred value is invalid', async () => {
    const stub = recordingFetch()
    let env = { http_proxy: 'http://127.0.0.1:9', HTTP_PROXY: 'socks5://invalid' }
    const transport = createSystemFetch({ env: () => env, platform: 'linux' })
    try {
      await transport.fetch('http://api.example.test/preferred')
      expect(stub.calls.at(-1).init.dispatcher).toBeInstanceOf(ProxyAgent)

      env = { http_proxy: 'socks5://invalid', HTTP_PROXY: 'http://127.0.0.1:9' }
      await expect(transport.fetch('http://api.example.test/blocked')).rejects.toThrow(CONFIG_ERROR)
      expect(stub.calls).toHaveLength(1)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it.each([
    'socks5://127.0.0.1:1080',
    'http://127.0.0.1:9/path',
    'http://127.0.0.1:9?query=1',
    'not a proxy',
    'ftp://127.0.0.1:21',
  ])('rejects invalid explicit proxy %s without dispatching directly', async (proxy) => {
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({ http_proxy: proxy, all_proxy: proxy }),
      platform: 'linux',
    })
    try {
      await expect(transport.fetch('http://api.example.test/blocked')).rejects.toThrow(CONFIG_ERROR)
      expect(stub.calls).toHaveLength(0)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('supports HTTPS proxies supplied through environment variables', async () => {
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({ https_proxy: 'https://127.0.0.1:9' }),
      platform: 'linux',
    })
    try {
      await transport.fetch('https://api.example.test/secure-proxy')
      expect(stub.calls).toHaveLength(1)
      expect(stub.calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
    } finally {
      stub.restore()
      await transport.close()
    }
  })
})

describe('injected system proxy resolver', () => {
  it('maps DIRECT, PROXY, HTTP and HTTPS first routes', async () => {
    const stub = recordingFetch()
    const urls = []
    let route = 'DIRECT'
    const transport = createSystemFetch({
      env: () => ({}),
      platform: 'linux',
      resolveProxy: async (url) => {
        urls.push(url)
        return route
      },
    })
    try {
      await transport.fetch('http://api.example.test/direct')
      expect(stub.calls.at(-1).init.dispatcher).toBeUndefined()
      expect(urls.at(-1)).toBe('http://api.example.test/direct')

      for (const value of ['PROXY 127.0.0.1:9', 'HTTP 127.0.0.1:9', 'HTTPS 127.0.0.1:9', 'proxy 127.0.0.1:9']) {
        route = value
        await transport.fetch('https://api.example.test/proxied')
        expect(stub.calls.at(-1).init.dispatcher, value).toBeInstanceOf(ProxyAgent)
      }

      route = 'PROXY 127.0.0.1:9; DIRECT'
      await transport.fetch('https://api.example.test/first-route')
      expect(stub.calls.at(-1).init.dispatcher).toBeInstanceOf(ProxyAgent)

      route = 'DIRECT; PROXY 127.0.0.1:9'
      await transport.fetch('https://api.example.test/first-direct')
      expect(stub.calls.at(-1).init.dispatcher).toBeUndefined()
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it.each([
    [undefined, 'System automatic proxy resolution returned no route.'],
    ['', 'System automatic proxy resolution returned no route.'],
    ['   ', 'System automatic proxy resolution returned no route.'],
    ['SOCKS 127.0.0.1:1080', CONFIG_ERROR],
    ['PROXY http://127.0.0.1:9', CONFIG_ERROR],
    ['PROXY 127.0.0.1:9/path', CONFIG_ERROR],
    ['DIRECT extra', CONFIG_ERROR],
  ])('rejects invalid resolver result %j', async (route, message) => {
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({}),
      platform: 'linux',
      resolveProxy: async () => route,
    })
    try {
      await expect(transport.fetch('https://api.example.test/route')).rejects.toThrow(message)
      expect(stub.calls).toHaveLength(0)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('redacts resolver failures and skips the resolver for bypassed destinations', async () => {
    const stub = recordingFetch()
    let env = {}
    const resolveProxy = vi.fn(async () => {
      throw new Error('private resolver implementation detail')
    })
    const transport = createSystemFetch({
      env: () => env,
      platform: 'linux',
      resolveProxy,
    })
    try {
      const error = await transport
        .fetch('https://api.example.test/fail-resolver')
        .catch((caught) => caught)
      expect(error).toEqual(Object.assign(new Error('System automatic proxy resolution failed.'), { code: 'PROXY_UNAVAILABLE' }))
      expect(error.message).not.toContain('private resolver')
      expect(stub.calls).toHaveLength(0)

      env = { no_proxy: 'example.test' }
      resolveProxy.mockClear()
      await transport.fetch('https://api.example.test/bypassed')
      expect(resolveProxy).not.toHaveBeenCalled()
      expect(stub.calls).toHaveLength(1)
      expect(stub.calls[0].init.dispatcher).toBeUndefined()
    } finally {
      stub.restore()
      await transport.close()
    }
  })
})

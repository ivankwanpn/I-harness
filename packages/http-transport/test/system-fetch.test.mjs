import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProxyAgent } from 'undici'
import { closeSystemFetch, createSystemFetch, systemFetch } from '@ih-neo/http-transport'
import { recordingFetch, startTarget } from './helpers.mjs'

afterEach(() => {
  vi.restoreAllMocks()
})

const direct = (options = {}) =>
  createSystemFetch({ env: () => ({}), platform: 'linux', ...options })

describe('direct system fetch', () => {
  it('fetches a real loopback HTTP URL without a proxy and joins a request signal', async () => {
    const target = await startTarget()
    const transport = createSystemFetch({
      env: () => ({ http_proxy: 'socks5://invalid', https_proxy: 'socks5://invalid' }),
      platform: 'linux',
    })
    try {
      const response = await transport.fetch(target.url + '/hello')
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('direct-ok')
      expect(target.requests.map((request) => request.url)).toEqual(['/hello'])
    } finally {
      await transport.close()
      await target.close()
    }
  })

  it('accepts only HTTP and HTTPS protocols before any transport dispatch', async () => {
    const stub = recordingFetch()
    const transport = direct()
    try {
      for (const input of [
        'ftp://api.example.test/file',
        'file:///tmp/file',
        'ws://api.example.test/socket',
        new URL('wss://api.example.test/socket'),
      ]) {
        await expect(transport.fetch(input)).rejects.toThrow(
          'System HTTP transport supports HTTP and HTTPS only.',
        )
      }
      expect(stub.calls).toHaveLength(0)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('passes the caller input and a composed abort signal to the current global fetch', async () => {
    const stub = recordingFetch()
    const transport = direct()
    try {
      const request = new Request('https://api.example.test/request', { method: 'POST' })
      const response = await transport.fetch(request)
      expect(response.status).toBe(200)
      expect(stub.calls).toHaveLength(1)
      expect(stub.calls[0].input).toBe(request)
      expect(stub.calls[0].init.signal).toBeInstanceOf(AbortSignal)
      expect(stub.calls[0].init.signal.aborted).toBe(false)
      expect(stub.calls[0].init.dispatcher).toBeUndefined()

      // Direct dispatch consults the global fetch at call time, not at creation time.
      const replacement = recordingFetch(async () => new Response('replacement'))
      try {
        expect(await (await transport.fetch('https://api.example.test/later')).text()).toBe('replacement')
        expect(replacement.calls).toHaveLength(1)
      } finally {
        replacement.restore()
      }
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('does not redact errors raised by a direct fetch', async () => {
    const failure = new Error('direct failure detail')
    const stub = recordingFetch(async () => {
      throw failure
    })
    const transport = direct()
    try {
      await expect(transport.fetch('https://api.example.test/fail')).rejects.toBe(failure)
    } finally {
      stub.restore()
      await transport.close()
    }
  })
})

describe('request abort and close', () => {
  it('rejects a pre-aborted request without calling fetch', async () => {
    const stub = recordingFetch()
    const transport = direct()
    try {
      const controller = new AbortController()
      controller.abort()
      await expect(
        transport.fetch('https://api.example.test/aborted', { signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect(stub.calls).toHaveLength(0)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('aborts while proxy resolution is pending and never dispatches', async () => {
    const started = Promise.withResolvers()
    const resolution = Promise.withResolvers()
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({}),
      platform: 'linux',
      resolveProxy: () => {
        started.resolve()
        return resolution.promise
      },
    })
    try {
      const controller = new AbortController()
      const pending = transport.fetch('https://api.example.test/resolving', {
        signal: controller.signal,
      })
      await started.promise
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      resolution.resolve('PROXY 127.0.0.1:9')
      await Promise.resolve()
      expect(stub.calls).toHaveLength(0)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('aborts an in-flight request and normalizes the rejection to AbortError', async () => {
    const stub = recordingFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        }),
    )
    const transport = direct()
    try {
      const controller = new AbortController()
      const pending = transport.fetch('https://api.example.test/slow', {
        signal: controller.signal,
      })
      await vi.waitFor(() => expect(stub.calls).toHaveLength(1))
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(stub.calls[0].init.signal.aborted).toBe(true)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('honors an abort signal carried by a Request input', async () => {
    const stub = recordingFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        }),
    )
    const transport = direct()
    try {
      const controller = new AbortController()
      const request = new Request('https://api.example.test/request-signal', {
        signal: controller.signal,
      })
      const pending = transport.fetch(request)
      await vi.waitFor(() => expect(stub.calls).toHaveLength(1))
      expect(stub.calls[0].input).toBe(request)
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('closing the transport aborts in-flight requests and rejects later ones', async () => {
    const stub = recordingFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        }),
    )
    const transport = direct()
    try {
      const pending = transport.fetch('https://api.example.test/held')
      await vi.waitFor(() => expect(stub.calls).toHaveLength(1))
      const firstClose = transport.close()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await Promise.all([firstClose, transport.close()])
      await expect(transport.close()).resolves.toBeUndefined()
      await expect(transport.fetch('https://api.example.test/after')).rejects.toThrow(
        'System HTTP transport is closed.',
      )
      expect(stub.calls).toHaveLength(1)
    } finally {
      stub.restore()
      await transport.close()
    }
  })
})

describe('generation guard before transport', () => {
  it('runs after proxy resolution, before dispatch, and invokes returned cleanup', async () => {
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({ https_proxy: 'http://127.0.0.1:9' }),
      platform: 'linux',
    })
    const events = []
    try {
      const response = await transport.fetch('https://api.example.test/proxied', undefined, async () => {
        events.push('guard')
        await Promise.resolve()
        events.push('guard-returned')
        return () => events.push('cleanup')
      })
      expect(response.status).toBe(200)
      expect(events).toEqual(['guard', 'guard-returned', 'cleanup'])
      expect(stub.calls).toHaveLength(1)
      expect(stub.calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('keeps guard and cleanup failures outside proxy redaction', async () => {
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({ https_proxy: 'http://127.0.0.1:9' }),
      platform: 'linux',
    })
    try {
      const guardFailure = new Error('generation changed')
      await expect(
        transport.fetch('https://api.example.test/x', undefined, async () => {
          throw guardFailure
        }),
      ).rejects.toBe(guardFailure)
      expect(stub.calls).toHaveLength(0)

      const cleanupFailure = new Error('issue refused')
      await expect(
        transport.fetch('https://api.example.test/x', undefined, async () => () => {
          throw cleanupFailure
        }),
      ).rejects.toBe(cleanupFailure)
      expect(stub.calls).toHaveLength(0)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('does not dispatch or run cleanup when the request aborts during the guard', async () => {
    const stub = recordingFetch()
    const release = Promise.withResolvers()
    const cleanup = vi.fn()
    const transport = direct()
    try {
      const controller = new AbortController()
      const pending = transport.fetch('https://api.example.test/guard-abort', { signal: controller.signal }, async () => {
        await release.promise
        return cleanup
      })
      await Promise.resolve()
      controller.abort()
      release.resolve()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(cleanup).not.toHaveBeenCalled()
      expect(stub.calls).toHaveLength(0)
    } finally {
      stub.restore()
      await transport.close()
    }
  })
})

describe('proxy dispatcher ownership', () => {
  it('reuses an agent per proxy and destroys it once on first close', async () => {
    const destroy = vi.spyOn(ProxyAgent.prototype, 'destroy')
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({ https_proxy: 'http://127.0.0.1:9' }),
      platform: 'linux',
    })
    try {
      await transport.fetch('https://api.example.test/one')
      await transport.fetch('https://api.example.test/two')
      expect(stub.calls).toHaveLength(2)
      expect(stub.calls[0].init.dispatcher).toBe(stub.calls[1].init.dispatcher)
      expect(stub.calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
      await Promise.all([transport.close(), transport.close()])
      await transport.close()
      expect(new Set(destroy.mock.instances).size).toBe(1)
    } finally {
      stub.restore()
      await transport.close()
    }
  })

  it('keeps at most eight proxy agents and retires the least recently used one', async () => {
    const closeAgent = vi.spyOn(ProxyAgent.prototype, 'close')
    const destroy = vi.spyOn(ProxyAgent.prototype, 'destroy')
    const stub = recordingFetch()
    let current = ''
    const transport = createSystemFetch({
      env: () => ({ https_proxy: current }),
      platform: 'linux',
    })
    try {
      for (let index = 0; index < 9; index++) {
        current = `http://127.0.0.1:${9200 + index}`
        await transport.fetch(`https://api.example.test/${index}`)
      }
      expect(stub.calls).toHaveLength(9)
      await vi.waitFor(() => expect(new Set(closeAgent.mock.instances).size).toBe(1))
      expect(closeAgent.mock.instances[0]).toBe(stub.calls[0].init.dispatcher)
      await transport.close()
      expect(new Set(destroy.mock.instances).size).toBeGreaterThanOrEqual(8)
    } finally {
      stub.restore()
      await transport.close()
    }
  })
})

describe('process singleton compatibility', () => {
  it('lazily dispatches through the current global fetch and closes idempotently', async () => {
    const stub = recordingFetch(async () => new Response('singleton'))
    try {
      const response = await systemFetch('http://127.0.0.1:1/singleton')
      expect(await response.text()).toBe('singleton')
      expect(stub.calls).toHaveLength(1)
      await closeSystemFetch()
      await closeSystemFetch()
    } finally {
      stub.restore()
      await closeSystemFetch()
    }
  })
})

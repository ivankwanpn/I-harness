import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProxyAgent } from 'undici'
import { createSystemFetch, parseWindowsProxySettings } from '@ih-neo/http-transport'
import { recordingFetch } from './helpers.mjs'

afterEach(() => {
  vi.restoreAllMocks()
})

const CONFIG_ERROR = 'The configured proxy is invalid or unsupported. Use an HTTP or HTTPS proxy.'
const PAC_ERROR =
  'Windows PAC/WPAD proxy configuration requires a trusted system proxy resolver; direct fallback is disabled.'
const READ_ERROR = 'Windows system proxy settings could not be read.'

describe('Windows Internet Settings parser', () => {
  it('parses only named values and never returns unrelated output', () => {
    const output = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=proxy.http.test:8080;https=proxy.https.test:8443',
      '    ProxyOverride  REG_SZ    <local>;*.internal.test;https://secure.test:8443',
      '    AutoConfigURL  REG_SZ    http://pac.test/proxy.pac',
      '    AutoDetect     REG_DWORD    0x1',
      '    UnrelatedValue REG_SZ    do-not-retain',
    ].join('\r\n')
    expect(parseWindowsProxySettings(output)).toEqual({
      enabled: true,
      server: 'http=proxy.http.test:8080;https=proxy.https.test:8443',
      override: '<local>;*.internal.test;https://secure.test:8443',
      autoConfigUrl: 'http://pac.test/proxy.pac',
      autoDetect: true,
    })
    const parsed = parseWindowsProxySettings(output)
    expect(JSON.stringify(parsed)).not.toContain('do-not-retain')
    expect(JSON.stringify(parsed)).not.toContain('HKEY_CURRENT_USER')
  })

  it('defaults to disabled when values are absent and accepts EXPAND_SZ', () => {
    expect(parseWindowsProxySettings('')).toEqual({ enabled: false })
    expect(
      parseWindowsProxySettings('    ProxyEnable REG_DWORD 0x0\n    AutoConfigURL REG_EXPAND_SZ  %APPDATA%\\proxy.pac'),
    ).toEqual({ enabled: false, autoConfigUrl: '%APPDATA%\\proxy.pac' })
  })

  it('reads WinINet PAC and auto-detect flags from connection bytes at offset 8', () => {
    const prefix = '01000000' + '00000000'
    const pad = '0000000000000000'
    const connections = (flagsHex) =>
      '    DefaultConnectionSettings    REG_BINARY    ' + prefix + flagsHex + pad
    expect(
      parseWindowsProxySettings('    ProxyEnable REG_DWORD 0x0\n    AutoDetect REG_DWORD 0x0', connections('0c000000')),
    ).toEqual({ enabled: false, autoConfigEnabled: true, autoDetect: true })
    expect(
      parseWindowsProxySettings('    ProxyEnable REG_DWORD 0x0\n    AutoDetect REG_DWORD 0x1', connections('04000000')),
    ).toEqual({ enabled: false, autoConfigEnabled: true, autoDetect: false })
    expect(parseWindowsProxySettings('', connections('00000000'))).toEqual({
      enabled: false,
      autoConfigEnabled: false,
      autoDetect: false,
    })
    // Truncated or malformed binary data is ignored instead of partially decoded.
    expect(
      parseWindowsProxySettings('    AutoDetect REG_DWORD 0x1', '    DefaultConnectionSettings REG_BINARY 01000000'),
    ).toEqual({ enabled: false, autoDetect: true })
  })
})

describe('Windows system proxy selection', () => {
  async function withWindows(readWindowsProxySettings, run, options = {}) {
    const stub = recordingFetch()
    const transport = createSystemFetch({
      env: () => ({}),
      platform: 'win32',
      readWindowsProxySettings,
      ...options,
    })
    try {
      await run({ stub, transport })
    } finally {
      stub.restore()
      await transport.close()
    }
  }

  it('uses the enabled manual proxy and per-protocol mappings', async () => {
    await withWindows(async () => ({ enabled: true, server: 'http://127.0.0.1:9' }), async ({ stub, transport }) => {
      await transport.fetch('http://api.example.test/manual')
      expect(stub.calls).toHaveLength(1)
      expect(stub.calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
    })
    await withWindows(
      async () => ({ enabled: true, server: 'http=127.0.0.1:9;https=127.0.0.1:10' }),
      async ({ stub, transport }) => {
        await transport.fetch('http://api.example.test/http')
        expect(stub.calls.at(-1).init.dispatcher).toBeInstanceOf(ProxyAgent)
        await transport.fetch('https://api.example.test/https')
        expect(stub.calls.at(-1).init.dispatcher).toBeInstanceOf(ProxyAgent)
      },
    )
    await withWindows(async () => ({ enabled: false, server: 'socks5://invalid' }), async ({ stub, transport }) => {
      await transport.fetch('https://api.example.test/disabled')
      expect(stub.calls.at(-1).init.dispatcher).toBeUndefined()
    })
    await withWindows(async () => ({ enabled: true, server: 'https=127.0.0.1:10' }), async ({ stub, transport }) => {
      await transport.fetch('http://api.example.test/no-http-entry')
      expect(stub.calls.at(-1).init.dispatcher).toBeUndefined()
    })
  })

  it.each([
    [{ enabled: true }, CONFIG_ERROR],
    [{ enabled: true, server: '   ' }, CONFIG_ERROR],
    [{ enabled: true, server: 'http://127.0.0.1:9/path' }, CONFIG_ERROR],
    [{ enabled: true, server: 'https=127.0.0.1:10;socks=127.0.0.1:1080' }, CONFIG_ERROR],
    [{ enabled: true, server: 'http=127.0.0.1:9;bogus' }, CONFIG_ERROR],
  ])('fails closed for invalid manual configuration %j', async (settings, message) => {
    await withWindows(async () => settings, async ({ stub, transport }) => {
      await expect(transport.fetch('http://api.example.test/rejected')).rejects.toThrow(message)
      expect(stub.calls).toHaveLength(0)
    })
  })

  it.each([
    [{ enabled: false, autoConfigUrl: 'http://pac.test/proxy.pac' }],
    [{ enabled: false, autoConfigUrl: 'http://pac.test/proxy.pac', autoConfigEnabled: true }],
    [{ enabled: false, autoConfigEnabled: true }],
    [{ enabled: false, autoDetect: true }],
    [{ enabled: true, server: 'http://127.0.0.1:9', autoConfigUrl: 'http://pac.test/proxy.pac' }],
  ])('fails closed on active PAC/WPAD configuration %j', async (settings) => {
    await withWindows(async () => settings, async ({ stub, transport }) => {
      await expect(transport.fetch('https://api.example.test/pac')).rejects.toThrow(PAC_ERROR)
      expect(stub.calls).toHaveLength(0)
    })
  })

  it('allows an explicitly inactive retained PAC URL to fall through to manual proxy or direct', async () => {
    const inactive = {
      enabled: false,
      autoConfigUrl: 'http://pac.test/proxy.pac',
      autoConfigEnabled: false,
      autoDetect: false,
    }
    await withWindows(async () => inactive, async ({ stub, transport }) => {
      await transport.fetch('https://api.example.test/direct')
      expect(stub.calls).toHaveLength(1)
      expect(stub.calls[0].init.dispatcher).toBeUndefined()
    })
    await withWindows(
      async () => ({ ...inactive, enabled: true, server: 'http://127.0.0.1:9' }),
      async ({ stub, transport }) => {
        await transport.fetch('https://api.example.test/manual')
        expect(stub.calls).toHaveLength(1)
        expect(stub.calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
      },
    )
  })

  it('honors the Windows override list using system matching before manual proxy', async () => {
    await withWindows(
      async () => ({ enabled: true, server: 'socks5://invalid', override: '*.internal.test' }),
      async ({ stub, transport }) => {
        await transport.fetch('http://api.internal.test/bypassed')
        expect(stub.calls).toHaveLength(1)
        expect(stub.calls[0].init.dispatcher).toBeUndefined()
      },
    )
    await withWindows(
      async () => ({ enabled: true, server: 'http://127.0.0.1:9', override: 'internal.test' }),
      async ({ stub, transport }) => {
        await transport.fetch('http://api.internal.test/not-bypassed')
        expect(stub.calls).toHaveLength(1)
        expect(stub.calls[0].init.dispatcher).toBeInstanceOf(ProxyAgent)
      },
    )
    await withWindows(
      async () => ({ enabled: true, server: 'http://127.0.0.1:9', override: '<local>;api.internal.test' }),
      async ({ stub, transport }) => {
        await transport.fetch('http://api.internal.test/exact')
        expect(stub.calls.at(-1).init.dispatcher).toBeUndefined()
        await transport.fetch('http://intranet/local')
        expect(stub.calls.at(-1).init.dispatcher).toBeUndefined()
      },
    )
  })

  it('ignores registry settings off Windows and prefers the injected resolver on Windows', async () => {
    const read = vi.fn(async () => ({ enabled: true, server: 'http://127.0.0.1:9' }))
    const stub = recordingFetch()
    const linux = createSystemFetch({ env: () => ({}), platform: 'linux', readWindowsProxySettings: read })
    try {
      await linux.fetch('https://api.example.test/linux')
      expect(stub.calls.at(-1).init.dispatcher).toBeUndefined()
      expect(read).not.toHaveBeenCalled()
    } finally {
      stub.restore()
      await linux.close()
    }

    const readWindows = vi.fn(async () => {
      throw new Error('must not read the registry')
    })
    const stub2 = recordingFetch()
    const resolved = createSystemFetch({
      env: () => ({}),
      platform: 'win32',
      readWindowsProxySettings: readWindows,
      resolveProxy: async () => 'DIRECT',
    })
    try {
      await resolved.fetch('https://api.example.test/resolved')
      expect(stub2.calls.at(-1).init.dispatcher).toBeUndefined()
      expect(readWindows).not.toHaveBeenCalled()
    } finally {
      stub2.restore()
      await resolved.close()
    }
  })

  it('caches registry reads for the configured TTL and re-reads at expiry', async () => {
    let now = 0
    const read = vi.fn(async () => ({ enabled: false }))
    await withWindows(
      read,
      async ({ transport }) => {
        await transport.fetch('https://api.example.test/one')
        await transport.fetch('https://api.example.test/two')
        expect(read).toHaveBeenCalledTimes(1)
        now = 999
        await transport.fetch('https://api.example.test/three')
        expect(read).toHaveBeenCalledTimes(1)
        now = 1000
        await transport.fetch('https://api.example.test/four')
        expect(read).toHaveBeenCalledTimes(2)
      },
      { now: () => now, proxyCacheTtlMs: 1000 },
    )
  })

  it('clamps the TTL between zero (always read) and 300000 ms', async () => {
    let now = 0
    const always = vi.fn(async () => ({ enabled: false }))
    await withWindows(
      always,
      async ({ transport }) => {
        await transport.fetch('https://api.example.test/a')
        await transport.fetch('https://api.example.test/b')
        expect(always).toHaveBeenCalledTimes(2)
      },
      { now: () => now, proxyCacheTtlMs: 0 },
    )
    const clamped = vi.fn(async () => ({ enabled: false }))
    await withWindows(
      clamped,
      async ({ transport }) => {
        await transport.fetch('https://api.example.test/a')
        now = 299_999
        await transport.fetch('https://api.example.test/b')
        expect(clamped).toHaveBeenCalledTimes(1)
        now = 300_000
        await transport.fetch('https://api.example.test/c')
        expect(clamped).toHaveBeenCalledTimes(2)
      },
      { now: () => now, proxyCacheTtlMs: 10_000_000 },
    )
    const negative = vi.fn(async () => ({ enabled: false }))
    await withWindows(
      negative,
      async ({ transport }) => {
        await transport.fetch('https://api.example.test/a')
        await transport.fetch('https://api.example.test/b')
        expect(negative).toHaveBeenCalledTimes(2)
      },
      { now: () => now, proxyCacheTtlMs: -1 },
    )
  })

  it('reports stable failure diagnostics, caches the failed read until TTL and recovers', async () => {
    let now = 0
    let failing = true
    const read = vi.fn(async () => {
      if (failing) throw new Error('raw registry output: secret-proxy-value')
      return { enabled: false }
    })
    await withWindows(
      read,
      async ({ stub, transport }) => {
        const error = await transport.fetch('https://api.example.test/fail').catch((caught) => caught)
        expect(error).toEqual(Object.assign(new Error(READ_ERROR), { code: 'PROXY_UNAVAILABLE' }))
        expect(error.message).not.toContain('secret-proxy-value')
        await expect(transport.fetch('https://api.example.test/still-failing')).rejects.toThrow(READ_ERROR)
        expect(read).toHaveBeenCalledTimes(1)
        expect(stub.calls).toHaveLength(0)
        now = 1000
        failing = false
        const response = await transport.fetch('https://api.example.test/recovered')
        expect(response.status).toBe(200)
        expect(read).toHaveBeenCalledTimes(2)
        expect(stub.calls).toHaveLength(1)
      },
      { now: () => now, proxyCacheTtlMs: 1000 },
    )
  })

  it('normalizes a synchronous registry-reader throw to the same diagnostic', async () => {
    await withWindows(
      () => {
        throw new Error('synchronous raw registry detail')
      },
      async ({ stub, transport }) => {
        const error = await transport.fetch('https://api.example.test/sync').catch((caught) => caught)
        expect(error).toEqual(Object.assign(new Error(READ_ERROR), { code: 'PROXY_UNAVAILABLE' }))
        expect(stub.calls).toHaveLength(0)
      },
    )
  })
})

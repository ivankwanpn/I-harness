import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  changePluginRegistry,
  createPluginRegistry,
  getPluginGrant,
  pluginContentSha256,
} from '@ih-neo/plugin-registry'

const file = (path, bytes = new Uint8Array()) => ({ path, bytes })
const text = (path, value) => file(path, Buffer.from(value))

function rejects(files) {
  expect(() => pluginContentSha256(files)).toThrow(
    expect.objectContaining({ name: 'PluginRegistryError', code: 'invalid-content' }),
  )
}

describe('plugin content SHA-256', () => {
  it('frames the original UTF-8 paths in byte order, file count and raw bodies with big-endian sizes', () => {
    // UTF-16 sorting would put the puzzle piece first. Normalizing the hashed name would turn Ａ into A.
    const files = Object.freeze([file('🧩', Uint8Array.of(0, 255)), file('Ａ')])
    const expected = createHash('sha256').update('ih-neo/plugin-content/v1\0').update(Buffer.from(
      '0000000000000002' +
      '0000000000000003' + 'efbca1' + '0000000000000000' +
      '0000000000000004' + 'f09fa7a9' + '0000000000000002' + '00ff',
      'hex',
    )).digest('hex')
    expect(pluginContentSha256(files)).toBe(expected)
    expect(pluginContentSha256([...files].reverse())).toBe(expected)
  })

  it('includes every nested file and only the bytes of each given view, without text decoding', () => {
    const bytes = Uint8Array.of(23, 0xff, 0, 0x80, 42)
    const other = text('lib/模型/name', 'demo')
    const path = 'lib/模型/payload.bin'
    const digest = pluginContentSha256([file(path, bytes.subarray(1, 4)), other])
    expect(digest).toMatch(/^[a-f0-9]{64}$/)
    expect(pluginContentSha256([other, file(path, Buffer.from([0xff, 0, 0x80]))])).toBe(digest)
    expect(pluginContentSha256([other, file(path, Uint8Array.of(0xff, 0, 0x81))])).not.toBe(digest)
    expect(pluginContentSha256([other, file(path, bytes)])).not.toBe(digest)
    expect(pluginContentSha256([other])).not.toBe(digest)
    expect(pluginContentSha256([other, file('empty')])).not.toBe(pluginContentSha256([other]))
    expect(bytes).toEqual(Uint8Array.of(23, 0xff, 0, 0x80, 42))
  })

  it('distinguishes path changes and ambiguous concatenations within and across files', () => {
    const digest = pluginContentSha256([text('a', 'bc')])
    expect(pluginContentSha256([text('A', 'bc')])).not.toBe(digest)
    expect(pluginContentSha256([text('ab', 'c')])).not.toBe(digest)
    expect(pluginContentSha256([file('a'), text('b', 'c')])).not.toBe(digest)
    expect(pluginContentSha256([text('a', 'b'), text('c', 'd')])).not.toBe(
      pluginContentSha256([file('a'), text('bc', 'd')]),
    )
  })

  it('invalidates the previous grant when only a payload changes behind an identical manifest', () => {
    const workspaceId = 'review'
    const manifest = text('plugin.json', '{"name":"render","version":"1","entry":"src/main.js"}')
    const release = {
      sourceId: 'catalog:local', pluginId: 'render', version: '1', sourceRevision: 'git:' + '1'.repeat(40),
      capabilities: ['render', 'save'],
      contentSha256: pluginContentSha256([manifest, text('src/main.js', 'export default 1')]),
    }
    const added = changePluginRegistry(createPluginRegistry(workspaceId), {
      workspaceId, expectedRevision: 0, action: 'add', release,
    })
    const approved = changePluginRegistry(added.state, {
      workspaceId, expectedRevision: added.state.revision, action: 'approve',
      expected: release, capabilities: ['render'],
    })
    const saved = JSON.parse(JSON.stringify(approved.state))
    expect(getPluginGrant(saved, workspaceId, release)).toEqual({ workspaceId, release, capabilities: ['render'] })
    const next = {
      ...release,
      contentSha256: pluginContentSha256([manifest, text('src/main.js', 'export default 2')]),
    }
    expect(getPluginGrant(saved, workspaceId, next)).toBeNull()
    const update = changePluginRegistry(saved, {
      workspaceId, expectedRevision: saved.revision, action: 'update', expected: release, release: next,
    })
    expect(update.diff).toMatchObject({
      contentChanged: true, versionChanged: false, sourceRevisionChanged: false, revokedCapabilities: ['render'],
    })
    expect(update.state.entries).toEqual([{ status: 'pending', release: next, grant: null }])
    expect(getPluginGrant(update.state, workspaceId, release)).toBeNull()
    expect(getPluginGrant(update.state, workspaceId, next)).toBeNull()
  })
})

describe('plugin content inputs', () => {
  it('rejects malformed collections, missing data fields, detached buffers and lookalike byte types', () => {
    const detached = Uint8Array.of(1)
    structuredClone(detached.buffer, { transfer: [detached.buffer] })
    for (const files of [
      null, undefined, {}, 'file', [], new Array(1), [null], [[]], [true], [{}],
      [{ path: 'x' }], [{ bytes: new Uint8Array() }], [file(1)], [file(null)], [file(new String('x'))],
      [Object.assign(Object.create({ path: 'x' }), { bytes: new Uint8Array() })],
      [{ ...file('x'), hash: 'unexpected' }],
    ]) rejects(files)
    for (const bytes of [
      null, undefined, 'data', [0], {}, detached, new ArrayBuffer(1), new DataView(new ArrayBuffer(1)),
      new Uint16Array(1), new Uint8ClampedArray(1), Object.create(Uint8Array.prototype),
    ]) rejects([{ path: 'x', bytes }])
  })

  it.each(['path', 'bytes', 'index'])('rejects %s accessors even when descriptors inherit value', key => {
    let reads = 0
    const files = [file('a')]
    const [target, property] = key === 'index' ? [files, 0] : [files[0], key]
    const original = target[property]
    Object.defineProperty(target, property, { get() { reads++; return original } })

    const previous = Object.getOwnPropertyDescriptor(Object.prototype, 'value')
    Object.defineProperty(Object.prototype, 'value', { configurable: true, writable: true, value: file('b') })
    let error
    try {
      pluginContentSha256(files)
    } catch (caught) {
      error = caught
    } finally {
      delete Object.prototype.value
      if (previous) Object.defineProperty(Object.prototype, 'value', previous)
    }
    expect(reads).toBe(0)
    expect(error).toMatchObject({ name: 'PluginRegistryError', code: 'invalid-content' })
  })

  it.each([
    ['symbol', { ...file('a'), [Symbol('extra')]: true }],
    ['non-enumerable', Object.defineProperty(file('a'), 'extra', { value: true })],
  ])('rejects extra %s fields on a file', (_, entry) => {
    rejects([entry])
  })

  it('does not evaluate input accessors or proxy traps', () => {
    let reads = 0
    const read = () => { reads++; return file('x') }
    const traps = { get: read, ownKeys: read, getOwnPropertyDescriptor: read }
    rejects([Object.defineProperty(file('x'), 'bytes', { get: read })])
    rejects(Object.defineProperty([], 0, { get: read }))
    rejects([new Proxy(file('x'), traps)])
    rejects(new Proxy([file('x')], traps))
    rejects([file(new Proxy({}, traps))])
    rejects([file('x', new Proxy(new Uint8Array(), traps))])
    expect(reads).toBe(0)
  })

  it.each([
    '', '.', '..', ' ', '/root', '//host/a', 'dir/', 'a//b', 'a/./b', 'a/../b', '../outside',
    'C:relative', 'C:/absolute', 'a\\b', '\\\\host\\share', 'x:y', 'a\x00b', 'a\nb', 'a\u007fb',
    'a<', 'a>', 'a"', 'a|b', 'a?', 'a*', 'dir./x', 'dir /x', ' dir/x', 'x.', 'x ', 'x\u202ey',
    'con', 'a/pRn.log', 'NUL .bin', 'aux/x', 'Com1', 'lpt9.a', 'COM¹.log', 'a/lpt²/x',
    'CONIN$', 'conout$.txt', 'clock$', 'x\ud800', '\udc00/x',
  ])('rejects a nonportable or malformed path %j', path => {
    rejects([file(path)])
  })

  it.each([
    ['x', 'x'], ['a/b', 'a/b/c'], ['x', 'X/y'], ['x', 'X'], ['dir/a', 'DIR/b'],
    ['lib/é', 'lib/e\u0301'], ['é/a', 'e\u0301/b'], ['lib/K', 'lib/k'], ['Ａ', 'A/b'],
    ['Straße', 'STRASSE'], ['Σ', 'ς'],
  ])('rejects conflicting names %j and %j in either order', (a, b) => {
    const files = [file(a), text(b, 'other')]
    rejects(files)
    rejects(files.reverse())
  })
})

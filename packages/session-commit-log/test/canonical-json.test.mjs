import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as api from '../src/index.ts'
import { UnsupportedJsonData } from '../src/canonical-json.ts'

const oracle = JSON.parse(readFileSync(new URL('./fixtures/v15-oracle.json', import.meta.url), 'utf8'))
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

describe('canonicalJsonData', () => {
  it('matches frozen legacy vectors for nested, unicode, escaping and numeric data', () => {
    const vectors = [
      ['null', null, 'null'],
      ['true', true, 'true'],
      ['-0', -0, '0'],
      ['NaN', NaN, 'null'],
      ['Infinity', Infinity, 'null'],
      ['-Infinity', -Infinity, 'null'],
      ['escapes', 'a"b\\c\n\t\r\b\f\u0000\u001f🦊\ud800', '"a\\"b\\\\c\\n\\t\\r\\b\\f\\u0000\\u001f🦊\\ud800"'],
      [
        'sorted',
        { '10': 'ten', '2': 'two', b: 1, a: 2, '': 0, 'é': 1, 'e': 2, '𝄞': 3 },
        '{"":0,"10":"ten","2":"two","a":2,"b":1,"e":2,"é":1,"𝄞":3}',
      ],
      [
        'omissions',
        { z: undefined, a: 1, arr: [undefined, -0, NaN, Infinity, null, 'x'] },
        '{"a":1,"arr":[null,0,null,null,null,"x"]}',
      ],
      [
        'nested',
        { nested: { b: [{ d: 4, c: 3 }, undefined, -0, NaN], a: 'line\nbreak 🦊' }, empty: {} },
        '{"empty":{},"nested":{"a":"line\\nbreak 🦊","b":[{"c":3,"d":4},null,0,null]}}',
      ],
      ['undefined', undefined, 'null'],
    ]
    const hashes = {
      'null': '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
      'true': 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b',
      '-0': '5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9',
      'NaN': '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
      'Infinity': '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
      '-Infinity': '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
      escapes: '80f7afbc59c476c8c0e1074180f5769e55600b2366d62c1621ed5ee72292947b',
      sorted: '521acf695ba01977330a28d099afa17a406ae233c494a2ff9449cad6a253ba95',
      omissions: 'f7475e9c0b32cf449f6d984f6f6c5f5016638c3a6b428e5938b2133d33420dbd',
      nested: '34c1221fb736622a7d201b907eae458e617823bd74c3ccdb0a7098c1eb7f816f',
      undefined: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
    }
    expect(oracle.provenance).toContain('legacy')
    for (const [label, value, expected] of vectors) {
      const encoded = api.canonicalJsonData(value)
      expect(encoded, label).toBe(expected)
      expect(sha256(encoded), label).toBe(hashes[label])
    }
  })

  it('sorts object keys by UTF-16 code units including integer-like keys', () => {
    const value = { 10: 'ten', 2: 'two', 1: 'one', '01': 'zero-one', a: 'lower', A: 'upper', á: 'a-acute' }
    expect(api.canonicalJsonData(value)).toBe('{"01":"zero-one","1":"one","10":"ten","2":"two","A":"upper","a":"lower","á":"a-acute"}')
  })

  it('omits undefined object values and emits null for undefined array slots', () => {
    expect(api.canonicalJsonData({ a: undefined, b: [undefined, { c: undefined }, [undefined]] })).toBe('{"b":[null,{},[null]]}')
    expect(api.canonicalJsonData({ '0': undefined, length: 1 })).toBe('{"length":1}')
  })

  it('escapes long strings without changing JSON.stringify output across chunk boundaries', () => {
    for (const value of [
      'x'.repeat(10000),
      '🦊'.repeat(3000),
      'a'.repeat(4095) + '🦊' + 'b'.repeat(5000),
      'a'.repeat(4095) + '\ud800' + 'b'.repeat(5000),
      'a'.repeat(4094) + '🧾' + '\udfff'.repeat(2000),
      '\u0000'.repeat(5000),
    ]) {
      expect(api.canonicalJsonData(value)).toBe(JSON.stringify(value))
      const key = value.slice(0, 5000)
      expect(api.canonicalJsonData({ [key]: value })).toBe('{' + JSON.stringify(key) + ':' + JSON.stringify(value) + '}')
    }
  })

  it('accepts null-prototype plain objects and shared acyclic references', () => {
    const value = Object.assign(Object.create(null), { b: 2, a: [1, 'two'] })
    expect(api.canonicalJsonData(value)).toBe('{"a":[1,"two"],"b":2}')
    const shared = { x: 1 }
    expect(api.canonicalJsonData([shared, shared])).toBe('[{"x":1},{"x":1}]')
  })

  it('rejects accessors, toJSON, functions, symbols, bigint and non-plain objects without running getters', () => {
    let getterCalls = 0
    let toJSONCalls = 0
    const rejected = [
      () => ({ get a() { getterCalls++; return 1 } }),
      () => [{ get a() { getterCalls++; return 1 } }],
      () => { const list = []; Object.defineProperty(list, 0, { enumerable: true, get: () => { getterCalls++; return 1 } }); return list },
      () => ({ a: 1, toJSON() { toJSONCalls++; return 2 } }),
      () => ({ toJSON: () => { toJSONCalls++; return 2 } }),
      () => ({ a () {} }),
      () => ({ a: Symbol('x') }),
      () => ({ a: 1n }),
      () => Symbol('root'),
      () => function root() {},
      () => 1n,
      () => new Date(0),
      () => new Map(),
      () => new Set(),
      () => /x/,
      () => new Number(1),
      () => new String('x'),
      () => new (class Box { constructor() { this.a = 1 } })(),
      () => new Proxy({ a: 1 }, {}),
      () => ({ a: JSON.rawJSON('123') }),
      () => JSON.rawJSON('123'),
    ]
    for (const make of rejected) {
      let error
      try { api.canonicalJsonData(make()) } catch (caught) { error = caught }
      expect(error, String(make)).toBeInstanceOf(UnsupportedJsonData)
      expect(error).toBeInstanceOf(TypeError)
      expect(error.name).toBe('TypeError')
      expect(error.message).toBe('Canonical encoding requires JSON data')
    }
    expect(getterCalls).toBe(0)
    expect(toJSONCalls).toBe(0)
  })

  it('reports circular references and accepts deep non-circular data without recursion', () => {
    const circular = {}
    circular.self = circular
    expect(() => api.canonicalJsonData(circular)).toThrow(TypeError)
    expect(() => api.canonicalJsonData(circular)).toThrow('Converting circular structure to JSON')
    const circularArray = []
    circularArray.push(circularArray)
    expect(() => api.canonicalJsonData(circularArray)).toThrow('Converting circular structure to JSON')

    const depth = 12000
    let value = 1
    for (let i = 0; i < depth; i++) value = { a: value }
    const encoded = api.canonicalJsonData(value)
    expect(encoded.length).toBe(depth * 6 + 1)
    expect(encoded.startsWith('{"a":'.repeat(depth))).toBe(true)
    expect(encoded.endsWith('}'.repeat(depth))).toBe(true)
  })
})

describe('freezeJsonData', () => {
  it('deeply freezes nested arrays and objects with a stack-safe walk and returns the same value', () => {
    const depth = 20000
    let root = { leaf: 1 }
    for (let i = 0; i < depth; i++) root = { a: [i, root] }
    const result = api.freezeJsonData(root)
    expect(result).toBe(root)
    expect(Object.isFrozen(root)).toBe(true)
    let current = root
    let visited = 0
    while (current.leaf === undefined) {
      expect(Object.isFrozen(current)).toBe(true)
      expect(Object.isFrozen(current.a)).toBe(true)
      current = current.a[1]
      visited++
    }
    expect(visited).toBe(depth)
    expect(Object.isFrozen(current)).toBe(true)
    expect(current.leaf).toBe(1)
    expect(() => { root.a = null }).toThrow(TypeError)
  })

  it('handles primitives, already-frozen values and cyclic references', () => {
    expect(api.freezeJsonData(null)).toBe(null)
    expect(api.freezeJsonData(7)).toBe(7)
    expect(api.freezeJsonData('x')).toBe('x')
    const frozen = Object.freeze({ inner: Object.freeze({ a: [1, 2] }) })
    expect(api.freezeJsonData(frozen)).toBe(frozen)
    const cyclic = { a: 1 }
    cyclic.self = cyclic
    expect(api.freezeJsonData(cyclic)).toBe(cyclic)
    expect(Object.isFrozen(cyclic)).toBe(true)
  })
})

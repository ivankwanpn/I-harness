import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { planTypeScriptRename, TYPESCRIPT_VERSION } from '@ih-neo/typescript-check'

const workspaces = []
const compilerOptions = { target: 'ES2022', lib: ['ES2022'], module: 'NodeNext', strict: true, types: [] }
const config = (...files) => JSON.stringify({ compilerOptions, files })
const references = (...paths) => paths.map((path) => ({ path }))
const composite = (files, refs = []) =>
  JSON.stringify({
    compilerOptions: { ...compilerOptions, composite: true, outDir: 'out' },
    files,
    references: refs,
  })

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true })
})

function fixture(files, backing = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'neo-ts-rename-'))
  workspaces.push(workspace)
  for (const [path, text] of Object.entries(backing)) {
    const filename = join(workspace, path)
    mkdirSync(dirname(filename), { recursive: true })
    writeFileSync(filename, text)
  }
  const source = {
    revision: 'rename-preview-fixture',
    files: new Set(Object.keys(files)),
    unsupported: new Set(),
    async visit(paths, sink, signal) {
      for (const path of paths) {
        signal.throwIfAborted()
        const bytes = Buffer.from(files[path])
        sink.begin(path, path, bytes.length)
        sink.data(bytes.subarray(0, 2))
        sink.data(bytes.subarray(2))
        sink.end()
      }
    },
  }
  return { workspace, source }
}

function preview(input, options = {}) {
  return planTypeScriptRename({
    ...input,
    file: 'main.ts',
    line: 1,
    column: 14,
    newName: 'amount',
    signal: new AbortController().signal,
    ...options,
  })
}

function edit(path, line, column, oldText, newText = 'amount') {
  return { path, line, column, endLine: line, endColumn: column + oldText.length, oldText, newText }
}

test('distinguishes an exported class, its local import alias, and the public re-export name', async () => {
  const input = fixture({
    'tsconfig.json': JSON.stringify({ files: [], references: references('app') }),
    'lib/tsconfig.json': composite(['fault.ts']),
    'lib/fault.ts':
      'export const make = () => new CatalogFault();\nexport class CatalogFault extends Error {}',
    'app/tsconfig.json': composite(['main.ts'], references('../lib')),
    'app/main.ts': [
      'import { CatalogFault as LocalFault } from "../lib/fault.js";',
      'export { LocalFault };',
      'export const observed = LocalFault.name;',
      'const spare = 1; export { spare as LocalIssue };',
    ].join('\n'),
  })
  const direct = await preview(input, { file: 'lib/fault.ts', line: 2, column: 14, newName: 'BatchFault' })
  expect(direct).toMatchObject({
    status: 'completed',
    oldName: 'CatalogFault',
    symbolKind: 'class',
    exportedDeclaration: true,
    warningCodes: ['exported-name', 'runtime-name'],
    issues: [],
  })
  expect(direct.edits).toEqual([
    edit('app/main.ts', 1, 10, 'CatalogFault', 'BatchFault'),
    edit('lib/fault.ts', 1, 31, 'CatalogFault', 'BatchFault'),
    edit('lib/fault.ts', 2, 14, 'CatalogFault', 'BatchFault'),
  ])

  const local = await preview(input, { file: 'app/main.ts', line: 3, column: 25, newName: 'LocalIssue' })
  expect(local).toMatchObject({
    status: 'completed',
    oldName: 'LocalFault',
    symbolKind: 'alias',
    warningCodes: [],
  })
  expect(local).not.toHaveProperty('exportedDeclaration')
  expect(local.edits).toEqual([
    edit('app/main.ts', 1, 26, 'LocalFault', 'LocalIssue'),
    edit('app/main.ts', 2, 10, 'LocalFault', 'LocalIssue as LocalFault'),
    edit('app/main.ts', 3, 25, 'LocalFault', 'LocalIssue'),
  ])

  const publicAlias = await preview(input, {
    file: 'app/main.ts',
    line: 2,
    column: 10,
    newName: 'PublicIssue',
  })
  expect(publicAlias).toMatchObject({
    status: 'completed',
    symbolKind: 'alias',
    exportedDeclaration: true,
    warningCodes: ['exported-name'],
  })
  expect(publicAlias.edits).toEqual([edit('app/main.ts', 2, 10, 'LocalFault', 'LocalFault as PublicIssue')])
}, 20000)

test.each([
  ['default class', 'export default class Subject {}', 'class', ['runtime-name']],
  ['function implementation', 'export function Subject() {}', 'function', ['exported-name', 'runtime-name']],
  ['ambient class', 'export declare class Subject {}', 'class', ['exported-name']],
  ['member of an exported interface', 'export interface API { Subject: string }', 'property', []],
  ['inferred function name', 'const Subject = () => 1; export { Subject };', 'const', ['runtime-name']],
])('reports compiler evidence for renaming this symbol (%s)', async (_label, text, kind, codes) => {
  const input = fixture({ 'tsconfig.json': config('main.ts'), 'main.ts': text })
  const result = await preview(input, { column: text.indexOf('Subject') + 1, newName: 'Replacement' })
  expect(result).toMatchObject({ status: 'completed', symbolKind: kind, warningCodes: codes, issues: [] })
  if (codes.includes('exported-name')) expect(result.exportedDeclaration).toBe(true)
  else expect(result).not.toHaveProperty('exportedDeclaration')
})

test('recognizes a renamed property in the compiler’s CommonJS module exports', async () => {
  const text = 'exports.price = 3;'
  const input = fixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { ...compilerOptions, allowJs: true, checkJs: true },
      files: ['main.js'],
    }),
    'main.js': text,
  })
  const result = await preview(input, { file: 'main.js', column: text.indexOf('price') + 1 })
  expect(result).toMatchObject({
    status: 'completed',
    exportedDeclaration: true,
    warningCodes: ['exported-name'],
  })
  expect(result.edits).toEqual([edit('main.js', 1, 9, 'price')])
})

test('returns compatibility evidence only on completed previews', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': 'export class Subject {}\nexport class Replacement {}',
  })
  const blocked = await preview(input, { newName: 'Replacement' })
  const aborted = await preview(input, { signal: AbortSignal.abort() })
  expect(blocked).toMatchObject({ status: 'blocked', edits: [] })
  expect(aborted).toMatchObject({ status: 'aborted', edits: [] })
  for (const receipt of [blocked, aborted]) {
    expect(receipt).not.toHaveProperty('symbolKind')
    expect(receipt).not.toHaveProperty('exportedDeclaration')
    expect(receipt).not.toHaveProperty('warningCodes')
  }
})

test('renames a named export across the selected graph and preserves explicit aliases and shadowing', async () => {
  const input = fixture(
    {
      'tsconfig.json': JSON.stringify({ files: [], references: references('app', 'side') }),
      'lib/tsconfig.json': composite(['main.ts']),
      'lib/main.ts': 'export const price = 7;\r\n',
      'app/tsconfig.json': composite(['consumer.ts', 'public.ts', 'plain.ts'], references('../lib')),
      'app/consumer.ts': [
        'import { price as net } from "../lib/main.js";',
        'export const total = net;',
        'function unrelated(price: number) { return price; }',
        '// price is mentioned here',
        'export const text = "price";',
      ].join('\r\n'),
      'app/public.ts': 'export { price } from "../lib/main.js";',
      'app/plain.ts': 'import { price } from "../lib/main.js";\nexport const total = price;',
      'side/tsconfig.json': composite(['other.ts']),
      'side/other.ts': 'export const price = 10; export const total = price;',
    },
    { 'lib/main.ts': 'export const price = "dirty";' },
  )
  const stages = []
  const result = await preview(input, {
    file: 'lib/main.ts',
    onStage: (stage, detail) => stages.push([stage, detail?.workerThreadId]),
  })
  expect(result).toMatchObject({
    status: 'completed',
    revision: input.source.revision,
    config: 'tsconfig.json',
    compilerVersion: TYPESCRIPT_VERSION,
    oldName: 'price',
    newName: 'amount',
    checkedFiles: 5,
    worker: { exitCode: 0 },
    dependencies: { fileCount: 0 },
    issues: [],
  })
  expect(result.edits).toEqual([
    edit('app/consumer.ts', 1, 10, 'price'),
    edit('app/plain.ts', 1, 10, 'price'),
    edit('app/plain.ts', 2, 22, 'price'),
    edit('app/public.ts', 1, 10, 'price', 'amount as price'),
    edit('lib/main.ts', 1, 14, 'price'),
  ])
  expect(stages).toEqual([
    ['snapshot', undefined],
    ['checking', result.worker.threadId],
  ])
  expect(result.projects.map(({ config }) => config).sort()).toEqual([
    'app/tsconfig.json',
    'lib/tsconfig.json',
    'side/tsconfig.json',
    'tsconfig.json',
  ])
  const leaf = await preview(input, { file: 'lib/main.ts', project: 'lib' })
  expect(leaf).toMatchObject({
    status: 'completed',
    config: 'lib/tsconfig.json',
    edits: [edit('lib/main.ts', 1, 14, 'price')],
  })
  expect(readdirSync(input.workspace)).toEqual(['lib'])
  expect(readdirSync(join(input.workspace, 'lib'))).toEqual(['main.ts'])
}, 20000)

test('uses the compiler prefix for a local import alias and the suffix for a local export', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts', 'other.ts'),
    'other.ts': 'export const price = 1;',
    'main.ts': 'import { price } from "./other.js";\nexport { price };\nprice;',
  })
  const result = await preview(input, { column: 10 })
  expect(result).toMatchObject({ status: 'completed', issues: [] })
  expect(result.edits).toEqual([
    edit('main.ts', 1, 10, 'price', 'price as amount'),
    edit('main.ts', 2, 10, 'price', 'amount as price'),
    edit('main.ts', 3, 1, 'price'),
  ])
})

test('splits object shorthand and binding destructuring according to the selected symbol role', async () => {
  const local = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': 'export const price = 4;\nexport const record = { price };\nrecord.price;',
  })
  const variable = await preview(local)
  expect(variable).toMatchObject({ status: 'completed', issues: [] })
  expect(variable.edits).toEqual([
    edit('main.ts', 1, 14, 'price'),
    edit('main.ts', 2, 25, 'price', 'price: amount'),
  ])
  const property = await preview(local, { line: 3, column: 8 })
  expect(property).toMatchObject({ status: 'completed', issues: [] })
  expect(property.edits).toEqual([
    edit('main.ts', 2, 25, 'price', 'amount: price'),
    edit('main.ts', 3, 8, 'price'),
  ])

  const binding = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': 'const source = { price: 4 };\nconst { price } = source;\nexport const total = price;',
  })
  const result = await preview(binding, { line: 2, column: 9 })
  expect(result).toMatchObject({ status: 'completed', issues: [] })
  expect(result.edits).toEqual([
    edit('main.ts', 2, 9, 'price', 'price: amount'),
    edit('main.ts', 3, 22, 'price'),
  ])
}, 20000)

test('renames compiler-bound quoted keys without rewriting ordinary strings', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': "const record = { 'price': 4 };\nrecord['price'];\nexport const text = 'price';",
  })
  const result = await preview(input, { column: 19 })
  expect(result).toMatchObject({ status: 'completed', issues: [] })
  expect(result.edits).toEqual([edit('main.ts', 1, 19, 'price'), edit('main.ts', 2, 9, 'price')])
})

test('can rename the property side of binding destructuring', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': 'const source = { price: 4 };\nconst { price } = source;\nexport const total = price;',
  })
  const result = await preview(input, { column: 18 })
  expect(result).toMatchObject({ status: 'completed', issues: [] })
  expect(result.edits).toEqual([
    edit('main.ts', 1, 18, 'price'),
    edit('main.ts', 2, 9, 'price', 'amount: price'),
  ])
})

test('expands an assignment destructuring shorthand for a renamed local', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts':
      'let price = 0;\nconst source = { price: 4 };\n({ price } = source);\nexport const total = price;',
  })
  const result = await preview(input, { column: 5 })
  expect(result).toMatchObject({ status: 'completed', issues: [] })
  expect(result.edits).toEqual([
    edit('main.ts', 1, 5, 'price'),
    edit('main.ts', 3, 4, 'price', 'price: amount'),
    edit('main.ts', 4, 22, 'price'),
  ])
})

test('returns original UTF-16 coordinates with CRLF and a UTF-8 BOM', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': '\uFEFFexport const café = 1;\r\nconst emoji = "😀", value = café;\r\n// café\r\n',
  })
  const result = await preview(input, { line: 2, column: 29, newName: '𐐀' })
  expect(result).toMatchObject({ status: 'completed', oldName: 'café', newName: '𐐀', issues: [] })
  expect(result.edits).toEqual([edit('main.ts', 1, 14, 'café', '𐐀'), edit('main.ts', 2, 29, 'café', '𐐀')])
})

test.each([
  ['duplicate declaration', 'export const price = 1; export const amount = 2;', /TS2451/],
  [
    'renamed use captured',
    'export const price = 1; export function f(amount: number) { return price; }',
    /changes a compiler-verified binding/,
  ],
  [
    'existing use captured',
    'const amount = 2; export function f() { const price = 1; return price + amount; }',
    /changes a compiler-verified binding/,
    47,
  ],
  [
    'type-valid property merge',
    'interface A { price: number }\ninterface A { amount: number }\nexport type Key = A["price"];',
    /changes a compiler-verified binding/,
    15,
  ],
])('blocks %s', async (_description, text, message, column) => {
  const input = fixture({ 'tsconfig.json': config('main.ts'), 'main.ts': text })
  expect(await preview(input, column ? { column } : {})).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [{ message: expect.stringMatching(message) }],
  })
})

test('keeps an unchanged error in a sibling project and counts it in the completed receipt', async () => {
  const input = fixture({
    'tsconfig.json': JSON.stringify({ files: [], references: references('lib', 'sibling') }),
    'lib/tsconfig.json': composite(['main.ts']),
    'lib/main.ts': 'export const price = 1;',
    'sibling/tsconfig.json': composite(['broken.ts']),
    'sibling/broken.ts': 'export const invalid: number = "broken";',
  })
  expect(await preview(input, { file: 'lib/main.ts' })).toMatchObject({
    status: 'completed',
    oldName: 'price',
    newName: 'amount',
    baselineErrorCount: 1,
    issues: [],
    edits: [edit('lib/main.ts', 1, 14, 'price')],
  })
})

test('matches an unrelated same-file error after earlier edits shift its span', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': 'export const price = 1; const item = { price }; export const invalid: number = "broken";',
  })
  expect(await preview(input, { newName: 'unitPrice' })).toMatchObject({
    status: 'completed',
    baselineErrorCount: 1,
    issues: [],
    edits: [
      edit('main.ts', 1, 14, 'price', 'unitPrice'),
      edit('main.ts', 1, 40, 'price', 'price: unitPrice'),
    ],
  })
})

test('an identical error at an existing site does not mask an added error at another site', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': [
      'export const data = { price: 1 };',
      'const key = "price";',
      'export const existing: "amount" = key;',
      'export const added: keyof typeof data = key;',
    ].join('\n'),
  })
  expect(await preview(input, { column: 23 })).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [
      {
        message: expect.stringMatching(
          /introduces TS2322: Type '"price"' is not assignable to type '"amount"'/,
        ),
      },
    ],
  })
})

test('blocks when a diagnostic chain changes at the same span with the same code', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts'),
    'main.ts': [
      'export const data = { price: 1 };',
      'const outer = { entry: data };',
      'export const invalid: { entry: { needed: number } } = outer;',
    ].join('\n'),
  })
  expect(await preview(input, { column: 23 })).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [{ message: expect.stringMatching(/introduces TS2322:[\s\S]*amount/) }],
  })
})

test.each([
  [
    'error span',
    'export const price: number = "broken";',
    14,
    /Existing error TS2322 \(overlaps a rename edit\)/,
  ],
  [
    'related span',
    'export interface Data { price: number }\nexport const invalid: Data = {};',
    25,
    /Existing error TS2741 \(related information overlaps a rename edit\)/,
  ],
])('blocks an existing diagnostic when its %s overlaps an edit', async (_label, text, column, message) => {
  const input = fixture({ 'tsconfig.json': config('main.ts'), 'main.ts': text })
  expect(await preview(input, { column })).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [{ file: 'main.ts', message: expect.stringMatching(message) }],
  })
})

test('keeps module binding errors strict even when the missing export is unrelated', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts', 'broken.ts', 'other.ts'),
    'main.ts': 'export const price = 1;',
    'other.ts': 'export const value = 2;',
    'broken.ts': 'import { missing } from "./other.js"; export { missing };',
  })
  expect(await preview(input)).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [
      { file: 'broken.ts', message: expect.stringMatching(/Existing error TS2305 .*affects a module link/) },
    ],
  })
})

test('blocks an existing type error that obscures a potential property reference', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts', 'broken.ts'),
    'main.ts': 'export const data = { price: 1 };',
    'broken.ts': 'declare const broken: MissingType; broken.price;',
  })
  expect(await preview(input, { column: 23 })).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [
      { file: 'broken.ts', message: expect.stringMatching(/existing type error leaves a property binding/) },
    ],
  })
})

test('still rejects type-valid capture when an unrelated baseline error matches', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts', 'broken.ts'),
    'main.ts': 'export const price = 1; export function f(amount: number) { return price; }',
    'broken.ts': 'export const invalid: number = "broken";',
  })
  expect(await preview(input)).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [{ file: 'main.ts', message: expect.stringMatching(/changes a compiler-verified binding/) }],
  })
})

test('blocks invalid names, no-ops, plain strings, module paths and missing inputs', async () => {
  const input = fixture({
    'tsconfig.json': config('main.ts', 'other.ts'),
    'main.ts': 'export const price = 1;\nimport "./other.js";\nconst label = "price";',
    'other.ts': 'export {};',
  })
  for (const options of [
    { newName: '2bad' },
    { newName: 'two names' },
    { newName: 'class' },
    { newName: 'price' },
    { line: 2, column: 12 },
    { line: 3, column: 17 },
    { column: 999 },
  ]) {
    expect(await preview(input, options)).toMatchObject({
      status: 'blocked',
      edits: [],
      issues: [expect.any(Object)],
    })
  }
  const missing = fixture(
    {
      'tsconfig.json': config('main.ts'),
      'main.ts': 'export const price = 1;\n// @ts-ignore\nimport "./missing.js";',
    },
    { 'missing.ts': 'export {};' },
  )
  expect(await preview(missing)).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [{ message: expect.stringMatching(/unresolved module/) }],
  })
}, 20000)

test('blocks an installed dependency target', async () => {
  const input = fixture(
    {
      'tsconfig.json': config('main.ts'),
      'main.ts': 'import { price as alias } from "external";\nexport const total = alias;',
    },
    {
      'node_modules/external/package.json': '{"name":"external","types":"index.d.ts"}',
      'node_modules/external/index.d.ts': 'export declare const price: number;',
    },
  )
  expect(await preview(input, { column: 19 })).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [{ code: 'dependency', message: expect.stringMatching(/outside the snapshot/) }],
  })
})

test('blocks a missing referenced config even when the queried file is otherwise valid', async () => {
  const input = fixture({
    'tsconfig.json': JSON.stringify({ files: [], references: references('available', 'missing') }),
    'available/tsconfig.json': composite(['main.ts']),
    'available/main.ts': 'export const price = 1;',
  })
  expect(await preview(input, { file: 'available/main.ts' })).toMatchObject({
    status: 'blocked',
    edits: [],
    issues: [
      expect.objectContaining({ file: 'missing/tsconfig.json', message: expect.stringMatching(/TS5083/) }),
    ],
  })
})

test('aborts before starting or after a worker has started, with no edits', async () => {
  const input = fixture({ 'tsconfig.json': config('main.ts'), 'main.ts': 'export const price = 1;' })
  expect(await preview(input, { signal: AbortSignal.abort() })).toMatchObject({
    status: 'aborted',
    edits: [],
    issues: [],
    newName: 'amount',
  })
  const controller = new AbortController()
  expect(
    await preview(input, {
      signal: controller.signal,
      onStage(stage) {
        if (stage === 'checking') controller.abort()
      },
    }),
  ).toMatchObject({ status: 'aborted', edits: [], issues: [], worker: { threadId: expect.any(Number) } })
})

test('aborts during blob delivery and waits for visit cleanup', async () => {
  const input = fixture({ 'tsconfig.json': config('main.ts'), 'main.ts': 'export const price = 1;' })
  const controller = new AbortController()
  let cleanedUp = false
  input.source.visit = async (_paths, _sink, signal) => {
    controller.abort()
    expect(signal.aborted).toBe(true)
    await new Promise((resolve) => setImmediate(resolve))
    cleanedUp = true
  }
  expect(await preview(input, { signal: controller.signal })).toMatchObject({
    status: 'aborted',
    edits: [],
    issues: [],
  })
  expect(cleanedUp).toBe(true)
})

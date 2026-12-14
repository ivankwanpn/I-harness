import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { findTypeScriptReferences, TYPESCRIPT_VERSION } from '../src/index.ts'

const workspaces = []
test('keeps editor columns across ECMAScript Unicode separators without changing the original range', async () => {
  const text = 'export const price=1;\u2028/*😀*/ const fee=price;\u2029'
  const source = snapshot({ 'tsconfig.json': '{"files":["main.ts"]}', 'main.ts': text })
  const column = text.lastIndexOf('price') + 1
  const r = await query(disk(), source, { line: 1, column, includeDeclaration: false })
  expect(r.status).toBe('completed')
  expect(r.locations).toEqual([hit('main.ts', 1, column, 5)])
})
const compilerOptions = { target: 'ES2022', module: 'NodeNext', types: [] }

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true })
})

function disk(files = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'neo-ts-references-'))
  workspaces.push(workspace)
  for (const [path, text] of Object.entries(files)) {
    const name = join(workspace, path)
    mkdirSync(dirname(name), { recursive: true })
    writeFileSync(name, text)
  }
  return workspace
}

function snapshot(files, unsupported = []) {
  return {
    revision: 'captured-reference-fixture',
    files: new Set(Object.keys(files)),
    unsupported: new Set(unsupported),
    async visit(paths, sink, signal) {
      for (const path of paths) {
        signal.throwIfAborted()
        const bytes = Buffer.from(files[path])
        sink.begin(path, 'fixture-blob', bytes.length)
        sink.data(bytes.subarray(0, 4))
        sink.data(bytes.subarray(4))
        sink.end()
      }
    },
  }
}

function query(workspace, source, options = {}) {
  return findTypeScriptReferences({
    workspace,
    source,
    file: 'main.ts',
    line: 1,
    column: 14,
    includeDeclaration: true,
    signal: new AbortController().signal,
    ...options,
  })
}

function hit(path, line, column, length) {
  return { path, line, column, endLine: line, endColumn: column + length }
}

test('uses snapshot TS and JS, traverses aliases from their export, and excludes shadowing and text', async () => {
  const workspace = disk({
    'tsconfig.json': '{"files":["dirty.ts"]}',
    'main.ts': 'export const price = "dirty";\nconsole.log(price);',
    'consumer.ts': 'throw new Error("backing workspace source");',
    'use.js': 'throw new Error("backing workspace source");',
    'dirty.ts': 'import { price } from "./main.js"; console.log(price);',
  })
  const source = snapshot({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { ...compilerOptions, allowJs: true },
      include: ['*.ts', '*.js'],
    }),
    'main.ts': '\uFEFFexport const price = 7;\r\n',
    'consumer.ts': [
      '\uFEFFimport { price as net } from "./main.js";',
      'const emoji = "😀", sum = net;',
      'function unrelated(net: number) { return net; }',
      '// net and price are mentioned here',
      'const text = "net price";',
      'const plain = "net";',
    ].join('\r\n'),
    'use.js': 'import { price } from "./main.js";\r\nexport const amount = price;',
  })
  const imported = hit('consumer.ts', 1, 10, 5)
  const alias = hit('consumer.ts', 1, 19, 3)
  const use = hit('consumer.ts', 2, 27, 3)
  const jsUse = hit('use.js', 2, 23, 5)
  const stages = []
  const result = await query(workspace, source, {
    onStage: (stage, detail) => stages.push([stage, detail?.workerThreadId]),
  })
  expect(result).toMatchObject({
    status: 'completed',
    revision: source.revision,
    config: 'tsconfig.json',
    compilerVersion: TYPESCRIPT_VERSION,
    issues: [],
    worker: { exitCode: 0 },
    dependencies: { fileCount: 0 },
  })
  expect(stages).toEqual([
    ['snapshot', undefined],
    ['checking', result.worker.threadId],
  ])
  expect(result.locations).toEqual([
    imported,
    alias,
    use,
    hit('main.ts', 1, 14, 5),
    hit('use.js', 1, 10, 5),
    jsUse,
  ])
  const withoutDeclarations = await query(workspace, source, { includeDeclaration: false })
  expect(withoutDeclarations.locations).toEqual([imported, use, jsUse])

  const atAliasUse = { file: 'consumer.ts', line: 2, column: 28 }
  const fromAlias = await query(workspace, source, atAliasUse)
  expect(fromAlias.locations).toEqual([alias, use])
  const fromAliasWithoutDeclarations = await query(workspace, source, {
    ...atAliasUse,
    includeDeclaration: false,
  })
  expect(fromAliasWithoutDeclarations.locations).toEqual([use])

  const fromString = await query(workspace, source, { file: 'consumer.ts', line: 6, column: 17 })
  expect(fromString).toMatchObject({ status: 'completed', locations: [], issues: [] })
}, 15000)

test('rejects invalid coordinates, untracked sources and snapshot sources outside the selected program', async () => {
  const workspace = disk({
    'dirty.ts': 'export const price = 8;',
    'node_modules/local/live.ts': 'export const price = 9;',
  })
  const source = snapshot(
    {
      'config/tsconfig.json': JSON.stringify({ compilerOptions, files: ['../main.ts'] }),
      'main.ts': 'export const price = 7;\r\nprice;\r\n',
      'excluded.ts': 'export const price = 6;',
    },
    ['link.ts'],
  )
  const project = 'config'
  const cases = [
    [{ line: 0 }, 'input', /positive integer/],
    [{ line: 2, column: 8 }, 'input', /outside the decoded source text/],
    [{ line: 4 }, 'input', /outside the decoded source text/],
    [{ column: 1.25 }, 'input', /positive integer/],
    [{ file: 'dirty.ts' }, 'input', /absent from the captured snapshot/],
    [{ file: 'node_modules/local/live.ts' }, 'input', /absent from the captured snapshot/],
    [{ file: '../dirty.ts' }, 'input', /workspace-relative snapshot file/],
    [{ file: 'excluded.ts' }, 'input', /unavailable in the selected TypeScript program/],
    [{ file: 'link.ts' }, 'unsupported', /symlink or submodule/],
  ]
  for (const [options, code, message] of cases) {
    expect(await query(workspace, source, { project, ...options }), JSON.stringify(options)).toMatchObject({
      status: 'blocked',
      locations: [],
      issues: [{ code, message: expect.stringMatching(message) }],
    })
  }
  expect(await query(workspace, source, { project, line: 3, column: 1 })).toMatchObject({
    status: 'completed',
    config: 'config/tsconfig.json',
    locations: [],
    issues: [],
  })
}, 15000)

test('blocks missing or malformed config, unresolved snapshot imports and invalid source syntax', async () => {
  const workspace = disk({
    'tsconfig.json': '{"files":["main.ts"]}',
    'dirty.ts': 'export const price = 7;',
  })
  const config = JSON.stringify({ compilerOptions, files: ['main.ts'] })
  const contents = [
    [{ 'main.ts': 'export const price = 7;' }, /TS5083/],
    [{ 'tsconfig.json': '{"files": [}', 'main.ts': 'export const price = 7;' }, /TS\d+/],
    [
      {
        'tsconfig.json': config,
        'main.ts': 'export const price = 7;\n// @ts-ignore\nimport { price as dirty } from "./dirty.js";',
      },
      /unresolved module reference/,
    ],
    [
      {
        'tsconfig.json': config,
        'main.ts': 'export const price = 7;\n/// <reference path="./dirty.ts"/>\nconst x = ;',
      },
      /TS1109/,
    ],
    [
      {
        'tsconfig.json': config,
        'main.ts': '/// <reference path="./dirty.ts"/>\nexport const price = 7;',
      },
      /errors while loading/,
    ],
  ]
  for (const [files, message] of contents) {
    const result = await query(workspace, snapshot(files))
    expect(result).toMatchObject({ status: 'blocked', locations: [] })
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'input', message: expect.stringMatching(message) }),
    )
  }
}, 15000)

test('blocks a selected unresolved alias and keeps references through an unrelated type error', async () => {
  const workspace = disk()
  const files = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { ...compilerOptions, strict: true },
      files: ['main.ts'],
    }),
    'main.ts': 'import { rate } from "./data.js";\nexport const total: string = rate;',
    'data.ts': 'export const rate = 7;',
  }
  const options = { line: 2, column: 30 }
  const valid = await query(workspace, snapshot(files), options)
  expect(valid).toMatchObject({
    status: 'completed',
    locations: [hit('data.ts', 1, 14, 4), hit('main.ts', 1, 10, 4), hit('main.ts', 2, 30, 4)],
    issues: [],
  })
  const missing = await query(
    workspace,
    snapshot({ ...files, 'data.ts': 'export const other = 7;' }),
    options,
  )
  expect(missing).toMatchObject({
    status: 'blocked',
    locations: [],
    issues: [{ code: 'input', file: 'main.ts', message: expect.stringContaining('selected alias') }],
  })
}, 15000)

test('filters installed declarations and blocks inherited plugins, noCheck and escaping dependencies', async () => {
  const workspace = disk({
    'node_modules/regular/index.d.ts': 'declare const rate: number;\n',
    'node_modules/config/rules.json': '{"compilerOptions":{"plugins":[{"name":"plugin-fixture"}]}}',
    'node_modules/plugin-fixture/index.js': 'throw new Error("this plugin must never run");',
  })
  const outside = disk({
    'package.json': '{"name":"escaping","types":"index.d.ts"}',
    'index.d.ts': 'export const rate: number;',
  })
  symlinkSync(
    outside,
    join(workspace, 'node_modules', 'escaping'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  const files = {
    'tsconfig.json': JSON.stringify({
      compilerOptions,
      files: ['main.ts', 'node_modules/regular/index.d.ts'],
    }),
    'main.ts': 'export const total = rate;',
  }
  const options = { column: 22 }
  const result = await query(workspace, snapshot(files), options)
  expect(result).toMatchObject({
    status: 'completed',
    locations: [hit('main.ts', 1, 22, 4)],
    issues: [],
    dependencies: { fileCount: 1, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
  })
  const escaping = await query(
    workspace,
    snapshot({
      'tsconfig.json': JSON.stringify({ compilerOptions, files: ['main.ts'] }),
      'main.ts': 'import { rate } from "escaping";\nexport const total = rate;',
    }),
    { line: 2, column: 22 },
  )
  expect(escaping).toMatchObject({ status: 'blocked', locations: [] })
  expect(escaping.issues).toContainEqual(
    expect.objectContaining({
      code: 'dependency',
      file: 'node_modules/escaping',
    }),
  )
  const plugins = await query(
    workspace,
    snapshot({
      ...files,
      'tsconfig.json': JSON.stringify({
        extends: './node_modules/config/rules.json',
        compilerOptions: { ...compilerOptions, noCheck: true },
        files: ['main.ts'],
      }),
    }),
    options,
  )
  expect(plugins).toMatchObject({
    status: 'blocked',
    locations: [],
    issues: [
      { code: 'unsupported', message: expect.stringContaining('noCheck') },
      { code: 'unsupported', message: expect.stringContaining('plugins') },
    ],
  })
}, 15000)

test('finds a downstream reference in the solution and scopes a single-project query', async () => {
  const source = snapshot({
    'tsconfig.json': '{"files":[],"references":[{"path":"./origin"},{"path":"./consumer"}]}',
    'origin/tsconfig.json': JSON.stringify({
      compilerOptions: { ...compilerOptions, composite: true, outDir: 'dist' },
      files: ['main.ts'],
    }),
    'origin/main.ts': 'export const price = 7;',
    'consumer/tsconfig.json': JSON.stringify({
      compilerOptions: { ...compilerOptions, composite: true, outDir: 'dist' },
      files: ['app.ts'],
      references: [{ path: '../origin' }],
    }),
    'consumer/app.ts': 'import { price } from "../origin/main.js";\nexport const result = price;',
  })
  const workspace = disk()
  const file = 'origin/main.ts'
  const single = await query(workspace, source, { file, project: 'origin' })
  expect(single).toMatchObject({
    status: 'completed',
    config: 'origin/tsconfig.json',
    locations: [hit(file, 1, 14, 5)],
  })
  const solution = await query(workspace, source, { file })
  expect(solution).toMatchObject({
    status: 'completed',
    config: 'tsconfig.json',
    issues: [],
    locations: [hit('consumer/app.ts', 1, 10, 5), hit('consumer/app.ts', 2, 23, 5), hit(file, 1, 14, 5)],
  })
}, 15000)

test('aborts a live worker and waits for the snapshot visit to finish cleanup', async () => {
  const workspace = disk()
  const source = snapshot({ 'tsconfig.json': '{}', 'main.ts': 'export const price = 7;' })
  const controller = new AbortController()
  const entered = Promise.withResolvers()
  const cleaning = Promise.withResolvers()
  const cleanup = Promise.withResolvers()
  let settled = false
  let threadId
  const result = query(
    workspace,
    {
      ...source,
      async visit(_paths, _sink, signal) {
        const cancelled = Promise.withResolvers()
        signal.addEventListener('abort', cancelled.resolve, { once: true })
        entered.resolve()
        await cancelled.promise
        cleaning.resolve()
        await cleanup.promise
        signal.throwIfAborted()
      },
    },
    {
      signal: controller.signal,
      onStage(stage, detail) {
        if (stage === 'checking') threadId = detail.workerThreadId
      },
    },
  ).finally(() => {
    settled = true
  })
  await entered.promise
  controller.abort()
  await cleaning.promise
  await new Promise((resolve) => setImmediate(resolve))
  try {
    expect(settled).toBe(false)
    expect(threadId).toBeGreaterThan(0)
  } finally {
    cleanup.resolve()
  }
  expect(await result).toMatchObject({
    status: 'aborted',
    locations: [],
    issues: [],
    worker: { threadId, exitCode: 1 },
  })
  expect(await query(workspace, source, { signal: controller.signal })).not.toHaveProperty('worker')
})

test('uses the existing snapshot transport limit and rejects incomplete deliveries', async () => {
  const workspace = disk()
  const source = snapshot({ 'tsconfig.json': '{}', 'main.ts': 'export const price = 7;' })
  const tooLarge = query(workspace, {
    ...source,
    async visit([path], sink) {
      sink.begin(path, 'oversized', 16 * 1024 * 1024 + 1)
    },
  })
  const incomplete = query(workspace, { ...source, async visit() {} })
  expect(await tooLarge).toMatchObject({
    status: 'blocked',
    locations: [],
    issues: [{ code: 'snapshot', message: expect.stringContaining('16 MiB') }],
  })
  expect(await incomplete).toMatchObject({
    status: 'blocked',
    locations: [],
    issues: [{ code: 'snapshot', message: expect.stringContaining('finish delivering') }],
  })
})

import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { checkTypeScript, TYPESCRIPT_VERSION } from '../src/index.ts'

const require = createRequire(import.meta.url)
const tsc = require.resolve('typescript/lib/tsc.js')
const workspaces = []
const json = (value) => JSON.stringify(value)
const strict = { strict: true, target: 'ES2022', module: 'NodeNext' }

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true })
})

function fixture(initial = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'neo-ts-check-'))
  workspaces.push(workspace)
  function write(name, contents) {
    const path = join(workspace, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  for (const [name, contents] of Object.entries(initial)) write(name, contents)
  return { workspace, write }
}

function memorySnapshot(contents, unsupported = []) {
  return {
    revision: 'captured-fixture',
    files: new Set(Object.keys(contents)),
    unsupported: new Set(unsupported),
    async visit(paths, sink, signal) {
      for (const path of paths) {
        signal.throwIfAborted()
        if (sink.done()) break
        const bytes = Buffer.from(contents[path])
        sink.begin(path, 'fixture-blob', bytes.length)
        sink.data(bytes.subarray(0, 3))
        sink.data(bytes.subarray(3))
        sink.end()
      }
    },
  }
}

function gitFixture(workspace) {
  const emptyConfig = join(workspace, 'empty.gitconfig')
  writeFileSync(emptyConfig, '')
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture Author',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  }
  const git = (...args) => execFileSync('git', args, { cwd: workspace, env, windowsHide: true })
  git('init', '--quiet', '--template=')
  mkdirSync(join(workspace, '.git', 'fixture'), { recursive: true })
  writeFileSync(join(workspace, '.git', 'fixture', 'config'), '')
  env.GIT_CONFIG_GLOBAL = join(workspace, '.git', 'fixture', 'config')
  rmSync(emptyConfig)
  return {
    commit() {
      git('add', '-A')
      git('commit', '--quiet', '-m', 'fixture')
      return git('rev-parse', 'HEAD').toString().trim()
    },
    snapshot(revision) {
      const paths = git('ls-tree', '-r', '--name-only', '-z', revision).toString().split('\0').filter(Boolean)
      // One Git process reads the selected objects. Preserve exact bytes,
      // including a missing final newline, for both concurrent snapshots.
      const packet = execFileSync('git', ['cat-file', '--batch'], {
        cwd: workspace, env, windowsHide: true,
        input: paths.map(name => revision + ':' + name + '\n').join(''),
      })
      let cursor = 0
      const blobs = Object.fromEntries(paths.map((name) => {
        const end = packet.indexOf(10, cursor)
        const header = /^([0-9a-f]+) blob (\d+)$/.exec(packet.toString('ascii',cursor,end))
        if (!header) throw Error('Expected a Git blob for ' + name)
        const bytes = Number(header[2])
        cursor = end + 1 + bytes
        if(packet[cursor++] !== 10) throw Error('Missing Git blob boundary')
        return [name,packet.subarray(end+1,end+1+bytes)]
      }))
      expect(cursor).toBe(packet.length)
      return { ...memorySnapshot(blobs), revision }
    },
  }
}

function check(workspace, source, options = {}) {
  return checkTypeScript({ workspace, source, signal: new AbortController().signal, ...options })
}

test('matches the pinned CLI, including includes, excludes, ambient lib and diagnostic position', async () => {
  const contents = {
    'tsconfig.json': json({
      compilerOptions: { ...strict, lib: ['ES2022', 'DOM'] },
      include: ['src/**/*.ts'],
      exclude: ['src/generated/**'],
    }),
    'src/main.ts': 'document.title = "catalog"\nconst total: number = "four"\n',
    'src/generated/example.ts': 'const generated: boolean = 1\n',
    'misc/unselected.ts': 'const unselected: boolean = 1\n',
  }
  const { workspace } = fixture(contents)
  const cli = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--noEmit', '--pretty', 'false'], {
    cwd: workspace,
    encoding: 'utf8',
    windowsHide: true,
  })
  expect(require('typescript').version).toBe('5.9.3')
  expect(cli.status).toBe(2)
  const lines = cli.stdout.trim().split(/\r?\n/)
  const receipt = await check(workspace, memorySnapshot(contents))
  expect(receipt).toMatchObject({
    status: 'completed',
    ok: false,
    config: 'tsconfig.json',
    compilerVersion: TYPESCRIPT_VERSION,
    revision: 'captured-fixture',
    checkedFiles: 1,
    issues: [],
  })
  expect(
    receipt.diagnostics.map(
      (d) => d.file + '(' + d.line + ',' + d.column + '): ' + d.category + ' TS' + d.code + ': ' + d.message,
    ),
  ).toEqual(lines)
})

test('checks the selected Git revision after both HEAD and dirty files change', async () => {
  const { workspace, write } = fixture({
    'tsconfig.json': json({ compilerOptions: strict, files: ['src/price.ts'] }),
    'src/price.ts': 'import { amount } from "./data.js"\nexport const price: number = amount\n',
    'src/data.ts': 'export const amount = "wrong in the proposal"\n',
  })
  const git = gitFixture(workspace)
  const proposed = git.commit()
  write('src/data.ts', 'export const amount = 42\n')
  const next = git.commit()
  write('src/data.ts', 'export const amount = false\n')
  write('tsconfig.json', json({ files: ['dirty.ts'] }))
  write('dirty.ts', 'throw Error("must never run")\n')

  // Both compilers must ignore the dirty worktree even when checking different commits concurrently.
  const [proposedReceipt,cleanReceipt] = await Promise.all([
    check(workspace, git.snapshot(proposed)),
    check(workspace, git.snapshot(next)),
  ])
  expect(proposedReceipt).toMatchObject({
    status: 'completed',
    ok: false,
    revision: proposed,
    checkedFiles: 2,
    diagnostics: [{ file: 'src/price.ts', line: 2, code: 2322 }],
  })
  expect(cleanReceipt).toMatchObject({
    status: 'completed',
    ok: true,
    revision: next,
    checkedFiles: 2,
    diagnostics: [],
  })
})

test('checks referenced projects in build order with in-memory declaration outputs', async () => {
  const contents = {
    'tsconfig.json': json({ files: [], references: [{ path: 'consumer' }] }),
    'producer/tsconfig.json': json({
      compilerOptions: { ...strict, composite: true, rootDir: '.', outDir: 'out' },
    }),
    'producer/index.ts': 'export const quantity = 7\n',
    'consumer/tsconfig.json': json({
      compilerOptions: { ...strict, composite: true, outDir: 'out' },
      references: [{ path: '../producer' }],
    }),
    'consumer/index.ts':
      'import { quantity } from "../producer/index.js"\nexport const stock: number = quantity\n',
  }
  const { workspace, write } = fixture(contents)
  write('producer/out/index.d.ts', 'export const quantity: "stale disk output"\n')
  const result = await check(workspace, memorySnapshot(contents))
  expect(result).toMatchObject({ status: 'completed', ok: true, checkedFiles: 2, diagnostics: [] })
  expect(result.projects).toEqual([
    { config: 'tsconfig.json', references: ['consumer/tsconfig.json'], checked: false, checkedFiles: 0 },
    {
      config: 'consumer/tsconfig.json',
      references: ['producer/tsconfig.json'],
      checked: true,
      checkedFiles: 1,
    },
    { config: 'producer/tsconfig.json', references: [], checked: true, checkedFiles: 1 },
  ])
  expect(readdirSync(join(workspace, 'consumer'))).toEqual(['index.ts', 'tsconfig.json'])
  expect(readdirSync(join(workspace, 'producer/out'))).toEqual(['index.d.ts'])

  contents['producer/index.ts'] = 'export const quantity: number = "invalid upstream"\n'
  const upstream = await check(workspace, memorySnapshot(contents))
  expect(upstream).toMatchObject({ status: 'completed', ok: false })
  expect(upstream.diagnostics).toContainEqual(
    expect.objectContaining({ file: 'producer/index.ts', code: 2322 }),
  )

  contents['producer/tsconfig.json'] = json({ compilerOptions: { ...strict, composite: true, noEmit: true } })
  const noEmit = await check(workspace, memorySnapshot(contents))
  expect(noEmit.ok).toBe(false)
  expect(noEmit.diagnostics).toContainEqual(expect.objectContaining({ code: 6310 }))
}, 15000)

test('uses installed pnpm-style metadata and ambient types while workspace links read proposal blobs', async () => {
  const contents = {
    'tsconfig.json': json({
      extends: 'dep/tsconfig.json',
      compilerOptions: { ...strict, types: ['fixture'] },
      files: ['app/index.ts'],
    }),
    'app/index.ts': [
      'import { units } from "dep"',
      'import { tax } from "local-rates"',
      'export const total: number = units + tax + ambientFixture',
    ].join('\n'),
    'packages/local-rates/package.json': json({ name: 'local-rates', types: 'new.ts' }),
    'packages/local-rates/new.ts': 'export const tax = 5\n',
  }
  const { workspace, write } = fixture({
    'packages/local-rates/package.json': json({ name: 'local-rates', types: 'old.ts' }),
    'packages/local-rates/old.ts': 'export const tax = "dirty"\n',
    'node_modules/.pnpm/dep@1.0.0/node_modules/dep/package.json': json({ name: 'dep', types: 'index.d.ts' }),
    'node_modules/.pnpm/dep@1.0.0/node_modules/dep/index.d.ts': 'export const units: number\n',
    'node_modules/.pnpm/dep@1.0.0/node_modules/dep/tsconfig.json': json({
      compilerOptions: { skipLibCheck: true },
    }),
    'node_modules/@types/fixture/index.d.ts': 'declare const ambientFixture: number\n',
  })
  const link = (target, dest) =>
    symlinkSync(
      join(workspace, target),
      join(workspace, dest),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
  link('node_modules/.pnpm/dep@1.0.0/node_modules/dep', 'node_modules/dep')
  link('packages/local-rates', 'node_modules/local-rates')
  const receipt = await check(workspace, memorySnapshot(contents))
  expect(receipt).toMatchObject({ status: 'completed', ok: true, checkedFiles: 2, diagnostics: [] })

  contents['app/index.ts'] = 'import { rate } from "uninstalled-rate"\nexport const total = rate\n'
  const missing = await check(workspace, memorySnapshot(contents))
  expect(missing).toMatchObject({
    status: 'completed',
    ok: false,
    diagnostics: [{ code: 2307, file: 'app/index.ts' }],
  })
})

test('reports a blocked receipt for unsupported config and relevant unsupported snapshot entries', async () => {
  const { workspace } = fixture()
  const files = {
    'tsconfig.json': json({
      compilerOptions: { noCheck: true, plugins: [{ name: 'custom-plugin' }] },
      include: ['src'],
    }),
    'src/main.ts': 'export const count: number = "wrong"\n',
  }
  const result = await check(workspace, memorySnapshot(files, ['src/unknown-link']))
  expect(result).toMatchObject({ status: 'blocked', ok: false })
  expect(result.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'unsupported', file: 'src/unknown-link' }),
      expect.objectContaining({
        code: 'unsupported',
        file: 'tsconfig.json',
        message: expect.stringContaining('noCheck'),
      }),
      expect.objectContaining({
        code: 'unsupported',
        file: 'tsconfig.json',
        message: expect.stringContaining('plugins'),
      }),
    ]),
  )
  files['tsconfig.json'] = json({ include: ['src'], exclude: ['src/unknown-link'] })
  files['src/main.ts'] = 'export const count: number = 1\n'
  const excluded = await check(workspace, memorySnapshot(files, ['src/unknown-link']))
  expect(excluded.issues).toEqual([])
  expect(excluded).toMatchObject({ ok: true })
})

test('can stop a running worker and rejects incomplete blob deliveries', async () => {
  const { workspace } = fixture()
  const source = memorySnapshot({
    'tsconfig.json': json({ files: ['item.ts'] }),
    'item.ts': 'export const item = 9\n',
  })
  const controller = new AbortController()
  const stages = []
  const aborted = await check(workspace, source, {
    signal: controller.signal,
    onStage(stage) {
      stages.push(stage)
      if (stage === 'checking') controller.abort()
    },
  })
  expect(stages).toEqual(['snapshot', 'checking'])
  expect(aborted).toMatchObject({
    status: 'aborted',
    ok: false,
    revision: source.revision,
    checkedFiles: 0,
    diagnostics: [],
  })

  const incomplete = await check(workspace, { ...source, async visit() {} })
  expect(incomplete).toMatchObject({ status: 'blocked', ok: false, issues: [{ code: 'snapshot' }] })
})

test('blocks an installed link that leaves the workspace even when the import error is suppressed', async () => {
  const { workspace: outside } = fixture({
    'package.json': json({ name: 'linked-risk', types: 'index.d.ts' }),
    'index.d.ts': 'export const label: string\n',
  })
  const { workspace } = fixture()
  mkdirSync(join(workspace, 'node_modules'))
  symlinkSync(
    outside,
    join(workspace, 'node_modules', 'linked-risk'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  const receipt = await check(
    workspace,
    memorySnapshot({
      'tsconfig.json': json({ compilerOptions: strict, files: ['item.ts'] }),
      'item.ts':
        '// @ts-ignore dependency is optional in the compiler configuration\nimport { label } from "linked-risk"\n',
    }),
  )
  expect(receipt).toMatchObject({ status: 'blocked', ok: false, diagnostics: [] })
  expect(receipt.issues).toContainEqual(
    expect.objectContaining({
      code: 'dependency',
      file: 'node_modules/linked-risk',
    }),
  )
})

test('visits only compiler-selected roots and lazily resolved files, even with oversized excluded sources', async () => {
  const { workspace } = fixture()
  const source = memorySnapshot({
    'tsconfig.json': json({ include: ['src'], exclude: ['src/history/**'] }),
    'src/check.ts': 'import { price } from "../generated/price.js"\nexport const total: number = price\n',
    'src/second.ts': 'export const second = 2\n',
    'generated/price.ts': 'export const price = 5\n',
  })
  const oversized = 'src/history/oversized.ts'
  source.files.add(oversized)
  source.files.add('unselected/archived.ts')
  const batches = []
  const result = await check(workspace, {
    ...source,
    async visit(paths, sink, signal) {
      batches.push(paths)
      if (paths.includes(oversized)) sink.begin(oversized, 'oversized', 64 * 1024 * 1024)
      await source.visit(paths, sink, signal)
    },
  })
  expect(result).toMatchObject({ status: 'completed', ok: true, checkedFiles: 3, worker: { exitCode: 0 } })
  expect(batches).toEqual([['tsconfig.json'], ['src/check.ts', 'src/second.ts'], ['generated/price.ts']])
})

test('aborting waits for snapshot visit cleanup and reports the exited worker', async () => {
  const { workspace } = fixture()
  const source = memorySnapshot({
    'tsconfig.json': json({ files: ['item.ts'] }),
    'item.ts': 'export const price = 5\n',
  })
  const enteredRead = Promise.withResolvers()
  const observedAbort = Promise.withResolvers()
  const releaseCleanup = Promise.withResolvers()
  const controller = new AbortController()
  let settled = false
  let threadId
  const result = check(
    workspace,
    {
      ...source,
      async visit(paths, sink, signal) {
        const cancelled = Promise.withResolvers()
        signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
        enteredRead.resolve()
        await cancelled.promise
        observedAbort.resolve()
        await releaseCleanup.promise
        signal.throwIfAborted()
      },
    },
    {
      signal: controller.signal,
      onStage(stage, detail) {
        if (stage === 'checking') threadId = detail?.workerThreadId
      },
    },
  ).then((receipt) => {
    settled = true
    return receipt
  })
  await enteredRead.promise
  controller.abort()
  await observedAbort.promise
  await new Promise((resolve) => setImmediate(resolve))
  try {
    expect(settled).toBe(false)
    expect(threadId).toBeGreaterThan(0)
  } finally {
    releaseCleanup.resolve()
  }
  expect(await result).toMatchObject({ status: 'aborted', worker: { threadId, exitCode: 1 } })
})

test('an observer failure stops the worker and waits for its exit before reporting the failure', async () => {
  const { workspace } = fixture()
  const source = memorySnapshot({ 'tsconfig.json': json({ files: [] }) })
  let threadId
  const result = await check(
    workspace,
    {
      ...source,
      async visit() {
        throw new Error('The worker should not request a blob before checking starts.')
      },
    },
    {
      async onStage(stage, detail) {
        if (stage !== 'checking') return
        threadId = detail?.workerThreadId
        await Promise.resolve()
        throw new Error('Checking observer failed.')
      },
    },
  )
  expect(threadId).toBeGreaterThan(0)
  expect(result).toMatchObject({
    status: 'blocked',
    ok: false,
    worker: { threadId, exitCode: 1 },
    issues: [{ code: 'worker', message: 'Checking observer failed.' }],
  })
})

test('fingerprints only consulted installed bytes and blocks when a consulted input changes', async () => {
  const depPath = 'node_modules/rules/strict.json'
  const depConfig = json({ compilerOptions: { strict: true } })
  const initial = { [depPath]: depConfig, 'node_modules/unused/index.d.ts': 'export const unused: number\n' }
  const source = memorySnapshot({
    'tsconfig.json': json({ extends: './' + depPath, files: ['src/item.ts'] }),
    'src/item.ts': 'export const price: number = 5\n',
  })
  const left = fixture(initial)
  const right = fixture({ ...initial, 'node_modules/unused/index.d.ts': 'export const unused: string\n' })
  const [first, second] = await Promise.all([check(left.workspace, source), check(right.workspace, source)])
  const sha256 = (value) => createHash('sha256').update(value).digest('hex')
  const inventory = { fileCount: 1, sha256: sha256(json([[depPath, sha256(depConfig)]])) }
  expect(first).toMatchObject({ ok: true, dependencies: inventory })
  expect(second).toMatchObject({ ok: true, dependencies: inventory })

  const changed = await check(left.workspace, {
    ...source,
    async visit(paths, sink, signal) {
      if (paths.includes('src/item.ts')) left.write(depPath, json({ compilerOptions: { strict: false } }))
      await source.visit(paths, sink, signal)
    },
  })
  expect(changed).toMatchObject({ status: 'blocked', ok: false, dependencies: inventory })
  expect(changed.issues).toContainEqual(expect.objectContaining({ code: 'dependency', file: depPath }))
})

test('compiler placement preserves the inventory of project TypeScript and library replacements', async () => {
  const declarations = 'app/node_modules/typescript/lib/lib.es5.d.ts'
  const installed = {
    'app/node_modules/typescript/package.json': json({ name: 'typescript', types: 'lib/lib.es5.d.ts' }),
    [declarations]: 'export type WorkspaceTitle = string\n',
    'node_modules/@typescript/lib-dom/package.json': json({
      name: '@typescript/lib-dom',
      types: 'index.d.ts',
    }),
    'node_modules/@typescript/lib-dom/index.d.ts': 'declare const workspaceDocument: { title: string }\n',
  }
  const { workspace, write } = fixture(installed)
  const source = memorySnapshot({
    'tsconfig.json': json({
      compilerOptions: { ...strict, composite: true, lib: ['ES2022', 'DOM'], types: [] },
      files: ['app/index.ts'],
    }),
    'solution.json': json({ files: [], references: [{ path: './tsconfig.json' }] }),
    'app/index.ts': [
      'import type { WorkspaceTitle } from "typescript"',
      'export const title: Promise<WorkspaceTitle> = Promise.resolve(workspaceDocument.title)',
    ].join('\n'),
  })

  // This verifier's own pinned SDK lives inside the workspace. The regular
  // verifier loads the same SDK from outside. Both check the same project.
  const tool = join(workspace, 'tools', 'verifier')
  write('tools/verifier/package.json', json({ type: 'module' }))
  cpSync(new URL('../src/', import.meta.url), join(tool, 'src'), { recursive: true })
  const sdk = join(workspace, 'node_modules', 'typescript')
  cpSync(dirname(require.resolve('typescript/package.json')), sdk, { recursive: true })
  const entry = pathToFileURL(join(tool, 'src', 'index.ts'))
  expect(createRequire(entry).resolve('typescript')).toBe(join(sdk, 'lib', 'typescript.js'))
  const inTree = await import(entry.href)
  const options = { workspace, source, signal: new AbortController().signal }

  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
  function expectedInventory(paths) {
    const pairs = paths.toSorted().map((path) => [path, hash(readFileSync(join(workspace, path)))])
    return { fileCount: pairs.length, sha256: hash(json(pairs)) }
  }
  const inputs = Object.keys(installed)
  const original = expectedInventory(inputs)
  for (const project of ['tsconfig.json', 'solution.json']) {
    const checks = [inTree.checkTypeScript, checkTypeScript].map((run) => run({ ...options, project }))
    for (const receipt of await Promise.all(checks)) {
      expect(receipt).toMatchObject({
        status: 'completed',
        ok: true,
        checkedFiles: 1,
        diagnostics: [],
        issues: [],
        dependencies: original,
      })
    }
  }

  write(declarations, 'export type WorkspaceTitle = number\n')
  const changed = await inTree.checkTypeScript(options)
  expect(changed).toMatchObject({
    status: 'completed',
    ok: false,
    diagnostics: [{ file: 'app/index.ts', code: 2322 }],
    dependencies: expectedInventory(inputs),
  })
  expect(changed.dependencies.sha256).not.toBe(original.sha256)

  // An explicit project input can be the very file the in-tree compiler uses
  // for its built-in ES5 library. That read still belongs in the inventory.
  const explicitLib = 'node_modules/typescript/lib/lib.es5.d.ts'
  const explicit = memorySnapshot({
    'tsconfig.json': json({
      compilerOptions: { ...strict, noLib: true, types: [], skipLibCheck: true },
      files: [explicitLib],
    }),
  })
  const explicitReceipt = await inTree.checkTypeScript({ ...options, source: explicit })
  expect(explicitReceipt).toMatchObject({
    ok: true,
    dependencies: expectedInventory([explicitLib, 'node_modules/typescript/package.json']),
  })
}, 15000)

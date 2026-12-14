import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, test } from 'vitest'
import { findTypeScriptReferences } from '@ih-neo/typescript-check'

const workspaces = []
const catalog = 'packages/catalog/tsconfig.json'
const pricing = 'packages/pricing/tsconfig.json'
const store = 'apps/store/tsconfig.json'
const admin = 'apps/admin/tsconfig.json'
const priceFile = 'packages/catalog/src/price.ts'
const summaryFile = 'packages/catalog/src/summary.ts'
const pricingFile = 'packages/pricing/src/index.ts'
const receiptFile = 'apps/store/src/receipt.ts'
const outputFile = 'packages/pricing/dist/index.d.ts'
const staleOutput = 'export declare const discontinued: unique symbol;\n'
const missingConfig = /missing|absent|not found|TS5083|TS6053/i

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true })
})

function checkout(files = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'neo-ts-project-graph-'))
  workspaces.push(workspace)
  for (const [path, text] of Object.entries(files)) {
    const filename = join(workspace, path)
    mkdirSync(dirname(filename), { recursive: true })
    writeFileSync(filename, text)
  }
  return workspace
}

function proposal(files) {
  const blobs = new Map(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)]))
  return {
    revision: 'pricing-change-proposal',
    files: new Set(blobs.keys()),
    unsupported: new Set(),
    async visit(paths, sink, signal) {
      for (const path of paths) {
        signal.throwIfAborted()
        const bytes = blobs.get(path)
        sink.begin(path, path, bytes.length)
        sink.data(bytes.subarray(0, 2))
        sink.data(bytes.subarray(2))
        sink.end()
      }
    },
  }
}

const references = (...paths) => paths.map((path) => ({ path }))
const project = (files, refs = [], options = {}) =>
  JSON.stringify({
    files,
    references: refs,
    compilerOptions: {
      composite: true,
      rootDir: 'src',
      outDir: 'dist',
      target: 'ES2022',
      module: 'NodeNext',
      types: [],
      ...options,
    },
  })

function storeConfig(pricingEntry) {
  return project(['src/receipt.ts'], references('../../packages/pricing'), {
    baseUrl: 'src',
    paths: { '@shop/pricing': [pricingEntry] },
  })
}

function pricingProposal() {
  return {
    'tsconfig.json': JSON.stringify({ files: [], references: references('apps/admin', 'apps/store') }),
    [catalog]: project(['src/price.ts', 'src/summary.ts']),
    [priceFile]: 'export function unitPrice(cents: number) { return cents / 100 }',
    [summaryFile]: 'import { unitPrice } from "./price.js";\nexport const subtotal = unitPrice(250);',
    [pricing]: project(['src/index.ts'], references('../catalog')),
    [pricingFile]: 'export { unitPrice as quote } from "../../catalog/src/price.js";',
    [store]: storeConfig('../../../packages/pricing/src/index.ts'),
    [receiptFile]: [
      '\uFEFFimport { quote as retail } from "@shop/pricing";',
      'export const receipt = "🧾 " + retail(250);',
      '// unitPrice, quote, retail',
      'const quote = "unitPrice";',
      '',
    ].join('\r\n'),
    [admin]: project(['src/screen.ts', 'overrides/prices.ts'], [], {
      rootDir: '.',
      baseUrl: 'overrides',
      paths: { '@shop/pricing': ['./prices.ts'] },
    }),
    'apps/admin/overrides/prices.ts':
      'export function unitPrice(cents: number) { return cents }\n' + 'export { unitPrice as quote };',
    'apps/admin/src/screen.ts':
      'import { quote as retail } from "@shop/pricing";\n' + 'export const preview = retail(250);',
    'experiments/tsconfig.json': project(['src/preview.ts'], references('../packages/catalog')),
    'experiments/src/preview.ts':
      'import { unitPrice } from "../../packages/catalog/src/price.js";\n' +
      'export const preview = unitPrice(250);',
  }
}

function query(workspace, source, options = {}) {
  return findTypeScriptReferences({
    workspace,
    source,
    file: priceFile,
    line: 1,
    column: 17,
    includeDeclaration: true,
    signal: new AbortController().signal,
    ...options,
  })
}

function span(path, line, column, length) {
  return { path, line, column, endLine: line, endColumn: column + length }
}

const declaration = span(priceFile, 1, 17, 9)
const summaryImport = span(summaryFile, 1, 10, 9)
const summaryCall = span(summaryFile, 2, 25, 9)
const reexport = span(pricingFile, 1, 10, 9)
const reexportAlias = span(pricingFile, 1, 23, 5)
const storeImport = span(receiptFile, 1, 10, 5)
const storeAlias = span(receiptFile, 1, 19, 6)
const storeCall = span(receiptFile, 2, 32, 6)
const catalogProject = { config: catalog, references: [], checked: true, checkedFiles: 2 }

test('finds the affected imports, re-export and calls before changing a pricing export', async () => {
  const workspace = checkout({
    'tsconfig.json': JSON.stringify({ files: ['checkout-only.ts'] }),
    'checkout-only.ts': 'import { unitPrice } from "./packages/catalog/src/price.js"; unitPrice(1);',
    [priceFile]: 'export function unitPrice() { return 0 }\nunitPrice();',
    [receiptFile]: 'export const receipt = "from the checkout";',
  })
  const source = proposal(pricingProposal())
  const result = await query(workspace, source)
  expect(result).toMatchObject({
    status: 'completed',
    revision: source.revision,
    config: 'tsconfig.json',
    checkedFiles: 6,
    issues: [],
    locations: [
      storeImport,
      storeAlias,
      storeCall,
      declaration,
      summaryImport,
      summaryCall,
      reexport,
      reexportAlias,
    ],
  })
  expect(result.projects).toHaveLength(5)
  expect(result.projects).toEqual(
    expect.arrayContaining([
      { config: 'tsconfig.json', references: [admin, store], checked: false, checkedFiles: 0 },
      catalogProject,
      { config: pricing, references: [catalog], checked: true, checkedFiles: expect.any(Number) },
      { config: store, references: [pricing], checked: true, checkedFiles: expect.any(Number) },
      { config: admin, references: [], checked: true, checkedFiles: 2 },
    ]),
  )
  // A program may count referenced source inputs alongside its own source files.
  for (const [config, maxFiles] of [
    [pricing, 3],
    [store, 4],
  ]) {
    const { checkedFiles } = result.projects.find((entry) => entry.config === config)
    expect(checkedFiles).toBeGreaterThanOrEqual(1)
    expect(checkedFiles).toBeLessThanOrEqual(maxFiles)
  }
}, 20_000)

test('keeps uses and alias targets when declaration spans are excluded across projects', async () => {
  const source = proposal(pricingProposal())
  expect(await query(checkout(), source, { includeDeclaration: false })).toMatchObject({
    status: 'completed',
    checkedFiles: 6,
    issues: [],
    locations: [storeImport, storeCall, summaryCall, reexport],
  })
}, 20_000)

test('scopes a selected leaf to its own config instead of searching downstream projects', async () => {
  const source = proposal(pricingProposal())
  expect(await query(checkout(), source, { project: 'packages/catalog' })).toMatchObject({
    status: 'completed',
    revision: source.revision,
    config: catalog,
    checkedFiles: 2,
    projects: [catalogProject],
    issues: [],
    locations: [declaration, summaryImport, summaryCall],
  })
}, 20_000)

test('uses decoded BOM, CRLF and UTF-16 coordinates to rename only a downstream local alias', async () => {
  const files = pricingProposal()
  const result = await query(checkout(), proposal(files), {
    file: receiptFile,
    line: 2,
    column: 32,
  })
  expect(result).toMatchObject({
    status: 'completed',
    issues: [],
    locations: [storeAlias, storeCall],
  })

  const lines = new TextDecoder().decode(Buffer.from(files[receiptFile])).split('\r\n')
  for (const { line, column, endColumn } of result.locations) {
    const original = lines[line - 1]
    expect(original.slice(column - 1, endColumn - 1)).toBe('retail')
    lines[line - 1] = original.slice(0, column - 1) + 'customerPrice' + original.slice(endColumn - 1)
  }
  expect(lines).toEqual([
    'import { quote as customerPrice } from "@shop/pricing";',
    'export const receipt = "🧾 " + customerPrice(250);',
    '// unitPrice, quote, retail',
    'const quote = "unitPrice";',
    '',
  ])
}, 20_000)

test.each([
  ['absent', {}],
  ['stale in the checkout', { [outputFile]: staleOutput }],
])(
  'follows an import mapped to the referenced package output when dist is %s',
  async (_label, disk) => {
    const source = proposal({
      ...pricingProposal(),
      [store]: storeConfig('../../../' + outputFile),
    })
    expect(await query(checkout(disk), source, { includeDeclaration: false })).toMatchObject({
      status: 'completed',
      checkedFiles: 6,
      issues: [],
      locations: [storeImport, storeCall, summaryCall, reexport],
    })
  },
  20_000,
)

test.each([
  { reason: 'the selection is an independent config', selection: admin },
  {
    reason: 'the selected config exists only in the checkout',
    selection: 'local-only',
    disk: { 'local-only/tsconfig.json': '{"files":["../packages/catalog/src/price.ts"]}' },
    message: missingConfig,
  },
  {
    reason: 'a transitive config is missing',
    change(files) {
      delete files[pricing]
    },
    message: missingConfig,
  },
  {
    reason: 'the project references contain a cycle',
    change(files) {
      files[catalog] = project(['src/price.ts', 'src/summary.ts'], references('../pricing'))
    },
    code: expect.stringMatching(/^(input|unsupported)$/),
    message: /TS6202|cycl/i,
  },
  {
    reason: 'a referenced project uses an unsupported plugin',
    change(files) {
      const config = JSON.parse(files[admin])
      config.compilerOptions.plugins = [{ name: 'fixture' }]
      files[admin] = JSON.stringify(config)
    },
    code: 'unsupported',
    message: /plugin/i,
  },
])(
  'blocks without partial references when $reason',
  async ({ selection, disk, change, code = 'input', message = /\S/ }) => {
    const files = pricingProposal()
    change?.(files)
    const source = proposal(files)
    const result = await query(checkout(disk), source, { project: selection })
    expect(result).toMatchObject({ status: 'blocked', revision: source.revision, locations: [] })
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code,
        message: expect.stringMatching(message),
      }),
    )
  },
  20_000,
)

test('aborts a solution query during a downstream source read and waits for cleanup', async () => {
  const source = proposal(pricingProposal())
  const controller = new AbortController()
  let cleanedUpAfterAbort = false
  const result = await query(
    checkout(),
    {
      ...source,
      async visit(paths, sink, signal) {
        if (!paths.includes(receiptFile)) return source.visit(paths, sink, signal)
        controller.abort()
        try {
          await setImmediate()
          signal.throwIfAborted()
        } finally {
          cleanedUpAfterAbort = signal.aborted
        }
      },
    },
    { signal: controller.signal },
  )
  expect(result).toMatchObject({
    status: 'aborted',
    revision: source.revision,
    locations: [],
    issues: [],
  })
  expect(cleanedUpAfterAbort).toBe(true)
}, 20_000)

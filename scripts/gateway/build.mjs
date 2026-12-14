// Assemble the desktop's file-based runtime from the retained source packages.
// No installed copy of I-Harness, global package or account is needed.
import { constants, copyFile, cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeEntries } from '@ih-neo/local-session'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const { transform } = createRequire(join(repo, 'apps/desktop/package.json'))('esbuild')
const input = join(repo, 'baseline/packages')
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
const writeJson = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
const names = new Set(runtimeEntries.map((entry) => entry.split('/')[0]))
const external = (await readJson(join(here, 'package.json'))).dependencies
const catalog = new Map()
for (const name of names) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw Error('Invalid component name')
  const manifest = await readJson(join(input, name, 'package.json'))
  if (manifest.name !== '@i-harness/' + name) throw Error('Unexpected manifest for ' + name)
  catalog.set(name, manifest)
  for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
    if (dep.startsWith('@i-harness/')) names.add(dep.slice('@i-harness/'.length))
    else if (!Object.hasOwn(external, dep)) throw Error('Missing runtime pin for ' + dep)
  }
}

// Hoisting keeps the physical placement selected by the lockfile. In particular,
// Bedrock and the SSO package require distinct versions of the same AWS module.
const installed = join(here, 'node_modules')
for (const [name, version] of Object.entries(external)) {
  const pkg = await readJson(join(installed, name, 'package.json'))
  if (pkg.name !== name || pkg.version !== version) throw Error('Reinstall runtime dependency ' + name)
}
if (process.argv.length > 3) throw Error('Provide at most one new output directory')
const directory = resolve(process.argv[2] ?? join(repo, '.tmp/gateway'))
const modules = join(directory, 'node_modules')
await mkdir(dirname(directory), { recursive: true })
await mkdir(directory)
await mkdir(modules)
for (const entry of await readdir(installed, { withFileTypes: true })) {
  if (entry.name.startsWith('.') || ['@types', 'undici-types'].includes(entry.name)) continue
  if (!entry.isDirectory() || entry.name === '@i-harness') throw Error('Expected hoisted dependencies')
  const root = join(installed, entry.name)
  await cp(root, join(modules, entry.name), {
    recursive: true,
    force: false,
    errorOnExist: true,
    async filter(file) {
      if (
        relative(root, file)
          .split(sep)
          .some((p) => ['.bin', '.git', 'test', 'tests', '__tests__', '__pycache__'].includes(p))
      )
        return false
      if ((await lstat(file)).isSymbolicLink()) throw Error('Unexpected link in ' + entry.name)
      return true
    },
  })
}

// Preserve the public export maps and Node's per-module resolution. esbuild
// strips types; the resulting relative imports must point at the emitted JS.
function jsImports(code) {
  return code.replace(
    /(\bfrom\s*|\bimport\s*(?:\(\s*)?)(["'])([^"']+)\.ts\2/g,
    (_, start, quote, name) => start + quote + name + '.js' + quote,
  )
}
function jsManifest(value) {
  return JSON.parse(
    JSON.stringify(value, (_, v) =>
      typeof v === 'string' && v.endsWith('.ts') ? v.slice(0, -3) + '.js' : v,
    ),
  )
}

async function emitTree(source, out) {
  await mkdir(out, { recursive: true })
  for (const file of await readdir(source, { withFileTypes: true })) {
    const src = join(source, file.name)
    if (file.isDirectory()) {
      if (!['test', 'tests', '__tests__', 'e2e', 'fixtures', 'node_modules'].includes(file.name))
        await emitTree(src, join(out, file.name))
      continue
    }
    if (!file.isFile()) throw Error('Unexpected source entry')
    if (/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(file.name)) continue
    if (file.name.endsWith('.ts') && !file.name.endsWith('.d.ts')) {
      const { code } = await transform(await readFile(src, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node24',
        sourcefile: file.name,
        legalComments: 'none',
      })
      await writeFile(join(out, file.name.slice(0, -3) + '.js'), jsImports(code), { flag: 'wx' })
    } else if (/\.(?:m?js|json)$/.test(file.name)) {
      await copyFile(src, join(out, file.name), constants.COPYFILE_EXCL)
    }
  }
}

for (const [name, manifest] of catalog) {
  const from = join(input, name)
  const out = join(modules, '@i-harness', name)
  await emitTree(join(from, 'src'), join(out, 'src'))
  await writeJson(join(out, 'package.json'), jsManifest(manifest))
  if (name === 'coding-plans') await cp(join(from, 'licenses'), join(out, 'licenses'), { recursive: true })
}
const anchor = join(directory, 'cli', 'package.json')
await mkdir(dirname(anchor))
await writeJson(anchor, { name: 'i-harness-runtime', private: true, type: 'module' })
const require = createRequire(anchor)
for (const id of runtimeEntries) {
  if (!require.resolve('@i-harness/' + id).startsWith(modules + sep))
    throw Error('Missing runtime entry ' + id)
}
console.log(JSON.stringify({ directory, components: catalog.size, entries: runtimeEntries.length }))

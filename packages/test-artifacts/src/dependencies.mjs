import path, { posix } from 'node:path'
import { writeArchive, writeEmptyEntry } from './archive.mjs'
import { gitBlobHash, pathParts, relativeInside, validOid } from './paths.mjs'
import { preparedTree } from './prepared-tree.mjs'
import { preparePlatformEvidence } from './platform-evidence.mjs'

const lockNames = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
])
const privateNames = new Set([
  '.git',
  '.gitconfig',
  '.git-credentials',
  '.npmrc',
  '.netrc',
  '_netrc',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.pnpmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.yarnrc.yaml',
  '.pypirc',
])
const installMetadata = new Set([
  '.modules.yaml',
  '.package-lock.json',
  '.pnpm-workspace-state-v1.json',
  '.pnpm_patches',
  '.yarn-integrity',
  '.cache',
  '.vite',
  '.vite-temp',
])
const windows = process.platform === 'win32'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const join = (dir, name) => (dir ? dir + '/' + name : name)
const parentDir = (name) => (posix.dirname(name) === '.' ? '' : posix.dirname(name))

function proofInputs(packageDir, inputs) {
  const manifests = new Set()
  const locks = new Set()
  const proofs = new Map()
  for (const { path: name, oid } of inputs) {
    const parts = pathParts(name)
    if (!validOid(oid) || proofs.has(name) || parts.some((part) => part.toLowerCase() === 'node_modules')) {
      throw Error('Invalid dependency proof: ' + name)
    }
    proofs.set(name, oid.toLowerCase())
    const dir = parentDir(name)
    const base = parts.at(-1)
    if (base === 'package.json') manifests.add(dir)
    if (lockNames.has(base)) locks.add(dir)
  }
  if (!manifests.has('') || !manifests.has(packageDir)) {
    throw Error('Dependency proof must include the root and selected package.json')
  }
  for (let dir = packageDir; ; dir = parentDir(dir)) {
    if (locks.has(dir)) return { manifests, proofs }
    if (!dir) throw Error('Dependency proof is missing a lockfile for the selected package')
  }
}

const manifestLimit = 1024n * 1024n

async function manifestBytes(tree, record) {
  const chunks = []
  await tree.read(record, (chunk) => chunks.push(Buffer.from(chunk)))
  return Buffer.concat(chunks)
}

async function proveInputs(tree, proofs, selectedManifest) {
  let selected
  for (const [name, oid] of proofs) {
    let record = tree.root
    for (const part of pathParts(name)) record = await tree.child(record, part)
    const hash = gitBlobHash(oid, record.info.size)
    if (name === selectedManifest && record.info.size <= manifestLimit) {
      selected = await manifestBytes(tree, record)
      hash.update(selected)
    } else {
      await tree.read(record, (chunk) => hash.update(chunk))
    }
    if (hash.digest('hex') !== oid) throw Error('Dependency input OID mismatch: ' + name)
  }
  return selected
}

function omitted(parent, name) {
  const lower = name.toLowerCase()
  if (privateNames.has(lower) || lower === '.env' || lower.startsWith('.env.')) return true
  if (posix.basename(parent) === 'node_modules' && installMetadata.has(lower)) return true
  return lower === 'lock.yaml' && ('/' + parent).endsWith('/node_modules/.pnpm')
}

async function discoverModules(tree, manifests, output) {
  const entries = new Map()
  const mounts = new Set()
  async function collect(record) {
    entries.set(record.name, record)
    if (record.info.isDirectory()) {
      for (const part of await tree.names(record)) {
        if (!omitted(record.name, part)) await collect(await tree.child(record, part))
      }
    } else if (!record.info.isFile() && !record.info.isSymbolicLink()) {
      throw Error('Unsupported installed entry: ' + record.name)
    }
  }
  for (const dir of [...manifests].sort()) {
    const mount = await tree.child(tree.lookup(dir), 'node_modules', true)
    if (!mount) continue
    if (!mount.info.isDirectory()) throw Error('Expected actual node_modules directory: ' + mount.name)
    // Staging inside a dependency tree would change the input being captured.
    const relativeOutput = path.relative(mount.absolute, output)
    if (
      !relativeOutput ||
      (!path.isAbsolute(relativeOutput) &&
        relativeOutput !== '..' &&
        !relativeOutput.startsWith('..' + path.sep))
    ) {
      throw Error('Archive directory must be outside installed node_modules')
    }
    mounts.add(dir)
    await collect(mount)
  }
  return { entries, mounts }
}

function targetParts(record, raw, root) {
  if (windows) {
    // Node exposes junction targets as native absolute paths. Convert Windows
    // extended drive and UNC spellings to the same namespace as the real root.
    raw = raw.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')
    if (path.isAbsolute(raw)) {
      const fullyQualified = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i
      if (!fullyQualified.test(raw) || raw.split(/[\\/]/u).includes('..')) {
        throw Error('Invalid absolute junction target: ' + record.name)
      }
      let relative
      try {
        relative = relativeInside(root.absolute, raw)
      } catch {
        throw Error('Dependency link escapes the install root: ' + record.name)
      }
      return { base: root, parts: relative.split('/') }
    }
    raw = raw.replaceAll('\\', '/')
  }
  if (!raw || raw.startsWith('/')) throw Error('Expected a relative dependency link: ' + record.name)
  return { base: record.parent, parts: raw.split('/') }
}

async function resolveLinks(tree, entries, manifests) {
  const rawLinks = new Map()
  const targets = new Map()
  for (const record of entries.values()) {
    if (record.info.isSymbolicLink()) rawLinks.set(record, await tree.link(record))
  }

  function resolve(record, state) {
    if (state.chain.has(record) || ++state.hops > 40)
      throw Error('Invalid dependency link chain: ' + record.name)
    state.chain.add(record)
    const raw = rawLinks.get(record)
    const { base, parts } = targetParts(record, raw, tree.root)
    let at = base
    for (const part of parts) {
      if (!at.info.isDirectory()) throw Error('Link target traverses a non-directory: ' + record.name)
      if (!part || part === '.') continue
      if (part === '..') {
        if (!at.parent) throw Error('Dependency link escapes the install root: ' + record.name)
        at = at.parent
        continue
      }
      if (pathParts(part).length !== 1) throw Error('Invalid dependency link target: ' + record.name)
      const next = join(at.name, part)
      at = tree.lookup(next)
      if (!at)
        throw Error(
          'Dependency link target is missing or outside captured paths: ' + record.name + ' -> ' + next,
        )
      if (at.info.isSymbolicLink()) {
        if (!rawLinks.has(at))
          throw Error('Dependency link target is outside installed modules: ' + record.name)
        at = resolve(at, state)
      }
    }
    if (!entries.has(at.name) && !(at.info.isDirectory() && manifests.has(at.name))) {
      throw Error('Dependency link target is outside installed modules and workspace roots: ' + record.name)
    }
    if (windows && path.isAbsolute(raw) && !at.info.isDirectory()) {
      throw Error('Absolute dependency links must be internal directory junctions: ' + record.name)
    }
    state.chain.delete(record)
    return at
  }

  // The inventory records physical directories, and the resolver follows
  // links one component at a time in this inventory. Win32 realpath cannot
  // follow every link written by WSL on DrvFS, even for valid Linux targets.
  async function verify() {
    for (const [record, raw] of rawLinks) {
      if ((await tree.link(record)) !== raw) throw Error('Prepared dependency link changed: ' + record.name)
    }
  }
  for (const record of rawLinks.keys()) {
    targets.set(record, resolve(record, { chain: new Set(), hops: 0 }))
  }
  return { targets, verify }
}

const semver =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u

function installedPackages(tree, packageDir, { mounts, entries }, targets) {
  // Only follow links already resolved in the captured inventory. A link to a
  // workspace root does not authorize inspecting additional checkout files.
  function resolve(record, relative) {
    for (const part of relative.split('/')) {
      if (!record?.info.isDirectory() || !entries.has(record.name)) return
      const next = entries.get(join(record.name, part))
      record = targets.get(next) ?? next
    }
    return record
  }

  function find(name) {
    for (let dir = packageDir; ; dir = parentDir(dir)) {
      if (mounts.has(dir)) {
        const pkg = resolve(entries.get(join(dir, 'node_modules')), name)
        if (pkg) return pkg
      }
      if (!dir) return
    }
  }

  async function manifest(pkg) {
    const file = resolve(pkg, 'package.json')
    if (file?.info.isFile() && file.info.size <= manifestLimit) return manifestBytes(tree, file)
  }

  return { find, resolve, manifest }
}

async function findVitest(tree, packageDir, entries, vitest) {
  if (!vitest?.info.isDirectory() || !entries.has(vitest.name)) {
    throw Error('Vitest must resolve to an installed package')
  }
  const manifest = entries.get(join(vitest.name, 'package.json'))
  const entry = entries.get(join(vitest.name, 'vitest.mjs'))
  if (!manifest?.info.isFile() || manifest.info.size > manifestLimit || !entry?.info.isFile()) {
    throw Error('Vitest must own regular package.json and vitest.mjs files: ' + vitest.name)
  }
  const pkg = JSON.parse(utf8.decode(await manifestBytes(tree, manifest)))
  const bin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.vitest
  if (
    pkg?.name !== 'vitest' ||
    typeof pkg.version !== 'string' ||
    !semver.test(pkg.version) ||
    (bin !== 'vitest.mjs' && bin !== './vitest.mjs')
  ) {
    throw Error('Invalid Vitest package name, version, or vitest.mjs bin')
  }
  return { pkg, metadata: { entry: entry.name, vitestVersion: pkg.version, packageDir: packageDir || '.' } }
}

function fileMode(record, head) {
  return (record.info.mode & 0o111n) !== 0n ||
    (head[0] === 0x23 && head[1] === 0x21) ||
    (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) ||
    (windows && /(?:^|\/)\.?bin\//u.test(record.name))
    ? 0o755
    : 0o644
}

async function archiveModules(tar, tree, entries, targets, evidence) {
  for (const record of entries.values()) {
    if (record.info.isDirectory()) {
      writeEmptyEntry(tar, record.name, { type: '5', mode: 0o755 })
    } else if (record.info.isSymbolicLink()) {
      const relative = posix.relative(parentDir(record.name) || '.', targets.get(record).name || '.')
      writeEmptyEntry(tar, record.name, { type: '2', mode: 0o777, target: relative || '.' })
    } else {
      let started = false
      const size = Number(record.info.size)
      await tree.read(record, (chunk) => {
        if (!started) {
          evidence?.observe(record, chunk)
          tar.begin(record.name, { size, mode: fileMode(record, chunk) })
          started = true
        }
        tar.data(chunk)
      })
      tar.end(size)
    }
  }
}

export async function importTestDependencies({
  installRoot,
  packageDir,
  inputs,
  directory,
  signal,
  maxBytes,
  acceptRunner,
  collectPlatformEvidence,
}) {
  signal ??= new AbortController().signal
  signal.throwIfAborted()
  packageDir = packageDir === '.' || packageDir === '' ? '' : pathParts(packageDir).join('/')
  const { manifests, proofs } = proofInputs(packageDir, inputs)
  // Create the staging area first so its creation does not affect observations
  // of an install root which also contains the caller's cache directory.
  return writeArchive(
    directory,
    signal,
    async (tar, output) => {
      const tree = await preparedTree(installRoot, signal)
      const selected = await proveInputs(
        tree,
        proofs,
        collectPlatformEvidence === true ? join(packageDir, 'package.json') : undefined,
      )
      const modules = await discoverModules(tree, manifests, output)
      const { targets, verify } = await resolveLinks(tree, modules.entries, manifests)
      const installed = installedPackages(tree, packageDir, modules, targets)
      const { pkg, metadata } = await findVitest(tree, packageDir, modules.entries, installed.find('vitest'))
      await acceptRunner?.(Object.freeze({ ...metadata }))
      signal.throwIfAborted()
      const evidence =
        collectPlatformEvidence === true ? await preparePlatformEvidence(selected, pkg, installed) : undefined
      await archiveModules(tar, tree, modules.entries, targets, evidence)
      if (evidence) metadata.platformEvidence = evidence.result
      return {
        metadata,
        async verify() {
          await verify()
          await tree.verify()
        },
      }
    },
    maxBytes,
  )
}

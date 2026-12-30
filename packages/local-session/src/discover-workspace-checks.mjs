import { createHash } from 'node:crypto'
import { opendir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { inspectTestScripts } from '@ih-neo/test-catalog'
import { createWorkspaceCheckRunner } from '@ih-neo/workspace-checks'
import { workspaceFileReader } from '@ih-neo/workspace-tools'

const nodeTestName = /^(?:test|[\p{L}\p{N}_][\p{L}\p{N}._-]{0,90}\.(?:test|spec))\.[cm]?js$/u
const nodeTestImport = /^[ \t]*(?:import\b(?:[\w$*,{}\s]{1,512}\bfrom)?\s*|(?:const|let|var)\b[\w$,{}:\s]{1,512}=\s*require\(\s*)['"]node:test['"]/m
const shortId = name => createHash('sha256').update(name).digest('hex').slice(0, 12)
const maxChecks = 32

// A bounded list of individual entry points. Never run bare node --test,
// which could select unrelated suites, or evaluate project scripts to find tests.
async function nodeFiles(root, signal) {
  const files = []
  for (const dir of ['', 'test', 'tests']) {
    const target = path.join(root, dir)
    if (await realpath(target).catch(() => null) !== target) continue
    const handle = await opendir(target).catch(() => null)
    if (!handle) continue
    let visited = 0
    for await (const entry of handle) {
      signal.throwIfAborted()
      if (++visited > 1024) break
      if (entry.isFile() && nodeTestName.test(entry.name)) files.push(path.posix.join(dir, entry.name))
    }
  }
  return files.sort().slice(0, 64)
}

async function vitestEntries(root, read, signal) {
  const manifest = await read({ path: 'package.json', maxBytes: 65536 }, signal)
  if (manifest.nextOffset !== undefined) return []
  const scripts = inspectTestScripts(manifest.content).scripts.filter(script =>
    script.supported && /^[\p{L}\p{N}._:-]{1,80}$/u.test(script.name))
  if (!scripts.length) return []

  // pnpm may link the installed package into another directory under node_modules.
  // Resolve it without importing any project code or searching parent directories.
  const dir = await realpath(path.join(root, 'node_modules', 'vitest'))
  const relative = path.relative(root, dir).split(path.sep).join('/')
  if (!relative.startsWith('node_modules/')) return []
  const metadata = await read({ path: relative + '/package.json', maxBytes: 65536 }, signal)
  if (metadata.nextOffset !== undefined) return []
  const pkg = JSON.parse(metadata.content)
  if (pkg?.name !== 'vitest' || (pkg.bin?.vitest ?? pkg.bin) !== './vitest.mjs') return []
  const cli = await read({ path: relative + '/vitest.mjs' }, signal)
  const entries = []
  for (const script of scripts.slice(0, 16)) {
    const pins = [manifest, metadata, cli]
    const argv = ['node', cli.path, 'run']
    if (script.config) {
      const config = await read({ path: script.config }, signal).catch(() => null)
      if (!config) continue
      pins.push(config)
      argv.push('--config', script.config)
    }
    for (const project of script.projects) argv.push('--project', project)
    argv.push(...script.filters)
    const id = script.name === 'test' ? 'vitest' : 'vitest-' + shortId(script.name)
    entries.push({ check: { id, title: 'Vitest ' + script.name, description: 'package.json', argv }, pins, vitestDirectory: dir })
  }
  return entries
}

export async function discoverWorkspaceChecks(workspace, signal = new AbortController().signal) {
  if (workspace.managedCommandIssue) return []
  await workspace.assertWorkspace()
  const root = workspace.workspace
  const read = await workspaceFileReader(root, undefined, { physical: true })
  const found = await vitestEntries(root, read, signal).catch(() => [])
  const files = found.length < maxChecks ? await nodeFiles(root, signal).catch(() => []) : []
  for (const file of files) {
    if (found.length >= maxChecks) break
    signal.throwIfAborted()
    const page = await read({ path: file, maxBytes: 16384 }, signal).catch(() => null)
    if (!page || !nodeTestImport.test(page.content)) continue
    found.push({
      check: { id: 'node-' + shortId(file), title: 'Node test', description: file, argv: ['node', '--test', './' + file] },
      pins: [page],
    })
  }
  signal.throwIfAborted()
  return found.map(({ check, pins, vitestDirectory }) => ({
    check,
    vitestDirectory,
    pins: pins.map(({ path, version }) => ({ path, version })),
  }))
}

// Each run needs a fresh decision. The child can only name a check; it cannot
// supply the lead's approval or alter the executable, arguments or cwd.
export function nativeWorkspaceChecks(workspace, confirm) {
  let catalog = []
  async function refresh(signal) {
    const entries = await discoverWorkspaceChecks(workspace, signal).catch(() => [])
    signal?.throwIfAborted()
    catalog = entries
    return entries
  }
  async function open(signal, leadCheck, limits) {
    const entries = await refresh(signal)
    if (!entries.length) return
    const read = await workspaceFileReader(workspace.workspace, undefined, { physical: true })
    return createWorkspaceCheckRunner({
      workspace: workspace.workspace,
      checks: entries.map(entry => entry.check),
      ...(limits && { limits }),
      async approve(request, context) {
        const selected = entries.find(entry => entry.check.id === request.checkId)
        if (!selected) return false
        // Consume the first matching attempt before any await, even on a stale pin.
        const approval = leadCheck?.id === request.checkId ? leadCheck : undefined
        if (approval) leadCheck = undefined
        const verify = async () => {
          await workspace.assertWorkspace()
          if (selected.vitestDirectory &&
              await realpath(path.join(workspace.workspace, 'node_modules', 'vitest')) !== selected.vitestDirectory)
            throw Error('The installed Vitest entry changed.')
          const signal = context.signal ?? new AbortController().signal
          for (const pin of selected.pins)
            await read({ ...pin, maxBytes: 4 }, signal)
        }
        await verify()
        // Compare argv, entry versions and Vitest location, not just the path-derived ID.
        if (approval?.entry === JSON.stringify(selected) && approval.current() === true) {
          await verify()
          const valid = approval.current() === true
          context.reportApproval?.(valid ? 'lead' : 'approval-stale')
          return valid
        }
        const decision = await confirm(request, context)
        if (decision !== true && decision !== 'allow') return false
        await verify()
        return true
      },
    })
  }
  return {
    async refresh(signal) { await refresh(signal) },
    open,
    catalog: () => catalog.map(entry => entry.check),
    snapshot: () => new Map(catalog.map(entry => [entry.check.id, JSON.stringify(entry)])),
  }
}

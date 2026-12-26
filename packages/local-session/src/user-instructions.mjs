import path from 'node:path'
import { lstat, realpath } from 'node:fs/promises'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { discoverGuides, instructionSourceBytes } from '@ih-neo/project-instructions'
import { guidanceSource } from './project-instructions.mjs'

// The host decides where its configuration lives. No model, repository entry,
// parent directory, or tool argument can select additional user files.
const displayPath = '$IH_NEO_HOME/AGENTS.md'
const scope = '<global>'
export function userInstructions(home, workspace, workspaceIdentity) {
  // The host has already resolved the workspace. Normalize the configured
  // directory too, including when both were reached through a directory link.
  async function location() {
    if (path.relative(home, workspace) === '') return { shared: true }
    const directory = await realpath(home).catch(() => home)
    const relative = path.relative(workspace, directory)
    if (!relative) return { shared: true }
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return {}
    const nestedFile = path.join(directory, 'AGENTS.md')
    return { nestedFile, projectSource: (source) => projectSource(source, nestedFile) }
  }

  async function reserved(name, userFile) {
    const named = path.resolve(workspace, name)
    if (path.relative(userFile, named) === '') return true
    // The workspace reader follows links within the project. Keep its normal
    // missing-file and error handling when a candidate cannot be resolved.
    const target = await realpath(named).catch(() => undefined)
    return target && path.relative(userFile, target) === ''
  }

  // A Git snapshot is independent of the file in the live workspace.
  function projectSource(source, nestedFile) {
    if (source.kind !== 'workspace') return source
    return {
      ...source,
      async read(name, ...args) {
        if (!(await reserved(name, nestedFile))) return source.read(name, ...args)
      },
    }
  }

  // Preview receives an already selected chain. On overlap reselect without
  // charging this file to the project or hiding another same-directory guide.
  async function projectChain(chain, nestedFile, limit, signal) {
    if (!nestedFile || chain.kind !== 'workspace') return chain
    for (const file of chain.files) {
      signal.throwIfAborted()
      if (!(await reserved(file.path, nestedFile))) continue
      const identity = workspaceIdentity ?? await lstat(workspace, { bigint: true })
      const source = await guidanceSource(workspace, identity, undefined, limit)(signal)
      const targets = chain.directories.map((path) => ({ path, directory: true }))
      return discoverGuides(projectSource(source, nestedFile), targets, { signal, maxBytes: limit })
    }
    return chain
  }

  async function withUserInstructions(project, limit, signal, turnLocation) {
    if (!limit) return project
    signal.throwIfAborted()
    const { shared, nestedFile } = turnLocation ?? (await location())
    if (shared) return project
    const chain = turnLocation ? project : await projectChain(project, nestedFile, limit, signal)
    const remaining = Math.max(0, limit - chain.files.reduce((n, f) => n + f.bytes, 0))
    const withUser = (file) => ({
      ...chain,
      files: [Object.freeze({ ...file, path: displayPath, scope }), ...chain.files],
    })
    signal.throwIfAborted()
    try {
      const file = await lstat(path.join(home, 'AGENTS.md'), { bigint: true })
      if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1n) return chain
      const dir = await lstat(home, { bigint: true })
      if (!dir.isDirectory() || dir.isSymbolicLink()) return chain
      if (!remaining) return withUser({ status: 'omitted', bytes: 0, totalBytes: Number(file.size) })
      const read = await workspaceFileReader(home, dir, { physical: true })
      const result = await discoverGuides(
        {
          kind: 'workspace',
          async read(name, offset, maxBytes, version, active) {
            if (name !== 'AGENTS.md') return
            return read(
              { path: name, offset, maxBytes, ...(version && { version }) },
              active,
              instructionSourceBytes(remaining),
            )
          },
        },
        [],
        { signal, maxBytes: remaining },
      )
      signal.throwIfAborted()
      return result.files.length ? withUser(result.files[0]) : chain
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return chain
      return withUser({ status: 'unavailable', bytes: 0, code: 'INSTRUCTION_SOURCE_UNAVAILABLE' })
    }
  }
  return Object.assign(withUserInstructions, { location })
}

import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { proposalBinding, trackedAndUnignoredFiles } from '@ih-neo/git-workspace'
import {
  workspaceReadTool,
  workingFileNames,
  indexFileNames,
  findFilesTool,
  searchTextTool,
} from '@ih-neo/workspace-tools'

const actions = new Map([
  ['read_file', ['read_source_file', 'Read a source file. For paging reuse its version and any revision.']],
  ['find_files', ['find_source_files', 'Find source paths. Empty query or trailing / browses a directory.']],
  ['search_text', ['search_source_text', 'Search source text by literal or RE2 pattern. Reuse nextCursor.']],
  ['list_directory', ['list_source_directory', 'List a source proposal directory and get its revision.']],
  [
    'create_file',
    ['create_source_file', 'Create a file in the source Git proposal at its observed revision.'],
  ],
  ['edit_file', ['edit_source_file', 'Replace one exact span with pins from read_source_file.']],
  [
    'apply_patch',
    ['apply_source_patch', 'Apply a *** Begin Patch / *** End Patch block at this source proposal revision.'],
  ],
])
const writes = new Set(['create_file', 'edit_file', 'apply_patch'])
const isId = (id) => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)
const unavailable = () => ({
  errorCode: 'PROJECT_SOURCE_UNAVAILABLE',
  content: 'Cannot confirm this project source. Check list_project_sources.',
})

// Even unrelated repositories can have identical commits and blobs. Keep continuations
// stateless across session reopens and bind file versions to their relative path too.
export function sourcePins(project, root) {
  const scope = [
    project.projectId,
    project.owner,
    root.id,
    root.directoryId,
    root.binding?.repositoryId,
    root.binding?.ref,
    root.binding?.base,
  ]
  function pin(kind, value, file) {
    const digest = createHash('sha256')
      .update(JSON.stringify([...scope, kind, file, value]))
      .digest('base64url')
    return digest + '.' + value
  }
  function unpack(kind, token, file) {
    if (typeof token !== 'string') throw Error('Invalid source pin')
    const value = token.slice(token.indexOf('.') + 1)
    if (pin(kind, value, file) !== token) throw Error('Mismatched source pin')
    return value
  }
  return {
    decode(args) {
      if (args.cursor !== undefined) args.cursor = unpack('cursor', args.cursor)
      if (args.revision !== undefined) args.revision = unpack('revision', args.revision)
      if (args.version !== undefined) args.version = unpack('version', args.version, args.path)
      if (args.versions && typeof args.versions === 'object' && !Array.isArray(args.versions))
        args.versions = Object.fromEntries(
          Object.entries(args.versions).map(([file, v]) => [file, unpack('version', v, file)]),
        )
    },
    encode(data) {
      if (data.nextCursor) data.nextCursor = pin('cursor', data.nextCursor)
      if (data.revision) data.revision = pin('revision', data.revision)
      if (data.parent) data.parent = pin('revision', data.parent)
      if (data.version) data.version = pin('version', data.version, data.path)
      for (const hit of data.matches ?? []) hit.version = pin('version', hit.version, hit.path)
      for (const { before, after, path, to } of data.changes ?? []) {
        if (before) before.version = pin('version', before.version, path)
        if (after) after.version = pin('version', after.version, to ?? path)
      }
    },
  }
}

async function sourceTool(root, name, writable, search) {
  if (name === 'find_files')
    return findFilesTool(async (signal) => {
      const names = root.proposal
        ? await root.proposal.fileNames(signal)
        : await workingFileNames(root.workspace, trackedAndUnignoredFiles, signal, root.identity)
      return indexFileNames(names, signal)
    })
  if (name === 'search_text') return searchTextTool((args, signal) => search(root, args, signal))
  if (root.proposal) return root.proposal.tools(writable).find((t) => t.definition.name === name)
  if (name === 'read_file') return workspaceReadTool(root.workspace, root.identity)
}

function label(name) {
  return typeof name === 'string' && name && !/[/\\\x00-\x1f]/.test(name) ? name : 'Project source'
}

// The journal bounds membership. The live resolver can narrow it but never add a folder
// or replace a missing proposal with access to the same path's working tree.
function admittedSources(project, header) {
  const admitted = new Map()
  for (const row of project.roots) {
    if (
      !isId(row?.id) ||
      !isId(row.directoryId) ||
      row.id === project.owner ||
      row.directoryId === header.directoryId
    )
      continue
    try {
      const binding = row.proposal === undefined ? undefined : proposalBinding(row.proposal)
      if (
        binding &&
        (binding.repositoryId === header.proposal?.repositoryId || binding.ref === header.proposal?.ref)
      )
        continue
      admitted.set(row.id, { directoryId: row.directoryId, binding })
    } catch {
      // A damaged secondary binding must not disable other sources.
    }
  }
  return admitted
}

// Only tools actually mounted by this module may name a different workspace
// on an approval. Tool execution checks membership again after the decision.
export async function sourceApproval(mounted, roots, header, call, effect) {
  if (!mounted.some((t) => t.definition.name === call.name && t.effect === effect)) return
  if (call.name === 'list_project_sources') return { listing: true }
  try {
    const { sourceId } = JSON.parse(call.argumentsJson)
    const root = await roots.resolve(header, sourceId)
    if (effect === 'write' && !root.binding) return null
    return {
      id: root.id,
      name: root.name,
      workspace: root.workspace,
      proposalRef: root.binding?.ref ?? null,
    }
  } catch {
    return null
  }
}

/** @returns {Promise<import('@ih-neo/contracts').SessionTool[]>} */
export async function projectSourceTools({ roots, header, primary, writable, search }) {
  const project = header?.projectSources
  if (project?.version !== 1 || !isId(project.owner) || !project.projectId || !Array.isArray(project.roots))
    return []
  const admitted = admittedSources(project, header)
  if (!admitted.size) return []
  const hasProposal = [...admitted.values()].some((s) => s.binding)
  const canWrite =
    writable === true &&
    hasProposal &&
    primary.some((t) => writes.has(t.definition.name) && t.effect === 'write')

  async function available(liveAdmission) {
    const sources = []
    for (const row of await roots.list(header)) {
      const saved = admitted.get(row.id)
      if (!saved || row.available !== true || saved.directoryId !== row.directoryId) continue
      sources.push({
        id: row.id,
        name: label(row.name),
        source: saved.binding ? 'proposal' : 'workspace',
        writable: liveAdmission && canWrite && !!saved.binding && row.writable === true,
      })
    }
    return sources
  }

  const list = {
    effect: 'read',
    requiresLiveAdmission: false,
    definition: {
      name: 'list_project_sources',
      description:
        'List available additional project sources. Pass an id as sourceId and use relative paths.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async execute(args, { signal, liveAdmission = true }) {
      signal.throwIfAborted()
      if (Object.keys(args).length)
        return { errorCode: 'INVALID_PROJECT_SOURCE_QUERY', content: 'This tool takes no arguments.' }
      try {
        const sources = await available(liveAdmission)
        signal.throwIfAborted()
        return { content: JSON.stringify({ sources }) }
      } catch {
        signal.throwIfAborted()
        return unavailable()
      }
    },
  }

  const tools = [list]
  for (const native of primary) {
    const { name, inputSchema } = native.definition
    const action = actions.get(name)
    const write = writes.has(name)
    if (!action || native.effect !== (write ? 'write' : 'read')) continue
    if ((write && !canWrite) || (name === 'list_directory' && !hasProposal)) continue
    tools.push({
      ...native,
      definition: {
        name: action[0],
        description: action[1],
        inputSchema: {
          ...inputSchema,
          properties: { sourceId: { type: 'string' }, ...inputSchema.properties },
          required: ['sourceId', ...(inputSchema.required ?? [])],
        },
      },
      async execute({ sourceId, ...args }, ctx) {
        ctx.signal.throwIfAborted()
        const saved = admitted.get(sourceId)
        if (!saved) return unavailable()
        let root, tool
        try {
          root = await roots.resolve(header, sourceId)
          ctx.signal.throwIfAborted()
          if (
            root.id !== sourceId ||
            root.directoryId !== saved.directoryId ||
            !path.isAbsolute(root.workspace) ||
            typeof root.identity?.dev !== 'bigint' ||
            typeof root.identity?.ino !== 'bigint' ||
            !isDeepStrictEqual(saved.binding, root.binding) ||
            !!root.proposal !== !!saved.binding
          )
            return unavailable()
          if (write && (!canWrite || !root.proposal))
            return { errorCode: 'PROJECT_SOURCE_READ_ONLY', content: 'No writable proposal for this source.' }
          tool = await sourceTool(root, name, write, search)
          if (!tool || tool.effect !== native.effect) return unavailable()
        } catch {
          ctx.signal.throwIfAborted()
          return unavailable()
        }
        const pins = sourcePins(project, root)
        try {
          pins.decode(args)
        } catch {
          return {
            errorCode: 'STALE_PROJECT_SOURCE',
            content: 'Get fresh pins or a cursor from this source.',
          }
        }
        ctx.signal.throwIfAborted()
        // Leave post-dispatch failures to the session's normal write outcome reconciliation.
        const output = await tool.execute(args, ctx)
        if (output.errorCode) return output
        const data = JSON.parse(output.content)
        pins.encode(data)
        const source = root.binding ? 'proposal' : 'workspace'
        return {
          ...output,
          content: JSON.stringify({ ...data, sourceId, sourceName: label(root.name), source }),
        }
      },
    })
  }
  return tools
}

import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { localFailure } from './resource.mjs'

const absent = (e) => ['ENOENT', 'ENOTDIR', 'FILE_NOT_FOUND', 'NOT_A_FILE'].includes(e.code)
export function skillBrowser({ workspace, identity, root, proposal, assertWorkspace }) {
  let catalog
  let generation = 0
  const sourceChanged = () => localFailure('SKILL_SOURCE_CHANGED', '技能目錄已變更，請重新整理。')
  async function source(signal) {
    await assertWorkspace()
    const tree = proposal && (await proposal.fileSnapshot(signal))
    const read = tree?.read ?? (await workspaceFileReader(workspace, identity, { physical: true }))
    return {
      root,
      kind: tree ? 'proposal' : 'workspace',
      ...(tree && { revision: tree.revision }),
      async list(directory, signal) {
        signal.throwIfAborted()
        if (tree)
          return (await tree.list(directory, signal))?.map((e) => ({
            ...e,
            kind: e.kind === 'link' ? 'other' : e.kind,
          }))
        const folder = path.resolve(workspace, directory)
        const relative = path.relative(workspace, folder)
        if (
          !relative ||
          relative === '..' ||
          relative.startsWith('..' + path.sep) ||
          path.isAbsolute(relative)
        )
          throw sourceChanged()
        try {
          if (path.relative(folder, await realpath(folder)) !== '') throw sourceChanged()
          const before = await stat(folder, { bigint: true })
          const entries = await readdir(folder, { withFileTypes: true })
          const after = await stat(folder, { bigint: true })
          if (
            before.dev !== after.dev ||
            before.ino !== after.ino ||
            before.mtimeNs !== after.mtimeNs ||
            path.relative(folder, await realpath(folder)) !== ''
          )
            throw sourceChanged()
          await assertWorkspace()
          signal.throwIfAborted()
          return entries.map((e) => ({
            name: e.name,
            kind: e.isDirectory() ? 'directory' : e.isFile() ? 'file' : 'other',
          }))
        } catch (e) {
          if (absent(e)) return
          throw e
        }
      },
      async read(file, offset, maxBytes, version, signal) {
        try {
          return await read({ path: file, offset, maxBytes, ...(version && { version }) }, signal, 256 * 1024)
        } catch (e) {
          if (absent(e)) return
          throw e
        }
      },
    }
  }
  async function list(directory, signal) {
    const ticket = ++generation
    const { discoverSkills } = await import('@ih-neo/project-skills')
    signal.throwIfAborted()
    if (ticket !== generation) throw sourceChanged()
    const next = await discoverSkills(await source(signal), { directory: directory ?? '.', signal })
    signal.throwIfAborted()
    if (ticket !== generation) throw sourceChanged()
    catalog = next
    return next
  }
  async function open(id, invocation, signal) {
    if (!catalog) throw localFailure('SKILL_NOT_FOUND', '請先列出這個會話的專案技能。')
    const selected = catalog
    const { openSkill } = await import('@ih-neo/project-skills')
    signal.throwIfAborted()
    await assertWorkspace()
    const result = await openSkill(selected, id, { invocation, signal })
    if (catalog !== selected) throw sourceChanged()
    return result
  }
  return { list, open }
}

export function projectSkillTool(browser) {
  return {
    deferred: true,
    requiresLiveAdmission: false,
    effect: 'read',
    definition: {
      name: 'project_skills',
      description:
        'List project skills by directory (default root). Pass only an id from the latest list to read instructions. Skip manualOnly entries.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { directory: { type: 'string' }, id: { type: 'string' } },
      },
    },
    async execute(args, ctx) {
      if (
        Object.keys(args).some((k) => k !== 'directory' && k !== 'id') ||
        (args.id !== undefined && (typeof args.id !== 'string' || args.directory !== undefined))
      )
        return {
          errorCode: 'INVALID_SKILL_QUERY',
          content: 'List by directory, or open an id from the most recent list.',
        }
      try {
        const result =
          args.id === undefined
            ? await browser.list(args.directory, ctx.signal)
            : await browser.open(args.id, 'model', ctx.signal)
        return { content: JSON.stringify(result) }
      } catch (cause) {
        ctx.signal.throwIfAborted()
        return {
          errorCode: cause.code ?? 'SKILL_QUERY_FAILED',
          content: cause.publicMessage ?? cause.message,
        }
      }
    },
  }
}

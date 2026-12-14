import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { proposalBinding, proposalOperationId } from '@ih-neo/git-workspace'
import { sourcePins } from '../packages/local-session/src/project-source-tools.mjs'
import { turnChanges } from '../packages/local-session/src/turn-changes.mjs'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const sessionId = 'project-turn'
const birth = hash('birth')
const base = 'a'.repeat(40)
const path = 'src/same.txt'
const changed = { code: 'REVIEW_CHANGED' }

// The roots share an initial commit, folder name and path. Replay real journal entries against simulated proposals.
function folder(key, insertions, deletions) {
  const binding = proposalBinding({
    kind: 'git-proposal-v1',
    repositoryId: hash('repo-' + key),
    ref: 'refs/ih-neo/proposals/00000000-0000-4000-8000-00000000000' + key,
    base,
  })
  const root = {
    id: hash('folder-' + key),
    directoryId: hash('dir-' + key),
    name: 'repo',
    binding,
    version: hash('review-' + key),
    tip: base,
  }
  const reviewTurn = vi.fn(async ({ steps, path: selected, version }) => {
    const result = { source: 'proposal', revision: steps.at(-1).revision, version: root.version }
    if (selected !== undefined) {
      expect(selected).toBe(path)
      expect(version).toBe(root.version)
      return { ...result, path, diff: '+folder ' + key }
    }
    return {
      ...result,
      skippedNames: 0,
      files: [{ path, status: 'M', insertions, deletions }],
      statistics: {
        files: 1,
        insertions: insertions ?? 0,
        deletions: deletions ?? 0,
        binary: +(insertions === null),
      },
    }
  })
  root.proposal = { reviewTurn, status: vi.fn(async () => ({ revision: root.tip })) }
  root.details = () => reviewTurn.mock.calls.filter(([query]) => query.path !== undefined)
  return root
}

function fixture() {
  const main = folder(1, 2, 1),
    left = folder(2, 4, 2),
    right = folder(3, null, null)
  const project = {
    version: 1,
    owner: main.id,
    projectId: '00000000-0000-4000-8000-000000000000',
    roots: [left, right].map(({ id, directoryId, name, binding }) => ({
      id,
      directoryId,
      name,
      proposal: binding,
    })),
  }
  const header = {
    ...toolContextJournalHeader(sessionId),
    workspace: '/primary/repo',
    directoryId: main.directoryId,
    proposal: main.binding,
    projectSources: project,
  }
  const live = new Map([
    [left.id, left],
    [right.id, right],
  ])
  const resolve = vi.fn(async (_, id) => {
    if (!live.has(id)) throw Object.assign(Error(), { code: 'PROJECT_SOURCE_UNAVAILABLE' })
    return live.get(id)
  })
  const records = [{ seq: 1, digest: birth, entries: [], ops: [{ kind: 'header' }] }]
  const log = { sessionId, open: true, header: () => header, records: () => records }
  const controller = new AbortController()
  const review = turnChanges(
    async (_, write, signal, read) => {
      expect(write).toBe(false)
      expect(signal).toBe(controller.signal)
      return read(main.proposal, log)
    },
    { resolve },
  )
  function append(fact) {
    const seq = records.length + 1
    const ops = [{ kind: 'meta', patch: { neoTextFact: fact } }]
    records.push({ seq, digest: hash('entry-' + seq), entries: [], ops })
    return seq - 1
  }
  const inputId = 'edit'
  append({ type: 'input/admitted', inputId, text: 'Update the project.' })
  const turn = { inputId, start: append({ type: 'turn/start', inputId }) }
  function tool(root, name, { args = {}, receipt = {}, errorCode, pending } = {}) {
    const parent = root.tip
    const revision = hash('revision-' + records.length).slice(0, 40)
    const patch = name === 'apply_source_patch'
    const input = { revision: parent }
    if (patch) input.input = '*** Begin Patch\n*** Update File: ' + path + '\n@@\n-a\n+b\n*** End Patch'
    else if (name === 'create_source_file') Object.assign(input, { path, content: 'a' })
    else if (name === 'apply_symbol_rename')
      Object.assign(input, { id: hash('rename'), digest: hash('preview') })
    else Object.assign(input, { path, version: base, oldText: 'a', newText: 'b' })
    const output = { revision, ref: root.binding.ref, ...(patch ? { parent } : { path, version: revision }) }
    if (root !== main) {
      const pins = sourcePins(project, root)
      pins.encode(input)
      pins.encode(output)
      input.sourceId = root.id
      Object.assign(output, { source: 'proposal', sourceId: root.id, sourceName: 'ignored' })
    }
    const callId = 'tool-' + records.length
    const calls = [{ id: callId, name, argumentsJson: JSON.stringify({ ...input, ...args }) }]
    const request = append({ type: 'tool/request', ...turn, text: '', calls })
    if (pending) return
    const operation = proposalOperationId(root.binding, { sessionId, ...turn, request, callId })
    const content = JSON.stringify({ ...output, operation, ...receipt })
    append({
      type: 'tool/result',
      ...turn,
      request,
      callId,
      content,
      ...(errorCode && { errorCode }),
      modelContext: JSON.stringify({ ...output, operation, revision: 'model-only' }),
    })
    if (!errorCode) root.tip = revision
    return { parent, revision, operation }
  }
  const end = (fact = { type: 'turn/end', answer: '' }) => append({ ...turn, ...fact })
  const read = (options = {}, active = false) =>
    review({ sessionId, birth, ...turn, ...options }, active, controller.signal)
  return { main, left, right, project, tool, end, read, live, resolve, controller }
}

it('reviews interleaved writes per proposal and selects identical paths by the verified list', async () => {
  const { main, left, right, tool, end, read, controller } = fixture()
  const created = tool(right, 'create_source_file')
  const primary = tool(main, 'edit_file')
  const edited = tool(left, 'edit_source_file')
  const patched = tool(right, 'apply_source_patch')
  end()
  const summary = await read()
  expect(summary).toMatchObject({
    parent: base,
    revision: primary.revision,
    canRewind: false,
    statistics: { files: 3, insertions: 6, deletions: 3, binary: 1 },
    files: [
      { path: 'repo/' + path, parent: base, revision: primary.revision },
      { path: 'repo (2)/' + path, parent: base, revision: edited.revision },
      { path: 'repo (3)/' + path, parent: base, revision: patched.revision, insertions: null },
    ],
  })
  expect(summary.version).toMatch(/^[a-f0-9]{64}$/)
  expect(main.proposal.status).not.toHaveBeenCalled()
  const steps = [[primary], [edited], [created, patched]]
  for (const [i, root] of [main, left, right].entries()) {
    const selection = { path: summary.files[i].path, version: summary.version }
    await expect(read(selection)).resolves.toMatchObject({ ...selection, diff: '+folder ' + (i + 1) })
    expect(root.details()).toEqual([[{ steps: steps[i], path, version: root.version }, controller.signal]])
  }
})

it('keeps the primary review and rewind unchanged for reads, lookalikes, denied and pending writes', async () => {
  const { main, left, tool, read, end, resolve } = fixture()
  tool(left, 'read_source_file')
  tool(left, 'custom_edit_source_file')
  tool(left, 'create_source_file', { errorCode: 'TOOL_APPROVAL_DENIED' })
  tool(main, 'edit_file')
  tool(left, 'apply_source_patch', { pending: true })
  await expect(read({}, true)).resolves.toMatchObject({
    files: [{ path }],
    version: main.version,
    canRewind: false,
  })
  end({ type: 'turn/interrupted' })
  await expect(read()).resolves.toMatchObject({ files: [{ path }], version: main.version, canRewind: true })
  expect(resolve).not.toHaveBeenCalled()
})

it('rejects stale aggregate versions and paths outside the exact list before opening a diff', async () => {
  const { left, right, tool, read, end } = fixture()
  tool(left, 'edit_source_file')
  tool(right, 'edit_source_file')
  end()
  const { version, files } = await read()
  const selected = files[0].path
  for (const query of [
    { path, version },
    { path: 'repo (2)/../' + path, version },
    { path: selected, version: left.version },
  ])
    await expect(read(query)).rejects.toMatchObject(changed)
  right.version = hash('different statistics')
  await expect(read({ path: selected, version })).rejects.toMatchObject(changed)
  expect(left.details()).toEqual([])
  expect(right.details()).toEqual([])
})

it('counts a removed root once, never reassigns its prefix and keeps the surviving ranges', async () => {
  const { main, left, right, live, tool, read, end } = fixture()
  tool(main, 'edit_file')
  tool(left, 'create_source_file')
  tool(left, 'edit_source_file')
  tool(right, 'edit_source_file')
  end()
  const before = await read()
  live.delete(left.id)
  left.proposal.reviewTurn.mockClear()
  const summary = await read()
  expect(summary).toMatchObject({
    files: [before.files[0], before.files[2]],
    statistics: { files: 2, insertions: 2, deletions: 1, binary: 1 },
    unavailableSources: 1,
    canRewind: false,
  })
  expect(summary).not.toHaveProperty('partial')
  await expect(read({ path: before.files[1].path, version: before.version })).rejects.toMatchObject(changed)
  await expect(read({ path: before.files[0].path, version: before.version })).rejects.toMatchObject(changed)
  await expect(read({ path: before.files[2].path, version: summary.version })).resolves.toMatchObject({
    diff: '+folder 3',
  })
  expect(left.proposal.reviewTurn).not.toHaveBeenCalled()
})

it('retains the notice if the only edited root is replaced, including during a live turn', async () => {
  const { main, left, right, live, tool, read, end } = fixture()
  tool(left, 'edit_source_file')
  await expect(read({}, true)).resolves.toMatchObject({
    canRewind: false,
    files: [{ path: 'repo (2)/' + path }],
  })
  live.set(left.id, { ...left, binding: right.binding, proposal: right.proposal })
  end()
  const summary = await read()
  expect(summary).toMatchObject({
    canRewind: false,
    unavailableSources: 1,
    files: [],
    statistics: { files: 0, insertions: 0, deletions: 0, binary: 0 },
  })
  expect(summary).not.toHaveProperty('partial')
  expect(right.proposal.reviewTurn).not.toHaveBeenCalled()
  expect(main.proposal.reviewTurn).not.toHaveBeenCalled()
})

it('keeps the legacy rename warning independent of unavailable sources', async () => {
  const { main, left, right, live, tool, read, end } = fixture()
  tool(main, 'apply_symbol_rename', {
    receipt: { id: hash('rename'), digest: hash('preview'), status: 'published', base },
  })
  tool(left, 'edit_source_file')
  tool(right, 'edit_source_file')
  live.delete(right.id)
  end()
  await expect(read()).resolves.toMatchObject({
    partial: true,
    unavailableSources: 1,
    canRewind: false,
    files: [{ path: 'repo (2)/' + path }],
  })
  expect(main.proposal.reviewTurn).not.toHaveBeenCalled()
  expect(right.proposal.reviewTurn).not.toHaveBeenCalled()
})

it('checks membership again if a source is revoked while the detail list is being rebuilt', async () => {
  const { left, tool, read, end, resolve, live } = fixture()
  tool(left, 'create_source_file')
  end()
  const { files, version } = await read()
  resolve.mockImplementationOnce(async () => {
    live.delete(left.id)
    return left
  })
  await expect(read({ path: files[0].path, version })).rejects.toMatchObject(changed)
  expect(left.details()).toEqual([])
})

it.each([
  ['operation', { operation: hash('wrong call') }],
  ['ref', { ref: 'other' }],
  ['source id', { sourceId: hash('folder-3') }],
  ['source kind', { source: 'workspace' }],
  ['path', { path: 'different' }],
  ['missing revision', { revision: undefined }],
  ['unbound parent', { parent: base }],
  ['revision', { revision: base }],
  ['file version', { version: base }],
])('rejects a mismatched source receipt %s before opening proposals', async (_, receipt) => {
  const { main, left, tool, read, end, resolve } = fixture()
  tool(main, 'edit_file')
  tool(left, 'edit_source_file', { receipt })
  end()
  await expect(read()).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
  expect(resolve).not.toHaveBeenCalled()
  expect(main.proposal.reviewTurn).not.toHaveBeenCalled()
})

it.each(['request', 'parent', 'both', 'revision'])('rejects foreign patch pins on %s', async (part) => {
  const { left, right, project, tool, read, end, resolve } = fixture()
  const pinned = { revision: base }
  sourcePins(project, right).encode(pinned)
  tool(left, 'apply_source_patch', {
    args: part === 'request' || part === 'both' ? pinned : {},
    receipt: part === 'revision' ? pinned : part === 'request' ? {} : { parent: pinned.revision },
  })
  end()
  await expect(read()).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
  expect(resolve).not.toHaveBeenCalled()
})

it('does not turn an invalid Git proof or a cancellation into an offline source', async () => {
  const { left, tool, end, read, controller, resolve } = fixture()
  tool(left, 'edit_source_file')
  end()
  const error = Object.assign(Error(), { code: 'TURN_REVIEW_UNCONFIRMED' })
  left.proposal.reviewTurn.mockRejectedValueOnce(error)
  await expect(read()).rejects.toBe(error)
  resolve.mockImplementationOnce(async () => {
    controller.abort()
    throw Error()
  })
  await expect(read()).rejects.toMatchObject({ name: 'AbortError' })
})

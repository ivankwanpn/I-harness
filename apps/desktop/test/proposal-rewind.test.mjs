import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../../cli/src/cli.mjs', import.meta.url))
const runtime = process.env.IH_AUDIT_GATEWAY
const sessionId = 'rewind-source'
const confirm = ({ revision, target, digest }) => ({ revision, target, digest })

// Only the model is synthetic. Both patches go through the session writer and the real Git tools.
async function seedProposal(config, base) {
  function patch(id, revision, ...lines) {
    const input = ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
    const argumentsJson = JSON.stringify({ revision, input })
    return { type: 'tools', calls: [{ id, name: 'apply_patch', argumentsJson }] }
  }
  const model = {
    async generate({ messages }, emit) {
      const results = messages.filter((m) => m.role === 'tool')
      if (!results.length)
        return patch('first', base, '*** Update File: note.txt', '@@', '-base', '+checkpoint')
      if (results.length === 1)
        return patch(
          'second',
          JSON.parse(results[0].content).revision,
          '*** Update File: note.txt',
          '@@',
          '-checkpoint',
          '+latest',
          '*** Add File: draft.txt',
          '+proposal draft',
        )
      emit('Both edits are ready.')
      return { type: 'end' }
    },
  }
  return withResource(await localWorkspace(config.workspace, config), async (ws) => {
    const loc = ws.location(sessionId, { propose: true })
    return withResource(await loc.writer(false), async (log) =>
      withResource(await loc.execute(log, model, { maxToolCalls: 2 }), async (run) => {
        await run.submit('edits', 'Update the note twice and add a draft.')
        expect(await run.session.settled('edits')).toMatchObject({ status: 'completed' })
        return run.proposal.status()
      }),
    )
  })
}

async function fixture() {
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-rewind-host-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  const workspace = path.join(scratch.path, 'repo')
  const home = path.join(scratch.path, 'state')
  const settings = path.join(scratch.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ProgramFiles: process.env.ProgramFiles,
    HOME: scratch.path,
    USERPROFILE: scratch.path,
    TEMP: scratch.path,
    TMP: scratch.path,
    TMPDIR: scratch.path,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    IH_CONFIG_DIR: settings,
    IH_NEO_HOME: home,
    IH_NEO_RUNTIME: runtime,
  }
  const options = { cwd: workspace, env, windowsHide: true, encoding: 'utf8', timeout: 30000 }
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        ...args,
      ],
      options,
    ).trimEnd()
  const rewind = ['--no-experimental-sqlite', cli, 'rewind', '--workspace', workspace, '--session', sessionId]
  const command = async (...args) => {
    const { stdout } = await exec(process.execPath, [...rewind, '--json', ...args], options)
    return JSON.parse(stdout)
  }
  const put = (name, text) => writeFile(path.join(workspace, name), text)
  const read = (name) => readFile(path.join(workspace, name))
  git('init', '-q', '--template=', '--initial-branch=fixture')
  await put('note.txt', 'base\n')
  git('add', 'note.txt')
  const base = git('commit-tree', git('write-tree'), '-m', 'Fixture base')
  git('update-ref', 'HEAD', base)
  await put('note.txt', 'user staged\n')
  git('add', 'note.txt')
  const index = await read('.git/index')
  await put('note.txt', 'user unstaged\n')
  await put('draft.txt', 'user untracked\n')
  expect(git('show', ':note.txt')).toBe('user staged')

  const config = { workspace, home, runtime }
  const { ref, revision: tip } = await seedProposal(config, base)
  const checkpoint = git('rev-parse', tip + '^')
  expect(git('rev-parse', checkpoint + '^')).toBe(base)
  expect(git('show', checkpoint + ':note.txt')).toBe('checkpoint')
  const sessions = path.join(home, 'sessions')
  const journals = (await readdir(sessions, { recursive: true })).filter(
    (file) => path.basename(path.dirname(file)) === sessionId && file.endsWith('.jsonl'),
  )
  expect(journals).toHaveLength(1)
  const journal = path.join(sessions, journals[0])
  const original = await readFile(journal)
  const gitState = () => ({
    refs: git('for-each-ref', '--format=%(refname) %(objectname)'),
    objects: git('cat-file', '--batch-all-objects', '--batch-check=%(objectname)'),
  })
  async function preserved(revision) {
    expect(git('rev-parse', 'HEAD', ref).split(/\r?\n/)).toEqual([base, revision])
    expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/fixture')
    expect(await readFile(journal)).toEqual(original)
    expect(await read('.git/index')).toEqual(index)
    expect((await readdir(workspace)).sort()).toEqual(['.git', 'draft.txt', 'note.txt'])
    expect(await read('note.txt')).toEqual(Buffer.from('user unstaged\n'))
    expect(await read('draft.txt')).toEqual(Buffer.from('user untracked\n'))
  }
  function published(receipt, preview) {
    const { revision, target, digest, files } = preview
    expect(receipt).toMatchObject({ parent: revision, target, digest, files, operation: expect.any(String) })
    const tree = git('rev-parse', target + '^{tree}')
    expect(git('show', '-s', '--format=%H %P %T', ref)).toBe([receipt.revision, revision, tree].join(' '))
  }
  function reviewed(detail, { revision, target }, file) {
    expect(detail).toMatchObject({ source: 'proposal', revision, path: file, version: expect.any(String) })
    const diff = git('diff', '--full-index', revision, target, '--', file)
    expect(diff).toContain('diff --git ')
    expect(detail.diff).toBe(diff + '\n')
  }
  return { config, command, ref, base, tip, checkpoint, gitState, preserved, published, reviewed }
}

it.runIf(runtime)(
  'rewinds a CLI preview in Desktop and restores the proposal from the CLI',
  async () => {
    const { config, command, ref, base, tip, checkpoint, gitState, preserved, published, reviewed } =
      await fixture()
    const notices = []
    const host = await createDesktopHost(config, (event) => {
      if (event.type === 'proposal/rewound') notices.push(event)
    })
    const rpc = (method, query) => host.request('rewind/' + method, { sessionId, query })
    const apply = ({ revision, target, digest }) =>
      command('--revision', revision, '--target', target, '--confirm', digest)
    try {
      const opened = await host.request('open', { sessionId })
      expect(opened).toMatchObject({ proposal: ref, completedCount: 1 })
      await host.request('mode', { sessionId, mode: 'proposal' })
      const before = gitState()
      const last = await rpc('preview', {})
      expect(last).toMatchObject({
        base,
        revision: tip,
        target: checkpoint,
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        files: [
          { path: 'draft.txt', status: 'D' },
          { path: 'note.txt', status: 'M' },
        ],
      })
      const undo = await command('--target', base, '--show', 'note.txt')
      expect(undo).toMatchObject({ sessionId, base, revision: tip, target: base, files: last.files })
      expect(undo.digest).not.toBe(last.digest)
      reviewed(undo.detail, undo, 'note.txt')
      const request = confirm(undo)
      const detail = { ...request, path: 'draft.txt' }
      const draft = await rpc('detail', detail)
      reviewed(draft, undo, 'draft.txt')
      expect(draft.version).toBe(undo.detail.version)
      expect(gitState()).toEqual(before)
      await preserved(tip)

      await expect(rpc('apply', { ...request, digest: last.digest })).rejects.toMatchObject({
        code: 'REWIND_DIGEST_MISMATCH',
      })
      await preserved(tip)
      await host.request('mode', { sessionId, mode: 'read' })
      await expect(rpc('apply', request)).rejects.toMatchObject({ code: 'PROPOSAL_WRITES_DISABLED' })
      await preserved(tip)
      await host.request('mode', { sessionId, mode: 'proposal' })
      const other = await host.request('create', { mode: 'proposal' })
      await host.request('open', other)
      await expect(rpc('preview', {})).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
      await expect(rpc('detail', detail)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
      await expect(rpc('apply', request)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
      expect(gitState()).toEqual(before)
      await preserved(tip)
      expect(notices).toHaveLength(0)

      await host.request('open', { sessionId })
      const undone = await rpc('apply', request)
      published(undone, undo)
      expect(notices).toMatchObject([{ sessionId, revision: undone.revision }])
      await preserved(undone.revision)
      const afterUndo = gitState()
      await expect(apply(request)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/\bSTALE_PROPOSAL\b/),
      })
      await preserved(undone.revision)

      const redo = await rpc('preview', {})
      expect(redo).toMatchObject({
        base,
        revision: undone.revision,
        target: tip,
        files: [
          { path: 'draft.txt', status: 'A' },
          { path: 'note.txt', status: 'M' },
        ],
      })
      reviewed(await rpc('detail', { ...confirm(redo), path: 'note.txt' }), redo, 'note.txt')
      const shown = await command('--revision', redo.revision, '--target', tip, '--show', 'draft.txt')
      expect(shown).toMatchObject({ sessionId, ...redo })
      reviewed(shown.detail, redo, 'draft.txt')
      expect(gitState()).toEqual(afterUndo)
      await preserved(undone.revision)
      const restored = await apply(redo)
      expect(restored.sessionId).toBe(sessionId)
      published(restored, redo)
      await preserved(restored.revision)

      // Identical trees do not make the original approval current again.
      const afterRestore = gitState()
      await expect(rpc('preview', { revision: tip })).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
      await expect(rpc('detail', detail)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
      await expect(rpc('apply', request)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
      expect(gitState()).toEqual(afterRestore)
      expect(notices).toHaveLength(1)
      await preserved(restored.revision)
    } finally {
      await host.close()
    }
  },
  90000,
)

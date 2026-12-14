import { expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { fileMention, insertFileMention } from '../src/file-mention.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

it('completes the token at the caret, preserves surrounding text and can descend through a quoted directory', () => {
  const text = '看 @src/old 完成後說明',
    caret = text.indexOf('old') + 1
  const selected = insertFileMention(text, fileMention(text, caret), { kind: 'file', path: 'src/稅 率.mjs' })
  expect(selected.text).toBe('看 @"src/稅 率.mjs" 完成後說明')
  expect(selected.text.slice(selected.caret)).toBe('完成後說明')
  const dir = insertFileMention('看 @sr', fileMention('看 @sr', 5), { kind: 'directory', path: 'src code/' })
  expect(dir.text).toBe('看 @"src code/')
  expect(fileMention(dir.text, dir.caret).query).toBe('src code/')
  const nested = insertFileMention(dir.text, fileMention(dir.text, dir.caret), {
    kind: 'file',
    path: 'src code/x.mjs',
  })
  expect(nested.text).toBe('看 @"src code/x.mjs" ')
  expect(fileMention(nested.text, nested.caret)).toBeNull()
  expect(fileMention('dev@example.com', 15)).toBeNull()
  expect(fileMention('a @xx', 3, 5)).toBeNull()
  expect(fileMention('查看 @', 4)).toMatchObject({ query: '' })
})

it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'the picker, model search and real reads use the same workspace or Git proposal, through cold receipt recovery',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-file-mentions-'),
    )
    const workspace = path.join(root, 'work'),
      home = path.join(root, 'state'),
      selected = 'src/稅 率.mjs'
    const relative = (p) => path.join(workspace, p)
    await mkdir(relative('src'), { recursive: true })
    await writeFile(relative(selected), 'COMMITTED_VERSION\n')
    await writeFile(relative('gone.txt'), 'deleted from worktree')
    await writeFile(relative('.gitignore'), 'ignored/\n')
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.autocrlf=false',
          '-c',
          'commit.gpgSign=false',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@localhost',
          ...args,
        ],
        { cwd: workspace, windowsHide: true, encoding: 'utf8' },
      ).trim()
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'Base')
    const base = git('rev-parse', 'HEAD')
    await unlink(relative('gone.txt'))
    await mkdir(relative('ignored'))
    await writeFile(relative('ignored/ignored-only.mjs'), 'ignored')
    await writeFile(relative('scratch.txt'), 'untracked')
    await writeFile(relative(selected), 'WORKING_AT_SELECTION\n')
    const checksum = (b) => createHash('sha256').update(b).digest('hex')
    const originalIndex = checksum(await readFile(relative('.git/index')))
    const directory = path.join(root, 'config')
    await mkdir(directory)
    const calls = []
    let peerError
    const peer = await startLocalModels({
      onError: (e) => {
        peerError = e
      },
      handleTool({ body, offered, result }) {
        const text = body.messages.findLast((m) => m.role === 'user').content
        calls.push({ text, result: result?.id })
        expect(text).toContain('@"src/稅 率.mjs"')
        expect(text).not.toMatch(/COMMITTED_VERSION|WORKING_AT_READ/)
        if (!result) {
          expect(offered).toContain('find_files')
          return { tool: 'find_files', id: 'locate', args: { query: '稅' } }
        }
        const data = JSON.parse(result.content)
        if (result.id === 'locate') {
          expect(data.items).toEqual([{ path: selected, kind: 'file' }])
          return {
            tool: 'read_file',
            id: 'read',
            args: { path: data.items[0].path, ...(data.revision && { revision: data.revision }) },
          }
        }
        expect(result.id).toBe('read')
        expect(data.content).toBe(text.startsWith('proposal') ? 'COMMITTED_VERSION\n' : 'WORKING_AT_READ\n')
        expect(Boolean(data.revision)).toBe(text.startsWith('proposal'))
        expect(data.version).toMatch(/^[a-f\d]+$/)
        return { text: data.content.trim() }
      },
    })
    await writeFile(
      path.join(directory, 'settings.json'),
      JSON.stringify({
        llm: {
          providers: {
            local: {
              protocol: 'openai-completions',
              baseURL: peer.baseUrl,
              apiKeyEnv: 'FAKE',
              models: [{ id: 'local' }],
            },
          },
          defaultModel: { provider: 'local', model: 'local' },
        },
      }),
    )
    await writeFile(path.join(directory, 'credentials.json'), JSON.stringify({ refs: { FAKE: 'test-only' } }))
    vi.stubEnv('IH_CONFIG_DIR', directory)
    const waiters = new Map()
    const config = {
      workspace,
      home,
      runtime: process.env.IH_AUDIT_GATEWAY,
      profile: 'local',
      model: 'local',
    }
    const owner = await createDesktopHost(config, (e) => {
      if (e.type === 'committed') {
        if (['turn/end', 'turn/failed'].includes(e.record.fact.type))
          waiters.get(e.record.fact.inputId)?.(e.record.fact)
      }
    })
    let cold, preview
    const search = (id, query, pickerId = 'picker', extra = {}) =>
      owner.request('suggestFiles', { sessionId: id, pickerId, query, ...extra })
    try {
      preview = await createDesktopHost({ ...config, propose: true }, () => {})
      await preview.request('open', { sessionId: 'unborn' })
      const initial = await preview.request('suggestFiles', {
        sessionId: 'unborn',
        pickerId: 'initial',
        query: 'gone',
      })
      expect(initial).toMatchObject({
        source: 'proposal',
        revision: base,
        items: [{ path: 'gone.txt', kind: 'file' }],
      })
      expect(await preview.request('list')).toEqual([])
      expect(
        await preview.request('previewFile', { sessionId: 'unborn', path: selected, revision: base }),
      ).toMatchObject({
        source: 'proposal',
        revision: base,
        content: 'COMMITTED_VERSION\n',
      })
      expect(git('for-each-ref', 'refs/ih-neo/')).toBe('')
      await preview.close()
      await owner.request('open', { sessionId: 'main' })
      await expect(search('main', '', {}, { limit: 1 })).rejects.toMatchObject({ code: 'INVALID_FILE_QUERY' })
      const first = await search('main', '', 'one', { limit: 1 })
      expect(first.items).toEqual([{ path: 'src/', kind: 'directory' }])
      expect(first.nextCursor).toBeTruthy()
      const side = await search('main', '稅', 'side-list', { surface: 'sidebar' })
      expect(side.items).toEqual([{ path: selected, kind: 'file' }])
      const localPage = await owner.request('previewFile', { sessionId: 'main', path: selected })
      expect(localPage).toMatchObject({ source: 'workspace', content: 'WORKING_AT_SELECTION\n' })
      expect(await owner.request('list')).toEqual([])
      await owner.request('closeFilePicker', { sessionId: 'main', pickerId: 'side-list', surface: 'sidebar' })
      const rest = await search('main', '', 'one', { cursor: first.nextCursor })
      expect(rest.items.map((x) => x.path)).toEqual(['.gitignore', 'scratch.txt'])
      expect((await search('main', '稅', 'one')).items[0].path).toBe(selected)
      expect((await search('main', 'ignored', 'one')).items).toEqual([])
      expect((await search('main', 'gone', 'one')).items).toEqual([])
      expect(await owner.request('list')).toEqual([])
      expect(calls).toHaveLength(0)
      await owner.request('closeFilePicker', { sessionId: 'main', pickerId: 'one' })
      await writeFile(relative('new-file'), 'new')
      await expect(search('main', '', 'two', { cursor: first.nextCursor })).rejects.toMatchObject({
        code: 'STALE_FILE_CURSOR',
      })
      const proposal = (await owner.request('create', { mode: 'proposal' })).sessionId
      await owner.request('open', { sessionId: proposal })
      await expect(owner.request('previewFile', { sessionId: 'main', path: selected })).rejects.toMatchObject(
        { code: 'VIEW_REPLACED' },
      )
      expect(await owner.request('previewFile', { sessionId: proposal, path: selected })).toMatchObject({
        source: 'proposal',
        revision: base,
        content: 'COMMITTED_VERSION\n',
      })
      expect(calls).toHaveLength(0)
      await expect(search('main', '稅', 'late')).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
      expect(await search(proposal, 'gone')).toMatchObject({
        source: 'proposal',
        revision: base,
        items: [{ path: 'gone.txt', kind: 'file' }],
      })
      expect((await search(proposal, 'scratch')).items).toEqual([])
      await writeFile(relative(selected), 'WORKING_AT_READ\n')
      await owner.request('open', { sessionId: 'main' })
      await expect(
        owner.request('previewFile', {
          sessionId: 'main',
          path: selected,
          version: localPage.version,
          offset: 0,
        }),
      ).rejects.toMatchObject({ code: 'FILE_CHANGED' })
      await owner.request('open', { sessionId: proposal })
      for (const [sessionId, inputId, answer] of [
        ['main', 'work', 'WORKING_AT_READ'],
        [proposal, 'proposal', 'COMMITTED_VERSION'],
      ]) {
        const done = new Promise((resolve) => waiters.set(inputId, resolve))
        await owner.request('submit', {
          sessionId,
          inputId,
          text: inputId + ' inspect @"src/稅 率.mjs"',
          mode: 'read',
        })
        const terminal = await done
        if (peerError) throw peerError
        expect(terminal).toMatchObject({ type: 'turn/end', answer })
      }
      expect(calls).toHaveLength(6)
      const restored = await owner.request('open', { sessionId: 'main' })
      expect(restored).toMatchObject({
        inputCount: 1,
        fileSourceKind: 'workspace',
        modelSize: { inputId: 'work' },
      })
      const other = await owner.request('open', { sessionId: proposal })
      expect(other).toMatchObject({
        inputCount: 1,
        fileSourceKind: 'proposal',
        modelSize: { inputId: 'proposal' },
      })
      await owner.close()
      cold = await createDesktopHost(config, () => {})
      expect(await cold.request('open', { sessionId: 'main' })).toMatchObject({
        inputCount: 1,
        modelSize: null,
      })
      await unlink(relative(selected))
      const replay = await cold.request('submit', {
        sessionId: 'main',
        inputId: 'work',
        text: 'work inspect @"src/稅 率.mjs"',
        mode: 'read',
      })
      expect(replay).toMatchObject({ status: 'completed' })
      expect(calls).toHaveLength(6)
      expect(git('rev-parse', 'HEAD')).toBe(base)
      expect(checksum(await readFile(relative('.git/index')))).toBe(originalIndex)
    } finally {
      await preview?.close()
      await owner.close()
      await cold?.close()
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  30000,
)

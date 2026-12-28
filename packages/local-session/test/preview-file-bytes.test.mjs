import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { readTextJournal } from '@ih-neo/commit-log-journal'

const signal = new AbortController().signal
const denied = { code: 'WORKSPACE_PATH_DENIED' }
const name = 'docs/報告.pdf'
const bytes = text => Buffer.from('%PDF-1.7\n' + text + '\0\n%%EOF\n')

async function fixture() {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-file-preview-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await temp.remove()
  })
  const base = await realpath(temp.path)
  vi.stubEnv('IH_CONFIG_DIR', path.join(base, 'settings'))
  const workspace = path.join(base, 'project')
  const file = relative => path.join(workspace, relative)
  await mkdir(file('docs'), { recursive: true })
  await writeFile(file(name), bytes('physical'))
  return { workspace, file, home: path.join(base, 'home') }
}

it('uses the bound workspace for previews and physical paths, excluding private data and model tools', async () => {
  const { workspace, file } = await fixture()
  const home = file('state')
  await mkdir(home)
  await writeFile(file('state/private.pdf'), bytes('excluded'))
  await withResource(await localWorkspace(workspace, { home }), async ws => {
    const preview = args => ws.previewFileBytes('work', false, undefined, args, signal)
    const item = args => ws.workspaceItem('work', false, undefined, args, signal)
    const result = await preview({ path: name })
    expect(result).toEqual({ source: 'workspace', path: name, version: expect.stringMatching(/^[a-f0-9]{64}$/),
      totalBytes: bytes('physical').length, content: new Uint8Array(bytes('physical')) })
    const request = { path: name, kind: 'file', version: result.version }
    expect(await item(request)).toEqual({ path: file(name), kind: 'file', version: result.version })
    expect(await item({ path: 'docs/', kind: 'folder' })).toMatchObject({ path: file('docs'), kind: 'folder' })
    await expect(preview({ path: 'state/private.pdf' })).rejects.toMatchObject(denied)
    await expect(item({ path: 'state/', kind: 'folder' })).rejects.toMatchObject(denied)
    await expect(item({ path: 'state/private.pdf', kind: 'file' })).rejects.toMatchObject(denied)
    await expect(preview({ path: name, revision: 'a'.repeat(40) })).rejects.toMatchObject({ code: 'INVALID_READ_ARGUMENTS' })
    await writeFile(file(name), bytes('changed physical file'))
    await expect(item(request)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    await expect(preview({ path: name, version: result.version })).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    // The real session mounts read_file separately from the additional
    // chat tools. Inspect its offered catalog with an in-memory model.
    const loc = ws.location('work')
    let offered
    const model = {
      async generate(request, emit) {
        if (!offered) {
          offered = request.tools.map(t => t.name)
          return { type: 'tools', calls: [{ name: 'read_file', id: 'text', argumentsJson: JSON.stringify({ path: name }) }] }
        }
        emit('Done')
        return { type: 'end' }
      },
    }
    await withResource(await loc.writer(false), async log => {
      await withResource(await loc.execute(log, model), async active => {
        await active.submit('read', 'Read the file.', model, true)
        expect((await active.session.settled('read')).status).toBe('completed')
      })
      expect(offered).toContain('read_file')
      expect(offered.some(name => /preview.*bytes|workspace.?item/i.test(name))).toBe(false)
      const receipt = readTextJournal(log).find(row => row.fact.type === 'tool/result')
      expect(receipt.fact).toMatchObject({ callId: 'text', errorCode: 'NOT_A_TEXT_FILE' })
    })
    const stop = AbortSignal.abort()
    await expect(ws.previewFileBytes('work', false, undefined, { path: name }, stop)).rejects.toBe(stop.reason)
    await expect(ws.workspaceItem('work', false, undefined, request, stop)).rejects.toBe(stop.reason)
  })
}, 30000)

it('keeps initial, active and reopened Git previews separate from physical files and native handoff', async () => {
  const { workspace, file, home } = await fixture()
  const git = (args, input) => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Preview Fixture', '-c', 'user.email=fixture@invalid.test',
    '-c', 'commit.gpgSign=false', ...args,
  ], { cwd: workspace, encoding: 'utf8', input, windowsHide: true }).trim()
  git(['init', '-q'])
  const put = (text, parent) => {
    const version = git(['hash-object', '-w', '--stdin'], bytes(text))
    git(['update-index', '--add', '--cacheinfo', '100644', version, name])
    const revision = git(['commit-tree', git(['write-tree']), ...(parent ? ['-p', parent] : []), '-m', text])
    return { version, revision }
  }
  const first = put('base')
  git(['update-ref', 'HEAD', first.revision])
  await writeFile(file('docs/disk-only.pdf'), bytes('untracked'))
  const id = 'proposal'
  const open = () => localWorkspace(workspace, { home })
  let current
  await withResource(await open(), async ws => {
    const initial = await ws.previewFileBytes(id, true, undefined, { path: name }, signal)
    expect(initial).toMatchObject({ ...first, source: 'proposal', content: new Uint8Array(bytes('base')) })
    const item = { path: name, kind: 'file' }
    await expect(ws.workspaceItem(id, true, undefined, item, signal)).rejects.toMatchObject(denied)
    await withResource(await ws.location(id, { propose: true }).writer(false), async log => {
      const header = log.header()
      const { ref } = header.proposal
      current = put('next', first.revision)
      git(['update-ref', ref.replace('/proposals/', '/bases/'), first.revision])
      git(['update-ref', ref, current.revision])
      const preview = args => ws.previewFileBytes(id, false, header, args, signal)
      expect(await preview({ path: name })).toMatchObject({ ...current, source: 'proposal', content: new Uint8Array(bytes('next')) })
      expect(await preview({ path: name, ...first })).toEqual(initial)
      await expect(preview({ path: 'docs/disk-only.pdf' })).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
      await expect(ws.workspaceItem(id, false, header, item, signal)).rejects.toMatchObject(denied)
    })
  })
  await withResource(await open(), async ws => {
    expect(await ws.previewFileBytes(id, false, undefined, { path: name }, signal)).toMatchObject({
      ...current, source: 'proposal', content: new Uint8Array(bytes('next')),
    })
    await expect(ws.workspaceItem(id, false, undefined, { path: 'docs/', kind: 'folder' }, signal)).rejects.toMatchObject(denied)
    const disk = await ws.previewFileBytes('other', false, undefined, { path: name }, signal)
    expect(disk).toMatchObject({ source: 'workspace', content: new Uint8Array(bytes('physical')) })
  })
}, 45000)

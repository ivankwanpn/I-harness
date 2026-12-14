import { expect, it } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { mkdtemp, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { buildDesktop } from '../scripts/build.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const exec = promisify(execFile),
  runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime || process.platform !== 'win32')(
  'delivers a real CLI proposal through Desktop review, preserves staged and working edits and recovers the original offline',
  async () => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-deliver-')),
      workspace = path.join(root, 'repo')
    await mkdir(workspace)
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '--no-optional-locks',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=test@localhost',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgSign=false',
          ...args,
        ],
        { cwd: workspace, encoding: 'utf8', windowsHide: true },
      ).trim()
    git('init', '-q')
    git('config', 'core.autocrlf', 'false')
    const file = path.join(workspace, 'math.mjs')
    const original = 'export const sum = (a,b) => a - b\n\n// checkpoint\n\nexport const label = "base"\n'
    await writeFile(file, original)
    await writeFile(path.join(workspace, 'notes.txt'), 'prior\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    const staged = original.replace('"base"', '"staged"'),
      dirty = staged + '// original unstaged tail\n'
    await writeFile(file, staged)
    await writeFile(path.join(workspace, 'notes.txt'), 'user staged note\n')
    git('add', '.')
    await writeFile(file, dirty)
    await writeFile(path.join(workspace, 'untracked.txt'), 'user private note')
    const index = await readFile(path.join(workspace, '.git', 'index'))
    const testSource =
      "import assert from 'node:assert/strict'\nimport {sum} from '../math.mjs'\nassert.equal(sum(3,4),7)\n"
    const peer = await startLocalModels({
      handleTool({ result, offered }) {
        expect(offered.some((name) => name.includes('delivery') || name === 'apply')).toBe(false)
        if (!result) return { tool: 'read_file', args: { path: 'math.mjs' }, id: 'read' }
        const value = JSON.parse(result.content)
        if (result.id === 'read')
          return {
            tool: 'edit_file',
            args: {
              path: value.path,
              revision: value.revision,
              version: value.version,
              oldText: 'a - b',
              newText: 'a + b',
            },
            id: 'edit',
          }
        if (result.id === 'edit')
          return {
            tool: 'create_file',
            args: { path: 'checks/sum.test.mjs', revision: value.revision, content: testSource },
            id: 'create',
          }
        return { text: 'The proposal is ready for your review.' }
      },
    })
    const pack = process.env.IH_NEO_PANE_PORTABLE
    const node = pack ? path.join(pack, 'resources/node/node.exe') : process.execPath
    const cli = pack
      ? path.join(pack, 'resources/app/cli.mjs')
      : fileURLToPath(new URL('../../cli/src/cli.mjs', import.meta.url))
    const result = path.join(root, 'result.json')
    const env = {
      ...process.env,
      IH_NEO_HOME: path.join(root, 'state'),
      IH_NEO_DESKTOP_HOME: path.join(root, 'profile'),
      IH_NEO_RUNTIME: pack ? path.join(pack, 'resources/gateway') : runtime,
      IH_NEO_NODE: node,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_MODEL: 'fixture',
      IH_NEO_PROTOCOL: 'responses',
      IH_NEO_API_KEY: 'synthetic',
      IH_NEO_DELIVERY_MAIN: pack
        ? path.join(pack, 'resources/app/src/main.cjs')
        : fileURLToPath(new URL('../src/main.cjs', import.meta.url)),
      IH_NEO_DELIVERY_PROBE: result,
    }
    delete env.ELECTRON_RUN_AS_NODE
    const common = ['--workspace', workspace, '--session', 'patch']
    const command = (args, encoding = 'utf8') =>
      exec(node, ['--no-experimental-sqlite', cli, ...args, ...common], {
        cwd: workspace,
        env,
        encoding,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      })
    try {
      await command(['ask', '--input-id', 'fix', '--propose', '--json', 'Fix sum and add its test.'])
      expect(peer.calls).toHaveLength(4)
    } finally {
      await peer.close()
    }
    const first = JSON.parse((await command(['apply', '--all', '--json'])).stdout)
    expect(first).toMatchObject({
      canApply: true,
      head: base,
      files: [{ path: 'checks/sum.test.mjs' }, { path: 'math.mjs', merged: true }],
    })
    expect(await readFile(file, 'utf8')).toBe(dirty)
    const host = await createDesktopHost(
      { workspace, home: env.IH_NEO_HOME, runtime: env.IH_NEO_RUNTIME },
      () => {},
    )
    try {
      await host.request('open', { sessionId: 'patch' })
      const review = await host.request('review', { sessionId: 'patch' })
      const picked = await host.request('delivery/preview', {
        sessionId: 'patch',
        dialog: 'first-view',
        version: review.version,
        paths: ['math.mjs'],
      })
      await host.request('open', { sessionId: 'other' })
      const old = { sessionId: 'patch', dialog: 'first-view', confirm: picked.id, token: picked.token }
      await expect(host.request('delivery/confirm', old)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
      await host.request('open', { sessionId: 'patch' })
      await expect(host.request('delivery/confirm', old)).rejects.toMatchObject({
        code: 'DELIVERY_PREVIEW_REQUIRED',
      })
    } finally {
      await host.close()
    }
    if (!pack) await buildDesktop()
    await exec(
      createRequire(import.meta.url)('electron'),
      [fileURLToPath(new URL('../../../audit/probe-proposal-delivery.cjs', import.meta.url)), ...common],
      { env, cwd: root, windowsHide: true, timeout: 95000 },
    )
    const err = await readFile(result + '.error', 'utf8').catch(() => null)
    if (err) throw Error(err + '\n' + (await readFile(result + '.steps', 'utf8')))
    const data = JSON.parse(await readFile(result, 'utf8'))
    expect(data).toMatchObject({ staleRejected: true, indexPreserved: true, backupMatched: true })
    const before = dirty + '// edit after preview\n',
      after = before.replace('a - b', 'a + b')
    expect(await readFile(file, 'utf8')).toBe(after)
    const spec = path.join(workspace, 'checks', 'sum.test.mjs')
    expect(await readFile(spec, 'utf8')).toBe(testSource)
    await exec(node, ['--test', spec], { cwd: workspace, windowsHide: true })
    const receipt = JSON.parse((await command(['apply', '--receipt', data.id, '--json'])).stdout)
    expect(receipt).toMatchObject({
      status: 'applied',
      phase: 'settled',
      nativeExit: 0,
      contextPreserved: true,
      attempt: 1,
      current: [{ state: 'matches-result' }, { state: 'matches-result' }],
    })
    expect(
      (await command(['apply', '--receipt', data.id, '--original', 'math.mjs'], 'buffer')).stdout,
    ).toEqual(Buffer.from(before))
    await writeFile(file, after + '// independent later edit\n')
    const replay = JSON.parse((await command(['apply', '--all', '--confirm', data.id, '--json'])).stdout)
    expect(replay.replayed).toBe(true)
    expect(replay.receipt).toEqual(receipt.receipt)
    expect(await readFile(file, 'utf8')).toContain('independent later edit')
    await rename(spec, path.join(root, 'first-delivered-test.mjs'))
    const single = JSON.parse((await command(['apply', '--path', 'checks/sum.test.mjs', '--json'])).stdout)
    const applied = JSON.parse(
      (await command(['apply', '--path', 'checks/sum.test.mjs', '--confirm', single.id, '--json'])).stdout,
    )
    expect(applied).toMatchObject({
      status: 'applied',
      attempt: 1,
      nativeExit: 0,
      files: [{ path: 'checks/sum.test.mjs' }],
    })
    expect(await readFile(spec, 'utf8')).toBe(testSource)
    expect(await readFile(file, 'utf8')).toBe(after + '// independent later edit\n')
    expect(git('rev-parse', 'HEAD')).toBe(base)
    expect(await readFile(path.join(workspace, '.git', 'index'))).toEqual(index)
    expect(await readFile(path.join(workspace, 'untracked.txt'), 'utf8')).toBe('user private note')
    console.log(
      'NEO_DELIVERY',
      JSON.stringify({
        ...data,
        receipt: receipt.receipt.sha256,
        base,
        indexSha256: createHash('sha256').update(index).digest('hex'),
      }),
    )
  },
  115000,
)

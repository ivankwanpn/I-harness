import { expect, it } from 'vitest'
import { execFileSync, fork } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openGitProposal } from '@ih-neo/git-workspace'

const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime).each(['before-worktree', 'after-worktree'])(
  'reopens an actual killed delivery at %s and preserves the working preimage',
  async (cut) => {
    const top = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-delivery-cut-')),
      workspace = path.join(top, 'repo'),
      home = path.join(top, 'state')
    await mkdir(workspace)
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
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
    const target = path.join(workspace, 'original.txt'),
      base = 'first\nsecond\nthird\n'
    await writeFile(target, base)
    git('add', '.')
    git('commit', '-qm', 'Base')
    const ws = await localWorkspace(workspace, { home, runtime })
    const binding = await withResource(
      await ws.location('patch', { propose: true }).writer(false),
      (log) => log.header().proposal,
    )
    const p = await openGitProposal(workspace, binding)
    const call = async (name, args) =>
      JSON.parse(
        (
          await p
            .tools(true)
            .find((t) => t.definition.name === name)
            .execute(args, {
              sessionId: 'patch',
              inputId: 'i',
              start: 2,
              request: 3,
              callId: name,
              signal: new AbortController().signal,
            })
        ).content,
      )
    const file = await call('read_file', { path: 'original.txt' })
    await call('edit_file', {
      path: file.path,
      version: file.version,
      revision: file.revision,
      oldText: 'first',
      newText: 'updated first',
    })
    const before = base + 'a separate user line\n',
      after = before.replace('first', 'updated first')
    await writeFile(target, before)
    const preview = await ws.deliveries.preview('patch', { all: true })
    const index = await readFile(path.join(workspace, '.git', 'index'))
    const child = fork(
      fileURLToPath(new URL('../../audit/probe-delivery-interruption.mjs', import.meta.url)),
      [workspace, home, preview.id, cut],
      {
        execArgv: ['--no-experimental-sqlite'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
      },
    )
    let stderr = ''
    child.stderr.on('data', (b) => (stderr += b))
    const ended = once(child, 'exit')
    try {
      const [message] = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(18000) }),
        ended.then(([code]) => {
          throw Error('Premature exit ' + code + ' ' + stderr)
        }),
      ])
      expect(message.cut).toBe(cut)
      expect(child.exitCode).toBeNull()
      expect(child.kill()).toBe(true)
    } finally {
      if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill()
      await ended
    }
    const cold = await localWorkspace(workspace, { home, runtime })
    const status = await cold.deliveries.get('patch', preview.id, true)
    expect(status).toMatchObject({
      phase: 'issued',
      status: 'unconfirmed',
      current: [{ state: cut === 'after-worktree' ? 'matches-result' : 'original' }],
    })
    expect(await cold.deliveries.original('patch', preview.id, file.path)).toEqual(Buffer.from(before))
    expect(await readFile(target, 'utf8')).toBe(cut === 'after-worktree' ? after : before)
    if (cut === 'after-worktree') {
      const reply = await cold.deliveries.confirm('patch', { all: true, confirm: preview.id })
      expect(reply).toMatchObject({
        phase: 'issued',
        replayed: true,
        attempt: 1,
        current: [{ state: 'matches-result' }],
      })
    } else {
      const replies = await Promise.all([
        cold.deliveries.confirm('patch', { all: true, confirm: preview.id }),
        cold.deliveries.confirm('patch', { all: true, confirm: preview.id }),
      ])
      expect(replies.map((r) => r.status)).toEqual(['applied', 'applied'])
      expect(replies[0].receipt).toEqual(replies[1].receipt)
      expect(replies[0].attempt).toBe(2)
    }
    expect(await readFile(target, 'utf8')).toBe(after)
    expect(await readFile(path.join(workspace, '.git', 'index'))).toEqual(index)
  },
  45000,
)

import { it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { newProposalBinding, openGitProposal } from '../src/index.ts'
it('reports executable mode, original bytes and object ID from the selected Git tree independently of a modified checkout', async () => {
  const dir = await fs.mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'file-mode-'),
  )
  const git = (...a) => execFileSync('git', a, { cwd: dir, windowsHide: true, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  await fs.writeFile(path.join(dir, 'build.sh'), '#!/bin/sh\nprintf x\n')
  await fs.writeFile(path.join(dir, 'readme'), 'A')
  git('add', '.')
  git('update-index', '--chmod=+x', 'build.sh')
  git('-c', 'user.name=Tester', '-c', 'user.email=test@invalid.test', 'commit', '-qm', 'Fixture')
  const binding = await newProposalBinding(dir),
    p = await openGitProposal(dir, binding),
    sig = new AbortController().signal
  await fs.writeFile(path.join(dir, 'build.sh'), 'worktree\n')
  const s = await p.contentSource(sig, binding.base)
  expect(s.metadata('build.sh')).toEqual({
    mode: '100755',
    size: Buffer.byteLength('#!/bin/sh\nprintf x\n'),
    oid: git('rev-parse', binding.base + ':build.sh'),
  })
  expect(s.metadata('readme').mode).toBe('100644')
  expect(s.metadata('untracked')).toBeUndefined()
})

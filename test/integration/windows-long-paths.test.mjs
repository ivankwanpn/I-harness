import { expect, it } from 'vitest'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, symlink, unlink, cp } from 'node:fs/promises'
import { newProposalBinding, openGitProposal, trackedAndUnignoredFiles } from '@ih-neo/git-workspace'
import { fixture } from '../../audit/atomic-patch-fixture.mjs'

it.skipIf(process.platform !== 'win32')(
  'publishes and reopens a proposal with its checkout, file and ref lock beyond MAX_PATH',
  async () => {
    const temp = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-winpath-'))
    let parent = temp
    while (parent.length < 320)
      parent = path.join(parent, '長路徑 工作區 ' + String(parent.length) + ' 子資料夾')
    await mkdir(parent, { recursive: true })
    const f = await fixture(temp),
      workspace = path.join(parent, 'repo')
    const remotePath = '來源/已提交的程式與測試/計算價格.mjs'
    const originalFile = path.join(f.repo, remotePath)
    await mkdir(path.dirname(originalFile), { recursive: true })
    await writeFile(originalFile, 'export const price = 1\r\n')
    f.git('add', '--', remotePath)
    f.git('commit', '--only', '-qm', 'Nested file', '--', remotePath)
    f.git('worktree', 'add', '--quiet', '--relative-paths', '--detach', path.join(temp, 'linked'), 'HEAD')
    await cp(f.repo, workspace, { recursive: true })
    const side = path.join(parent, 'linked')
    await cp(path.join(temp, 'linked'), side, { recursive: true })
    const seed = path.join(temp, 'fixture-control')
    await symlink(workspace, seed, 'junction')
    try {
      // Git's C implementation owns ref creation. A Node namespaced filename cannot configure that child.
      const ref = 'refs/ih-neo/path-test/' + '1'.repeat(210)
      const baseline = spawnSync('git', ['-c', 'core.longpaths=false', 'update-ref', ref, f.head], {
        encoding: 'utf8',
        cwd: f.repo,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C' },
      })
      expect(baseline.status, baseline.stderr).not.toBe(0)
      expect(baseline.stderr).toMatch(/too long/i)
      f.git('update-ref', ref, f.head)
      expect(f.git('rev-parse', ref)).toBe(f.head)
      const file = path.join(workspace, remotePath)
      const current = async () => ({
        head: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: seed,
          windowsHide: true,
          encoding: 'utf8',
        }).trim(),
        index: await readFile(path.join(workspace, '.git/index')),
        work: await readFile(path.join(workspace, 'local.txt'), 'utf8'),
      })
      const original = await current(),
        before = await readFile(path.join(workspace, '.git', 'config'))
      const binding = await newProposalBinding(workspace),
        view = await openGitProposal(workspace, binding)
      const ctx = {
        sessionId: 'paths',
        inputId: 'edit',
        callId: 'one',
        start: 2,
        request: 3,
        signal: new AbortController().signal,
      }
      const page = await view.readFilePage({ path: remotePath }, ctx.signal)
      const args = {
        revision: page.revision,
        versions: { [remotePath]: page.version },
        input: [
          '*** Begin Patch',
          '*** Update File: ' + remotePath,
          '@@',
          '-export const price = 1',
          '+export const price = 2',
          '*** Add File: 另一筆.txt',
          '+一起提交',
          '*** End Patch',
        ].join('\n'),
      }
      const result = await view
        .tools(true)
        .find((t) => t.definition.name === 'apply_patch')
        .execute(args, ctx)
      expect(result.errorCode, result.content).toBeUndefined()
      const receipt = JSON.parse(result.content)
      const reopened = await openGitProposal(workspace, binding)
      expect(await reopened.observePatch(args, ctx)).toEqual(receipt)
      expect(
        (await reopened.readFilePage({ path: remotePath, revision: receipt.revision }, ctx.signal)).content,
      ).toBe('export const price = 2\r\n')
      const operationRef = 'refs/ih-neo/operations/' + binding.ref.split('/').at(-1) + '/' + receipt.operation
      const lockChars = path.join(workspace, '.git', operationRef + '.lock').length
      expect(lockChars).toBeGreaterThan(400)
      expect(await current()).toEqual(original)
      expect(await readFile(file, 'utf8')).toBe('export const price = 1\r\n')
      expect(await readFile(path.join(workspace, '.git', 'config'))).toEqual(before)
      const linkedBinding = await newProposalBinding(side)
      expect(linkedBinding.repositoryId).not.toBe(binding.repositoryId)
      await expect(openGitProposal(side, binding)).rejects.toHaveProperty(
        'code',
        'PROPOSAL_REPOSITORY_CHANGED',
      )
      const linkedView = await openGitProposal(side, linkedBinding)
      const linkedResult = await linkedView
        .tools(true)
        .find((t) => t.definition.name === 'apply_patch')
        .execute(args, ctx)
      expect(linkedResult.errorCode, linkedResult.content).toBeUndefined()
      const linkedReceipt = JSON.parse(linkedResult.content)
      expect(await (await openGitProposal(side, linkedBinding)).observePatch(args, ctx)).toEqual(
        linkedReceipt,
      )
      const sub = path.join(side, '來源')
      await expect(newProposalBinding(sub)).rejects.toHaveProperty('code', 'GIT_ROOT_REQUIRED')
      expect([...(await trackedAndUnignoredFiles(sub, ctx.signal)).files]).toEqual([
        '已提交的程式與測試/計算價格.mjs',
      ])
      if (process.env.IH_NEO_LONG_PATH_RESULT)
        await writeFile(
          process.env.IH_NEO_LONG_PATH_RESULT,
          JSON.stringify({
            git: execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }).trim(),
            workspaceChars: workspace.length,
            fileChars: file.length,
            lockChars,
            baselineExit: baseline.status,
            verifiedCommit: receipt.revision,
            linkedCommit: linkedReceipt.revision,
            changes: receipt.changes.length,
            localConfigAndIndexPreserved: true,
          }),
        )
    } finally {
      await unlink(seed)
    }
  },
  45000,
)

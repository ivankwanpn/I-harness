import { expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'
import { nodeTestTool } from '@ih-neo/proposal-verifier'

const node = process.env.IH_NEO_QUALIFY_NODE
it.skipIf(!node)(
  'distinguishes an empty passing file from a passing registered Node test',
  async () => {
    const f = await fixture('// This file registers no tests.')
    const out = await execute(f),
      r = JSON.parse(out.content)
    expect(out.errorCode, JSON.stringify(r)).toBe('VERIFY_NO_TESTS')
    expect(r).toMatchObject({
      verdict: 'no-tests',
      exitCode: 0,
      treeDrained: true,
      summary: { counts: { tests: 1, passed: 1 }, registered: { tests: 0, passed: 0 } },
    })
  },
  60000,
)
it.skipIf(!node)(
  'stops a running test and its real child, drains both pipes, and confirms the scope is empty',
  async () => {
    const f = await fixture(
      [
        "import test from 'node:test'",
        "import {spawn} from 'node:child_process'",
        "test('child lifetime',async()=>{const child=spawn(process.execPath,['-e',\"process.stdout.write('child-running\\\\n');setInterval(()=>{},5000)\"],{stdio:['ignore','pipe','inherit']});child.stdout.on('data',b=>process.stdout.write(b));await new Promise(resolve=>child.on('close',resolve))})",
      ].join('\n'),
    )
    const cancel = new AbortController(),
      stages = []
    const out = await execute(f, cancel, (s) => {
      stages.push(s.stage)
      if (s.stage === 'output') cancel.abort()
    })
    expect(stages).toContain('output')
    expect(out.errorCode).toBe('VERIFY_STOPPED')
    expect(JSON.parse(out.content)).toMatchObject({
      verdict: 'stopped',
      treeDrained: true,
      stopRequested: true,
      streams: { stdout: { eof: true }, stderr: { eof: true } },
    })
  },
  70000,
)

it.skipIf(!node)(
  'never certifies a run whose output exceeded its collection budget',
  async () => {
    const f = await fixture(
      "import test from 'node:test';test('large output',()=>console.log('x'.repeat(1200000)))",
    )
    const out = await execute(f),
      r = JSON.parse(out.content)
    expect(out.errorCode, JSON.stringify(r)).toBe('VERIFY_INCOMPLETE')
    expect(r).toMatchObject({ verdict: 'incomplete', terminalReason: 'output-limit', treeDrained: true })
    expect(r.streams.stdout.bytes).toBeGreaterThan(1024 * 1024)
  },
  60000,
)
async function fixture(testSource) {
  const root = await mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-guest-'),
  )
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Neo QA',
        '-c',
        'user.email=neo-test@localhost',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      { cwd: root, windowsHide: true, encoding: 'utf8' },
    ).trim()
  git('init', '-q')
  await mkdir(path.join(root, 'test'))
  await writeFile(path.join(root, 'test', 'selected.test.mjs'), testSource)
  await writeFile(path.join(root, 'marker.txt'), 'committed')
  await writeFile(path.join(root, '.gitattributes'), 'marker.txt export-ignore\n')
  git('add', '--', 'test', 'marker.txt', '.gitattributes')
  git('commit', '-qm', 'initial test')
  const bind = await newProposalBinding(root),
    proposal = await openGitProposal(root, bind)
  await writeFile(path.join(root, 'marker.txt'), 'dirty')
  await writeFile(path.join(root, 'untracked.txt'), 'private to the worktree')
  return { root, git, proposal, revision: bind.base }
}
const execute = (f, control = new AbortController(), onStage) =>
  nodeTestTool(f.proposal, {
    workspace: f.root, node, onStage,
    distribution: process.env.IH_NEO_WSL_DISTRO || 'Ubuntu',
  }).execute(
    { revision: f.revision },
    { sessionId: 's', inputId: 'i', start: 2, request: 3, callId: 'verify', signal: control.signal },
  )
it.skipIf(!node)(
  'executes the committed program and all its native Node tests inside its read-only offline tree',
  async () => {
    const f = await fixture(
      [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import fs from 'node:fs'",
        "import os from 'node:os'",
        "test('bound revision',()=>{assert.equal(fs.readFileSync('marker.txt','utf8'),'committed');assert.equal(fs.existsSync('untracked.txt'),false);assert.equal(fs.existsSync('.git'),false)})",
        "test('isolated process',()=>{assert.equal(process.cwd(),'/workspace');assert.equal(process.env.HOME,'/tmp');assert.equal(process.env.IH_NEO_API_KEY,undefined);assert.ok(Object.keys(os.networkInterfaces()).every(n=>n==='lo'));assert.equal(fs.existsSync('/mnt/c'),false);assert.throws(()=>fs.writeFileSync('touch.txt','x'),{code:'EROFS'});fs.writeFileSync('/tmp/test-scratch','ok')})",
        "test('reported output is data',()=>{console.log(JSON.stringify({kind:'summary',success:true,counts:{passed:12345}}))})",
      ].join('\n'),
    )
    const stages = [],
      got = await execute(f, undefined, (stage) => stages.push(stage.stage)),
      r = JSON.parse(got.content)
    expect(got.errorCode, JSON.stringify(r)).toBeUndefined()
    expect(stages.filter((s) => s !== 'output')).toEqual(['launched', 'draining'])
    expect(r).toMatchObject({
      verdict: 'passed',
      revision: f.revision,
      exitCode: 0,
      treeDrained: true,
      stopRequested: false,
      summary: { success: true, counts: { tests: 3, passed: 3 } },
      streams: { stdout: { eof: true }, stderr: { eof: true } },
    })
    expect(await readFile(path.join(f.root, 'marker.txt'), 'utf8')).toBe('dirty')
    expect(f.git('rev-parse', 'HEAD')).toBe(f.revision)
  },
  60000,
)
it.skipIf(!node)(
  'a Stop at observed native exit prevents certification even when all tests passed with code zero',
  async () => {
    const f = await fixture("import test from 'node:test'; test('clean',()=>{})")
    const cancel = new AbortController(),
      stages = []
    const out = await execute(f, cancel, (stage) => {
      stages.push(stage.stage)
      if (stage.stage === 'draining') cancel.abort()
    })
    expect(stages.filter((s) => s !== 'output')).toEqual(['launched', 'draining'])
    expect(out.errorCode).toBe('VERIFY_STOPPED')
    expect(JSON.parse(out.content)).toMatchObject({
      revision: f.revision,
      verdict: 'stopped',
      stopRequested: true,
      exitCode: 0,
      treeDrained: true,
    })
  },
  60000,
)
it.skipIf(!node)(
  'a genuinely failing test remains a failing test on the selected revision',
  async () => {
    const f = await fixture(
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('correct result',()=>assert.equal(4,3))",
    )
    const out = await execute(f),
      r = JSON.parse(out.content)
    expect(out.errorCode, JSON.stringify(r)).toBe('TESTS_FAILED')
    expect(r).toMatchObject({
      revision: f.revision,
      exitCode: 1,
      verdict: 'failed',
      summary: { counts: { failed: 1 } },
      streams: { stdout: { eof: true }, stderr: { eof: true } },
    })
  },
  60000,
)
import { tmpdir } from 'node:os'

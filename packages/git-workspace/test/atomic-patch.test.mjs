import { expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'

const patch = (...body) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n')
async function fixture(files, format = 'sha1') {
  const root = await fs.mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-atomic-'),
  )
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: root, encoding: 'utf8', windowsHide: true },
    ).trim()
  git('init', '-q', '--object-format=' + format)
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), content)
  }
  git('add', '.')
  git('commit', '-qm', 'Base')
  const binding = await newProposalBinding(root),
    proposal = await openGitProposal(root, binding)
  const ctx = () => ({
    sessionId: 'patch',
    inputId: 'rename',
    start: 2,
    request: 3,
    callId: randomUUID(),
    signal: new AbortController().signal,
  })
  const tool = proposal.tools(true).find((t) => t.definition.name === 'apply_patch')
  const apply = (input, extra = {}, context = ctx()) =>
    tool.execute({ revision: binding.base, input, ...extra }, context)
  return { root, git, binding, proposal, ctx, apply }
}
it('refuses the entire batch on a late stale blob, ambiguous text, conflicting paths, wrong syntax or a non-text source', async () => {
  const f = await fixture({
    'a.ts': 'alpha\n',
    'b.ts': 'old\nold\n',
    'bin.dat': Buffer.from([0, 1]),
    block: 'file',
    'src/A.ts': 'keep',
  })
  const before = await fs.readFile(path.join(f.root, '.git/index')),
    prefix = ['*** Update File: a.ts', '@@', '-alpha', '+changed']
  const cases = [
    [patch(...prefix, '*** Delete File: b.ts'), { versions: { 'b.ts': '1'.repeat(40) } }, 'STALE_PROPOSAL'],
    [patch(...prefix, '*** Update File: b.ts', '@@', '-missing', '+value'), {}, 'PATCH_CONTEXT_MISMATCH'],
    [patch(...prefix, '*** Update File: b.ts', '@@', '-old', '+value'), {}, 'AMBIGUOUS_PATCH'],
    [patch(...prefix, '*** Delete File: bin.dat'), {}, 'NOT_A_TEXT_FILE'],
    [patch(...prefix, '*** Add File: src/a.ts', '+alias'), {}, 'PATH_CASE_CONFLICT'],
    [
      patch(...prefix, '*** Add File: new/f', '+one', '*** Add File: NEW/g', '+two'),
      {},
      'PATH_CASE_CONFLICT',
    ],
    [patch(...prefix, '*** Add File: b.ts', '+exists'), {}, 'FILE_EXISTS'],
    [patch(...prefix, '*** Add File: block/child', '+blocked'), {}, 'PATH_CONFLICT'],
    [
      patch(...prefix, '*** Add File: same', '+x', '*** Add File: same/child', '+y'),
      {},
      'PATCH_PATH_CONFLICT',
    ],
    [patch(...prefix, '*** Add File: src', '+would drop its child'), {}, 'PROPOSAL_DELTA_MISMATCH'],
    [patch(...prefix, '*** Update File: b.ts', '*** Move to: ../other'), {}, 'INVALID_GIT_ARGUMENTS'],
    [patch(...prefix, '*** Update File: a.ts', '@@', '-alpha', '+two'), {}, 'PATCH_PATH_CONFLICT'],
    [patch(...prefix, '*** Delete File: missing'), {}, 'FILE_NOT_FOUND'],
    [patch(...prefix), { versions: { other: '0'.repeat(40) } }, 'INVALID_PATCH'],
    [patch(...prefix, '*** End Patch', '*** Begin Patch'), {}, 'INVALID_PATCH'],
  ]
  for (const [input, more, reason] of cases) {
    const result = await f.apply(input, more)
    expect(result.errorCode, result.content).toBe(reason)
    expect(f.git('for-each-ref', '--format=%(refname)', 'refs/ih-neo')).toBe('')
    expect((await f.proposal.status()).revision).toBe(f.binding.base)
  }
  expect(await fs.readFile(path.join(f.root, '.git/index'))).toEqual(before)
  expect(await fs.readFile(path.join(f.root, 'a.ts'), 'utf8')).toBe('alpha\n')
}, 60000)

it.each(['sha1', 'sha256'])(
  'preserves mixed EOL, BOM, terminal state and byte-identical moves and permits explicit path swaps (%s)',
  async (format) => {
    const f = await fixture(
      { doc: '\uFEFFheading\r\nalpha\nkeep 🦊\r\nbeta\nlast', A: 'one', B: 'two', gone: 'remove', empty: '' },
      format,
    )
    const r = await f.apply(
      patch(
        '*** Update File: doc',
        '*** Move to: nested/說明.txt',
        '@@ heading',
        '-alpha',
        '+first',
        ' keep 🦊',
        '-beta',
        '+second',
        '@@',
        '-last',
        '+final',
        '*** End of File',
        '*** Update File: A',
        '*** Move to: B',
        '*** Update File: B',
        '*** Move to: A',
        '*** Delete File: gone',
        '*** Update File: empty',
        '*** Move to: EMPTY',
        '*** Add File: new-empty',
      ),
    )
    expect(r.errorCode, r.content).toBeUndefined()
    const got = JSON.parse(r.content),
      get = async (path) =>
        (await f.proposal.readFilePage({ path, revision: got.revision }, f.ctx().signal)).content
    expect(got.revision.length).toBe(format === 'sha1' ? 40 : 64)
    expect(await get('nested/說明.txt')).toBe('\uFEFFheading\r\nfirst\nkeep 🦊\r\nsecond\nfinal')
    expect(await get('A')).toBe('two')
    expect(await get('B')).toBe('one')
    expect(await get('EMPTY')).toBe('')
    expect(await get('new-empty')).toBe('')
    expect(f.git('ls-tree', '-r', '--name-only', got.revision)).not.toMatch(/^gone$/m)
    expect(f.git('rev-list', '--count', f.binding.base + '..' + got.revision)).toBe('1')
  },
  30000,
)

it('recovers a concurrently repeated call, detects a conflicting intent and keeps the original receipt after later work', async () => {
  const f = await fixture({ 'lib.ts': 'old\n', 'use.ts': 'old\n' }),
    ctx = f.ctx()
  const text = patch(
    '*** Update File: lib.ts',
    '@@',
    '-old',
    '+next',
    '*** Update File: use.ts',
    '@@',
    '-old',
    '+next',
  )
  const both = await Promise.all([f.apply(text, {}, ctx), f.apply(text, {}, ctx)])
  for (const r of both) expect(r.errorCode, r.content).toBeUndefined()
  expect(both[0]).toEqual(both[1])
  const one = JSON.parse(both[0].content)
  const second = await f.apply(patch('*** Add File: later', '+unrelated'), { revision: one.revision })
  expect(second.errorCode, second.content).toBeUndefined()
  const reopened = await openGitProposal(f.root, f.binding)
  expect(await reopened.observePatch({ revision: f.binding.base, input: text }, ctx)).toEqual(one)
  expect(await f.apply(text, {}, ctx)).toEqual(both[0])
  expect((await f.apply(text.replaceAll('+next', '+different'), {}, ctx)).errorCode).toBe('PATCH_ID_CONFLICT')
  expect(f.git('rev-list', '--count', f.binding.base + '..' + f.binding.ref)).toBe('2')
  const ref = f
    .git('for-each-ref', '--format=%(refname)', 'refs/ih-neo/operations')
    .split('\n')
    .find((x) => x.endsWith(one.operation))
  f.git('update-ref', ref, f.binding.base)
  await expect(reopened.observePatch({ revision: f.binding.base, input: text }, ctx)).rejects.toHaveProperty(
    'code',
    'PATCH_RECEIPT_UNCONFIRMED',
  )
}, 30000)

it('rebuilds edits beyond the blob buffer and publishes file/directory replacements together', async () => {
  const files = { leaf: 'one', 'group/member': 'two' }
  const names = Array.from({ length: 6 }, (_, i) => 'large-' + i + '.txt')
  for (const name of names) files[name] = 'x'.repeat(1536 * 1024) + '\n' + name + ' old\n'
  const f = await fixture(files),
    ctx = f.ctx()
  const text = patch(
    ...names.flatMap((name) => ['*** Update File: ' + name, '@@', '-' + name + ' old', '+' + name + ' new']),
    '*** Delete File: leaf',
    '*** Add File: leaf/member',
    '+child',
    '*** Delete File: group/member',
    '*** Add File: group',
    '+parent',
  )
  const result = await f.apply(text, {}, ctx)
  expect(result.errorCode, result.content).toBeUndefined()
  const receipt = JSON.parse(result.content)
  expect(receipt.changes).toHaveLength(10)
  for (const name of names) {
    const tail = await f.proposal.readFilePage(
      { path: name, revision: receipt.revision, offset: 1536 * 1024 + 1 },
      ctx.signal,
    )
    expect(tail.content).toBe(name + ' new\n')
  }
  expect(f.git('show', receipt.revision + ':leaf/member')).toBe('child')
  expect(f.git('show', receipt.revision + ':group')).toBe('parent')
  expect(f.git('rev-list', '--count', f.binding.base + '..' + receipt.ref)).toBe('1')
  expect(await f.proposal.observePatch({ revision: f.binding.base, input: text }, ctx)).toEqual(receipt)
}, 60000)

it('chooses one complete competing patch, preserves staged bytes and stops an aborted call before publication', async () => {
  const f = await fixture({ lib: 'old\n', use: 'old\n' })
  await fs.writeFile(path.join(f.root, 'lib'), 'staged local\n')
  f.git('add', 'lib')
  const index = await fs.readFile(path.join(f.root, '.git/index'))
  await fs.writeFile(path.join(f.root, 'lib'), 'unstaged local\n')
  const change = (value) =>
    patch(
      '*** Update File: lib',
      '@@',
      '-old',
      '+' + value,
      '*** Update File: use',
      '@@',
      '-old',
      '+' + value,
    )
  const stopped = new AbortController()
  stopped.abort(new Error('stop'))
  await expect(f.apply(change('aborted'), {}, { ...f.ctx(), signal: stopped.signal })).rejects.toBe(
    stopped.signal.reason,
  )
  const settled = await Promise.all([f.apply(change('left')), f.apply(change('right'))])
  expect(settled.filter((r) => r.errorCode === 'STALE_PROPOSAL')).toHaveLength(1)
  const win = JSON.parse(settled.find((r) => !r.errorCode).content)
  expect(f.git('show', win.revision + ':lib')).toBe(f.git('show', win.revision + ':use'))
  expect(f.git('rev-list', '--count', f.binding.base + '..' + win.revision)).toBe('1')
  expect(f.git('for-each-ref', '--format=%(refname)', 'refs/ih-neo/operations').split('\n')).toHaveLength(1)
  expect(await fs.readFile(path.join(f.root, '.git/index'))).toEqual(index)
  expect(await fs.readFile(path.join(f.root, 'lib'), 'utf8')).toBe('unstaged local\n')
}, 30000)
import { tmpdir } from 'node:os'

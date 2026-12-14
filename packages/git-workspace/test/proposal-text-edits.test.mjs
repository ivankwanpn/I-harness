import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'
import { atomicTextEdits } from '../src/patch/symbol-changes.ts'

const roots = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    const resolved = await fs.realpath(root)
    const parent = await fs.realpath(tmpdir())
    if (path.dirname(resolved) !== parent || !path.basename(resolved).startsWith('neo-span-'))
      throw Error('Unexpected synthetic repository path')
    await fs.rm(resolved, { recursive: true, force: true })
  }
})

const ctx = () => ({
  sessionId: 'synthetic-span',
  inputId: 'review',
  start: 1,
  request: 1,
  callId: randomUUID(),
  signal: new AbortController().signal,
})
const span = (oldText, newText, column = 1, line = 1) => ({
  line,
  column,
  endLine: line,
  endColumn: column + oldText.length,
  oldText,
  newText,
})

async function fixture(files, format = 'sha1') {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'neo-span-'))
  roots.push(root)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const command = async (args, options = {}) => {
    options.signal?.throwIfAborted()
    const bytes = execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.longpaths=true',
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
      {
        cwd: root,
        input: options.input,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          ...(options.index && { GIT_INDEX_FILE: options.index }),
        },
      },
    )
    if (options.consume) {
      options.consume(bytes)
      return Buffer.alloc(0)
    }
    return bytes
  }
  const git = async (...args) => (await command(args)).toString('utf8').trimEnd()
  await git('init', '-q', '--object-format=' + format)
  const versions = new Map()
  let entries = ''
  for (const [file, value] of Object.entries(files)) {
    const { content, mode = '100644', version } = typeof value === 'string' ? { content: value } : value
    const id =
      version ??
      (await command(['hash-object', '-w', '--stdin', '--no-filters'], { input: content }))
        .toString('ascii')
        .trim()
    versions.set(file, id)
    entries += mode + ' ' + id + '\t' + file + '\0'
  }
  // Populate only the index so the fixture can contain names unsupported by the host filesystem.
  await command(['-c', 'core.protectNTFS=false', 'update-index', '-z', '--index-info'], { input: entries })
  await git('commit', '-qm', 'Synthetic base')
  const binding = await newProposalBinding(root)
  const proposal = await openGitProposal(root, binding)
  const request = (changes, revision = binding.base) => ({
    revision,
    files: Object.entries(changes).map(([path, edits]) => ({ path, version: versions.get(path), edits })),
  })
  const refs = () => git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/ih-neo')
  const objects = () => git('cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
  const head = async () => {
    const found = (await refs()).split('\n').find((row) => row.startsWith(binding.ref + ' '))
    return found
      ? { revision: found.split(' ')[1], expected: found.split(' ')[1] }
      : { revision: binding.base, expected: '0'.repeat(binding.base.length) }
  }
  return { root, command, git, binding, proposal, request, versions, refs, objects, head }
}

it.each(['sha1', 'sha256'])(
  'previews without writing and publishes exact spans with their modes (%s)',
  async (format) => {
    const odd = Array.from({ length: 4 }, () => 'long-'.repeat(17)).join('/') + '/-型\tname\n.txt'
    const original = '\uFEFFα😀old\r\nold\nlast'
    const after = '\uFEFFα😀新\r\nnext\nlast'
    const f = await fixture(
      {
        'run.txt': { content: original, mode: '100755' },
        [odd]: 'old\n',
        '.gitattributes': '*.txt filter=fixture\n',
        keep: 'tracked\n',
      },
      format,
    )
    // An invocation of the configured clean filter fails. The proposal operates on raw Git bytes.
    await f.git('config', 'filter.fixture.clean', 'false')
    await f.git('config', 'filter.fixture.required', 'true')
    await fs.writeFile(path.join(f.root, 'keep'), 'staged local\n')
    await f.git('add', '--', 'keep')
    await fs.writeFile(path.join(f.root, 'keep'), 'unstaged local\n')
    await fs.writeFile(path.join(f.root, 'run.txt'), 'dirty selected file\n')
    await fs.writeFile(path.join(f.root, 'untracked'), 'untracked\n')
    const index = await fs.readFile(path.join(f.root, '.git/index'))
    const refs = await f.refs()
    const objects = await f.objects()
    const c = ctx()
    const request = f.request({
      'run.txt': [span('old', 'next', 1, 2), span('old', '新', 4)],
      [odd]: [span('old', 'new')],
    })
    const preview = await f.proposal.previewTextEdits(request, c.signal)
    const afterId = (await f.command(['hash-object', '--stdin', '--no-filters'], { input: after }))
      .toString('ascii')
      .trim()
    expect(preview).toMatchObject({
      revision: f.binding.base,
      totalEdits: 3,
      files: [
        {
          path: 'run.txt',
          before: f.versions.get('run.txt'),
          after: afterId,
          mode: '100755',
          edits: [
            { offset: 9, length: 3, oldText: 'old', newText: '新', clipped: false },
            { offset: 14, length: 3 },
          ],
        },
        { path: odd, mode: '100644' },
      ],
    })
    expect(await f.proposal.observeTextEdits(request, preview.digest, c)).toBeUndefined()
    expect(await f.refs()).toBe(refs)
    expect(await f.objects()).toBe(objects)
    expect(await fs.readFile(path.join(f.root, '.git/index'))).toEqual(index)

    const done = await f.proposal.applyTextEdits(request, preview.digest, c)
    expect(done).toEqual({
      base: f.binding.base,
      revision: expect.stringMatching(/^[a-f0-9]+$/),
      operation: expect.stringMatching(/^[a-f0-9]{64}$/),
      digest: preview.digest,
      changes: preview.files.map(({ path, before, after, edits }) => ({
        path,
        before,
        after,
        count: edits.length,
      })),
    })
    expect(done.revision).toHaveLength(format === 'sha1' ? 40 : 64)
    expect(await f.git('rev-parse', f.binding.ref, 'HEAD')).toBe(done.revision + '\n' + f.binding.base)
    expect(await f.git('rev-list', '--count', f.binding.base + '..' + f.binding.ref)).toBe('1')
    expect(await f.git('ls-tree', done.revision, 'run.txt')).toBe('100755 blob ' + afterId + '\trun.txt')
    expect(await f.command(['cat-file', 'blob', afterId])).toEqual(Buffer.from(after))
    expect(await f.command(['cat-file', 'blob', preview.files[1].after])).toEqual(Buffer.from('new\n'))
    expect(await fs.readFile(path.join(f.root, '.git/index'))).toEqual(index)
    expect(await fs.readFile(path.join(f.root, 'keep'), 'utf8')).toBe('unstaged local\n')
    expect(await fs.readFile(path.join(f.root, 'untracked'), 'utf8')).toBe('untracked\n')
    expect(await fs.readFile(path.join(f.root, 'run.txt'), 'utf8')).toBe('dirty selected file\n')
    expect(
      await (await openGitProposal(f.root, f.binding)).observeTextEdits(request, preview.digest, c),
    ).toEqual(done)
  },
  30000,
)

it('rejects stale versions, missing or aliased paths, unsupported blobs, invalid spans, and unapproved intent without writing', async () => {
  const f = await fixture({
    'src/A': 'old\n',
    other: 'old\n',
    'caf\u00e9': 'old\n',
    'ambiguous/Foo': 'old\n',
    'ambiguous/foo': 'old\n',
    link: { content: 'other', mode: '120000' },
    module: { version: '1'.repeat(40), mode: '160000' },
    binary: { content: Buffer.from([0xff, 0]) },
  })
  const c = ctx()
  const edit = span('old', 'new')
  const valid = f.request({ 'src/A': [edit], other: [edit] })
  const withFile = (path, version = f.versions.get('other'), edits = [edit]) => ({
    revision: valid.revision,
    files: [valid.files[0], { path, version, edits }],
  })
  const invalid = [
    [withFile('other', '2'.repeat(40)), 'TEXT_EDIT_VERSION_MISMATCH'],
    [withFile('missing'), 'FILE_NOT_FOUND'],
    [withFile('src/a'), 'PATH_CASE_CONFLICT'],
    [withFile('SRC/A'), 'PATH_CASE_CONFLICT'],
    [withFile('cafe\u0301'), 'PATH_CASE_CONFLICT'],
    [withFile('ambiguous/Foo'), 'PATH_CASE_CONFLICT'],
    [withFile('src/A'), 'TEXT_EDIT_PATH_CONFLICT'],
    [withFile('src/../other'), 'INVALID_TEXT_EDIT_PATH'],
    [withFile('link', f.versions.get('link')), 'NOT_A_FILE'],
    [withFile('module', f.versions.get('module')), 'NOT_A_FILE'],
    [withFile('binary', f.versions.get('binary')), 'NOT_A_TEXT_FILE'],
    [withFile('other', undefined, [span('bad', 'new')]), 'TEXT_EDIT_SOURCE_MISMATCH'],
    [withFile('other', undefined, [edit, span('ld', 'new', 2)]), 'TEXT_EDIT_RANGE_CONFLICT'],
  ]
  const objects = await f.objects()
  for (const [request, code] of invalid)
    await expect(f.proposal.previewTextEdits(request, c.signal)).rejects.toHaveProperty('code', code)
  const approval = await f.proposal.previewTextEdits(valid, c.signal)
  await expect(f.proposal.applyTextEdits(valid, '0'.repeat(64), c)).rejects.toHaveProperty(
    'code',
    'TEXT_EDIT_DIGEST_MISMATCH',
  )
  await expect(
    f.proposal.applyTextEdits(withFile('other', undefined, [span('old', 'other')]), approval.digest, c),
  ).rejects.toHaveProperty('code', 'TEXT_EDIT_DIGEST_MISMATCH')
  // Exercise apply's own preflight even with a matching request digest supplied by a direct caller.
  for (const [request, code] of invalid.filter(([, code]) =>
    ['TEXT_EDIT_VERSION_MISMATCH', 'TEXT_EDIT_SOURCE_MISMATCH'].includes(code),
  )) {
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          'git-proposal-text-edits-v1',
          f.binding.repositoryId,
          f.binding.ref,
          f.binding.base,
          request.revision,
          request.files,
        ]),
      )
      .digest('hex')
    await expect(f.proposal.applyTextEdits(request, digest, c)).rejects.toHaveProperty('code', code)
  }
  expect(await f.refs()).toBe('')
  expect(await f.objects()).toBe(objects)
}, 30000)

async function approvedEdit() {
  const f = await fixture({ a: 'old\n' })
  const request = f.request({ a: [span('old', 'new')] })
  const c = ctx()
  const { digest } = await f.proposal.previewTextEdits(request, c.signal)
  return { f, request, digest, c }
}

it('reports creation only on the first publish and shares the plain receipt with apply', async () => {
  const { f, request, digest, c } = await approvedEdit()
  const first = await f.proposal.publishTextEdits(request, digest, c)
  const repeated = await f.proposal.publishTextEdits(request, digest, c)
  const receipt = await f.proposal.applyTextEdits(request, digest, c)
  expect(first).toEqual({ receipt, created: true })
  expect(repeated).toEqual({ receipt, created: false })
  expect(await f.proposal.observeTextEdits(request, digest, c)).toEqual(receipt)
  expect(await f.git('rev-list', '--count', f.binding.base + '..' + f.binding.ref)).toBe('1')
}, 30000)

it('identifies exactly one creator when two handles publish the same operation concurrently', async () => {
  const { f, request, digest, c } = await approvedEdit()
  const other = await openGitProposal(f.root, f.binding)
  const results = await Promise.all([
    f.proposal.publishTextEdits(request, digest, c),
    other.publishTextEdits(request, digest, c),
  ])
  const receipt = await f.proposal.observeTextEdits(request, digest, c)
  expect(receipt).toBeDefined()
  expect(results).toEqual(expect.arrayContaining([{ receipt, created: true }, { receipt, created: false }]))
  expect(await f.git('rev-list', '--count', f.binding.base + '..' + f.binding.ref)).toBe('1')
}, 30000)

it('recovers a lost transaction acknowledgement without claiming creation or retrying the write', async () => {
  const { f, request, digest, c } = await approvedEdit()
  let attempts = 0
  const edits = atomicTextEdits(
    async (args, options) => {
      if (args[0] !== 'update-ref') return f.command(args, options)
      attempts++
      await f.command(args, options)
      throw Error('synthetic lost acknowledgement')
    },
    f.binding,
    f.head,
  )
  const result = await edits.publish(request, digest, c)
  expect(attempts).toBe(1)
  expect(result).toEqual({ receipt: await f.proposal.observeTextEdits(request, digest, c), created: false })
}, 30000)

it('attributes a competing publication found on the second marker lookup to the other caller', async () => {
  const { f, request, digest, c } = await approvedEdit()
  let failed = false
  let winner
  const edits = atomicTextEdits(
    async (args, options) => {
      if (args[0] === 'update-ref') {
        failed = true
        throw Error('synthetic transaction failure')
      }
      const result = await f.command(args, options)
      // The first readback saw no marker. Another caller publishes before the tip check.
      if (failed && !winner && args[0] === 'for-each-ref')
        winner = await f.proposal.publishTextEdits(request, digest, c)
      return result
    },
    f.binding,
    f.head,
  )
  const recovered = await edits.publish(request, digest, c)
  expect(winner.created).toBe(true)
  expect(recovered).toEqual({ receipt: winner.receipt, created: false })
}, 30000)

it('requires an independent delta check even after an acknowledged publication', async () => {
  const { f, request, digest, c } = await approvedEdit()
  let committed = false
  const edits = atomicTextEdits(
    async (args, options) => {
      if (committed && args[0] === 'diff-tree') return Buffer.alloc(0)
      const result = await f.command(args, options)
      if (args[0] === 'update-ref') committed = true
      return result
    },
    f.binding,
    f.head,
  )
  await expect(edits.publish(request, digest, c)).rejects.toMatchObject({
    code: 'TEXT_EDIT_RECEIPT_UNCONFIRMED',
    cause: { code: 'PROPOSAL_DELTA_MISMATCH' },
  })
  const receipt = await f.proposal.applyTextEdits(request, digest, c)
  expect(await f.proposal.publishTextEdits(request, digest, c)).toEqual({ receipt, created: false })
}, 30000)

it('repeats one concurrent operation and rediscovers its original receipt after later commits', async () => {
  const f = await fixture({ first: 'old\n', second: 'old\n', later: 'old\n' })
  const request = f.request({ first: [span('old', 'new')], second: [span('old', 'new')] })
  const c = ctx()
  const preview = await f.proposal.previewTextEdits(request, c.signal)
  const both = await Promise.all([
    f.proposal.applyTextEdits(request, preview.digest, c),
    f.proposal.applyTextEdits(request, preview.digest, c),
  ])
  expect(both[0]).toEqual(both[1])
  const later = f.request({ later: [span('old', 'new')] }, both[0].revision)
  const approval = await f.proposal.previewTextEdits(later, c.signal)
  const second = await f.proposal.applyTextEdits(later, approval.digest, ctx())
  expect(second.base).toBe(both[0].revision)
  const reopened = await openGitProposal(f.root, f.binding)
  expect(await reopened.applyTextEdits(request, preview.digest, c)).toEqual(both[0])
  expect(await reopened.publishTextEdits(request, preview.digest, c)).toEqual({ receipt: both[0], created: false })
  expect(await reopened.observeTextEdits(request, preview.digest, c)).toEqual(both[0])
  await expect(reopened.previewTextEdits(request, c.signal)).rejects.toHaveProperty('code', 'STALE_PROPOSAL')
  const modified = f.request({ first: [span('old', 'changed')] })
  await expect(reopened.applyTextEdits(modified, preview.digest, c)).rejects.toHaveProperty(
    'code',
    'TEXT_EDIT_ID_CONFLICT',
  )
  await expect(reopened.observeTextEdits(modified, preview.digest, c)).rejects.toHaveProperty(
    'code',
    'TEXT_EDIT_ID_CONFLICT',
  )
  const patch = {
    revision: f.binding.base,
    input: '*** Begin Patch\n*** Update File: first\n@@\n-old\n+new\n*** End Patch',
  }
  await expect(reopened.observePatch(patch, c)).rejects.toHaveProperty('code', 'PATCH_RECEIPT_UNCONFIRMED')
  expect(await f.git('rev-list', '--count', f.binding.base + '..' + f.binding.ref)).toBe('2')

  // Roll back past the published revision while retaining the receipt marker and the base anchor.
  await f.git('update-ref', f.binding.ref, f.binding.base, second.revision)
  await expect(reopened.observeTextEdits(request, preview.digest, c)).rejects.toHaveProperty(
    'code',
    'TEXT_EDIT_RECEIPT_UNCONFIRMED',
  )
  const marker = (await f.refs())
    .split('\n')
    .find((row) => row.includes('/' + both[0].operation + ' '))
    .split(' ')[0]
  const original = await f.command(['cat-file', 'commit', both[0].revision])
  const message = original.subarray(original.indexOf('\n\n') + 2)
  const forged = (
    await f.command(['commit-tree', second.revision + '^{tree}', '-p', f.binding.base], { input: message })
  )
    .toString('ascii')
    .trim()
  await f.git('update-ref', marker, forged, both[0].revision)
  await f.git('update-ref', f.binding.ref, forged, f.binding.base)
  await expect(reopened.observeTextEdits(request, preview.digest, c)).rejects.toMatchObject({
    code: 'TEXT_EDIT_RECEIPT_UNCONFIRMED',
    cause: { code: 'PROPOSAL_DELTA_MISMATCH' },
  })
}, 30000)

it('atomically chooses one competing multi-file preview', async () => {
  const f = await fixture({ a: 'old\n', b: 'old\n' })
  const candidates = await Promise.all(
    ['left', 'right'].map(async (text) => {
      const request = f.request({ a: [span('old', text)], b: [span('old', text)] })
      const c = ctx()
      const { digest } = await f.proposal.previewTextEdits(request, c.signal)
      return { request, digest, c, text }
    }),
  )
  const attempt = await Promise.allSettled(
    candidates.map(({ request, digest, c }) => f.proposal.applyTextEdits(request, digest, c)),
  )
  const winners = attempt.filter((entry) => entry.status === 'fulfilled')
  expect(winners).toHaveLength(1)
  const loser = attempt.findIndex((entry) => entry.status === 'rejected')
  expect(attempt[loser].reason).toHaveProperty('code', 'STALE_PROPOSAL')
  const { request, digest, c } = candidates[loser]
  expect(await f.proposal.observeTextEdits(request, digest, c)).toBeUndefined()
  const winner = candidates[1 - loser]
  const revision = winners[0].value.revision
  expect(await f.git('show', revision + ':a')).toBe(winner.text)
  expect(await f.git('show', revision + ':b')).toBe(winner.text)
  expect(
    (await f.refs()).split('\n').filter((row) => row.startsWith('refs/ih-neo/operations/')),
  ).toHaveLength(1)
}, 30000)

it('detects a publication during preview and recovers a lost ref-transaction acknowledgement', async () => {
  const f = await fixture({ a: 'old\n', b: 'old\n' })
  const first = f.request({ a: [span('old', 'first')] })
  const c = ctx()
  const { digest } = await f.proposal.previewTextEdits(first, c.signal)
  const stopped = new AbortController()
  stopped.abort(new Error('synthetic cancellation'))
  await expect(f.proposal.applyTextEdits(first, digest, { ...c, signal: stopped.signal })).rejects.toBe(
    stopped.signal.reason,
  )
  expect(await f.refs()).toBe('')
  const lostAck = atomicTextEdits(
    async (args, options) => {
      const result = await f.command(args, options)
      if (args[0] === 'update-ref') throw Error('synthetic lost acknowledgment')
      return result
    },
    f.binding,
    f.head,
  )
  let receipt
  const racing = atomicTextEdits(
    async (args, options) => {
      if (args[0] === 'cat-file' && args[1] === '--batch') receipt = await lostAck.apply(first, digest, c)
      return f.command(args, options)
    },
    f.binding,
    f.head,
  )
  await expect(racing.preview(f.request({ b: [span('old', 'other')] }), c.signal)).rejects.toHaveProperty(
    'code',
    'STALE_PROPOSAL',
  )
  expect(receipt).toBeDefined()
  const reopened = await openGitProposal(f.root, f.binding)
  expect(await reopened.observeTextEdits(first, digest, c)).toEqual(receipt)
  expect(await reopened.applyTextEdits(first, digest, c)).toEqual(receipt)
  expect((await reopened.status()).revision).toBe(receipt.revision)
  expect(await f.git('rev-list', '--count', f.binding.base + '..' + f.binding.ref)).toBe('1')
}, 30000)

it('verifies source bytes and handles more files than one Git blob batch', async () => {
  const f = await fixture({ seed: 'old\n' })
  const id = f.versions.get('seed')
  const names = Array.from({ length: 129 }, (_, i) => 'src/file-' + i)
  const rawName = Buffer.concat([Buffer.from('src/'), Buffer.from([0xff, 0])])
  await f.command(['-c', 'core.protectNTFS=false', 'update-index', '-z', '--index-info'], {
    input: Buffer.concat([
      Buffer.from(names.map((name) => '100644 ' + id + '\t' + name + '\0').join('')),
      Buffer.from('100644 ' + id + '\t'),
      rawName,
    ]),
  })
  await f.git('commit', '-qm', 'Synthetic batched sources')
  const binding = await newProposalBinding(f.root)
  const proposal = await openGitProposal(f.root, binding)
  const request = {
    revision: binding.base,
    files: names.map((path) => ({ path, version: id, edits: [span('old', 'new')] })),
  }
  const c = ctx()
  const corrupted = atomicTextEdits(
    async (args, options) => {
      if (args[0] === 'cat-file' && args[1] === '--batch') {
        const output = await f.command(args, { ...options, consume: undefined })
        output[output.indexOf(10) + 1] ^= 1
        options.consume(output)
        return Buffer.alloc(0)
      }
      return f.command(args, options)
    },
    binding,
    async () => ({ revision: binding.base, expected: '0'.repeat(binding.base.length) }),
  )
  const objects = await f.objects()
  await expect(corrupted.preview(request, c.signal)).rejects.toHaveProperty(
    'code',
    'TEXT_EDIT_SOURCE_UNVERIFIED',
  )
  const preview = await proposal.previewTextEdits(request, c.signal)
  expect(preview.totalEdits).toBe(129)
  expect(preview.files.map(({ path }) => path)).toEqual(names)
  expect(await f.objects()).toBe(objects)
  const done = await proposal.applyTextEdits(request, preview.digest, c)
  expect(done.changes).toHaveLength(129)
  expect(await f.git('show', done.revision + ':src/file-128')).toBe('new')
  expect(await f.git('show', done.revision + ':seed')).toBe('old')
  const tree = await f.command(['ls-tree', '-r', '-z', done.revision])
  expect(tree.includes(Buffer.concat([Buffer.from('100644 blob ' + id + '\t'), rawName]))).toBe(true)
}, 30000)

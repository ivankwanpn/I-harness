import { createHash } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  readDiagnosticTextGeneration,
  textJournalHeader,
  toolContextJournalHeader,
  toolJournalHeader,
} from '@ih-neo/commit-log-journal'

const io = vi.hoisted(() => ({ opened: undefined }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original()
  return {
    ...fs,
    async open(path, flags, ...rest) {
      const file = await fs.open(path, flags, ...rest)
      if (io.opened) await io.opened(path, flags, file)
      return file
    },
  }
})

const runtime = process.env.IH_AUDIT_GATEWAY ?? process.env.IH_NEO_RUNTIME
const sessionId = 'neo-diagnostic-fixture'
const now = '2026-12-07T00:00:00.123Z'
const fileName = 'session.v15.jsonl'
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const unsupported = { code: 'DIAGNOSTIC_GENERATION_UNSUPPORTED' }
const invalid = { code: 'DIAGNOSTIC_GENERATION_INVALID' }
const unavailable = { code: 'DIAGNOSTIC_GENERATION_UNAVAILABLE' }
const unstable = { code: 'DIAGNOSTIC_GENERATION_UNSTABLE' }
const fact = (value) => ({ kind: 'meta', patch: { neoTextFact: value } })

async function scratch() {
  const dir = await mkdtemp(
    join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-diagnostic-generation-'),
  )
  onTestFinished(async () => {
    io.opened = undefined
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

async function nativeRuntime() {
  const local = createRequire(join(runtime, 'cli/package.json'))
  const [storage, { canonicalJsonData }] = await Promise.all([
    import(pathToFileURL(local.resolve('@i-harness/session-commit-log')).href),
    import(pathToFileURL(local.resolve('@i-harness/core-session')).href),
  ])
  expect(storage.COMMIT_LOG_GENERATION).toBe(15)
  return { storage, canonicalJsonData }
}

function facts(schema) {
  return [
    { type: 'input/admitted', inputId: 'fixture', text: 'Synthetic original task' },
    { type: 'turn/start', inputId: 'fixture' },
    ...(schema >= 2
      ? [
          {
            type: 'tool/request',
            inputId: 'fixture',
            start: 2,
            text: '',
            calls: [{ id: 'probe', name: 'probe', argumentsJson: '{}' }],
          },
          {
            type: 'tool/result',
            inputId: 'fixture',
            start: 2,
            request: 3,
            callId: 'probe',
            content: 'synthetic receipt 字😀\r\n',
            ...(schema === 3 && { modelContext: '{"state":"recorded"}' }),
          },
        ]
      : []),
    { type: 'turn/end', inputId: 'fixture', start: 2, answer: 'Synthetic answer' },
  ]
}

async function golden(header = toolContextJournalHeader(sessionId), events = facts(header.schema)) {
  const root = await scratch()
  const { storage, canonicalJsonData } = await nativeRuntime()
  const id = header.sessionId
  const log = await storage.createCommitLog({ root, sessionId: id, now: () => new Date(now) }, { header })
  let rows
  try {
    for (const value of events) await log.append({ entries: [], ops: [fact(value)] })
    rows = log.records()
  } finally {
    await log.close()
  }
  const directory = join(root, id)
  const file = join(directory, fileName)
  const bytes = await readFile(file)
  return { root, directory, file, bytes, rows, canonicalJsonData }
}

function signedLine(record, canonical) {
  const { digest, ...payload } = record
  return canonical({ ...payload, digest: hash(canonical(payload)) })
}

it('reports missing paths without opening or creating a generation', async () => {
  const root = await scratch()
  const absent = join(root, 'absent')
  let opens = 0
  io.opened = () => {
    opens++
  }
  expect(await readDiagnosticTextGeneration(absent, sessionId, 15)).toBeUndefined()
  expect(await readDiagnosticTextGeneration(root, sessionId, 15)).toBeUndefined()
  expect(await readdir(root)).toEqual([])
  await mkdir(join(root, sessionId))
  expect(await readDiagnosticTextGeneration(root, sessionId, 15)).toBeUndefined()
  expect(await readdir(join(root, sessionId))).toEqual([])
  expect(opens).toBe(0)
  await expect(readDiagnosticTextGeneration(root, sessionId, 14)).rejects.toMatchObject(unsupported)
  for (const id of ['.', '..', '../outside', 'folder\\file', 'a:drive', 'with\0nul']) {
    await expect(readDiagnosticTextGeneration(root, id, 15)).rejects.toThrow(TypeError)
  }
  const signal = AbortSignal.abort(Error('cancelled diagnostic capture'))
  await expect(readDiagnosticTextGeneration(root, sessionId, 15, { signal })).rejects.toBe(signal.reason)
})

it.runIf(process.platform === 'win32')(
  'rejects Windows device names, alternate streams, and normalized names',
  async () => {
    const root = await scratch()
    for (const id of ['AUX', 'COM1.txt', 'report:stream', 'report?', 'ending.', 'ending ']) {
      await expect(readDiagnosticTextGeneration(root, id, 15)).rejects.toThrow(TypeError)
    }
    expect(await readdir(root)).toEqual([])
  },
)

it.skipIf(!runtime || process.platform === 'win32')(
  'reads genuine POSIX native sessions with Windows-reserved characters or names',
  async () => {
    for (const id of ['report:v1?', 'ending.', 'AUX']) {
      const header = textJournalHeader(id)
      const fixture = await golden(header)
      const reader = await readDiagnosticTextGeneration(fixture.root, id, 15)
      expect(reader.sessionId).toBe(id)
      expect(reader.header()).toEqual(header)
      expect(reader.history().inputs).toMatchObject([{ inputId: 'fixture', status: 'completed' }])
      expect(hash(await readFile(fixture.file))).toBe(hash(fixture.bytes))
    }
  },
)

it.skipIf(!runtime)(
  'matches genuine installed native records and replays detached text v1, v2, and v3 fork snapshots',
  async () => {
    const headers = [
      textJournalHeader(sessionId),
      toolJournalHeader(sessionId),
      {
        ...toolContextJournalHeader(sessionId),
        10: 'lexically before 2',
        2: 'second',
        fork: { version: 1, sourceBirth: 'a'.repeat(64), operation: { sourceSessionId: 'synthetic-parent' } },
        forkContent: JSON.stringify({ turns: [], draft: { role: 'user', content: 'Synthetic fork draft' } }),
      },
    ]
    for (const header of headers) {
      const fixture = await golden(header)
      const originalPaths = (await readdir(fixture.root, { recursive: true })).sort()
      let opened = 0
      io.opened = (path, mode) => {
        expect(path).toBe(fixture.file)
        expect(mode & (constants.O_CREAT | constants.O_WRONLY | constants.O_RDWR | constants.O_TRUNC)).toBe(0)
        opened++
      }
      const snapshot = await readDiagnosticTextGeneration(fixture.root, sessionId, 15)
      io.opened = undefined
      expect(opened).toBe(1)
      expect(snapshot).toMatchObject({ open: true, mode: 'read', sessionId })
      expect(snapshot.header()).toEqual(header)
      expect(snapshot.records()).toEqual(fixture.rows)
      expect(Object.isFrozen(snapshot)).toBe(true)
      expect(Object.isFrozen(snapshot.records())).toBe(true)
      expect(Object.isFrozen(snapshot.header())).toBe(true)
      expect(Object.isFrozen(snapshot.records()[1].ops[0].patch.neoTextFact)).toBe(true)
      const history = snapshot.history()
      expect(snapshot.history()).toBe(history)
      expect(Object.isFrozen(history)).toBe(true)
      expect(history.birth).toBe('0.' + fixture.rows[0].digest)
      expect(history.inputs).toMatchObject([{ inputId: 'fixture', status: 'completed' }])
      expect(history.headRevision).toBe(facts(header.schema).length)
      expect((await readdir(fixture.root, { recursive: true })).sort()).toEqual(originalPaths)
      expect(hash(await readFile(fixture.file))).toBe(hash(fixture.bytes))
    }
  },
)

it.skipIf(!runtime)(
  'streams long records and UTF-8 split across bounded reads into the same validated history',
  async () => {
    const content = 'First 😀\r\n' + 'synthetic data 字'.repeat(14000) + '\nLast'
    const events = facts(3).map((event) => (event.type === 'tool/result' ? { ...event, content } : event))
    const { root, file, bytes } = await golden(toolContextJournalHeader(sessionId), events)
    const split = bytes.indexOf(Buffer.from('😀')) + 2
    expect(split).toBeGreaterThan(2)
    let position = 0
    let reads = 0
    io.opened = (path, _flags, descriptor) => {
      if (path !== file) return
      const read = descriptor.read.bind(descriptor)
      descriptor.read = async (buffer, offset, length, at) => {
        expect(buffer.length).toBeLessThanOrEqual(64 * 1024)
        expect(length).toBeLessThanOrEqual(64 * 1024)
        reads++
        const size = position < split ? Math.min(length, split - position) : length
        const result = await read(buffer, offset, size, at)
        position += result.bytesRead
        return result
      }
    }
    const reader = await readDiagnosticTextGeneration(root, sessionId, 15)
    expect(reads).toBeGreaterThan(3)
    expect(position).toBe(bytes.length)
    expect(reader.history().entryAt(4).record.fact.content).toBe(content)
    expect(reader.history()).toBe(reader.history())
    expect(hash(await readFile(file))).toBe(hash(bytes))
  },
)

it.skipIf(!runtime)(
  'selects the verified birth before decoding a body and still validates every selected record',
  async () => {
    const header = { ...toolContextJournalHeader(sessionId), workspace: 'synthetic-foreign-workspace' }
    const { root, file, bytes, rows } = await golden(header)
    const digest = rows[0].digest
    const selected = await readDiagnosticTextGeneration(root, sessionId, 15, {
      acceptBirth: (observed, birth) => observed.workspace === header.workspace && birth === digest,
    })
    expect(selected.history().inputs).toMatchObject([{ inputId: 'fixture', status: 'completed' }])

    const birthLine = bytes.subarray(0, bytes.indexOf(10) + 1)
    const unreadable = Buffer.concat([birthLine, Buffer.from([0xff, 10]), Buffer.alloc(2 * 64 * 1024)])
    await writeFile(file, unreadable)
    let reads = 0
    io.opened = (path, _flags, descriptor) => {
      if (path !== file) return
      const read = descriptor.read.bind(descriptor)
      descriptor.read = (...args) => {
        reads++
        return read(...args)
      }
    }
    const acceptBirth = vi.fn(() => false)
    expect(await readDiagnosticTextGeneration(root, sessionId, 15, { acceptBirth })).toBeUndefined()
    expect(acceptBirth).toHaveBeenCalledExactlyOnceWith(header, digest)
    expect(Object.isFrozen(acceptBirth.mock.calls[0][0])).toBe(true)
    expect(reads).toBe(1)
    await expect(
      readDiagnosticTextGeneration(root, sessionId, 15, { acceptBirth: () => true }),
    ).rejects.toMatchObject(invalid)
    await expect(readDiagnosticTextGeneration(root, sessionId, 15)).rejects.toMatchObject(invalid)
    expect(hash(await readFile(file))).toBe(hash(unreadable))

    await writeFile(file, birthLine.toString('utf8').replace(header.workspace, 'synthetic-forged-workspace'))
    acceptBirth.mockClear()
    await expect(readDiagnosticTextGeneration(root, sessionId, 15, { acceptBirth })).rejects.toMatchObject(
      invalid,
    )
    expect(acceptBirth).not.toHaveBeenCalled()
  },
)

it.skipIf(!runtime)(
  'refuses stale digests, broken chains, unsupported shape and invalid fact replay',
  async () => {
    const { root, file, bytes, canonicalJsonData: canonical } = await golden()
    const lines = bytes.toString('utf8').trimEnd().split('\n')
    const replace = (index, line) =>
      [...lines.slice(0, index), line, ...lines.slice(index + 1)].join('\n') + '\n'
    const verifyRejected = async (data, reason = invalid) => {
      await writeFile(file, data)
      await expect(readDiagnosticTextGeneration(root, sessionId, 15)).rejects.toMatchObject(reason)
      expect(hash(await readFile(file))).toBe(hash(data))
    }
    await verifyRejected(bytes.toString().replace('Synthetic original task', 'Tampered original task'))
    await verifyRejected(replace(1, signedLine({ ...JSON.parse(lines[1]), prev: 'd'.repeat(64) }, canonical)))
    await verifyRejected(replace(1, signedLine({ ...JSON.parse(lines[1]), seq: 9 }, canonical)))
    await verifyRejected(replace(0, signedLine({ ...JSON.parse(lines[0]), prev: 'd'.repeat(64) }, canonical)))
    await verifyRejected(replace(0, signedLine({ ...JSON.parse(lines[0]), v: 14 }, canonical)), unsupported)
    await verifyRejected(
      replace(1, signedLine({ ...JSON.parse(lines[1]), ops: [{ kind: 'delete' }] }, canonical)),
    )
    // A valid digest and a valid Neo fact still cannot put a turn start before its admission.
    const earlier = signedLine(
      {
        ...JSON.parse(lines[1]),
        ops: [fact({ type: 'turn/start', inputId: 'fixture' })],
      },
      canonical,
    )
    await verifyRejected(lines[0] + '\n' + earlier + '\n')
    await verifyRejected(
      replace(
        0,
        signedLine(
          {
            ...JSON.parse(lines[0]),
            ops: [{ kind: 'header', value: { ...toolContextJournalHeader(sessionId), schema: 4 } }],
          },
          canonical,
        ),
      ),
    )
    await verifyRejected(bytes.subarray(0, -1))
    await verifyRejected(Buffer.concat([bytes, Buffer.from('{"partial":')]))
    await verifyRejected(Buffer.concat([bytes, Buffer.from([0xff, 10])]))
  },
)

it('rejects a symbolic session directory before opening a generation', async () => {
  const root = await scratch()
  const separate = await scratch()
  await symlink(separate, join(root, sessionId), process.platform === 'win32' ? 'junction' : 'dir')
  io.opened = () => {
    throw Error('Must not open a file through a directory link')
  }
  await expect(readDiagnosticTextGeneration(root, sessionId, 15)).rejects.toMatchObject(unavailable)
  expect(await readdir(separate)).toEqual([])
})

it('rejects a symbolic generation file before opening it', async ({ skip }) => {
  const root = await scratch()
  const directory = join(root, sessionId)
  const destination = join(root, 'outside-generation')
  await mkdir(directory)
  await writeFile(destination, 'not a generation')
  try {
    await symlink(destination, join(directory, fileName), 'file')
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'ENOSYS') return skip()
    throw error
  }
  io.opened = () => {
    throw Error('Must not open a symbolic generation')
  }
  await expect(readDiagnosticTextGeneration(root, sessionId, 15)).rejects.toMatchObject(unavailable)
  expect(await readFile(destination, 'utf8')).toBe('not a generation')
})

it.skipIf(!runtime)(
  'rejects an identical byte-for-byte replacement made during descriptor capture',
  async () => {
    const { root, file, bytes } = await golden()
    let replaced = false
    io.opened = (path, _flags, descriptor) => {
      if (path !== file) return
      const read = descriptor.read.bind(descriptor)
      descriptor.read = async (...args) => {
        const result = await read(...args)
        if (!replaced) {
          await rename(file, file + '.original')
          await writeFile(file, bytes)
          replaced = true
        }
        return result
      }
    }
    await expect(readDiagnosticTextGeneration(root, sessionId, 15)).rejects.toMatchObject(unstable)
    expect(replaced).toBe(true)
    expect(hash(await readFile(file))).toBe(hash(bytes))
  },
)

it.skipIf(!runtime)('rejects a concurrent append even when the captured prefix was authentic', async () => {
  const { root, file, bytes } = await golden()
  let modified = false
  io.opened = (path, _flags, descriptor) => {
    if (path !== file) return
    const read = descriptor.read.bind(descriptor)
    descriptor.read = async (...args) => {
      const result = await read(...args)
      if (!modified) {
        await writeFile(file, 'pending append', { flag: 'a' })
        modified = true
      }
      return result
    }
  }
  await expect(readDiagnosticTextGeneration(root, sessionId, 15)).rejects.toMatchObject(unstable)
  expect(modified).toBe(true)
  expect((await readFile(file)).subarray(0, bytes.length)).toEqual(bytes)
  expect(existsSync(file)).toBe(true)
})

it.skipIf(!runtime)(
  'accepts an unchanged generation when unrelated directory entries appear during its read',
  async () => {
    const { root, directory, file, bytes } = await golden()
    let created = false
    io.opened = (path, _flags, descriptor) => {
      if (path !== file) return
      const read = descriptor.read.bind(descriptor)
      descriptor.read = async (...args) => {
        const result = await read(...args)
        if (!created) {
          await mkdir(join(root, 'unrelated-session'))
          await mkdir(join(directory, 'unrelated-sidecar'))
          created = true
        }
        return result
      }
    }
    const snapshot = await readDiagnosticTextGeneration(root, sessionId, 15)
    expect(created).toBe(true)
    expect(snapshot.history().inputs).toMatchObject([{ inputId: 'fixture', status: 'completed' }])
    expect(hash(await readFile(file))).toBe(hash(bytes))
  },
)

it.skipIf(!runtime)('propagates cancellation during a descriptor read', async () => {
  const { root, file, bytes } = await golden()
  const controller = new AbortController()
  const reason = Error('cancelled during the read')
  io.opened = (path, _flags, descriptor) => {
    if (path !== file) return
    const read = descriptor.read.bind(descriptor)
    descriptor.read = async (...args) => {
      const result = await read(...args)
      controller.abort(reason)
      return result
    }
  }
  await expect(readDiagnosticTextGeneration(root, sessionId, 15, { signal: controller.signal })).rejects.toBe(
    reason,
  )
  expect(hash(await readFile(file))).toBe(hash(bytes))
})

import { expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { randomBytes, createHash } from 'node:crypto'
import { localWorkspace, readForkHistory, withResource } from '@ih-neo/local-session'
import { toolJournalHeader } from '@ih-neo/commit-log-journal'
import { PNG } from '../fixtures/images.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
const cli = fileURLToPath(new URL('../../apps/cli/src/cli.mjs', import.meta.url))
const secret = () => randomBytes(32).toString('base64url')
const hash = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
it.skipIf(!runtime)(
  'branches before a prompt and through an answer while the original model is still running, with independent native writers',
  async () => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-live-fork-')),
      workspace = path.join(root, 'work'),
      home = path.join(root, 'state')
    await mkdir(workspace)
    const ws = await localWorkspace(workspace, { home, runtime }),
      peer = await localWorkspace(workspace, { home, runtime })
    const started = Promise.withResolvers(),
      finish = Promise.withResolvers(),
      observed = []
    const model = {
      async generate(req, emit) {
        const text = req.messages.at(-1).content
        if (text === 'C') {
          started.resolve()
          await finish.promise
        }
        observed.push({ session: req.sessionId, texts: req.messages.map((m) => m.content) })
        emit('answer ' + text)
        return { type: 'end' }
      },
    }
    const loc = ws.location('source')
    let childId
    try {
      await withResource(await loc.writer(false), async (writer) =>
        withResource(await loc.execute(writer, model), async (active) => {
          for (const id of ['A', 'B']) {
            await active.submit(id, id)
            await active.session.settled(id)
          }
          await active.submit('C', 'C')
          await started.promise
          try {
            const generation =
              'session.v' + (await ws.load('session-commit-log')).COMMIT_LOG_GENERATION + '.jsonl'
            const parentFile = path.join(ws.root, 'source', generation),
              before = await hash(parentFile)
            const ticket = await ws.forks.request('source', { before: 'B' })
            childId = ticket.operation.targetSessionId
            const lease = await ws.forks.open(ticket)
            await withResource(lease, async (held) => {
              expect(held.ready()).toMatchObject({ status: 'ready', operation: ticket.operation })
              expect(held.writer.records()).toHaveLength(1)
              expect(JSON.stringify(held.writer.records())).not.toContain(ticket.proof)
              const history = readForkHistory(held.writer.header())
              expect(history.draft.content).toBe('B')
              expect(history.turns.flatMap((t) => t.messages.map((m) => m.content))).toEqual([
                'A',
                'answer A',
              ])
              await expect(peer.forks.open(ticket, { recover: true })).rejects.toMatchObject({
                code: 'FACT_OWNER_UNSUPPORTED',
              })
              await expect(peer.location(childId).writer(true)).rejects.toMatchObject({
                code: 'FACT_OWNER_UNSUPPORTED',
              })
              await withResource(await ws.location(childId).execute(held.writer, model), async (child) => {
                expect(child.session.snapshot().inputs).toHaveLength(0)
                await child.submit('B', 'replacement B')
                expect((await child.session.settled('B')).status).toBe('completed')
              })
              expect(observed.find((row) => row.session === childId).texts).toEqual([
                'A',
                'answer A',
                'replacement B',
              ])
            })
            const file = path.join(ws.root, childId, generation),
              forkBytes = await hash(file)
            await expect(
              peer.forks.open({ ...ticket, proof: secret() }, { recover: true }),
            ).rejects.toMatchObject({ code: 'FACT_OWNER_PROOF_REQUIRED' })
            await expect(peer.forks.request(childId)).rejects.toMatchObject({ reason: 'legacy-no-proof' })
            expect(await hash(file)).toBe(forkBytes)
            await withResource(await peer.forks.open(ticket, { recover: true }), (h) =>
              expect(h.ready().operation.targetSessionId).toBe(childId),
            )
            const nested = await peer.forks.request(childId, { sourceProof: ticket.proof, through: 'B' })
            await withResource(await peer.forks.open(nested, { sourceProof: ticket.proof }), (h) => {
              expect(readForkHistory(h.writer.header()).turns.map((t) => t.sourceSessionId)).toEqual([
                'source',
                childId,
              ])
            })
            const ticketFile = path.join(root, 'proof.json'),
              env = { ...process.env, IH_NEO_HOME: home, IH_NEO_RUNTIME: runtime }
            const invoke = async (args) =>
              JSON.parse(
                (
                  await promisify(execFile)(
                    process.execPath,
                    [cli, ...args, '--workspace', workspace, '--json'],
                    { env, windowsHide: true },
                  )
                ).stdout,
              )
            const through = await invoke([
              'fork',
              '--session',
              'source',
              '--through-input',
              'B',
              '--ticket',
              ticketFile,
            ])
            expect(through).toMatchObject({ status: 'ready', inheritedTurns: 2 })
            expect(through).not.toHaveProperty('draft')
            const localTicket = JSON.parse(await readFile(ticketFile, 'utf8'))
            expect(JSON.stringify(through)).not.toContain(localTicket.proof)
            expect(await invoke(['fork', '--recover', '--ticket', ticketFile])).toEqual(through)
            const replay = await invoke(['history', '--session', through.sessionId])
            expect(replay.inputs).toEqual([])
            expect(replay.messages.map((m) => m.content)).toEqual(['A', 'answer A', 'B', 'answer B'])
            const unacknowledged = await ws.forks.request('source', { through: 'A' }),
              privateFile = path.join(root, 'before-first-reply.ticket')
            await writeFile(privateFile, JSON.stringify(unacknowledged), { mode: 0o600, flag: 'wx' })
            const crashProgram =
              "import {readFile} from 'node:fs/promises';import {localWorkspace} from '@ih-neo/local-session';const w=await localWorkspace(process.argv[1]);const t=JSON.parse(await readFile(process.argv[2],'utf8'));const l=await w.forks.open(t);if(l.ready().status==='ready')process.exit(77);process.exit(2)"
            await expect(
              promisify(execFile)(
                process.execPath,
                ['--input-type=module', '-e', crashProgram, workspace, privateFile],
                { env, windowsHide: true },
              ),
            ).rejects.toMatchObject({ code: 77, stdout: '' })
            expect(await invoke(['fork', '--recover', '--ticket', privateFile])).toMatchObject({
              status: 'ready',
              sessionId: unacknowledged.operation.targetSessionId,
              inheritedTurns: 1,
            })
            expect(await hash(parentFile)).toBe(before)
            expect(active.session.input('C').status).toBe('started')
          } finally {
            finish.resolve()
            await active.session.settled('C')
          }
        }),
      )
    } finally {
      await Promise.all([ws.close(), peer.close()])
    }
    expect(observed.find((row) => row.texts.at(-1) === 'C').session).toBe('source')
  },
  20000,
)

it.skipIf(!runtime)(
  'continues an older root without adopting it and preserves the original selected image in an unsent fork draft',
  async () => {
    const root = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-branch-media-'),
      ),
      workspace = path.join(root, 'work')
    await mkdir(workspace)
    const ws = await localWorkspace(workspace, { home: path.join(root, 'state'), runtime })
    await withResource(ws, async () => {
      const native = await ws.load('session-commit-log'),
        workKey = process.platform === 'win32' ? ws.workspace.toLowerCase() : ws.workspace
      await mkdir(ws.root, { recursive: true })
      await withResource(
        await native.createCommitLog(
          { root: ws.root, sessionId: 'old' },
          { header: { ...toolJournalHeader('old'), workspace: workKey, directoryId: ws.directoryId } },
        ),
        () => {},
      )
      let calls = 0
      const model = {
        imageInput: true,
        async generate(req, emit) {
          calls++
          emit('answer')
          return { type: 'end' }
        },
      }
      const old = ws.location('old')
      await withResource(await old.writer(true), async (log) =>
        withResource(await old.execute(log, model), async (a) => {
          await a.submit('i', 'continue')
          expect((await a.session.settled('i')).status).toBe('completed')
        }),
      )
      const file = path.join(ws.root, 'old', 'session.v' + native.COMMIT_LOG_GENERATION + '.jsonl'),
        before = await hash(file)
      const refusal = (e) => ({ code: e.code, reason: e.reason, message: e.message })
      expect(await ws.forks.request('old').catch(refusal)).toEqual(
        await ws.forks.request('nonexistent').catch(refusal),
      )
      expect(await hash(file)).toBe(before)
      expect(calls).toBe(1)
      const parent = ws.location('with-image')
      const payload = { mediaType: 'image/png', name: 'sample.png', dataBase64: PNG }
      const images = await ws.inspectImages([payload])
      await withResource(await parent.writer(false), async (log) =>
        withResource(await parent.execute(log, model), async (a) => {
          await a.submit('image-question', 'read image', model, true, images)
          expect((await a.session.settled('image-question')).status).toBe('completed')
        }),
      )
      const ticket = await ws.forks.request('with-image', { before: 'image-question' })
      await withResource(await ws.forks.open(ticket), (h) => {
        expect(h.ready().status).toBe('ready')
      })
      await withResource(await ws.forks.open(ticket, { recover: true }), (h) => {
        const historic = readForkHistory(h.writer.header())
        expect(historic.turns).toEqual([])
        expect(historic.draft.images).toEqual(images.map((i) => i.ref))
        expect(historic.draftImages).toEqual([payload])
      })
      expect(calls).toBe(2)
    })
  },
  15000,
)

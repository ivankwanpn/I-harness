import { expect, it } from 'vitest'
import { newForkRequest, newForkProof, openFork } from '@ih-neo/session-fork'
const anchor = '4.' + 'a'.repeat(64)
function fixture() {
  let header, owner
  const writer = () => ({
    open: true,
    mode: 'write',
    sessionId: header.fork.operation.targetSessionId,
    header: () => header,
    async close() {
      this.open = false
      if (owner === this) owner = undefined
    },
  })
  const busy = () => Object.assign(Error('busy'), { code: 'BUSY' })
  const storage = {
    scope: 'workspace',
    observe: async () => header,
    contention: (e) => e.code === 'BUSY',
    owns: (w) => w === owner && w.open,
    async create(_id, data) {
      if (header) throw busy()
      header = structuredClone(data)
      return (owner = writer())
    },
    async acquire(_id, check) {
      if (owner) throw busy()
      check(header)
      return (owner = writer())
    },
  }
  return {
    storage,
    header: () => header,
    current: () => owner,
    takeover() {
      owner = writer()
      return owner
    },
  }
}
it('commits the sealed snapshot and recovers a lost reply without reopening its source', async () => {
  const f = fixture(),
    ticket = newForkRequest('source', anchor, 'before')
  const first = await openFork(f.storage, ticket.operation, ticket.proof, async () => ({
    sourceBirth: 'b'.repeat(64),
    content: 'history',
  }))
  expect(first.ready()).toMatchObject({ status: 'ready', operation: ticket.operation })
  expect(JSON.stringify(f.header())).not.toContain(ticket.proof)
  await expect(openFork(f.storage, ticket.operation, ticket.proof)).rejects.toMatchObject({
    code: 'FACT_OWNER_UNSUPPORTED',
  })
  await first.close()
  const replay = await openFork(f.storage, ticket.operation, ticket.proof)
  expect(replay.ready()).toMatchObject({ status: 'ready' })
  await replay.close()
  const denied = (e) => ({ code: e.code, reason: e.reason, message: e.message })
  const wrong = await openFork(f.storage, ticket.operation, newForkProof()).catch(denied)
  const missing = await openFork(fixture().storage, ticket.operation, newForkProof()).catch(denied)
  expect(wrong).toEqual(missing)
  await expect(
    openFork(f.storage, { ...ticket.operation, boundary: 'through' }, ticket.proof),
  ).rejects.toMatchObject({ code: 'FACT_OWNER_PROOF_REQUIRED' })
})
it('detects a replaced lease at reply time and releases only resources it still owns', async () => {
  const f = fixture(),
    ticket = newForkRequest('source', anchor)
  const one = await openFork(f.storage, ticket.operation, ticket.proof, async () => ({
    sourceBirth: 'b'.repeat(64),
    content: 'immutable',
  }))
  const peer = f.takeover()
  expect(() => one.ready()).toThrow(expect.objectContaining({ code: 'FACT_OWNER_UNSUPPORTED' }))
  await one.close()
  expect(peer.open).toBe(true)
  const another = fixture(),
    original = another.storage.create
  another.storage.create = async (...args) => {
    const issued = await original(...args)
    another.takeover()
    return issued
  }
  await expect(
    openFork(another.storage, ticket.operation, ticket.proof, async () => ({
      sourceBirth: 'b'.repeat(64),
      content: 'immutable',
    })),
  ).rejects.toMatchObject({ code: 'FACT_OWNER_UNSUPPORTED' })
  expect(another.current().open).toBe(true)
})

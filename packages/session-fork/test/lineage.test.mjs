import { expect, it, vi } from 'vitest'
import {
  forkBirth,
  isForkTargetId,
  newForkProof,
  newForkRequest,
  openFork,
  readForkLineage,
  verifyFork,
} from '@ih-neo/session-fork'

const sourceSessionId = 'source-session'
const sourceBirth = 'b'.repeat(64)
const sourceAnchor = '12.' + 'a'.repeat(64)
const content = JSON.stringify({ version: 1, turns: [], draft: { role: 'user', content: 'Original prompt' } })
const malformed = { code: 'FORK_SNAPSHOT_INVALID' }

it('recognizes only the target naming used by v1 fork operations', () => {
  const { operation } = newForkRequest(sourceSessionId, sourceAnchor)
  expect(isForkTargetId(operation.targetSessionId)).toBe(true)
  for (const id of [
    'fork-notes',
    'fork-',
    operation.operationId,
    operation.targetSessionId + '\n',
    'fork-12345678-1234-5234-8234-123456789abc',
    'fork-12345678-1234-4234-7234-123456789abc',
    'fork-12345678-1234-4234-8234-123456789ABC',
    null,
    {},
  ])
    expect(isForkTargetId(id)).toBe(false)
})

// Each port has its own writer registry. A cold port only inherits serialized storage.
function storage(files = new Map()) {
  let owner
  const busy = () => Object.assign(new Error('busy'), { code: 'BUSY' })
  const observe = async (id) => (files.has(id) ? JSON.parse(files.get(id)) : undefined)
  const writer = (id, header) => {
    owner = {
      sessionId: id,
      mode: 'write',
      open: true,
      header: () => header,
      async close() {
        this.open = false
        if (owner === this) owner = undefined
      },
    }
    return owner
  }
  return {
    scope: 'fixture-workspace',
    observe,
    contention: (error) => error.code === 'BUSY',
    owns: (handle) => owner === handle && handle.open,
    async create(id, fields) {
      if (files.has(id)) throw busy()
      const header = { sessionId: id, ...fields }
      files.set(id, JSON.stringify(header))
      return writer(id, header)
    },
    acquire: vi.fn(async (id, check) => {
      if (owner) throw busy()
      const header = await observe(id)
      check(header)
      return writer(id, header)
    }),
  }
}

async function committedFork(options = {}) {
  const files = new Map()
  const port = storage(files)
  const ticket = newForkRequest(sourceSessionId, sourceAnchor, 'before', options)
  const created = await openFork(port, ticket.operation, ticket.proof, async () => ({ sourceBirth, content }))
  await created.close()
  const cold = storage(files)
  return { ticket, port: cold, header: await cold.observe(ticket.operation.targetSessionId) }
}

it('reads only the lineage from a cold fork header and leaves writer recovery to the proof holder', async () => {
  const { ticket, port, header } = await committedFork({ sourceInputId: 'selected-input' })
  const target = ticket.operation.targetSessionId
  const lineage = readForkLineage(header, target)
  expect(lineage).toEqual({
    sourceSessionId,
    sourceBirth,
    sourceAnchor,
    boundary: 'before',
    sourceInputId: 'selected-input',
  })
  expect(Object.isFrozen(lineage)).toBe(true)
  expect(port.acquire).not.toHaveBeenCalled()
  await expect(openFork(port, ticket.operation, lineage)).rejects.toMatchObject({
    code: 'FACT_OWNER_PROOF_REQUIRED',
  })
  expect(port.acquire).not.toHaveBeenCalled()
  const recovered = await openFork(port, ticket.operation, ticket.proof)
  try {
    expect(recovered.ready()).toMatchObject({ status: 'ready', operation: ticket.operation })
    expect(port.acquire).toHaveBeenCalledTimes(1)
  } finally {
    await recovered.close()
  }
})

it('omits absent input coordinates and ignores ordinary and legacy origin annotations', async () => {
  const ticket = newForkRequest(sourceSessionId, sourceAnchor, 'through')
  const header = forkBirth('fixture-workspace', ticket.operation, ticket.proof, { sourceBirth, content })
  expect(readForkLineage(header, ticket.operation.targetSessionId)).toEqual({
    sourceSessionId,
    sourceBirth,
    sourceAnchor,
    boundary: 'through',
  })
  for (const fields of [
    { historyFork: 'independent-v1' },
    { origin: 'fork', forkedFrom: sourceSessionId },
    { origin: 'subagent', parentSessionId: sourceSessionId },
  ]) {
    expect(readForkLineage({ sessionId: 'ordinary', ...fields }, 'ordinary')).toBeUndefined()
  }
})

it('rejects mismatched targets, damaged content and malformed stored fork formats', async () => {
  const { ticket, header } = await committedFork()
  const id = ticket.operation.targetSessionId
  const other = newForkRequest(sourceSessionId, sourceAnchor).operation
  expect(() => readForkLineage(header, other.targetSessionId)).toThrow(expect.objectContaining(malformed))
  const altered = [
    { ...header, sessionId: other.targetSessionId },
    { ...header, forkContent: header.forkContent + '\n' },
    { ...header, forkContent: undefined },
    { ...header, fork: undefined },
    { ...header, fork: { ...header.fork, version: 2 } },
    { ...header, fork: { ...header.fork, operation: { ...header.fork.operation, version: 2 } } },
    { ...header, fork: { ...header.fork, sourceBirth: 'not-a-birth' } },
    { ...header, fork: { ...header.fork, contentDigest: 'c'.repeat(64) } },
    { ...header, fork: { ...header.fork, operation: other } },
    { ...header, fork: { ...header.fork, operation: { ...ticket.operation, sourceSessionId: id } } },
    {
      ...header,
      fork: { ...header.fork, operation: { ...ticket.operation, sourceAnchor: '01.' + 'a'.repeat(64) } },
    },
    { ...header, fork: { ...header.fork, operation: { ...ticket.operation, boundary: 'after' } } },
  ]
  for (const value of altered)
    expect(() => readForkLineage(value, id)).toThrow(expect.objectContaining(malformed))
})

it('keeps missing, proofless, wrong-proof and wrong-source writer rejections indistinguishable', async () => {
  const { ticket, port, header } = await committedFork()
  const { operation, proof } = ticket
  const proofless = { ...header, fork: { ...header.fork, ownerVerifier: undefined } }
  const changedContent = { ...header, forkContent: 'changed snapshot' }
  expect(() => readForkLineage(proofless, operation.targetSessionId)).toThrow(
    expect.objectContaining(malformed),
  )
  const deny = {
    code: 'FACT_OWNER_PROOF_REQUIRED',
    reason: 'legacy-no-proof',
    publicMessage: '無法授權此分支操作。',
  }
  for (const [candidate, presented, stored] of [
    [operation, newForkProof(), undefined],
    [operation, newForkProof(), header],
    [operation, newForkProof(), changedContent],
    [operation, proof, proofless],
    [{ ...operation, sourceSessionId: 'another-source' }, proof, header],
  ]) {
    expect(() => verifyFork(port.scope, candidate, presented, stored)).toThrow(
      expect.objectContaining({
        ...deny,
        message: deny.publicMessage,
      }),
    )
  }
  expect(() => verifyFork(port.scope, operation, proof, changedContent)).toThrow(
    expect.objectContaining(malformed),
  )
  await expect(
    openFork(port, { ...operation, sourceSessionId: 'another-source' }, proof),
  ).rejects.toMatchObject(deny)
  expect(port.acquire).not.toHaveBeenCalled()
})

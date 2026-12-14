import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createWindowsSandboxPlan } from '@ih-neo/windows-sandbox'

const folder = 'D:\\Fixtures\\例子 & sample'
const sandboxId = '42ec708b-fe80-420b-82b5-49c60d3792af'
const otherId = 'cc9ecdd2-de65-4738-8634-c727a6463972'
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const request = {
  scope: 'test-project', sessionId: 'session-1', birth: 'generation-1',
  hostFolder: folder, snapshotSha256: sha256('sample snapshot'),
}

const expectedXml = [
  '<Configuration>',
  '  <Networking>Disable</Networking>',
  '  <ClipboardRedirection>Disable</ClipboardRedirection>',
  '  <AudioInput>Disable</AudioInput>',
  '  <VideoInput>Disable</VideoInput>',
  '  <PrinterRedirection>Disable</PrinterRedirection>',
  '  <vGPU>Disable</vGPU>',
  '  <ProtectedClient>Enable</ProtectedClient>',
  '  <MappedFolders>',
  '    <MappedFolder>',
  '      <HostFolder>D:\\Fixtures\\例子 &amp; sample</HostFolder>',
  '      <SandboxFolder>C:\\workspace</SandboxFolder>',
  '      <ReadOnly>true</ReadOnly>',
  '    </MappedFolder>',
  '  </MappedFolders>',
  '</Configuration>',
].join('\n')

function reports({ summary }) {
  const receipt = { digest: summary.digest, sandboxId, outcome: 'completed', started: true, stopped: true }
  const evidence = {
    backend: 'windows-sandbox', attemptId: summary.attemptId, sandboxId, stopped: true,
    snapshotSha256: sha256('sample snapshot'), configSha256: sha256(expectedXml),
    policy: {
      controls: {
        Networking: 'Disable', ClipboardRedirection: 'Disable', AudioInput: 'Disable',
        VideoInput: 'Disable', PrinterRedirection: 'Disable', vGPU: 'Disable', ProtectedClient: 'Enable',
      },
      mappedFolderCount: 1, hostFolderSha256: sha256(folder), sandboxFolder: 'C:\\workspace',
      readOnly: true, logonCommand: false,
    },
  }
  return { receipt, evidence }
}

describe('offline Windows Sandbox configuration', () => {
  it('maps exactly one snapshot, keeps its path local and binds an immutable selection', () => {
    const input = { ...request }
    const plan = createWindowsSandboxPlan(input)
    input.hostFolder = 'D:\\different'
    input.birth = 'generation-2'
    expect(plan.configuration).toBe(expectedXml)
    const { digest, ...selection } = plan.summary
    expect(selection.birth).toBe(request.birth)
    expect(selection.configSha256).toBe(sha256(expectedXml))
    expect(selection.policy.hostFolderSha256).toBe(sha256(folder))
    expect(digest).toBe(sha256(JSON.stringify(selection)))
    expect(JSON.stringify(plan.summary)).not.toContain('Fixtures')
    for (const view of [plan, plan.summary, selection.policy, selection.policy.controls])
      expect(Object.isFrozen(view)).toBe(true)
  })

  it('rejects ambiguous mapping inputs without accessing any folder', () => {
    for (const hostFolder of [
      '', 'C:\\', 'C:folder', '/volume', '\\\\share\\folder', 'C:\\a\\..\\b', 'D:\\x\\',
      'C:\\a/b', 'C:\\file:name', 'C:\\a.', 'C:\\x ', 'D:\\con.txt', 'D:\\%NAME%',
      'D:\\a\nb', 'D:\\<Folder>', 'D:\\\ud800', 'D:\\' + 'x'.repeat(257),
    ])
      expect(() => createWindowsSandboxPlan({ ...request, hostFolder })).toThrow(TypeError)
  })

  it('rejects missing identity, extra grants and non-data inputs without invoking hooks', () => {
    const read = vi.fn()
    const getter = Object.defineProperty({ ...request }, 'hostFolder', { get: read })
    const proxy = new Proxy(request, { ownKeys: read })
    for (const bad of [
      { ...request, sessionId: '' }, { ...request, birth: ' ' }, { ...request, scope: '\0' },
      { ...request, snapshotSha256: 'missing' }, { ...request, readOnly: false },
      { ...request, logonCommand: 'extra' }, getter, proxy, Object.create(request), null,
    ]) expect(() => createWindowsSandboxPlan(bad)).toThrow(TypeError)
    expect(read).not.toHaveBeenCalled()
  })
})

describe('host lifecycle observations', () => {
  it.each(['completed', 'cancelled', 'failed'])('keeps the terminal outcome %s separate from verification', (outcome) => {
    const plan = createWindowsSandboxPlan(request)
    const { receipt, evidence } = reports(plan)
    receipt.outcome = outcome
    const result = plan.verifyReceipt(sandboxId, receipt, JSON.parse(JSON.stringify(evidence)))
    expect(result).toEqual({ verified: true, outcome })
    expect(Object.isFrozen(result)).toBe(true)
  })

  it('requires a new attempt on reopen, even for the same folder and generation', () => {
    const before = createWindowsSandboxPlan(request)
    const { receipt, evidence } = reports(before)
    const after = createWindowsSandboxPlan(request)
    expect(before.configuration).toBe(after.configuration)
    expect(before.summary.attemptId).not.toBe(after.summary.attemptId)
    expect(before.summary.digest).not.toBe(after.summary.digest)
    const fresh = reports(after)
    expect(after.verifyReceipt(sandboxId, receipt, fresh.evidence).verified).toBe(false)
    expect(after.verifyReceipt(sandboxId, fresh.receipt, evidence).verified).toBe(false)
    expect(after.verifyReceipt(sandboxId, fresh.receipt, fresh.evidence).verified).toBe(true)
  })

  it('requires an independent nonzero instance ID and both observations of shutdown', () => {
    const { summary, verifyReceipt } = createWindowsSandboxPlan(request)
    const { receipt, evidence } = reports({ summary })
    expect(verifyReceipt(otherId, receipt, evidence).verified).toBe(false)
    for (const id of ['', 'not-a-guid', '00000000-0000-0000-0000-000000000000']) {
      expect(verifyReceipt(id, { ...receipt, sandboxId: id }, { ...evidence, sandboxId: id }))
        .toEqual({ verified: false, reason: 'sandbox-id' })
    }
    for (const changes of [
      { outcome: 'denied' }, { started: false }, { stopped: false, outcome: 'cancelled' },
      { sandboxId: otherId }, { digest: 'stale' }, { extra: true },
    ]) expect(verifyReceipt(sandboxId, { ...receipt, ...changes }, evidence))
      .toEqual({ verified: false, reason: 'receipt' })
    expect(verifyReceipt(sandboxId, receipt, { ...evidence, stopped: false }).verified).toBe(false)
    expect(verifyReceipt(sandboxId, null, null).verified).toBe(false)
  })

  it('rejects incomplete evidence and evidence from another target or policy', () => {
    const plan = createWindowsSandboxPlan(request)
    const { receipt, evidence } = reports(plan)
    const { policy } = evidence
    const read = vi.fn()
    const changed = [
      { backend: 'acl' }, { sandboxId: otherId }, { configSha256: sha256('different') },
      { snapshotSha256: sha256('other snapshot') }, { stopped: undefined }, { extra: true },
      ...[
        { readOnly: false }, { mappedFolderCount: 2 }, { hostFolderSha256: sha256('other') },
        { sandboxFolder: 'C:\\other' }, { logonCommand: true }, { controls: {} },
        { controls: new Proxy(policy.controls, { get: read }) },
        { controls: Object.defineProperty({ ...policy.controls }, 'Networking', { get: read }) },
        ...Object.keys(policy.controls).map((key) => ({ controls: { ...policy.controls, [key]: 'Default' } })),
      ].map((values) => ({ policy: { ...policy, ...values } })),
    ]
    for (const change of changed) expect(plan.verifyReceipt(sandboxId, receipt, { ...evidence, ...change }))
      .toEqual({ verified: false, reason: 'evidence' })
    expect(plan.verifyReceipt(sandboxId, receipt, null).verified).toBe(false)
    expect(read).not.toHaveBeenCalled()
  })
})

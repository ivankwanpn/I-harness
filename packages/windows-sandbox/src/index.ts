import { createHash, randomUUID } from 'node:crypto'
import { isProxy } from 'node:util/types'

export { probeWindowsSandbox, type WindowsSandboxDiagnostics } from './probe.ts'

export interface WindowsSandboxRequest {
  readonly scope: string
  readonly sessionId: string
  readonly birth: string
  readonly hostFolder: string
  readonly snapshotSha256: string
}

const controls = Object.freeze({
  Networking: 'Disable',
  ClipboardRedirection: 'Disable',
  AudioInput: 'Disable',
  VideoInput: 'Disable',
  PrinterRedirection: 'Disable',
  vGPU: 'Disable',
  ProtectedClient: 'Enable',
} as const)
const sandboxFolder = 'C:\\workspace'

export interface WindowsSandboxPolicy {
  readonly controls: typeof controls
  readonly mappedFolderCount: 1
  readonly hostFolderSha256: string
  readonly sandboxFolder: typeof sandboxFolder
  readonly readOnly: true
  readonly logonCommand: false
}

export interface WindowsSandboxSummary extends Omit<WindowsSandboxRequest, 'hostFolder'> {
  readonly backend: 'windows-sandbox'
  readonly attemptId: string
  readonly configSha256: string
  readonly policy: WindowsSandboxPolicy
  readonly digest: string
}

/** Terminal record for an instance that actually started, including interrupted sessions. */
export interface WindowsSandboxReceipt {
  readonly digest: string
  readonly sandboxId: string
  readonly outcome: 'completed' | 'cancelled' | 'failed'
  readonly started: true
  readonly stopped: true
}

export interface WindowsSandboxEvidence
  extends Pick<
    WindowsSandboxSummary,
    'backend' | 'attemptId' | 'configSha256' | 'snapshotSha256' | 'policy'
  > {
  readonly sandboxId: string
  readonly stopped: true
}

export type WindowsSandboxCheck =
  | { readonly verified: false; readonly reason: 'sandbox-id' | 'receipt' | 'evidence' }
  | { readonly verified: true; readonly outcome: WindowsSandboxReceipt['outcome'] }

export interface WindowsSandboxPlan {
  /** Local XML, including the path. Never attach this to a shareable receipt. */
  readonly configuration: string
  readonly summary: WindowsSandboxSummary
  readonly verifyReceipt: (sandboxId: string, receipt: unknown, evidence: unknown) => WindowsSandboxCheck
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

// Accept only exact, plain data records. Don't read properties through caller-supplied accessors.
function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (Reflect.ownKeys(value).length !== keys.length) return false
  return keys.every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    return field?.enumerable === true && Object.hasOwn(field, 'value')
  })
}

function matches(expected: object, value: unknown): boolean {
  return (
    record(value, Object.keys(expected)) &&
    Object.entries(expected).every(([key, item]) =>
      typeof item === 'object' ? matches(item, value[key]) : item === value[key],
    )
  )
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/[\p{Cc}\p{Cs}]/u.test(value)
}

// Lexical XML input checks only. The host pins the directory, contents and actual volume.
function snapshotPath(path: unknown): path is string {
  if (typeof path !== 'string' || !/^[A-Za-z]:\\/.test(path) || path.length > 259) return false
  return path
    .slice(3)
    .split('\\')
    .every(
      (part) =>
        part.length > 0 &&
        !/[\p{Cc}\p{Cs}\ufffe\uffff<>:"/|?*%]/u.test(part) &&
        !/[. ]$/.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part),
    )
}

function configuration(hostFolder: string): string {
  return [
    '<Configuration>',
    ...Object.entries(controls).map(([name, setting]) => `  <${name}>${setting}</${name}>`),
    '  <MappedFolders>',
    '    <MappedFolder>',
    `      <HostFolder>${hostFolder.replaceAll('&', '&amp;')}</HostFolder>`,
    `      <SandboxFolder>${sandboxFolder}</SandboxFolder>`,
    '      <ReadOnly>true</ReadOnly>',
    '    </MappedFolder>',
    '  </MappedFolders>',
    '</Configuration>',
  ].join('\n')
}

function check(
  summary: WindowsSandboxSummary,
  sandboxId: string,
  receipt: unknown,
  evidence: unknown,
): WindowsSandboxCheck {
  if (
    typeof sandboxId !== 'string' ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sandboxId) ||
    sandboxId === '00000000-0000-0000-0000-000000000000'
  )
    return { verified: false, reason: 'sandbox-id' }

  const { digest, attemptId, backend, configSha256, snapshotSha256, policy } = summary
  if (
    !record(receipt, ['digest', 'sandboxId', 'outcome', 'started', 'stopped']) ||
    receipt.digest !== digest ||
    receipt.sandboxId !== sandboxId ||
    receipt.started !== true ||
    receipt.stopped !== true
  )
    return { verified: false, reason: 'receipt' }
  const { outcome } = receipt
  if (outcome !== 'completed' && outcome !== 'cancelled' && outcome !== 'failed')
    return { verified: false, reason: 'receipt' }

  const expected: WindowsSandboxEvidence = {
    backend,
    attemptId,
    sandboxId,
    configSha256,
    snapshotSha256,
    policy,
    stopped: true,
  }
  return matches(expected, evidence) ? { verified: true, outcome } : { verified: false, reason: 'evidence' }
}

/** Prepare a fresh, single-attempt contract. Does not consult or authorize a local backend. */
export function createWindowsSandboxPlan(request: WindowsSandboxRequest): WindowsSandboxPlan {
  if (!record(request, ['scope', 'sessionId', 'birth', 'hostFolder', 'snapshotSha256']))
    throw new TypeError('Invalid Windows Sandbox request')
  const { scope, sessionId, birth, hostFolder, snapshotSha256 } = request
  if (
    ![scope, sessionId, birth].every(identifier) ||
    typeof snapshotSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(snapshotSha256)
  )
    throw new TypeError('Invalid Windows Sandbox identity')
  if (!snapshotPath(hostFolder)) throw new TypeError('Invalid Windows Sandbox snapshot path')

  const xml = configuration(hostFolder)
  const policy: WindowsSandboxPolicy = Object.freeze({
    controls,
    mappedFolderCount: 1,
    hostFolderSha256: sha256(hostFolder),
    sandboxFolder,
    readOnly: true,
    logonCommand: false,
  })
  const selection = {
    backend: 'windows-sandbox',
    attemptId: randomUUID(),
    scope,
    sessionId,
    birth,
    snapshotSha256,
    configSha256: sha256(xml),
    policy,
  } as const
  const summary = Object.freeze({ ...selection, digest: sha256(JSON.stringify(selection)) })
  const verifyReceipt: WindowsSandboxPlan['verifyReceipt'] = (sandboxId, receipt, evidence) =>
    Object.freeze(check(summary, sandboxId, receipt, evidence))
  return Object.freeze({ configuration: xml, summary, verifyReceipt })
}

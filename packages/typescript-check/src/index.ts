import { addAbortListener } from 'node:events'
import { isAbsolute, win32 } from 'node:path'
import { MessageChannel, Worker } from 'node:worker_threads'
import type { ScriptElementKind } from 'typescript'
import type { ReferenceQuery, RenameQuery, SnapshotReply, WorkerInput, WorkerReceipt } from './worker.ts'
export { selectTypeScriptProjects } from './project-selection.ts'

export interface TypeScriptBlobSink {
  begin(path: string, version: string, size: number): void
  data(chunk: Uint8Array): void
  end(): void
  done(): boolean
}

export interface TypeScriptSnapshot {
  readonly revision: string
  readonly files: ReadonlySet<string>
  readonly unsupported: ReadonlySet<string>
  readonly skippedNames?: number
  visit(paths: string[], sink: TypeScriptBlobSink, signal: AbortSignal): Promise<void>
}

export type TypeScriptCheckStage = 'snapshot' | 'checking'

export interface TypeScriptCheckStageDetail {
  workerThreadId: number
}

export interface TypeScriptCheckOptions {
  source: TypeScriptSnapshot
  workspace: string
  project?: string
  signal: AbortSignal
  onStage?: (stage: TypeScriptCheckStage, detail?: TypeScriptCheckStageDetail) => void
}

export interface TypeScriptDiagnostic {
  code: number
  category: 'error' | 'warning' | 'suggestion' | 'message'
  message: string
  file?: string
  line?: number
  column?: number
}

export interface TypeScriptCheckIssue {
  code: 'input' | 'snapshot' | 'unsupported' | 'dependency' | 'worker'
  message: string
  file?: string
}

export interface TypeScriptProjectReceipt {
  config: string
  references: string[]
  checked: boolean
  checkedFiles: number
}

export interface TypeScriptWorkerReceipt {
  threadId: number
  exitCode: number
}

export interface TypeScriptDependencyInventory {
  fileCount: number
  sha256: string
}

export interface TypeScriptCheckReceipt {
  status: 'completed' | 'aborted' | 'blocked'
  ok: boolean
  revision: string
  config: string
  compilerVersion: string
  checkedFiles: number
  projects: TypeScriptProjectReceipt[]
  diagnostics: TypeScriptDiagnostic[]
  issues: TypeScriptCheckIssue[]
  worker?: TypeScriptWorkerReceipt
  dependencies?: TypeScriptDependencyInventory
}

export interface TypeScriptReferencesOptions extends TypeScriptCheckOptions {
  file: string
  line: number
  column: number
  includeDeclaration: boolean
}

export interface TypeScriptReferenceLocation {
  path: string
  line: number
  column: number
  endLine: number
  endColumn: number
}

interface TypeScriptReferencesReceiptBase {
  revision: string
  config: string
  compilerVersion: string
  locations: TypeScriptReferenceLocation[]
  issues: TypeScriptCheckIssue[]
  dependencies?: TypeScriptDependencyInventory
  worker?: TypeScriptWorkerReceipt
}

export type TypeScriptReferencesReceipt = TypeScriptReferencesReceiptBase &
  (
    | { status: 'completed'; projects: TypeScriptProjectReceipt[]; checkedFiles: number }
    | { status: 'blocked' | 'aborted'; projects?: TypeScriptProjectReceipt[]; checkedFiles?: number }
  )

export interface TypeScriptRenameOptions extends TypeScriptCheckOptions {
  file: string
  line: number
  column: number
  newName: string
}

export interface TypeScriptRenameEdit extends TypeScriptReferenceLocation {
  oldText: string
  newText: string
}

export type TypeScriptRenameWarningCode = 'exported-name' | 'runtime-name'

interface TypeScriptRenameReceiptBase extends Omit<TypeScriptReferencesReceiptBase, 'locations'> {
  edits: TypeScriptRenameEdit[]
  oldName?: string
  newName: string
}

export type TypeScriptRenameReceipt = TypeScriptRenameReceiptBase &
  (
    | {
        status: 'completed'
        projects: TypeScriptProjectReceipt[]
        checkedFiles: number
        baselineErrorCount?: number
        symbolKind: ScriptElementKind
        exportedDeclaration?: true
        warningCodes: TypeScriptRenameWarningCode[]
      }
    | { status: 'blocked' | 'aborted'; projects?: TypeScriptProjectReceipt[]; checkedFiles?: number }
  )

export const TYPESCRIPT_VERSION = '5.9.3'
const MAX_FILE = 16 * 1024 * 1024
const MAX_SNAPSHOT = 128 * 1024 * 1024
export const TYPESCRIPT_SNAPSHOT_LIMITS = Object.freeze({ fileBytes: MAX_FILE, totalBytes: MAX_SNAPSHOT })

function isSnapshotPath(path: string): boolean {
  return (
    !/[\\:\x00]/.test(path) &&
    path
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
  )
}

function projectPath(project = 'tsconfig.json'): string {
  if (isAbsolute(project) || win32.isAbsolute(project)) return project
  const path = project.replaceAll('\\', '/').replace(/^(?:\.\/)+|\/$/g, '')
  return path === '' || path === '.' ? 'tsconfig.json' : path
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function notifySnapshot(signal: AbortSignal, onStage: NonNullable<TypeScriptCheckOptions['onStage']>) {
  let subscription: ReturnType<typeof addAbortListener> | undefined
  const cancelled = new Promise<never>((_resolve, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason))
  })
  const notified = Promise.resolve().then(() => {
    signal.throwIfAborted()
    return onStage('snapshot')
  })
  try {
    await Promise.race([notified, cancelled])
  } finally {
    subscription?.[Symbol.dispose]()
  }
}

function snapshotReader(source: TypeScriptSnapshot, files: Set<string>, signal: AbortSignal) {
  let total = 0
  return async (paths: string[]) => {
    signal.throwIfAborted()
    const pending = new Set(paths)
    if (pending.size !== paths.length || paths.some((path) => !files.has(path))) {
      throw new Error('The worker requested blobs outside the captured snapshot.')
    }
    const blobs = new Map<string, Uint8Array<ArrayBuffer>>()
    let active: { path: string; bytes: Uint8Array<ArrayBuffer>; offset: number } | undefined
    await source.visit(
      paths,
      {
        begin(path, _version, size) {
          signal.throwIfAborted()
          if (active || !pending.delete(path) || !Number.isSafeInteger(size) || size < 0) {
            throw new Error('The snapshot delivered an unexpected blob.')
          }
          total += size
          if (size > MAX_FILE || total > MAX_SNAPSHOT) {
            throw new Error(
              'Requested compiler inputs exceed the snapshot limit (16 MiB per file, 128 MiB total).',
            )
          }
          active = { path, bytes: new Uint8Array(size), offset: 0 }
        },
        data(chunk) {
          signal.throwIfAborted()
          if (!active || active.offset + chunk.byteLength > active.bytes.byteLength) {
            throw new Error('The snapshot delivered an invalid blob size.')
          }
          active.bytes.set(chunk, active.offset)
          active.offset += chunk.byteLength
        },
        end() {
          signal.throwIfAborted()
          if (!active || active.offset !== active.bytes.byteLength) {
            throw new Error('The snapshot delivered an incomplete blob.')
          }
          blobs.set(active.path, active.bytes)
          active = undefined
        },
        done: () => signal.aborted,
      },
      signal,
    )
    signal.throwIfAborted()
    if (active || pending.size) throw new Error('The snapshot did not finish delivering the requested blobs.')
    return blobs
  }
}

type WorkerOutcome = {
  worker: TypeScriptWorkerReceipt
  result?: WorkerReceipt
  issue?: TypeScriptCheckIssue
}

async function runWorker(
  input: Omit<WorkerInput, 'readPort' | 'wake'>,
  source: TypeScriptSnapshot,
  signal: AbortSignal,
  onStage?: TypeScriptCheckOptions['onStage'],
): Promise<WorkerOutcome> {
  signal.throwIfAborted()
  const { port1, port2 } = new MessageChannel()
  // The worker uses index 0 for synchronous compiler reads and 1 as its start gate.
  const wake = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT))
  const entry = import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js'
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  let worker: Worker
  try {
    worker = new Worker(new URL(entry, import.meta.url), {
      workerData: { ...input, readPort: port2, wake } satisfies WorkerInput,
      transferList: [port2],
      execArgv: [],
      env,
    })
  } catch (error) {
    port1.close()
    port2.close()
    throw error
  }

  const threadId = worker.threadId
  const controller = new AbortController()
  const read = snapshotReader(source, input.files, controller.signal)
  let pending: Promise<void> | undefined
  let termination: Promise<number> | undefined
  let result: WorkerReceipt | undefined
  let issue: TypeScriptCheckIssue | undefined

  function fail(code: TypeScriptCheckIssue['code'], error: unknown) {
    issue ??= { code, message: messageOf(error) }
  }

  function stop() {
    controller.abort(signal.reason)
    termination ??= worker.terminate().catch((error) => {
      fail('worker', error)
      return -1
    })
  }

  async function serve(paths: string[]) {
    let reply: SnapshotReply
    try {
      const blobs = await read(paths)
      reply = { blobs }
    } catch (error) {
      if (controller.signal.aborted) return
      fail('snapshot', error)
      reply = { error: messageOf(error) }
    }
    if (controller.signal.aborted) return
    port1.postMessage(
      reply,
      'blobs' in reply ? Array.from(reply.blobs.values(), (bytes) => bytes.buffer) : [],
    )
    Atomics.store(wake, 0, 1)
    Atomics.notify(wake, 0)
  }

  function transportFailure(error: unknown) {
    fail('worker', error)
    stop()
  }

  async function start() {
    try {
      await onStage?.('checking', { workerThreadId: threadId })
    } catch (error) {
      if (!controller.signal.aborted) transportFailure(error)
      return
    }
    if (controller.signal.aborted) return
    Atomics.store(wake, 1, 1)
    Atomics.notify(wake, 1)
  }

  const exited = new Promise<number>((resolve) => worker.once('exit', resolve))
  worker.on('error', (error) => fail('worker', error))
  worker.on('messageerror', transportFailure)
  worker.on('message', (message: 'checking' | WorkerReceipt) => {
    if (controller.signal.aborted) return
    if (message === 'checking') void start()
    else result = message
  })
  port1.on('messageerror', transportFailure)
  port1.on('message', (paths: string[]) => {
    if (controller.signal.aborted) return
    pending = serve(paths).catch(transportFailure)
  })
  const cancellation = addAbortListener(signal, stop)
  if (signal.aborted) stop()

  const exitCode = await exited
  cancellation[Symbol.dispose]()
  controller.abort()
  port1.close()
  await pending
  await termination

  if (!issue && (exitCode !== 0 || !result)) {
    fail(
      'worker',
      new Error('TypeScript worker exited without a successful result exchange (code ' + exitCode + ').'),
    )
  }
  return { worker: { threadId, exitCode }, result, issue }
}

function runSnapshot(options: TypeScriptCheckOptions): Promise<TypeScriptCheckReceipt>
function runSnapshot(
  options: TypeScriptCheckOptions,
  references: ReferenceQuery,
): Promise<TypeScriptReferencesReceipt>
function runSnapshot(options: TypeScriptCheckOptions, query: RenameQuery): Promise<TypeScriptRenameReceipt>
async function runSnapshot(
  { source, workspace, project, signal, onStage }: TypeScriptCheckOptions,
  query?: ReferenceQuery | RenameQuery,
): Promise<WorkerReceipt> {
  const references = query && 'includeDeclaration' in query ? query : undefined
  const rename = query && 'newName' in query ? query : undefined
  const config = projectPath(project)
  const revision = source.revision
  const base = {
    revision,
    config,
    compilerVersion: TYPESCRIPT_VERSION,
  }
  function stopped(
    status: 'aborted' | 'blocked',
    issues: TypeScriptCheckIssue[],
    worker?: TypeScriptWorkerReceipt,
  ): WorkerReceipt {
    const receipt = { ...base, status, issues, ...(worker && { worker }) }
    if (rename) return { ...receipt, edits: [], newName: rename.newName }
    return references
      ? { ...receipt, locations: [] }
      : { ...receipt, ok: false, checkedFiles: 0, projects: [], diagnostics: [] }
  }
  let phase: TypeScriptCheckIssue['code'] = 'input'
  try {
    signal.throwIfAborted()
    if (!revision || !isAbsolute(workspace) || !isSnapshotPath(config)) {
      throw new Error(
        'Provide a captured revision, an absolute workspace, and a workspace-relative config path.',
      )
    }
    if (
      query &&
      (typeof query.file !== 'string' ||
        !isSnapshotPath(query.file) ||
        !Number.isSafeInteger(query.line) ||
        query.line < 1 ||
        !Number.isSafeInteger(query.column) ||
        query.column < 1 ||
        (references && typeof references.includeDeclaration !== 'boolean') ||
        (rename && typeof rename.newName !== 'string'))
    ) {
      throw new Error(
        rename
          ? 'Provide a workspace-relative snapshot file, positive integer line and column, and a string newName.'
          : 'Provide a workspace-relative snapshot file, positive integer line and column, and boolean includeDeclaration.',
      )
    }
    phase = 'snapshot'
    if (onStage) await notifySnapshot(signal, onStage)
    signal.throwIfAborted()
    const files = new Set(source.files)
    const unsupported = [...source.unsupported]
    if (
      source.skippedNames ||
      !Array.from(files).every(isSnapshotPath) ||
      !unsupported.every(isSnapshotPath)
    ) {
      throw new Error('The snapshot contains names that cannot be represented by the compiler host.')
    }
    if (query) {
      const special = unsupported.includes(query.file)
      if (special || !files.has(query.file)) {
        return stopped('blocked', [
          {
            code: special ? 'unsupported' : 'input',
            file: query.file,
            message: special
              ? 'The query file is a Git symlink or submodule.'
              : 'The query file is absent from the captured snapshot.',
          },
        ])
      }
    }
    phase = 'worker'
    const outcome = await runWorker(
      { files, unsupported, workspace, project: config, revision, references, rename },
      source,
      signal,
      onStage,
    )
    if (signal.aborted) return stopped('aborted', [], outcome.worker)
    if (outcome.issue) return stopped('blocked', [outcome.issue], outcome.worker)
    if (
      !outcome.result ||
      'locations' in outcome.result !== Boolean(references) ||
      'edits' in outcome.result !== Boolean(rename)
    ) {
      return stopped(
        'blocked',
        [
          {
            code: 'worker',
            message: 'The TypeScript worker did not return the expected receipt.',
          },
        ],
        outcome.worker,
      )
    }
    return { ...outcome.result, worker: outcome.worker }
  } catch (error) {
    if (signal.aborted) return stopped('aborted', [])
    return stopped('blocked', [{ code: phase, message: messageOf(error) }])
  }
}

export function checkTypeScript(options: TypeScriptCheckOptions): Promise<TypeScriptCheckReceipt> {
  return runSnapshot(options)
}

export function findTypeScriptReferences({
  file,
  line,
  column,
  includeDeclaration,
  ...options
}: TypeScriptReferencesOptions): Promise<TypeScriptReferencesReceipt> {
  return runSnapshot(options, { file, line, column, includeDeclaration })
}

export function planTypeScriptRename({
  file,
  line,
  column,
  newName,
  ...options
}: TypeScriptRenameOptions): Promise<TypeScriptRenameReceipt> {
  return runSnapshot(options, { file, line, column, newName })
}

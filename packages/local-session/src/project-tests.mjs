import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, lstat, realpath, rm, link, unlink, open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { assessRuntime } from '@ih-neo/workspace-runtime'
import { inspectTestScripts, identifyTestInputs, testInputFingerprint } from '@ih-neo/test-catalog'
import { exportTestSource, importTestDependencies } from '@ih-neo/test-artifacts'
import {
  runVitestVerification,
  supportsVitestVersion,
  VITEST_ARCHIVE_LIMITS,
} from '@ih-neo/proposal-verifier'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const hex = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const runtimeKey = (selection, digest, distribution) =>
  sha(['test-runtime/v1', selection.source, selection.revision, digest, distribution])
const oid = (v) => typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)
const pkg = (v) =>
  v === '.' ||
  (typeof v === 'string' &&
    v
      .split('/')
      .every(
        (p) =>
          p &&
          p !== '.' &&
          p !== '..' &&
          p.toLowerCase() !== '.git' &&
          p.toLowerCase() !== 'node_modules' &&
          !/[\\:\x00-\x1f\x7f]/u.test(p),
      ))
const validId = (v) => typeof v === 'string' && /^[\w-]{1,128}$/.test(v)
const keys = (o, allowed) =>
  o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => allowed.includes(k))
const fail = (code, message) => {
  throw localFailure(code, message)
}
const issue = (e) =>
  typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(e.code) ? e.code : 'PROJECT_TEST_UNAVAILABLE'
const describe = (e) =>
  typeof e?.publicMessage === 'string'
    ? e.publicMessage
    : typeof e?.message === 'string'
      ? e.message.slice(0, 450)
      : '無法核對測試環境。'
const fields = (r) => ({
  id: r.id,
  bytes: r.bytes,
  entries: r.entries,
  vitestVersion: r.vitestVersion,
  packageDir: r.packageDir,
  entry: r.entry,
})
function validateRecord(r, dir) {
  if (
    !r ||
    !hex(r.id) ||
    !Number.isSafeInteger(r.bytes) ||
    r.bytes <= 0 ||
    !Number.isSafeInteger(r.entries) ||
    r.entries < 1 ||
    r.packageDir !== dir ||
    typeof r.entry !== 'string' ||
    typeof r.vitestVersion !== 'string'
  )
    fail('TEST_DEPENDENCY_RECORD_INVALID', '測試依賴收據不完整。')
  return r
}

// Only on an early refusal. Normal runs authenticate the exact bytes copied by the guest.
async function confirmArchive(file, record, signal) {
  try {
    const f = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const before = await f.stat({ bigint: true })
      if (!before.isFile() || before.size !== BigInt(record.bytes)) throw new Error()
      const hash = createHash('sha256')
      for await (const chunk of f.createReadStream({ autoClose: false, signal })) hash.update(chunk)
      const after = await lstat(file, { bigint: true })
      if (
        hash.digest('hex') !== record.id ||
        !after.isFile() ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.ctimeNs !== after.ctimeNs ||
        before.size !== after.size
      )
        fail('TEST_DEPENDENCY_CHANGED', '依賴快照內容已變更。請重新匯入。')
    } finally {
      await f.close()
    }
  } catch (e) {
    signal.throwIfAborted()
    if (e.publicMessage) throw e
    fail('TEST_DEPENDENCY_UNAVAILABLE', '無法核對已匯入的依賴快照。')
  }
}

function compatibility(record, target) {
  const result = assessRuntime(record.platformEvidence, target)
  const { state, conflicts } = result
  return {
    dependencyId: record.id,
    state,
    conflicts: conflicts.slice(0, 12),
    ...(conflicts.length > 12 && { more: conflicts.length - 12 }),
  }
}
export function projectTests({
  storage,
  root,
  cacheRoot,
  workspace,
  scope,
  assertWorkspace,
  owner,
  runtime,
}) {
  const location = cacheRoot ? path.resolve(cacheRoot, 'ih-neo-project-tests', scope) : root
  // A pending decision belongs to a single tool invocation, never to the whole session.
  const approvalPins = new WeakMap()
  async function approval(context, node, signal = context.signal) {
    const distribution = process.env.IH_NEO_WSL_DISTRO || 'Ubuntu'
    const selection = await runtime.status(node)
    try {
      const info = await runtime.resolve(selection, signal)
      signal.throwIfAborted()
      const key = runtimeKey(selection, info.sha256, distribution)
      approvalPins.set(context, { key })
      return { key, distribution, sha256: info.sha256, arch: info.arch }
    } catch (e) {
      context.signal.throwIfAborted()
      approvalPins.set(context, { error: e })
      return { issue: issue(e) }
    }
  }
  const images = path.join(location, 'images'),
    activeRoot = path.join(location, 'active')
  async function verifyCache() {
    if (!cacheRoot) return
    if (!path.isAbsolute(cacheRoot)) fail('TEST_CACHE_LOCATION', '測試快取需要專案外的絕對路徑。')
    let existing = cacheRoot
    for (;;) {
      try {
        existing = await realpath(existing)
        break
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
        const parent = path.dirname(existing)
        if (parent === existing) throw e
        existing = parent
      }
    }
    const rel = path.relative(workspace, existing)
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
      fail('TEST_CACHE_IN_WORKSPACE', '請選擇專案外的測試快取位置。')
  }
  let index
  function ledger(dir, fingerprint) {
    const id = sha(['test-dependencies/v1', scope, dir, fingerprint])
    return featureJournal(storage, path.join(root, 'registrations'), id, {
      kind: 'ih-neo/test-dependencies',
      schema: 1,
      scope,
      packageDir: dir,
      fingerprint,
    })
  }
  async function inspect(o, revision, signal) {
    if (!oid(revision)) fail('VERIFY_REVISION_REQUIRED', '請提供完整的 Git 提案提交。')
    if (index?.birth === o.birth && index.revision === revision) {
      await o.proposal.fileSnapshot(signal, revision)
      return index
    }
    const source = await o.proposal.contentSource(signal, revision)
    if (source.revision !== revision || source.skippedNames)
      fail('TEST_SOURCE_UNCONFIRMED', '無法完整列出該提交的依賴來源。')
    const inputs = identifyTestInputs(source.files).map((p) => ({ path: p, oid: source.metadata(p).oid }))
    const packageDirs = inputs
      .filter((i) => i.path === 'package.json' || i.path.endsWith('/package.json'))
      .map((i) => (i.path === 'package.json' ? '.' : i.path.slice(0, -13)))
    packageDirs.sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a < b ? -1 : a > b ? 1 : 0))
    const result = {
      birth: o.birth,
      revision,
      source,
      inputs,
      fingerprint: testInputFingerprint(inputs),
      packageDirs,
    }
    signal.throwIfAborted()
    index = result
    return result
  }
  async function manifest(ix, dir, signal) {
    if (!pkg(dir)) fail('TEST_PACKAGE_INVALID', '請選擇提交中的套件目錄。')
    const file = (dir === '.' ? '' : dir + '/') + 'package.json'
    if (!ix.source.files.has(file)) fail('TEST_PACKAGE_MISSING', '該提交沒有這個套件的 package.json。')
    const chunks = []
    await ix.source.visit(
      [file],
      {
        done: () => false,
        begin(name, version, len) {
          if (name !== file || version !== ix.source.metadata(file).oid)
            fail('TEST_MANIFEST_INVALID', '無法核對套件清單。')
        },
        data(v) {
          chunks.push(Buffer.from(v))
        },
        end() {},
      },
      signal,
    )
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    return inspectTestScripts(text, dir)
  }
  async function known(dir, fingerprint) {
    const rows = await ledger(dir, fingerprint).read((rows, decode) => {
      const latest = new Map()
      for (const row of rows) {
        const record = validateRecord(decode(row), dir)
        latest.set(record.id, record)
      }
      return [...latest.values()]
    })
    const seen = await Promise.all(
      rows.map(async (r) => {
        try {
          const s = await lstat(path.join(images, r.id + '.tar'))
          return s.isFile() && s.size === r.bytes ? r : undefined
        } catch (e) {
          if (e.code === 'ENOENT') return
          throw e
        }
      }),
    )
    return seen.filter(Boolean)
  }
  async function evict(id, args, signal) {
    await verifyCache()
    if (
      !keys(args, ['revision', 'packageDir', 'dependencyId']) ||
      !oid(args.revision) ||
      !pkg(args.packageDir) ||
      !hex(args.dependencyId)
    )
      fail('INVALID_PROJECT_TEST', '請指定要移除的依賴快照。')
    const o = await scopeFor(id),
      ix = await inspect(o, args.revision, signal)
    const rows = await ledger(args.packageDir, ix.fingerprint).read((rows, decode) =>
      rows.map((row) => validateRecord(decode(row), args.packageDir)),
    )
    if (!rows.some((r) => r.id === args.dependencyId))
      fail('TEST_DEPENDENCIES_REQUIRED', '這份提交沒有相符的依賴紀錄。')
    await scopeFor(id, o)
    signal.throwIfAborted()
    const f = path.join(images, args.dependencyId + '.tar')
    try {
      const s = await lstat(f)
      if (!s.isFile()) fail('TEST_DEPENDENCY_RECORD_INVALID', '快照檔案無法核對。')
      await unlink(f)
      return { id: args.dependencyId, removed: true, archiveBytes: s.size, otherLinks: s.nlink > 1 }
    } catch (e) {
      if (e.code === 'ENOENT') return { id: args.dependencyId, removed: false, archiveBytes: 0 }
      throw e
    }
  }
  async function scopeFor(id, original) {
    await assertWorkspace()
    const o = await owner(id)
    if (!o?.proposal || (original && original.birth !== o.birth))
      fail('NO_PROPOSAL', '請先開啟原來的 Git 提案會話。')
    return o
  }
  /** @param {string} id @param {{revision?:string,packageDir?:string,search?:string,cursor?:string,view?:'packages'}} args @param {AbortSignal} signal @param {string} [node] @param {{birth:string}} [original] */
  async function list(id, args = {}, signal, node, original) {
    if (
      !keys(args, ['revision', 'packageDir', 'search', 'cursor', 'view']) ||
      (args.view !== undefined && args.view !== 'packages') ||
      (args.search !== undefined && typeof args.search !== 'string') ||
      (args.packageDir !== undefined && !pkg(args.packageDir))
    )
      fail('INVALID_TEST_CATALOG', '請選擇套件目錄或篩選名稱。')
    const o = await scopeFor(id, original),
      revision = args.revision ?? (await o.proposal.status()).revision
    const ix = await inspect(o, revision, signal),
      dir = args.packageDir ?? '.',
      search = args.search?.trim().toLowerCase() ?? '',
      all = search ? ix.packageDirs.filter((p) => p.toLowerCase().includes(search)) : ix.packageDirs
    const k = sha([scope, o.birth, revision, search]),
      offset = args.cursor == null ? 0 : Number(/^p1\.([1-9]\d*)\.[0-9a-f]{64}$/.exec(args.cursor)?.[1])
    if (
      !Number.isSafeInteger(offset) ||
      offset % 24 ||
      (offset && offset >= all.length) ||
      (args.cursor ?? null) !== (offset ? 'p1.' + offset + '.' + k : null)
    )
      fail('INVALID_TEST_CURSOR', '套件清單分頁與該提交不符。')
    const items = all.slice(offset, offset + 24)
    const pagination = {
      packages: items,
      totalPackages: all.length,
      start: offset,
      nextCursor: offset + items.length < all.length ? 'p1.' + (offset + items.length) + '.' + k : null,
    }
    if (args.view === 'packages') {
      await scopeFor(id, o)
      signal.throwIfAborted()
      return { revision, ...pagination }
    }
    const selected = ix.packageDirs.includes(dir) ? await manifest(ix, dir, signal) : null
    if (args.packageDir !== undefined && !selected) fail('TEST_PACKAGE_MISSING', '該提交沒有這個套件。')
    let prepared = [],
      cacheIssue
    if (selected)
      try {
        await verifyCache()
        prepared = await known(dir, ix.fingerprint)
      } catch (e) {
        if (!['TEST_CACHE_IN_WORKSPACE', 'TEST_CACHE_LOCATION'].includes(e.code)) throw e
        cacheIssue = e.code
      }
    const selection = await runtime.status(node)
    const distribution = process.env.IH_NEO_WSL_DISTRO || 'Ubuntu'
    let target = { platform: 'linux', arch: null },
      runtimeIssue,
      profile,
      binding
    if (selection.configured) {
      try {
        const info = await runtime.resolve(selection, signal)
        binding = runtimeKey(selection, info.sha256, distribution)
        profile = runtime.observed(selection, info.sha256, distribution)
        target = {
          platform: 'linux',
          arch: info.arch,
          machine: info.machine,
          ...(profile && { libc: profile.libc }),
        }
      } catch (e) {
        signal.throwIfAborted()
        runtimeIssue = issue(e)
      }
    }
    await scopeFor(id, o)
    signal.throwIfAborted()
    return {
      revision,
      inputFingerprint: ix.fingerprint,
      packageDir: dir,
      package: selected,
      dependencies: prepared.map(fields),
      compatibility: prepared.map((record) => compatibility(record, target)),
      runtimeConfigured: selection.configured,
      runtimeTarget: target,
      ...(binding && { runtimeKey: binding }),
      ...(profile && { runtimeProfile: profile }),
      ...(runtimeIssue && { runtimeIssue }),
      ...(cacheIssue && { cacheIssue }),
      ...pagination,
    }
  }
  /**
   * @param {string} id
   * @param {{operationId:string,revision:string,packageDir:string,script?:string,dependencyId?:string,installRoot?:string,timeoutMs?:number,runtimeKey?:string}} intent
   * @param {ReturnType<typeof import('./jobs.mjs').createWorkspaceJobs>} jobs
   * @param {AbortSignal} signal
   * @param {{prepare?:boolean,node?:string,distribution?:string,parentCall?:{inputId:string,start:number,request:number,callId:string},original?:{birth:string,proposal:object}}} [options]
   */
  async function start(
    id,
    intent,
    jobs,
    signal,
    {
      prepare = false,
      node,
      distribution = process.env.IH_NEO_WSL_DISTRO || 'Ubuntu',
      parentCall,
      original,
    } = {},
  ) {
    const allowed = prepare
      ? ['operationId', 'revision', 'packageDir', 'installRoot']
      : ['operationId', 'revision', 'packageDir', 'script', 'dependencyId', 'timeoutMs', 'runtimeKey']
    if (
      !keys(intent, allowed) ||
      !validId(intent.operationId) ||
      !oid(intent.revision) ||
      !pkg(intent.packageDir) ||
      (prepare
        ? typeof intent.installRoot !== 'string' || !path.isAbsolute(intent.installRoot)
        : !hex(intent.dependencyId) ||
          (intent.runtimeKey !== undefined && !hex(intent.runtimeKey)) ||
          typeof intent.script !== 'string' ||
          !intent.script ||
          (intent.timeoutMs !== undefined &&
            (!Number.isSafeInteger(intent.timeoutMs) || intent.timeoutMs <= 0)))
    )
      fail('INVALID_PROJECT_TEST', '請指定原始提交、套件與完整的測試選擇。')
    const o = await scopeFor(id, original),
      { packageDir: dir, revision, operationId } = intent
    const selected = prepare ? null : await runtime.status(node)
    // An explicit launcher override has no journal entry. Bind the observed digest before
    // assigning the job so changing the bytes at that path cannot replay a previous run.
    let overrideError
    if (selected?.source === 'launch') {
      try {
        const info = await runtime.resolve(selected, signal)
        selected.sha256 = info.sha256
      } catch (e) {
        signal.throwIfAborted()
        overrideError = e
      }
    }
    if (
      !prepare &&
      intent.runtimeKey !== undefined &&
      (!selected.sha256 || intent.runtimeKey !== runtimeKey(selected, selected.sha256, distribution))
    )
      fail('TEST_RUNTIME_REVISION_CHANGED', '測試環境已變更。請重新讀取測試指令並確認執行環境。')
    const origin = {
      trigger: 'project-test',
      kind: prepare ? 'prepare_test_dependencies' : 'verify_project_tests',
      sessionId: id,
      birth: o.birth,
      operationId,
      revision,
      packageDir: dir,
      requestDigest: sha(
        prepare
          ? ['import', revision, dir, path.resolve(intent.installRoot)]
          : [
              'run',
              revision,
              dir,
              intent.script,
              intent.dependencyId,
              intent.timeoutMs ?? null,
              node ? sha(path.resolve(node)) : null,
              distribution,
            ],
      ),
      ...(!prepare && { runtimeSha256: selected.sha256 }),
      ...(!prepare && { dependencyId: intent.dependencyId, script: intent.script }),
      ...(parentCall && { parentCall }),
    }
    return jobs.start(
      origin,
      async (lifetime, stage, { id: jobId }) => {
        let scratch,
          idOnDisk,
          launched = false
        try {
          await verifyCache()
          await stage('preparing')
          const ix = await inspect(o, revision, lifetime),
            p = await manifest(ix, dir, lifetime)
          if (prepare) {
            await stage('running')
            if (!p.scripts.some((s) => s.supported))
              fail('TEST_RECIPE_UNSUPPORTED', '這個套件沒有可獨立執行的 Vitest 測試指令。')
            const r = await importTestDependencies({
              maxBytes: VITEST_ARCHIVE_LIMITS.dependencyBytes,
              collectPlatformEvidence: true,
              acceptRunner: ({ vitestVersion }) => {
                if (!supportsVitestVersion(vitestVersion))
                  fail('VERIFY_VITEST_VERSION', '已安裝的 Vitest 版本不支援此測試方式。')
              },
              installRoot: intent.installRoot,
              packageDir: dir,
              inputs: ix.inputs,
              directory: images,
              signal: lifetime,
            })
            if (path.resolve(r.file) !== path.resolve(images, r.sha256 + '.tar'))
              fail('TEST_DEPENDENCY_RECORD_INVALID', '匯入結果與依賴識別不符。')
            const record = validateRecord(
              {
                id: r.sha256,
                bytes: r.bytes,
                entries: r.entries,
                vitestVersion: r.vitestVersion,
                entry: r.entry,
                packageDir: dir,
                platformEvidence: r.platformEvidence,
              },
              dir,
            )
            await ledger(dir, ix.fingerprint).change(
              (rows, decode) => {
                if (
                  rows.some((v) => {
                    const old = validateRecord(decode(v), dir)
                    return old.id === record.id && old.platformEvidence?.schema === 1
                  })
                )
                  return
                return record
              },
              async () => {
                lifetime.throwIfAborted()
                await scopeFor(id, o)
              },
            )
            return {
              status: 'completed',
              result: { dependency: fields(record), inputFingerprint: ix.fingerprint, revision },
            }
          }
          const script = p.scripts.find((s) => s.name === intent.script)
          if (!script?.supported)
            fail('TEST_RECIPE_UNSUPPORTED', script?.reason ?? '這個提交沒有該項可執行的測試指令。')
          if (script.config && !ix.source.files.has(path.posix.join(dir, script.config)))
            fail('TEST_CONFIG_MISSING', '指定的 Vitest 設定檔不在這份 Git 提交中。')
          const record = (await known(dir, ix.fingerprint)).find((d) => d.id === intent.dependencyId)
          if (!record) fail('TEST_DEPENDENCIES_REQUIRED', '這份提交的套件與鎖檔沒有相符的已匯入依賴。')
          if (overrideError) throw overrideError
          const executable = await runtime.resolve(selected, lifetime)
          const assessment = assessRuntime(record.platformEvidence, executable)
          await mkdir(activeRoot, { recursive: true })
          scratch = path.join(activeRoot, 'run-' + randomUUID())
          await mkdir(scratch, { mode: 0o700 })
          idOnDisk = await lstat(scratch, { bigint: true })
          const borrowed = path.join(scratch, 'dependencies.tar')
          try {
            await link(path.join(images, record.id + '.tar'), borrowed)
          } catch (e) {
            if (e.code === 'ENOENT') fail('TEST_DEPENDENCIES_REQUIRED', '選定的依賴已從快取移除。')
            throw e
          }
          if (assessment.state === 'incompatible') {
            await confirmArchive(borrowed, record, lifetime)
            const first = assessment.conflicts[0]
            fail(
              'TEST_DEPENDENCY_PLATFORM_MISMATCH',
              first.name +
                ' 的 ' +
                first.field +
                ' 與 Linux' +
                (executable.arch ? ' ' + executable.arch : '') +
                ' 不相容。請匯入適用於此環境的依賴。',
            )
          }
          const source = await exportTestSource({
            source: ix.source,
            directory: scratch,
            signal: lifetime,
            maxBytes: VITEST_ARCHIVE_LIMITS.sourceBytes,
          })
          const observed = await runVitestVerification(
            {
              operationId: jobId,
              revision,
              node: executable.file,
              expectedRuntimeSha256: executable.sha256,
              ...(assessment.allowedLibc && { allowedLibc: assessment.allowedLibc }),
              workspace,
              distribution,
              source,
              dependencies: { file: borrowed, sha256: record.id, bytes: record.bytes },
              entry: record.entry,
              vitestVersion: record.vitestVersion,
              packageDir: dir,
              script: script.name,
              config: script.config ? path.posix.join(dir, script.config) : undefined,
              projects: script.projects,
              filters: script.filters,
              timeoutMs: intent.timeoutMs,
            },
            lifetime,
            (s, runId) => {
              if (s === 'launched') launched = true
              void stage(s === 'launched' ? 'running' : s, runId).catch(() => {})
            },
          )
          const result = {
            ...observed,
            inputFingerprint: ix.fingerprint,
            command: script.command,
            packageDir: dir,
            script: script.name,
          }
          if (
            !observed.launched &&
            !observed.stopRequested &&
            observed.verdict === 'unconfirmed' &&
            [
              'VERIFY_RUNTIME_LIBC_MISMATCH',
              'VERIFY_RUNTIME_PROBE_FAILED',
              'VERIFY_RUNTIME_CHANGED',
              'VERIFY_RUNTIME_FORMAT',
              'VERIFY_IMAGE_DIGEST_MISMATCH',
              'VERIFY_IMAGE_SIZE_MISMATCH',
              'VERIFY_ARCHIVE_CHANGED',
              'VERIFY_ARCHIVE_UNAVAILABLE',
            ].includes(observed.diagnostic)
          ) {
            const message =
              observed.diagnostic === 'VERIFY_RUNTIME_LIBC_MISMATCH'
                ? '執行環境的 libc 不符合必要依賴，請匯入相容的 Linux 依賴。'
                : '無法核對測試執行環境或快照，測試尚未啟動。'
            return {
              status: 'incomplete',
              code: observed.diagnostic,
              result: { ...result, stage: 'setup', message },
            }
          }
          if (Array.isArray(result.failures))
            result.failures = result.failures.map((f) => {
              const m = f.file && ix.source.metadata(f.file)
              return m ? { ...f, version: m.oid } : f
            })
          const status =
            {
              passed: 'passed',
              failed: 'failed',
              stopped: 'stopped',
              incomplete: 'incomplete',
              unconfirmed: 'unconfirmed',
              'no-tests': 'incomplete',
            }[result.verdict] ?? 'unconfirmed'
          const code = {
            failed: 'TESTS_FAILED',
            stopped: 'VERIFY_STOPPED',
            incomplete: 'VERIFY_INCOMPLETE',
            unconfirmed: 'VERIFY_UNCONFIRMED',
            'no-tests': 'VERIFY_NO_TESTS',
          }[result.verdict]
          return { status, result, code }
        } catch (e) {
          return lifetime.aborted
            ? { status: 'stopped', code: 'VERIFY_STOPPED', result: { launched } }
            : {
                status: prepare ? 'failed' : launched ? 'unconfirmed' : 'incomplete',
                result: {
                  launched,
                  ...(!prepare && !launched && { stage: 'setup' }),
                  message:
                    prepare &&
                    !e?.publicMessage &&
                    /^(EACCES|ENOENT|EPERM|ENOTDIR|ELOOP)$/.test(e?.code ?? '')
                      ? '無法在所選來源讀取完整的依賴，未建立快照。'
                      : describe(e),
                },
                code: issue(e),
              }
        } finally {
          if (scratch && idOnDisk) {
            const actual = await lstat(scratch, { bigint: true })
            if (
              actual.dev !== idOnDisk.dev ||
              actual.ino !== idOnDisk.ino ||
              !actual.isDirectory() ||
              path.dirname(await realpath(scratch)) !== (await realpath(activeRoot))
            )
              throw localFailure('VERIFY_CLEANUP_UNCONFIRMED', '無法核對本次測試暫存目錄。')
            await rm(scratch, { recursive: true, force: false, maxRetries: 3 })
          }
        }
      },
      signal,
    )
  }
  function tools({ id, original, jobs, node, distribution }) {
    let inspected
    const make = (name, description, properties, required, effect, fn) => ({
      deferred: true,
      requiresLiveAdmission: effect === 'execute',
      effect,
      definition: {
        name,
        description,
        inputSchema: { type: 'object', properties, required, additionalProperties: false },
      },
      async execute(args, ctx) {
        try {
          return { content: JSON.stringify(await fn(args, ctx)) }
        } catch (e) {
          ctx.signal.throwIfAborted()
          return { errorCode: issue(e), content: describe(e) }
        }
      },
    })
    const s = { type: 'string' }
    return [
      make(
        'list_project_tests',
        'Read the Vitest scripts declared in this Git proposal, their required setup and any operator-prepared dependency images. Set view=packages to discover package directories. No commands run.',
        { revision: s, packageDir: s, search: s, cursor: s, view: { type: 'string', enum: ['packages'] } },
        ['revision'],
        'read',
        async (a, c) => {
          const catalog = await list(id, a, c.signal, node, original)
          if (a.view !== 'packages') inspected = catalog.runtimeKey
          return catalog
        },
      ),
      ...(jobs
        ? [
            make(
              'start_project_tests',
              'Run one supported original Vitest script as an isolated offline background job at the observed Git revision. Use the exact packageDir, script, dependencyId and runtimeKey from list_project_tests. Only the terminal framework report and native receipt establish the result.',
              { revision: s, packageDir: s, script: s, dependencyId: s, runtimeKey: s },
              ['revision', 'packageDir', 'script', 'dependencyId'],
              'execute',
              (a, c) => {
                const approved = approvalPins.get(c)
                if (approved?.error) throw approved.error
                const key = a.runtimeKey ?? inspected ?? approved?.key
                if (approved && key !== approved.key)
                  fail('TEST_RUNTIME_REVISION_CHANGED', '核准的測試環境已變更，請重新讀取測試清單。')
                const parentCall = {
                  inputId: c.inputId,
                  start: c.start,
                  request: c.request,
                  callId: c.callId,
                }
                return start(id, { ...a, runtimeKey: key, operationId: sha(parentCall) }, jobs, c.signal, {
                  original,
                  node,
                  distribution,
                  parentCall,
                })
              },
            ),
          ]
        : []),
    ]
  }
  return { list, start, tools, runtime, evict, approval }
}

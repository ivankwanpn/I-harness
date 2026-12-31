// Copied to an empty npm project by probe-independent-packages. All imports resolve from that project.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const name = process.argv[2],
  api = await import('@ih-neo/' + name),
  signal = new AbortController().signal
const context = { sessionId: 'demo', inputId: 'one', start: 2, request: 3, callId: 'inspect', signal }
// These consumers need no writable project. ACP only needs an existing directory.
const readOnly = [
  'acp',
  'agent-preset',
  'agent-roles',
  'agent-team',
  'code-mode',
  'compaction',
  'computer-use',
  'computer-use-host',
  'computer-use-runtime',
  'computer-use-windows',
  'hooks',
  'http-transport',
  'image-validation',
  'managed-command',
  'mcp-authorization',
  'media',
  'model-catalog',
  'model-anthropic',
  'model-bedrock',
  'model-gemini',
  'model-openai-compatible',
  'model-openai-responses',
  'model-wire',
  'model-usage',
  'ptc-protocol',
  'ptc-quickjs',
  'responses-video',
  'runtime-install',
  'sdk',
  'session-title',
  'telemetry',
  'ui-language',
  'web-search',
  'windows-sandbox',
  'workflow',
].includes(name)
const workspace = readOnly ? process.cwd() : path.resolve('project')
if (!readOnly) await fs.mkdir(workspace)
const answer = 'verified public entry 🦊'
// A single synthetic 1x1 RGB frame.
const pngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC'
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
function errorName(action) {
  try {
    action()
    return undefined
  } catch (error) {
    return error?.name ?? String(error)
  }
}
function ledgerHistory() {
  const session = { sessionId: 'ledger', sessionBirth: 'ledger-log-1' }
  const tool = (id, name, args, result) => [
    { role: 'assistant', content: '', toolCalls: [{ id, name, argumentsJson: JSON.stringify(args) }] },
    { role: 'tool', callId: id, ...result },
  ]
  const read = (id, file, content) =>
    tool(
      id,
      'read_file',
      { path: file },
      {
        content: JSON.stringify({
          path: file,
          version: sha256(content),
          offset: 0,
          totalBytes: Buffer.byteLength(content),
          content,
        }),
      },
    )
  const oldRaw = 'raw-april-ledger: 運費 38'
  const recentRaw = 'Keep the June ledger open.'
  const mayHeading = '月份=五月\n'
  const mayRow = 'freight=42'
  const mayFile = mayHeading + mayRow + '\n'
  const lineOffset = Buffer.byteLength(mayHeading)
  const searchMay = tool(
    'may-search',
    'search_text',
    { pattern: 'freight', glob: 'may.txt' },
    {
      content: JSON.stringify({
        source: 'workspace',
        matches: [
          {
            path: 'may.txt',
            version: sha256(mayFile),
            line: 2,
            column: 1,
            offset: lineOffset,
            lineOffset,
            matchBytes: 7,
            preview: mayRow,
          },
        ],
        filesScanned: 1,
        bytesScanned: Buffer.byteLength(mayFile),
        skipped: {},
        nextCursor: null,
      }),
    },
  )
  const verifyMay = [
    ...read('may-read', 'may.txt', mayFile),
    ...tool(
      'adjustment-read',
      'read_file',
      { path: 'adjustments.txt' },
      {
        content: 'File not found in this workspace.',
        isError: true,
        errorCode: 'FILE_NOT_FOUND',
      },
    ),
  ]
  const exchanges = [
    ['april', 'Review the April ledger.', read('april-read', 'april.txt', oldRaw), 'April is reconciled.'],
    ['find-may', 'Find the May freight row.', searchMay, 'Found the freight row.'],
    [
      'verify-may',
      'Verify the row and check for an adjustment.',
      verifyMay,
      'May freight is 42. No adjustments file.',
    ],
    ['june', recentRaw, [], 'June remains open.'],
  ]
  const completed = exchanges.map(([inputId, user, tools, assistant], index) => {
    const admitted = index * 10 + 1
    const messages = [{ role: 'user', content: user }, ...tools, { role: 'assistant', content: assistant }]
    const revisions = messages.map((_, i) => (i === 0 ? admitted : admitted + i + 1))
    return {
      ...(index === 0 && { sourceSessionId: 'ledger-parent' }),
      inputId,
      admitted,
      start: admitted + 1,
      end: revisions.at(-1),
      messages,
      revisions,
    }
  })
  const cut = (turn) => ({
    sourceSessionId: turn.sourceSessionId ?? session.sessionId,
    inputId: turn.inputId,
    end: turn.end,
  })
  return { session, completed, cut, oldRaw, recentRaw }
}

let checks
switch (name) {
  case 'acp': {
    const { PassThrough } = await import('node:stream')
    const { createInterface } = await import('node:readline')
    const input = new PassThrough()
    const output = new PassThrough()
    const lines = createInterface({ input: output })
    const frames = lines[Symbol.asyncIterator]()
    const read = async () => JSON.parse((await frames.next()).value)
    const request = (id, method, params) => {
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      return read()
    }
    let disposed = 0
    const connection = api.startAcpStdio({
      input,
      output,
      workspace,
      openSession: () => ({
        async prompt({ text, emit }) {
          await emit(text)
          return 'end_turn'
        },
        dispose() {
          disposed++
        },
      }),
    })
    try {
      const options = { cwd: workspace, mcpServers: [] }
      assert.equal((await request(0, 'session/new', options)).error.code, -32600)
      assert.equal((await request(1, 'initialize', { protocolVersion: 1 })).result.protocolVersion, 1)
      const { sessionId } = (await request(2, 'session/new', options)).result
      assert.ok(sessionId)
      const content = { type: 'text', text: answer }
      const update = await request(3, 'session/prompt', { sessionId, prompt: [content] })
      assert.equal(update.method, 'session/update')
      assert.deepEqual(update.params, {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content },
      })
      assert.deepEqual(await read(), { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } })
    } finally {
      await connection.dispose()
      lines.close()
      input.destroy()
      output.destroy()
    }
    assert.equal(disposed, 1)
    checks = { protocolVersion: 1, streamed: true, disposed }
    break
  }
  case 'agent-preset': {
    const preset = { name: 'Reader', instructions: 'Keep  spacing.\n', tools: ['edit', 'read', 'read'] }
    const catalog = { models: [], allowedTools: ['read', 'list'] }
    const preview = api.previewAgentPreset(JSON.stringify(preset), catalog)
    assert.deepEqual(preview.unavailableTools, ['edit'])
    const selected = api.selectAgentPreset(preview, catalog, signal)
    assert.deepEqual(selected, { ...preset, version: 1, tools: ['read'] })
    assert.throws(() => api.selectAgentPreset(preview, { ...catalog, allowedTools: ['read', 'edit'] }), {
      code: 'PREVIEW_CHANGED',
    })
    checks = { tools: selected.tools, unavailable: preview.unavailableTools }
    break
  }
  case 'agent-roles': {
    const { implementer, reviewer } = api.exampleTeamRoles
    const leader = { profile: null, model: 'demo', reasoningEffort: 'low' }
    const override = { profile: 'second', model: 'demo' }
    const options = {
      roles: { implementer, reviewer },
      accessByRole:{implementer:'propose',reviewer:'review'},
      leader,
      choices: [
        { profile: null, model: 'demo', protocol: 'openai-responses', reasoningEfforts: ['low'] },
        { ...override, protocol: 'anthropic-messages', reasoningEfforts: ['high'] },
      ],
      overrides: { reviewer: override },
      signal,
    }
    const team = api.resolveTeamRoles(options)
    assert.equal(team.implementer.inherited, true)
    assert.deepEqual(team.implementer.selection, leader)
    assert.equal(team.implementer.access, 'proposal-only')
    assert.equal(team.reviewer.inherited, false)
    assert.deepEqual(team.reviewer.selection, override)
    assert.equal(team.reviewer.protocol, 'anthropic-messages')
    assert.equal(team.reviewer.access, 'read-only')
    assert(team.reviewer.promptPrefix.includes(reviewer.handoff))
    const unsupported = { reviewer: { ...override, reasoningEffort: 'low' } }
    assert.throws(
      () => api.resolveTeamRoles({ ...options, overrides: unsupported }),
      { code: 'REASONING_EFFORT_UNAVAILABLE', role: 'reviewer' },
    )
    checks = { implementer: team.implementer.access, reviewer: team.reviewer.access }
    break
  }
  case 'agent-team': {
    const teamId = 'guide'
    const events = []
    let state = api.replayTeam(teamId)
    const apply = (command) => {
      const result = api.transitionTeam(state, command)
      assert.equal(result.kind, 'applied')
      events.push(result.event)
      state = result.state
      return result.claim
    }
    const files = ['guide.md']
    apply({
      type: 'start',
      scope: 'docs',
      fingerprint: 'draft-1',
      roles: { writer: 'propose', peer: 'review' },
      policy: { concurrency: 2, requireReview: true },
      tasks: [
        { id: 'edit', role: 'writer', brief: 'Fix example', files, dependsOn: [] },
        { id: 'check', role: 'peer', brief: 'Verify example', files, dependsOn: ['edit'] },
      ],
    })
    const ready = api.readyTasks(state)
    assert.deepEqual(
      ready.map((task) => task.id),
      ['edit'],
    )
    const edit = apply({ type: 'claim', operationId: ready[0].operationId, workerId: 'a' })
    state = api.replayTeam(teamId, JSON.parse(JSON.stringify(events)))
    assert.deepEqual(api.readyTasks(state), [])
    apply({
      type: 'receipt',
      operationId: edit.operationId,
      status: 'completed',
      evidence: 'proposal-1',
      proposedFiles: files,
    })
    const [review] = api.readyTasks(state)
    assert.equal(review.id, 'check')
    const claim = { type: 'claim', operationId: review.operationId, workerId: 'a' }
    assert.deepEqual(api.transitionTeam(state, claim), { kind: 'rejected', reason: 'not-independent' })
    const { operationId } = apply({ ...claim, workerId: 'b' })
    apply({ type: 'receipt', operationId, status: 'completed', evidence: 'review-1', approved: true })
    assert.equal(state.phase, 'completed')
    assert.deepEqual(api.replayTeam(teamId, events), state)
    checks = { phase: state.phase, revision: state.revision }
    break
  }
  case 'code-mode': {
    const reviewed = []
    const reads = []
    const mode = api.createCodeMode({
      tools: [
        {
          name: 'read_file',
          effect: 'read',
          execute({ args }) {
            reads.push(args.path)
            return { content: '{"next":"notes.txt"}' }
          },
        },
      ],
      authorize({ args }) {
        reviewed.push(args.path)
        return args.path === 'index.json' ? 'allow' : 'deny'
      },
    })
    const plan = mode.preview({
      steps: [
        { id: 'index', tool: 'read_file', args: { path: 'index.json' } },
        { id: 'note', tool: 'read_file', args: { path: { $ref: 'index', path: ['next'] } } },
        { id: 'last', tool: 'read_file', args: { path: 'last.txt' } },
      ],
    })
    assert.deepEqual(reviewed, [])
    assert.deepEqual(reads, [])
    const report = await mode.run(plan, signal)
    assert.deepEqual(reviewed, ['index.json', 'notes.txt'])
    assert.deepEqual(reads, ['index.json'])
    assert.equal(report.status, 'denied')
    assert.deepEqual(Object.keys(report.results), ['index'])
    const statuses = api.previewCodeModeRun(report).map((row) => row.status)
    assert.deepEqual(statuses, ['completed', 'denied', 'skipped'])
    checks = { statuses, dispatched: reads.length }
    break
  }
  case 'hooks': {
    const events = []
    const hooks = api.createSessionHooks({
      workspaceId: 'demo',
      afterRevision: 4,
      handlers: {
        notify(event) {
          events.push(event)
        },
      },
      grants: [{ workspaceId: 'demo', name: 'notify', events: ['question/pending', 'turn/end'] }],
    })
    const record = { revision: 5, fact: { type: 'turn/end', inputId: 'one', start: 2, answer } }
    try {
      await hooks.pending('question/pending', true)
      assert.deepEqual(await hooks.pending('question/pending', true), [])
      assert.deepEqual(await hooks.committed(record), [{ name: 'notify', status: 'completed' }])
      assert.deepEqual(await hooks.committed(record), [])
      assert.equal(hooks.revision, 5)
    } finally {
      hooks.dispose()
    }
    assert.deepEqual(await hooks.committed({ ...record, revision: 6 }), [])
    assert.deepEqual(events, [{ type: 'question/pending' }, { type: 'turn/end', revision: 5 }])
    checks = { revision: hooks.revision, notifications: events.length }
    break
  }
  case 'http-transport': {
    assert.deepEqual(
      api.parseWindowsProxySettings('    ProxyEnable REG_DWORD 0x1\n    ProxyServer REG_SZ 127.0.0.1:9'),
      { enabled: true, server: '127.0.0.1:9' },
    )
    const originalFetch = globalThis.fetch
    const events = []
    let fetchCalls = 0
    globalThis.fetch = async (input, init) => {
      fetchCalls += 1
      events.push('dispatch')
      assert.equal(input, 'http://api.example.test/proxied')
      assert(init.signal instanceof AbortSignal)
      return new Response('public entry', { status: 200 })
    }
    const transport = api.createSystemFetch({
      env: () => ({ http_proxy: 'http://127.0.0.1:9' }),
      platform: 'linux',
    })
    try {
      // Explicit proxy selection, guard ordering, cleanup and dispatch stay offline.
      const response = await transport.fetch('http://api.example.test/proxied', undefined, async () => {
        events.push('guard')
        await Promise.resolve()
        events.push('guard-returned')
        return () => events.push('cleanup')
      })
      assert.equal(await response.text(), 'public entry')
      assert.deepEqual(events, ['guard', 'guard-returned', 'cleanup', 'dispatch'])
      assert.equal(fetchCalls, 1)

      // Invalid explicit proxy settings fail closed before any dispatch.
      const invalid = api.createSystemFetch({
        env: () => ({ http_proxy: 'socks5://127.0.0.1:1080' }),
        platform: 'linux',
      })
      await assert.rejects(
        invalid.fetch('http://api.example.test/blocked'),
        /The configured proxy is invalid or unsupported/,
      )
      assert.equal(fetchCalls, 1)
      await invalid.close()

      // Guard failures stay outside proxy error redaction and never dispatch.
      const guardFailure = new Error('generation changed')
      await assert.rejects(
        transport.fetch('http://api.example.test/guard', undefined, async () => {
          throw guardFailure
        }),
        (error) => error === guardFailure,
      )
      assert.equal(fetchCalls, 1)

      // Request cancellation reaches the in-flight request as AbortError.
      const abortStarted = Promise.withResolvers()
      globalThis.fetch = (_input, init) => {
        fetchCalls += 1
        abortStarted.resolve()
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('raw socket teardown')), {
            once: true,
          })
        })
      }
      const controller = new AbortController()
      const aborted = transport.fetch('http://api.example.test/abort', { signal: controller.signal })
      await abortStarted.promise
      controller.abort()
      await assert.rejects(aborted, (error) => error?.name === 'AbortError')

      // Closing aborts an in-flight request, is idempotent and rejects new work.
      const closeStarted = Promise.withResolvers()
      globalThis.fetch = (_input, init) => {
        fetchCalls += 1
        closeStarted.resolve()
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      }
      const held = transport.fetch('http://api.example.test/held')
      await closeStarted.promise
      const closing = transport.close()
      await assert.rejects(held, (error) => error?.name === 'AbortError')
      await Promise.all([closing, transport.close()])
      await transport.close()
      await assert.rejects(transport.fetch('http://api.example.test/closed'), /transport is closed/)
      assert.equal(fetchCalls, 3)

      // The process-wide compatibility singleton and its close hook are public too.
      globalThis.fetch = async () => new Response('singleton entry', { status: 200 })
      const singleton = await api.systemFetch('http://127.0.0.1:9/singleton')
      assert.equal(await singleton.text(), 'singleton entry')
      await api.closeSystemFetch()
      await api.closeSystemFetch()
      checks = {
        guardOrder: events,
        requestAborted: true,
        closeAborted: true,
        closedRejected: true,
        singletonClosed: true,
      }
    } finally {
      globalThis.fetch = originalFetch
      await transport.close()
      await api.closeSystemFetch()
    }
    break
  }
  case 'fs-lock': {
    const lockPath = api.lockPathFor(workspace, 'audit-session')
    assert.equal(
      lockPath,
      path.join(workspace, '.i-harness-locks', sha256('audit-session').slice(0, 24) + '.lock'),
    )
    const owner = await api.acquireSessionLock({ lockPath })
    assert.equal(owner.held, true)
    await assert.rejects(
      api.acquireSessionLock({ lockPath, deadlineMs: 40, retryMs: 5, retryMaxMs: 10 }),
      (error) => error instanceof api.SessionLockConflictError && error.name === 'SessionLockConflictError',
    )
    const sharedConflict = await api
      .acquireSessionLock({ lockPath, mode: 'shared', deadlineMs: 40, retryMs: 5, retryMaxMs: 10 })
      .then(() => null, (error) => error)
    assert(sharedConflict instanceof api.SessionLockConflictError)
    await owner.release()
    await owner.release()
    assert.equal(owner.held, false)

    const sharedA = await api.acquireSessionLock({ lockPath, mode: 'shared' })
    const sharedB = await api.acquireSessionLock({ lockPath, mode: 'shared' })
    try {
      assert.equal(sharedA.held, true)
      assert.equal(sharedB.held, true)
      const exclusiveConflict = await api
        .acquireSessionLock({ lockPath, deadlineMs: 40, retryMs: 5, retryMaxMs: 10 })
        .then(() => null, (error) => error)
      assert(exclusiveConflict instanceof api.SessionLockConflictError)
    } finally {
      await sharedA.release()
      await sharedB.release()
    }

    const retirement = new api.LeaseRetirement(await api.acquireSessionLock({ lockPath }))
    assert.equal(retirement.held, true)
    assert.equal(retirement.failed, false)
    await retirement.release()
    retirement.assertSettled()
    assert.equal(retirement.held, false)
    const invalid = await api.acquireSessionLock({ lockPath, mode: 'write' }).then(() => null, (error) => error)
    assert(invalid instanceof TypeError)
    checks = { lockPath: path.basename(lockPath), conflict: true, shared: true, released: true, retirement: true }
    break
  }
  case 'private-files': {
    const target = path.join(workspace, 'nested', 'secret.txt')
    await api.writeFileAtomic(target, 'audit private payload 🦊', { mode: 0o600 })
    assert.equal(await fs.readFile(target, 'utf8'), 'audit private payload 🦊')
    await api.writeFileAtomic(target, 'replacement', 0o600)
    assert.equal(await fs.readFile(target, 'utf8'), 'replacement')
    const binary = Uint8Array.from([0, 1, 2, 127, 128, 255])
    const binaryPath = path.join(workspace, 'binary.dat')
    await api.writeFileAtomic(binaryPath, binary, { mode: 0o600 })
    assert.deepEqual(new Uint8Array(await fs.readFile(binaryPath)), binary)
    if (process.platform === 'win32') {
      await api.protectWindowsPath(target)
      const sid = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
        { encoding: 'utf8', windowsHide: true },
      ).trim()
      const sddl = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[System.IO.FileInfo]::new($env:NEO_ACL_TARGET).GetAccessControl().GetSecurityDescriptorSddlForm("Access")',
        ],
        { encoding: 'utf8', windowsHide: true, env: { ...process.env, NEO_ACL_TARGET: target } },
      ).trim()
      assert.equal(sddl, `D:P(A;;FA;;;${sid})`)
    } else {
      assert.equal((await fs.stat(target)).mode & 0o777, 0o600)
      const refusal = await api.protectWindowsPath(target).then(() => null, (error) => error)
      assert(refusal instanceof Error)
    }
    checks = { atomic: true, binary: true, windowsProtected: process.platform === 'win32' }
    break
  }
  case 'credential-refs': {
    const documentPath = path.join(workspace, 'credentials.json')
    const warnings = []
    const secret = 'audit-secret-value-🦊'
    const store = api.createCredentialStore(documentPath, { env: {}, warn: (message) => warnings.push(message) })
    assert.deepEqual(store.describe(['AUDIT_KEY']), {
      AUDIT_KEY: { configured: false, source: 'file', writable: true },
    })
    assert.equal(store.resolve('AUDIT_KEY'), undefined)
    await store.set('AUDIT_KEY', secret)
    const described = store.describe(['AUDIT_KEY'])
    assert.deepEqual(described, { AUDIT_KEY: { configured: true, source: 'file', writable: true } })
    assert.equal(JSON.stringify(described).includes(secret), false)
    assert.equal(store.resolve('AUDIT_KEY'), secret)
    assert.deepEqual(JSON.parse(await fs.readFile(documentPath, 'utf8')), { refs: { AUDIT_KEY: secret } })
    if (process.platform === 'win32') {
      const sid = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
        { encoding: 'utf8', windowsHide: true },
      ).trim()
      const sddl = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[System.IO.FileInfo]::new($env:NEO_ACL_TARGET).GetAccessControl().GetSecurityDescriptorSddlForm("Access")',
        ],
        { encoding: 'utf8', windowsHide: true, env: { ...process.env, NEO_ACL_TARGET: documentPath } },
      ).trim()
      assert.equal(sddl, `D:P(A;;FA;;;${sid})`)
    } else {
      assert.equal((await fs.stat(documentPath)).mode & 0o777, 0o600)
    }
    const shadowed = api.createCredentialStore(documentPath, {
      env: { AUDIT_KEY: 'environment-secret' },
      warn: (message) => warnings.push(message),
    })
    assert.equal(shadowed.describe(['AUDIT_KEY']).AUDIT_KEY.source, 'env')
    const rejected = await shadowed.set('AUDIT_KEY', 'ignored-secret').then(() => null, (error) => error)
    assert(rejected instanceof api.CredentialShadowedError)
    assert.equal(rejected.code, 'credential-rejected')
    assert.equal(rejected.message.includes('ignored-secret'), false)
    assert.equal(shadowed.resolve('AUDIT_KEY'), 'environment-secret')
    const invalid = await store.set('bad-ref', 'hidden-secret').then(() => null, (error) => error)
    assert(invalid instanceof api.CredentialRefError)
    assert.equal(invalid.code, 'credential-invalid-ref')
    assert.equal(invalid.message.includes('hidden-secret'), false)
    const resolver = api.createProviderAuthResolver(store)
    const context = { providerId: 'audit', purpose: 'discovery' }
    assert.deepEqual(await resolver.describe({ kind: 'ambient' }), { configured: true, source: 'ambient', writable: false })
    assert.deepEqual(await resolver.resolve({ kind: 'ambient' }, context), { kind: 'ambient' })
    assert.deepEqual(await resolver.resolve({ kind: 'api-key-ref', ref: 'AUDIT_KEY' }, context), { kind: 'api-key', value: secret })
    assert.equal(await resolver.resolve({ kind: 'oauth-account-ref', accountId: 'audit' }, context), undefined)
    await store.unset('AUDIT_KEY')
    assert.equal(store.resolve('AUDIT_KEY'), undefined)
    assert.deepEqual(JSON.parse(await fs.readFile(documentPath, 'utf8')), { refs: {} })
    assert.deepEqual(warnings, [])
    checks = { redactedDescribe: true, shadowRejected: true, atomicPersistence: true, unset: true, providerAuth: true }
    break
  }
  case 'provider-config': {
    const configDir = path.join(workspace, 'config')
    const settingsPath = path.join(configDir, 'settings.json')
    await fs.mkdir(configDir, { recursive: true })
    const initial = {
      customTop: { keep: ['audit', 1] },
      llm: {
        llmFuture: 'keep-me',
        providers: {
          alpha: {
            displayName: 'Alpha',
            protocol: 'openai-responses',
            baseURL: 'https://alpha.example.test/v1',
            apiKeyEnv: 'AUDIT_ALPHA_KEY',
            futureProviderFlag: { nested: true },
            models: [
              { id: 'm1', name: 'Model One', contextWindow: 8192, futureModelFlag: 7 },
              'm2',
            ],
          },
          legacyShared: { displayName: 'Canonical Shared' },
        },
        defaultModel: { provider: 'alpha', model: 'm1', reasoningEffort: 'none', futureDm: 'keep' },
      },
      tui: {
        futureTui: 'keep',
        providers: {
          futurePin: 'keep',
          activeProviderId: 'legacyOne',
          providers: {
            legacyOne: {
              baseUrl: 'https://legacy-one.example.test/v1',
              name: 'Legacy One',
              apiKeyRef: 'AUDIT_LEGACY_KEY',
              protocol: 'openai-compatible',
              futureRow: 'keep-legacy-one',
            },
            legacyTwo: { baseUrl: 'https://legacy-two.example.test', protocol: 'anthropic', futureRow: 2 },
            legacyShared: { baseUrl: 'https://legacy-shared.example.test', name: 'Legacy Shared', apiKeyRef: 'AUDIT_SHARED_KEY' },
          },
        },
      },
      _revision: { llm: 4, onboarding: 2 },
    }
    const comment = '// audit provider-config comment'
    await fs.writeFile(settingsPath, comment + '\n' + JSON.stringify(initial, null, 2))

    const resolved = api.resolveSettingsPath({ env: { IH_CONFIG_DIR: configDir }, homeDir: path.join(workspace, 'unused-home') })
    assert.equal(resolved, settingsPath)
    assert.equal(api.resolveSettingsPath({ path: settingsPath, configDir: path.join(workspace, 'other') }), settingsPath)
    const store = api.createProviderConfig({ path: settingsPath })
    const observed = await store.readObserved()
    assert.equal(observed.kind, 'loaded')
    assert.equal(observed.snapshot.revision, 4)
    assert.equal(observed.snapshot.canonicalLlm.providers.alpha.displayName, 'Alpha')
    assert.equal(observed.snapshot.canonicalLlm.providers.legacyOne, undefined)
    assert.equal(observed.snapshot.llm.providers.legacyOne.protocol, 'openai-completions')
    assert.equal(observed.snapshot.llm.providers.legacyShared.displayName, 'Canonical Shared')
    assert.equal(observed.snapshot.llm.providers.legacyShared.baseURL, 'https://legacy-shared.example.test')
    assert.equal(observed.snapshot.llm.providers.alpha.baseURL, 'https://alpha.example.test')
    assert.equal(observed.snapshot.llm.defaultModel.reasoningEffort, 'off')
    assert.equal(JSON.stringify(observed.snapshot).includes('futureProviderFlag'), false)
    assert.equal(observed.stamp.kind, 'present')

    const mutated = await store.mutateLlm(
      [
        { op: 'set', path: ['providers', 'alpha', 'displayName'], value: 'Alpha Mutated' },
        { op: 'set', path: ['providers', 'alpha', 'models', '0', 'name'], value: 'Model Renamed' },
        { op: 'set', path: ['defaultModel', 'reasoningEffort'], value: 'high' },
        { op: 'set', path: ['providers', 'fresh', 'protocol'], value: 'bedrock' },
      ],
      { expectedRevision: 4, expectedStamp: observed.stamp },
    )
    assert.equal(mutated.revision, 5)
    assert.equal(mutated.canonicalLlm.providers.alpha.displayName, 'Alpha Mutated')
    assert.equal(mutated.canonicalLlm.providers.fresh.protocol, 'bedrock')
    assert.equal(mutated.llm.defaultModel.reasoningEffort, 'high')
    let text = await fs.readFile(settingsPath, 'utf8')
    assert.equal(text.includes(comment), true)
    let disk = JSON.parse(text.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n'))
    assert.deepEqual(disk.customTop, initial.customTop)
    assert.equal(disk.llm.llmFuture, 'keep-me')
    assert.deepEqual(disk.llm.providers.alpha.futureProviderFlag, { nested: true })
    assert.equal(disk.llm.providers.alpha.models[0].futureModelFlag, 7)
    assert.equal(disk.llm.defaultModel.futureDm, 'keep')
    assert.deepEqual(disk._revision, { llm: 5, onboarding: 2 })
    assert.deepEqual(disk.tui, initial.tui)

    const conflict = await store
      .mutateLlm([{ op: 'set', path: ['providers', 'alpha', 'displayName'], value: 'Stale' }], { expectedRevision: 4 })
      .then(() => null, (error) => error)
    assert(conflict instanceof api.ProviderConfigConflictError)
    assert.equal(conflict.code, 'settings-section-conflict')
    assert.equal(conflict.expected, 4)
    assert.equal(conflict.actual, 5)
    assert.equal(await fs.readFile(settingsPath, 'utf8'), text)

    const setSnapshot = await store.setLlm(
      {
        providers: {
          alpha: {
            displayName: 'Alpha Replaced',
            protocol: 'openai-completions',
            baseURL: 'https://alpha.example.test/v1',
            apiKeyEnv: 'AUDIT_ALPHA_KEY',
            models: [{ id: 'm1', inputFuture: 'kept-from-input' }],
          },
          beta: { protocol: 'gemini', models: [{ id: 'beta-model' }] },
        },
        defaultModel: { provider: 'beta', model: 'beta-model' },
      },
      { expectedRevision: 5 },
    )
    assert.equal(setSnapshot.revision, 6)
    assert.equal(setSnapshot.canonicalLlm.providers.alpha.baseURL, 'https://alpha.example.test')
    assert.equal(setSnapshot.canonicalLlm.providers.beta.protocol, 'gemini')
    assert.equal(setSnapshot.canonicalLlm.providers.fresh, undefined)
    text = await fs.readFile(settingsPath, 'utf8')
    assert.equal(text.includes(comment), true)
    disk = JSON.parse(text.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n'))
    assert.deepEqual(disk.customTop, initial.customTop)
    assert.equal(disk.llm.llmFuture, 'keep-me')
    assert.deepEqual(disk.llm.providers.alpha.futureProviderFlag, { nested: true })
    assert.equal(disk.llm.providers.alpha.models[0].futureModelFlag, 7)
    assert.equal(disk.llm.providers.alpha.models[0].inputFuture, 'kept-from-input')
    assert.equal(disk.llm.providers.fresh, undefined)
    assert.equal(disk.llm.defaultModel.futureDm, 'keep')
    assert.deepEqual(disk._revision, { llm: 6, onboarding: 2 })

    const staleDrop = await store
      .dropLegacyTuiProvider('legacyOne', { expectedRevision: 5 })
      .then(() => null, (error) => error)
    assert(staleDrop instanceof api.ProviderConfigConflictError)
    const dropped = await store.dropLegacyTuiProvider('legacyOne', { expectedRevision: 6 })
    assert.equal(dropped.revision, 7)
    assert.equal(dropped.llm.providers.legacyOne, undefined)
    assert.equal(dropped.llm.providers.legacyTwo.protocol, 'anthropic-messages')
    assert.equal(dropped.llm.providers.legacyShared.displayName, 'Legacy Shared')
    disk = JSON.parse(
      (await fs.readFile(settingsPath, 'utf8'))
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n'),
    )
    assert.equal(disk.tui.futureTui, 'keep')
    assert.equal(disk.tui.providers.futurePin, 'keep')
    assert.equal(disk.tui.providers.activeProviderId, '')
    assert.equal(disk.tui.providers.providers.legacyOne, undefined)
    assert.equal(disk.tui.providers.providers.legacyTwo.futureRow, 2)
    assert.deepEqual(disk._revision, { llm: 7, onboarding: 2 })
    const validation = await store
      .mutateLlm([{ op: 'set', path: ['providers', 'alpha', 'unknownField'], value: 1 }])
      .then(() => null, (error) => error)
    assert(validation instanceof api.ProviderConfigValidationError)
    assert.equal(validation.code, 'settings-section-validation')
    const missing = await api.createProviderConfig({ path: path.join(workspace, 'missing', 'settings.json') }).readObserved()
    assert.equal(missing.kind, 'missing')
    assert.equal(missing.snapshot.revision, 0)
    checks = {
      pathResolution: true,
      readObserved: true,
      mutateCAS: true,
      conflict: true,
      unknownRoundtrip: true,
      legacyTuiDrop: true,
      validation: true,
    }
    break
  }
  case 'model-runtime': {
    const configDir = path.join(workspace, 'config')
    await fs.mkdir(configDir, { recursive: true })
    const settingsPath = path.join(configDir, 'settings.json')
    const credentialsPath = path.join(configDir, 'credentials.json')
    const comment = '// audit model-runtime comment'
    const settings = {
      customTop: { keep: true },
      llm: {
        futureLlm: 'keep',
        providers: {
          alpha: {
            displayName: 'Audit Alpha',
            protocol: 'openai-completions',
            baseURL: 'https://audit.example.test/v1',
            apiKeyEnv: 'ALPHA_API_KEY',
            models: [{ id: 'audit-model', contextWindow: 65536, maxTokens: 2048 }],
            futureProvider: 'keep',
          },
        },
        defaultModel: { provider: 'alpha', model: 'audit-model' },
      },
      _revision: { llm: 1 },
    }
    await fs.writeFile(settingsPath, comment + '\n' + JSON.stringify(settings, null, 2))
    await fs.writeFile(credentialsPath, JSON.stringify({ refs: { ALPHA_API_KEY: 'audit-secret-value' } }))
    const built = []
    const registry = { list: () => [], get: () => undefined }
    const buildClient = (profile, model) => {
      built.push({ profile, model })
      return {
        async *stream(request) {
          assert.deepEqual(request.messages, [])
          yield { type: 'text/chunk', text: answer }
          yield { type: 'end' }
        },
      }
    }
    let codexClosed = 0
    const codex = {
      async state() {
        return { status: 'disconnected' }
      },
      async token() {
        throw new Error('No token expected')
      },
      async close() {
        codexClosed++
      },
    }
    const runtime = api.createFileModelRuntime({
      settingsPath,
      credentialsPath,
      registry,
      buildClient,
      codex,
      credentialOptions: { env: {}, warn: () => {} },
    })
    const rows = await runtime.directory()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].auth.source, 'file')
    assert.equal(rows[0].auth.writable, true)
    assert.equal(JSON.stringify(rows).includes('audit-secret-value'), false)
    await runtime.setApiKey('alpha', 'audit-rotated-secret')
    assert.equal(
      JSON.parse(await fs.readFile(credentialsPath, 'utf8')).refs.ALPHA_API_KEY,
      'audit-rotated-secret',
    )
    const text = await fs.readFile(settingsPath, 'utf8')
    assert(text.includes(comment))
    const disk = JSON.parse(
      text
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n'),
    )
    assert.equal(disk.llm.providers.alpha.baseURL, 'https://audit.example.test')
    assert.equal(disk.llm.providers.alpha.futureProvider, 'keep')
    assert.equal(disk.customTop.keep, true)
    assert.equal(disk._revision.llm, 2)
    assert.equal(api.providerApiKeyRef('7neo-alpha'), 'PROVIDER_7NEO_ALPHA_API_KEY')
    const state = await runtime.resolveModel({})
    assert.equal(state.status, 'ready')
    assert.equal(state.binding.protocol, 'openai-compatible')
    assert.equal(state.binding.contextWindow, 65536)
    assert.equal(state.binding.maxOutputTokens, 2048)
    assert.match(state.binding.contextMetadata.bindingConfigFingerprint, /^[0-9a-f]{64}$/)
    assert.equal(state.binding.budgetBinding.capability.evidenceId, 'adapter-budget-v1:openai-compatible')
    assert.equal(state.binding.budgetBinding.generation.outputCap.value, 2048)
    assert.equal(state.binding.client.executionIdentity.scope, 'binding-credential')
    assert.equal(built.length, 1)
    assert.equal(built[0].model, 'audit-model')
    assert.equal(built[0].profile.apiKey, 'audit-rotated-secret')
    assert.equal(JSON.stringify(await runtime.directory()).includes('audit-rotated-secret'), false)
    assert.equal(
      JSON.stringify({ ...state.binding, client: undefined }).includes('audit-rotated-secret'),
      false,
    )
    let streamed = ''
    for await (const event of state.binding.client.stream({ messages: [], tools: [], systemPrompt: '' })) {
      if (event.type === 'text/chunk') streamed += event.text
    }
    assert.equal(streamed, answer)
    await runtime.close()
    assert.equal(codexClosed, 0)
    checks = {
      rows: rows.length,
      protocol: state.binding.protocol,
      fingerprint: true,
      budget: state.binding.budgetBinding.capability.evidenceId,
      streamed: true,
      keyRotated: true,
      unknownPreserved: true,
    }
    break
  }
  case 'session-commit-log': {
    const root = path.join(workspace, 'store')
    const sessionId = 'audit-session'
    assert.equal(api.COMMIT_LOG_GENERATION, 15)
    assert.equal(api.COMMIT_FORMAT_VERSION, 15)
    const createdAt = '2026-05-06T07:08:09.010Z'
    const writer = await api.createCommitLog(
      { root, sessionId, now: () => new Date(createdAt), lease: { retryMs: 5, deadlineMs: 60 } },
      {
        header: { kind: 'audit-log', schema: 1, sessionId },
        entries: [{ type: 'note', text: 'first 🦊', values: [undefined, -0, NaN] }],
        ops: [{ kind: 'meta', patch: { phase: 'open', b: 2, a: 1 } }],
      },
    )
    let sidecarDigest
    let thirdDigest
    try {
      assert.equal(writer.open, true)
      assert.equal(writer.mode, 'write')
      assert.equal(writer.sessionId, sessionId)
      assert.equal(writer.header().kind, 'audit-log')
      assert.equal(writer.entryCount(), 1)
      assert.deepEqual(writer.entryAt(0).values, [null, 0, null])
      assert.equal(writer.metadata().phase, 'open')
      const sidecar = await writer.writeSidecar(Buffer.from('audit sidecar 🧾'))
      sidecarDigest = sidecar.digest
      const generation = `session.v${api.COMMIT_LOG_GENERATION}.jsonl`
      const second = await writer.append({
        entries: [{ type: 'note', text: 'second' }],
        ops: [
          { kind: 'doc', key: 'evidence', side: sidecar },
          { kind: 'batch', id: 'audit-batch', prefixDigest: sidecarDigest },
          { kind: 'meta', patch: { phase: 'updated' } },
        ],
      })
      assert.equal(second.seq, 2)
      assert.equal(second.prev, writer.records()[0].digest)
      assert.equal(writer.lastBatchDigest(), sidecarDigest)
      assert.equal(Buffer.from(await writer.readSidecar(sidecarDigest)).toString('utf8'), 'audit sidecar 🧾')
      assert.equal(writer.view().documents.get('evidence').digest, sidecarDigest)
      const stored = await fs.readFile(path.join(root, sessionId, generation), 'utf8')
      assert.equal(
        stored,
        api.encodeCommit({
          v: 15, seq: 1, prev: api.GENESIS_PREV, at: createdAt, entries: writer.records()[0].entries, ops: writer.records()[0].ops,
        }) + '\n' + api.encodeCommit({
          v: 15, seq: 2, prev: writer.records()[0].digest, at: second.at, entries: second.entries, ops: second.ops,
        }) + '\n',
      )
      const digest = createHash('sha256')
        .update(api.canonicalJsonData({ v: second.v, seq: second.seq, prev: second.prev, at: second.at, entries: second.entries, ops: second.ops }))
        .digest('hex')
      assert.equal(digest, second.digest)

      const reader = await api.openCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 60 } }, 'read')
      try {
        assert.equal(reader.mode, 'read')
        assert.equal(reader.entryCount(), 2)
        assert.equal(reader.metadata().phase, 'updated')
        const readOnly = await reader.append({ entries: [] }).then(() => null, (error) => error)
        assert(readOnly instanceof api.CommitLogReadOnlyError)
        assert.equal(readOnly.code, 'COMMIT_LOG_READ_ONLY')
        const third = await writer.append({ entries: [{ type: 'note', text: 'third' }] })
        thirdDigest = third.digest
        assert.equal(reader.entryCount(), 2)
        await reader.refresh()
        assert.equal(reader.entryCount(), 3)
        assert.equal(reader.records()[2].digest, thirdDigest)
        assert.equal(reader.lastBatchDigest(), sidecarDigest)
      } finally {
        await reader.close()
      }
      await reader.close()
      assert.equal(reader.open, false)
      const closed = await reader.refresh().then(() => null, (error) => error)
      assert(closed instanceof api.CommitLogClosedError)
      assert.equal(closed.code, 'COMMIT_LOG_CLOSED')
    } finally {
      await writer.close()
    }
    const reopened = await api.openCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 60 } }, 'write')
    try {
      assert.equal(reopened.mode, 'write')
      assert.equal(reopened.entryCount(), 3)
      assert.equal(reopened.records()[2].digest, thirdDigest)
      assert.equal(reopened.metadata().phase, 'updated')
      assert.equal(reopened.lastBatchDigest(), sidecarDigest)
      assert.equal(Buffer.from(await reopened.readSidecar(sidecarDigest)).toString('utf8'), 'audit sidecar 🧾')
      const fourth = await reopened.append({ entries: [{ type: 'note', text: 'fourth' }], ops: [{ kind: 'doc-clear', key: 'evidence' }] })
      assert.equal(fourth.seq, 4)
      assert.equal(reopened.entryAt(3).text, 'fourth')
      assert.equal(reopened.view().documents.size, 0)
    } finally {
      await reopened.close()
    }
    const missing = await api.openCommitLog({ root, sessionId: 'absent' }, 'read').then(() => null, (error) => error)
    assert(missing instanceof api.CommitLogNotFoundError)
    assert.equal(missing.code, 'COMMIT_LOG_NOT_FOUND')
    checks = { generation: api.COMMIT_LOG_GENERATION, entries: 4, sidecar: sidecarDigest, canonical: true, closed: true }
    break
  }
  case 'model-wire': {
    const request = {
      messages: [{ role: 'user', content: 'audit' }],
      tools: [],
      systemPrompt: 'system',
    }
    const counter = new api.ProjectionCounter('projected-pricing-v2', 'one-unit-per-assistant')
    counter.text('visibleText', 'audit')
    const facts = counter.finish(
      { protocol: 'openai-compatible', providerId: 'audit', modelId: 'audit-model', expectedModelId: 'audit-model' },
      { text: 'audit' },
      { text: 'audit' },
    )
    const fetched = []
    const prepared = api.createPreparedHttpPayload({
      body: { value: 'audit-body' },
      request,
      validate: (body, packet) => {
        const check = api.validationCollector('openai-compatible')
        check.gap('limit-unverified')
        if (body.value !== 'audit-body' || packet.kind !== 'http-json-body' || packet.bodyBytes <= 0)
          check.issue('shape', 'request')
        return check.finish()
      },
      describe: () => ({
        input: facts,
        packet: { sizeKind: 'http-json-body', inlineBinaryBytes: 0, cacheMetadataBytes: 0, signatureBytes: 0 },
      }),
      output: () => ({ capSupport: 'supported', minimumCap: 1, source: 'route' }),
      cap: (body, cap) => ({ ...body, cap }),
      transport: {
        label: 'audit-wire',
        fetch: async (url, init) => {
          fetched.push({ url: String(url), body: init.body })
          return new Response('data: ok\n\n', { status: 200 })
        },
        prepare: () => ({ url: 'https://audit.example.test/v1/body', state: undefined, init: {} }),
        async *read(response) {
          for await (const block of api.readSseBlocks(response.body)) {
            const frame = api.parseSseBlock(block)
            if (frame?.data === 'ok') yield { type: 'text/chunk', text: 'wire-ok' }
          }
          yield { type: 'end' }
        },
      },
    })
    assert.equal(fetched.length, 0)
    assert.equal(prepared.validation.status, 'partial')
    assert.deepEqual(prepared.validation.gaps, ['limit-unverified'])
    assert.equal(prepared.validation.coverage, 'final-protocol')
    assert.equal(prepared.measurement.input.coverage, 'complete')
    assert.equal(prepared.measurement.input.components.visibleText.heuristicTokens, 6)
    const events = []
    for await (const event of prepared.stream()) events.push(event)
    assert.deepEqual(events, [{ type: 'text/chunk', text: 'wire-ok' }, { type: 'end' }])
    assert.equal(fetched.length, 1)
    assert.equal(fetched[0].url, 'https://audit.example.test/v1/body')
    assert.equal(fetched[0].body, '{"value":"audit-body"}')
    assert.equal(prepared.measurement.packet.bodyBytes, Buffer.byteLength(fetched[0].body))
    assert.equal(
      prepared.measurement.payloadIdentity.id,
      api.encodedProjectionDigest('http-json-body', fetched[0].body),
    )
    const missingFetch = errorName(() =>
      api.createPreparedHttpPayload({
        body: { value: 'x' },
        request,
        describe: () => {
          throw new Error('must not be reached')
        },
        output: () => ({ capSupport: 'unknown', minimumCap: 1, source: 'request' }),
        cap: (body) => body,
        transport: { label: 'audit', fetch: undefined, prepare() { throw new Error('unused') }, async *read() {} },
      }),
    )
    assert.equal(missingFetch, 'TypeError')
    const projected = await api.projectImagesForProvider(
      [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', image: { mediaType: 'image/png', dataBase64: pngBase64 } }] }],
      false,
    )
    assert.equal(projected[0].content[1].type, 'text')
    assert(projected[0].content[1].text.includes('[image omitted: model is text-only; base64:'))
    assert.equal(api.canonicalJsonData({ b: 1, a: 2 }), '{"a":2,"b":1}')
    assert.equal(api.officialXaiRoute('https://api.x.ai/v1').origin, 'xai-api')
    assert.equal(api.resolvePromptCacheMode({ mode: 'automatic' }, { mode: 'off' }), 'off')
    checks = {
      preparedEvidence: true,
      injectedFetch: true,
      sseFrames: true,
      validation: prepared.validation.status,
      imageProjection: true,
    }
    break
  }
  case 'model-openai-compatible': {
    const frames = [
      { choices: [{ index: 0, delta: { reasoning_content: 'audit thought' } }] },
      { choices: [{ index: 0, delta: { content: 'audit answer' } }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'audit_call',
                  type: 'function',
                  function: { name: 'read', arguments: '{"path":"a"}' },
                },
              ],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } },
      'data: [DONE]\n\n',
    ]
    const sse = frames
      .map((frame) => (typeof frame === 'string' ? frame : 'data: ' + JSON.stringify(frame) + '\n\n'))
      .join('')
    const calls = []
    const injectedFetch = async (url, init) => {
      calls.push({
        url: String(url),
        headers: { ...init.headers },
        body: JSON.parse(init.body),
        serialized: init.body,
      })
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const client = api.createOpenAICompatibleClient({
      apiKey: 'sk-synthetic-audit',
      baseUrl: 'https://audit.example.test/v1',
      model: 'audit-model',
      providerId: 'audit',
      inputModalities: ['text', 'image'],
      maxTokensField: 'max_completion_tokens',
      usageInStream: false,
      headers: { 'X-Audit': 'yes', authorization: 'must-not-win' },
      fetch: injectedFetch,
    })
    const request = {
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
      systemPrompt: 'system',
      maxOutputTokens: 40,
      signal,
    }
    const prepared = await client.prepare(request)
    assert.equal(calls.length, 0)
    assert.equal(prepared.validation.status, 'partial')
    assert(prepared.validation.gaps.includes('limit-unverified'))
    assert.equal(prepared.validation.coverage, 'final-protocol')
    assert.equal(prepared.measurement.input.coverage, 'complete')
    assert.equal(prepared.measurement.output.effectiveCap, 40)
    assert.deepEqual(prepared.textOutput, { status: 'allowed', reason: 'ordinary-text' })
    const events = []
    for await (const event of prepared.stream()) events.push(event)
    assert.deepEqual(events.map((event) => event.type), ['reasoning', 'text/chunk', 'usage', 'tool_call', 'end'])
    assert.equal(events[0].text, 'audit thought')
    assert.equal(events[1].text, 'audit answer')
    assert.deepEqual(events[2].usage, {
      inputTokens: 5,
      outputTokens: 2,
      inputTokenSemantics: 'includes-cache',
    })
    assert.deepEqual(events[3].call, { id: 'audit_call', name: 'read', args: { path: 'a' } })
    assert.equal(events[4].providerContinuation.reasoningContent, 'audit thought')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://audit.example.test/v1/v1/chat/completions')
    assert.equal(calls[0].headers.Authorization, 'Bearer sk-synthetic-audit')
    assert.equal(calls[0].headers['x-audit'], 'yes')
    assert.equal(calls[0].headers['Content-Type'], 'application/json')
    assert.equal(calls[0].body.model, 'audit-model')
    assert.equal(calls[0].body.max_completion_tokens, 40)
    assert.equal(calls[0].body.max_tokens, undefined)
    assert.equal(calls[0].body.stream_options, undefined)
    assert.equal(calls[0].body.messages[0].content, 'system')
    assert.equal(calls[0].body.messages[1].content, 'hello')
    assert.equal(prepared.measurement.packet.bodyBytes, Buffer.byteLength(calls[0].serialized))
    assert.equal(prepared.measurement.payloadIdentity.kind, 'http-json-body')
    assert.equal(prepared.measurement.payloadIdentity.id.length, 64)
    const capped = prepared.withOutputCap(12)
    assert.equal(capped.measurement.output.effectiveCap, 12)
    const failing = api.createOpenAICompatibleClient({
      apiKey: 'sk-synthetic-audit',
      baseUrl: 'https://audit.example.test',
      model: 'audit-model',
      fetch: async () =>
        Response.json(
          { error: { message: 'audit body leaks sk-synthetic-audit', code: 'invalid_api_key' } },
          { status: 401 },
        ),
    })
    const failures = []
    for await (const event of failing.stream({ messages: [{ role: 'user', content: 'hi' }], tools: [], systemPrompt: '' }))
      failures.push(event)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].type, 'error')
    assert.equal(failures[0].error.code, 'AUTH')
    assert.equal(failures[0].error.httpStatus, 401)
    assert.equal(JSON.stringify(failures[0].error).includes('sk-synthetic-audit'), false)
    const missingFetch = errorName(() =>
      api.createOpenAICompatibleClient({ apiKey: 'sk-synthetic-audit', model: 'audit-model' }),
    )
    assert.equal(missingFetch, 'TypeError')
    assert.deepEqual(api.parseSSE('data: [DONE]\n\n'), [{ type: '[DONE]' }])
    assert.deepEqual(api.translateReasoning('audit-model', 'off'), { reasoning_effort: 'none' })
    checks = {
      preparedEvidence: true,
      injectedFetchOnly: true,
      streamedReasoningTextToolsUsage: true,
      redactedFailure: true,
      cappedDerivative: true,
    }
    break
  }
  case 'model-openai-responses': {
    const frames = [
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'audit ' },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'answer' },
      { type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text: 'audit answer' },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'audit answer', annotations: [] }],
        },
      },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 3 } },
        },
      },
    ]
    const sse = frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join('')
    const calls = []
    const injectedFetch = async (url, init) => {
      calls.push({
        url: String(url),
        headers: { ...init.headers },
        body: JSON.parse(init.body),
        serialized: init.body,
        redirect: init.redirect,
      })
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const client = api.createOpenAIClient({
      apiKey: 'sk-synthetic-audit',
      baseUrl: 'https://audit.example.test/v1',
      model: 'audit-model',
      providerId: 'audit',
      inputModalities: ['text', 'image'],
      headers: { 'X-Audit': 'yes', authorization: 'must-not-win' },
      fetch: injectedFetch,
    })
    const request = {
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
      systemPrompt: 'system',
      reasoningEffort: 'high',
      maxOutputTokens: 40,
      signal,
    }
    const prepared = await client.prepare(request)
    assert.equal(calls.length, 0)
    assert.equal(prepared.validation.status, 'partial')
    assert(prepared.validation.gaps.includes('limit-unverified'))
    assert.equal(prepared.validation.coverage, 'final-protocol')
    assert.equal(prepared.validation.native, 'absent')
    assert.equal(prepared.measurement.input.coverage, 'complete')
    assert.equal(prepared.measurement.output.effectiveCap, 40)
    assert.equal(prepared.measurement.output.minimumCap, 1)
    assert.deepEqual(prepared.textOutput, { status: 'allowed', reason: 'ordinary-text' })
    assert.equal(prepared.measurement.packet.sizeKind, 'http-json-body')
    const events = []
    for await (const event of prepared.stream()) events.push(event)
    assert.deepEqual(events.map((event) => event.type), ['text/chunk', 'text/chunk', 'usage', 'end'])
    assert.equal(events[0].text + events[1].text, 'audit answer')
    assert.deepEqual(events[2].usage, {
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 3,
      inputTokenSemantics: 'includes-cache',
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://audit.example.test/v1/responses')
    assert.equal(calls[0].headers.Authorization, 'Bearer sk-synthetic-audit')
    assert.equal(calls[0].headers['x-audit'], 'yes')
    assert.equal(calls[0].headers['Content-Type'], 'application/json')
    assert.equal(calls[0].redirect, undefined)
    assert.equal(calls[0].body.model, 'audit-model')
    assert.equal(calls[0].body.max_output_tokens, 40)
    assert.deepEqual(calls[0].body.reasoning, { effort: 'high', summary: 'auto' })
    assert.equal(calls[0].body.tools[0].name, 'read')
    assert.equal(prepared.measurement.packet.bodyBytes, Buffer.byteLength(calls[0].serialized))
    assert.equal(prepared.measurement.payloadIdentity.kind, 'http-json-body')
    assert.equal(prepared.measurement.payloadIdentity.id.length, 64)
    const capped = prepared.withOutputCap(20)
    assert.equal(capped.measurement.output.effectiveCap, 20)
    await Array.fromAsync(capped.stream())
    assert.equal(calls[1].body.max_output_tokens, 20)
    assert.notEqual(
      capped.measurement.payloadIdentity.id,
      prepared.measurement.payloadIdentity.id,
    )
    const failing = api.createOpenAIClient({
      apiKey: 'sk-synthetic-audit',
      baseUrl: 'https://audit.example.test',
      model: 'audit-model',
      fetch: async () =>
        Response.json(
          { error: { message: 'audit body leaks sk-synthetic-audit', code: 'invalid_api_key' } },
          { status: 401 },
        ),
    })
    const failures = []
    for await (const event of failing.stream({ messages: [{ role: 'user', content: 'hi' }], tools: [], systemPrompt: '' }))
      failures.push(event)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].type, 'error')
    assert.equal(failures[0].error.code, 'AUTH')
    assert.equal(failures[0].error.httpStatus, 401)
    assert.equal(JSON.stringify(failures[0].error).includes('sk-synthetic-audit'), false)
    const missingFetch = errorName(() =>
      api.createOpenAIClient({ apiKey: 'sk-synthetic-audit', model: 'audit-model' }),
    )
    assert.equal(missingFetch, 'TypeError')
    assert.deepEqual(api.parseSSE('data: [DONE]\n\n'), [{ type: '[DONE]' }])
    assert.deepEqual(api.translateReasoning('audit-model', 'off'), { reasoning: { effort: 'none' } })

    const subCalls = []
    const subTokens = ['audit-access-1', 'audit-access-2', 'audit-access-3']
    let authSeq = 0
    let account = 'acct-audit'
    const subFetch = async (url, init) => {
      subCalls.push({
        url: String(url),
        headers: { ...init.headers },
        body: JSON.parse(init.body),
        redirect: init.redirect,
      })
      return new Response(sse, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          ...(subCalls.length === 1 ? { 'x-codex-turn-state': 'audit-turn-token' } : {}),
        },
      })
    }
    const subscription = api.createOpenAIClient({
      apiKey: '',
      codexSubscription: true,
      model: 'gpt-5.1-codex',
      providerId: 'audit-codex',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      promptCache: { mode: 'automatic' },
      fetch: subFetch,
      resolveCodexAuth: async () => ({
        accessToken: subTokens[authSeq++],
        accountId: account,
        authEpoch: 'epoch-audit',
      }),
    })
    const scope = { sessionId: 'audit-session', turnId: 'turn-1' }
    const subRequest = {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
      systemPrompt: 'sys',
      requestScope: scope,
    }
    await Array.fromAsync(subscription.stream(subRequest))
    await Array.fromAsync(subscription.stream(subRequest))
    assert.equal(authSeq, 2)
    assert.equal(subCalls.length, 2)
    assert.equal(subCalls[0].url, 'https://chatgpt.com/backend-api/codex/responses')
    assert.equal(subCalls[0].redirect, 'error')
    assert.equal(subCalls[0].headers.Authorization, 'Bearer audit-access-1')
    assert.equal(subCalls[0].headers['ChatGPT-Account-Id'], 'acct-audit')
    assert.equal(subCalls[0].headers['thread-id'], 'audit-session')
    assert.match(subCalls[0].headers['session-id'], /^ih_[0-9a-f]{48}$/)
    assert.match(subCalls[0].body.prompt_cache_key, /^ih_[0-9a-f]{48}$/)
    assert.equal(subCalls[0].headers['x-codex-turn-state'], undefined)
    assert.equal(subCalls[0].body.tools[0].type, 'namespace')
    assert.equal(subCalls[0].body.tools[0].name, 'ih')
    assert.equal(subCalls[0].body.store, false)
    assert(subCalls[0].body.include.includes('reasoning.encrypted_content'))
    assert.equal(subCalls[1].headers.Authorization, 'Bearer audit-access-2')
    assert.equal(subCalls[1].headers['x-codex-turn-state'], 'audit-turn-token')
    assert.equal(subCalls[1].body.prompt_cache_key, subCalls[0].body.prompt_cache_key)
    account = 'acct-other'
    await Array.fromAsync(subscription.stream(subRequest))
    assert.equal(subCalls[2].headers['ChatGPT-Account-Id'], 'acct-other')
    assert.equal(subCalls[2].headers.Authorization, 'Bearer audit-access-3')
    assert.equal(subCalls[2].headers['x-codex-turn-state'], undefined)
    assert.equal(JSON.stringify(prepared.measurement).includes('audit-access'), false)
    checks = {
      preparedEvidence: true,
      injectedFetchOnly: true,
      streamedTextAndUsage: true,
      redactedFailure: true,
      cappedDerivative: true,
      subscriptionAuthPerRequest: true,
      affinityTurnCaptureAndAccountIsolation: true,
    }
    break
  }
  case 'model-anthropic': {
    const frames = [
      {
        type: 'message_start',
        message: {
          usage: { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 2 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: 'audit thought', signature: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'audit-sig' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: 'audit answer' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'content_block_start',
        index: 2,
        content_block: {
          type: 'tool_use',
          id: 'audit_call',
          name: 'read',
          input: { path: 'a' },
        },
      },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 4 },
      },
      { type: 'message_stop' },
    ]
    const sse = frames
      .map((frame) => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n')
      .join('')
    const calls = []
    const injectedFetch = async (url, init) => {
      calls.push({
        url: String(url),
        headers: { ...init.headers },
        body: JSON.parse(init.body),
        serialized: init.body,
      })
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const client = api.createAnthropicClient({
      apiKey: 'sk-ant-synthetic-audit',
      baseUrl: 'https://audit.example.test',
      model: 'claude-sonnet-4-6',
      providerId: 'audit',
      inputModalities: ['text', 'image'],
      promptCache: { mode: 'automatic', retention: '1h' },
      headers: { 'X-Audit': 'yes', 'x-api-key': 'must-not-win' },
      fetch: injectedFetch,
    })
    const request = {
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
      systemPrompt: 'system',
      reasoningEffort: 'high',
      maxOutputTokens: 40,
      signal,
    }
    const prepared = await client.prepare(request)
    assert.equal(calls.length, 0)
    assert.equal(prepared.validation.status, 'partial')
    assert(prepared.validation.gaps.includes('limit-unverified'))
    assert.equal(prepared.validation.coverage, 'final-protocol')
    assert.equal(prepared.validation.native, 'absent')
    assert.equal(prepared.measurement.input.coverage, 'complete')
    assert.equal(prepared.measurement.output.effectiveCap, 40)
    assert.deepEqual(prepared.textOutput, { status: 'allowed', reason: 'ordinary-text' })
    const events = []
    for await (const event of prepared.stream()) events.push(event)
    assert.deepEqual(
      events.map((event) => event.type),
      ['usage', 'reasoning', 'text/chunk', 'tool_call', 'usage', 'end'],
    )
    assert.equal(events[0].usage.inputTokens, 7)
    assert.equal(events[0].usage.cacheReadTokens, 2)
    assert.equal(events[1].text, 'audit thought')
    assert.equal(events[2].text, 'audit answer')
    assert.deepEqual(events[3].call, {
      id: 'audit_call',
      name: 'read',
      args: { path: 'a' },
    })
    assert.equal(events[5].thinkingBlocks[0].signature, 'audit-sig')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://audit.example.test/v1/messages')
    assert.equal(calls[0].headers['x-api-key'], 'sk-ant-synthetic-audit')
    assert.equal(calls[0].headers['anthropic-version'], '2023-06-01')
    assert.equal(calls[0].headers['Content-Type'], 'application/json')
    assert.equal(calls[0].headers['x-audit'], 'yes')
    assert.equal(calls[0].headers['X-Audit'], undefined)
    assert.equal(calls[0].body.model, 'claude-sonnet-4-6')
    assert.deepEqual(calls[0].body.thinking, { type: 'adaptive' })
    assert.deepEqual(calls[0].body.output_config, { effort: 'high' })
    assert.equal(calls[0].body.max_tokens, 40)
    assert.equal(calls[0].body.system[0].cache_control.ttl, '1h')
    assert.equal(prepared.measurement.packet.bodyBytes, Buffer.byteLength(calls[0].serialized))
    assert.equal(prepared.measurement.payloadIdentity.kind, 'http-json-body')
    assert.equal(prepared.measurement.payloadIdentity.id.length, 64)
    const failing = api.createAnthropicClient({
      apiKey: 'sk-ant-synthetic-audit',
      baseUrl: 'https://audit.example.test',
      model: 'claude-sonnet-4-6',
      fetch: async () =>
        Response.json(
          {
            error: {
              message: 'audit body leaks sk-ant-synthetic-audit',
              type: 'authentication_error',
            },
          },
          { status: 401 },
        ),
    })
    const failures = []
    for await (const event of failing.stream({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      systemPrompt: '',
    }))
      failures.push(event)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].type, 'error')
    assert.equal(failures[0].error.code, 'AUTH')
    assert.equal(failures[0].error.httpStatus, 401)
    assert.equal(JSON.stringify(failures[0].error).includes('sk-ant-synthetic-audit'), false)
    assert.equal(
      errorName(() =>
        api.createAnthropicClient({ apiKey: 'sk-ant-synthetic-audit', model: 'audit-model' }),
      ),
      'TypeError',
    )
    assert.deepEqual(api.parseSSE('data: [DONE]\n\n'), [{ type: '[DONE]' }])
    assert.deepEqual(api.translateReasoning('claude-sonnet-4-6', 'high'), {
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    })
    checks = {
      preparedEvidence: true,
      injectedFetchOnly: true,
      streamedThinkingTextToolsUsage: true,
      redactedFailure: true,
      adaptiveThinking: true,
      cacheMarker: true,
    }
    break
  }
  case 'model-gemini': {
    const frames = [
      {
        candidates: [
          {
            index: 0,
            content: {
              parts: [
                {
                  text: 'audit thought',
                  thought: true,
                  thoughtSignature: 'audit-thought-sig',
                },
              ],
            },
          },
        ],
      },
      { candidates: [{ index: 0, content: { parts: [{ text: 'audit answer' }] } }] },
      {
        candidates: [
          {
            index: 0,
            content: {
              parts: [
                {
                  functionCall: { id: 'audit_call', name: 'read', args: { path: 'a' } },
                  thoughtSignature: 'audit-call-sig',
                },
              ],
            },
          },
        ],
      },
      {
        candidates: [{ index: 0, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 7,
          cachedContentTokenCount: 2,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 1,
          totalTokenCount: 12,
        },
      },
    ]
    const sse = frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join('')
    const calls = []
    const injectedFetch = async (url, init) => {
      calls.push({
        url: String(url),
        method: init.method,
        redirect: init.redirect,
        headers: { ...init.headers },
        body: JSON.parse(init.body),
        serialized: init.body,
      })
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const client = api.createGeminiClient({
      apiKey: 'sk-gemini-synthetic-audit',
      baseUrl: 'https://audit.example.test',
      model: 'gemini-3.8-flash',
      providerId: 'audit',
      inputModalities: ['text', 'image'],
      headers: { 'X-Audit': 'yes', 'x-goog-api-key': 'must-not-win' },
      options: {
        generationConfig: { temperature: 0.2 },
        cachedContent: 'projects/audit/locations/global/cachedContents/c1',
      },
      promptCache: { mode: 'off' },
      fetch: injectedFetch,
    })
    const request = {
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
      systemPrompt: 'system',
      reasoningEffort: 'high',
      maxOutputTokens: 40,
      signal,
    }
    const prepared = await client.prepare(request)
    assert.equal(calls.length, 0)
    assert.equal(prepared.validation.status, 'partial')
    assert(prepared.validation.gaps.includes('limit-unverified'))
    assert.equal(prepared.validation.coverage, 'final-protocol')
    assert.equal(prepared.validation.native, 'absent')
    assert.equal(prepared.measurement.input.coverage, 'complete')
    assert.equal(prepared.measurement.output.effectiveCap, 40)
    assert.deepEqual(prepared.textOutput, { status: 'allowed', reason: 'ordinary-text' })
    const events = []
    for await (const event of prepared.stream()) events.push(event)
    assert.deepEqual(events.map((event) => event.type), [
      'reasoning',
      'text/chunk',
      'usage',
      'tool_call',
      'end',
    ])
    assert.equal(events[0].text, 'audit thought')
    assert.equal(events[1].text, 'audit answer')
    assert.deepEqual(events[2].usage, {
      inputTokens: 7,
      inputTokenSemantics: 'includes-cache',
      cacheReadTokens: 2,
      outputTokens: 5,
    })
    assert.deepEqual(events[3].call, {
      id: 'audit_call',
      name: 'read',
      args: { path: 'a' },
    })
    assert.equal(events[4].providerContinuation.kind, 'gemini')
    assert.deepEqual(events[4].providerContinuation.callSignatures, ['audit-call-sig'])
    assert.deepEqual(events[4].providerContinuation.thoughtParts, [
      { text: 'audit thought', thoughtSignature: 'audit-thought-sig' },
    ])
    assert.equal(events[4].providerContinuation.callBindings[0].id, 'audit_call')
    assert.equal(calls.length, 1)
    assert.equal(
      calls[0].url,
      'https://audit.example.test/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
    )
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].redirect, 'error')
    assert.equal(calls[0].headers['x-goog-api-key'], 'sk-gemini-synthetic-audit')
    assert.equal(calls[0].headers['Content-Type'], 'application/json')
    assert.equal(calls[0].headers['x-audit'], 'yes')
    assert.equal(calls[0].headers['X-Audit'], undefined)
    assert.deepEqual(calls[0].body.contents[0], {
      role: 'user',
      parts: [{ text: 'hello' }],
    })
    assert.deepEqual(calls[0].body.generationConfig, {
      temperature: 0.2,
      thinkingConfig: { thinkingLevel: 'high', includeThoughts: true },
      maxOutputTokens: 40,
    })
    assert.equal(calls[0].body.cachedContent, undefined)
    assert.equal(prepared.measurement.packet.bodyBytes, Buffer.byteLength(calls[0].serialized))
    assert.equal(prepared.measurement.payloadIdentity.kind, 'http-json-body')
    assert.equal(prepared.measurement.payloadIdentity.id.length, 64)
    const failing = api.createGeminiClient({
      apiKey: 'sk-gemini-synthetic-audit',
      baseUrl: 'https://audit.example.test',
      model: 'gemini-2.5-flash',
      fetch: async () =>
        Response.json(
          {
            error: {
              code: 401,
              status: 'UNAUTHENTICATED',
              message: 'audit body leaks sk-gemini-synthetic-audit',
            },
          },
          { status: 401 },
        ),
    })
    const failures = []
    for await (const event of failing.stream({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      systemPrompt: '',
    }))
      failures.push(event)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].type, 'error')
    assert.equal(failures[0].error.code, 'AUTH')
    assert.equal(failures[0].error.httpStatus, 401)
    assert.equal(JSON.stringify(failures[0].error).includes('sk-gemini-synthetic-audit'), false)
    assert.equal(
      errorName(() =>
        api.createGeminiClient({ apiKey: 'sk-gemini-synthetic-audit', model: 'gemini-2.5-flash' }),
      ),
      'TypeError',
    )
    assert.deepEqual(api.parseSSE('data: [DONE]\n\n'), [{ type: '[DONE]' }])
    assert.deepEqual(api.translateReasoning('gemini-2.5-flash', 'low'), {
      thinkingConfig: { thinkingBudget: 4096 },
    })
    assert.equal(
      api.geminiModelsURL('https://audit.example.test/v1beta'),
      'https://audit.example.test/v1beta/models',
    )
    checks = {
      preparedEvidence: true,
      injectedFetchOnly: true,
      streamedThinkingTextToolsUsage: true,
      redactedFailure: true,
      thinkingTranslation: true,
      signatureContinuation: true,
    }
    break
  }
  case 'model-bedrock': {
    const streamEvents = [
      {
        contentBlockDelta: {
          contentBlockIndex: 0,
          delta: { reasoningContent: { text: 'audit thought', signature: 'audit-sig' } },
        },
      },
      { contentBlockStop: { contentBlockIndex: 0 } },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { text: 'audit answer' } } },
      { contentBlockStop: { contentBlockIndex: 1 } },
      {
        contentBlockStart: {
          contentBlockIndex: 2,
          start: { toolUse: { toolUseId: 'audit_call', name: 'read' } },
        },
      },
      {
        contentBlockDelta: {
          contentBlockIndex: 2,
          delta: { toolUse: { input: '{"path":"a"}' } },
        },
      },
      { contentBlockStop: { contentBlockIndex: 2 } },
      { messageStop: { stopReason: 'tool_use' } },
      {
        metadata: {
          usage: {
            inputTokens: 7,
            outputTokens: 4,
            cacheReadInputTokens: 2,
            totalTokens: 13,
          },
        },
      },
    ]
    const calls = []
    let destroyed = 0
    const runtime = {
      async send(command, options) {
        calls.push({
          command: command?.constructor?.name,
          input: command?.input,
          abortSignal: options?.abortSignal,
          hasAbortSignal: options?.abortSignal instanceof AbortSignal,
        })
        return {
          stream: (async function* () {
            for (const event of streamEvents) yield event
          })(),
        }
      },
      destroy() {
        destroyed++
      },
    }
    const client = api.createBedrockClient(
      {
        model: 'anthropic.claude-sonnet-4-6',
        providerId: 'audit',
        region: 'us-east-1',
        inputModalities: ['text', 'image'],
        runtimeOptions: {
          endpoint: 'https://audit.example.test',
          credentials: { accessKeyId: 'audit-access', secretAccessKey: 'audit-secret' },
        },
      },
      runtime,
    )
    const request = {
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
      systemPrompt: 'system',
      reasoningEffort: 'high',
      maxOutputTokens: 400,
      signal,
    }
    const prepared = await client.prepare(request)
    assert.equal(calls.length, 0)
    assert.equal(prepared.validation.status, 'partial')
    assert(prepared.validation.gaps.includes('limit-unverified'))
    assert.equal(prepared.validation.coverage, 'final-protocol')
    assert.equal(prepared.validation.native, 'absent')
    assert.equal(prepared.measurement.input.coverage, 'complete')
    assert.equal(prepared.measurement.output.effectiveCap, 400)
    assert.equal(prepared.measurement.packet.sizeKind, 'sdk-command-estimate')
    assert.equal(prepared.measurement.payloadIdentity.kind, 'sdk-command-estimate')
    assert(prepared.measurement.packet.sdkCommandBytesEstimate > 0)
    assert.equal(prepared.measurement.packet.bodyBytes, undefined)
    assert.deepEqual(prepared.textOutput, { status: 'allowed', reason: 'ordinary-text' })
    const events = []
    for await (const event of prepared.stream()) events.push(event)
    assert.deepEqual(
      events.map((event) => event.type),
      ['reasoning', 'text/chunk', 'tool_call', 'usage', 'end'],
    )
    assert.equal(events[0].text, 'audit thought')
    assert.equal(events[1].text, 'audit answer')
    assert.deepEqual(events[2].call, { id: 'audit_call', name: 'read', args: { path: 'a' } })
    assert.deepEqual(events[3].usage, {
      inputTokens: 7,
      outputTokens: 4,
      cacheReadTokens: 2,
      inputTokenSemantics: 'excludes-cache',
    })
    assert.equal(events[4].providerContinuation.kind, 'bedrock')
    assert.deepEqual(events[4].providerContinuation.reasoningBlocks, [
      { reasoningText: { text: 'audit thought', signature: 'audit-sig' } },
    ])
    assert.equal(events[4].providerContinuation.producerWitness.version, 1)
    assert.equal(events[4].providerContinuation.producerWitness.callCount, 1)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, 'ConverseStreamCommand')
    assert.equal(calls[0].hasAbortSignal, true)
    assert.equal(calls[0].abortSignal.aborted, false)
    assert.equal(calls[0].input.modelId, 'anthropic.claude-sonnet-4-6')
    assert.deepEqual(calls[0].input.system, [{ text: 'system' }])
    assert.deepEqual(calls[0].input.messages[0], {
      role: 'user',
      content: [{ text: 'hello' }],
    })
    assert.deepEqual(calls[0].input.additionalModelRequestFields, {
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    })
    assert.deepEqual(calls[0].input.inferenceConfig, { maxTokens: 400 })
    const capped = prepared.withOutputCap(200)
    assert.equal(capped.measurement.output.effectiveCap, 200)
    assert.equal(capped.measurement.payloadIdentity.kind, 'sdk-command-estimate')
    assert.notEqual(capped.measurement.payloadIdentity.id, prepared.measurement.payloadIdentity.id)
    assert.equal(destroyed, 0)
    await client.dispose()
    await client.dispose()
    assert.equal(destroyed, 0)

    const failingRuntime = {
      async send() {
        throw Object.assign(new Error('audit body leaks sk-bedrock-synthetic-audit'), {
          name: 'UnrecognizedClientException',
          code: 'UnrecognizedClientException',
          $metadata: { httpStatusCode: 403 },
          cause: new Error('raw cause sk-bedrock-synthetic-audit'),
        })
      },
      destroy() {},
    }
    const failing = api.createBedrockClient(
      { model: 'anthropic.claude-sonnet-4-6', providerId: 'audit', region: 'us-east-1' },
      failingRuntime,
    )
    const failures = []
    for await (const event of failing.stream({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      systemPrompt: '',
    }))
      failures.push(event)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].type, 'error')
    assert.equal(failures[0].error.code, 'AUTH')
    assert.equal(failures[0].error.httpStatus, 403)
    assert.equal(failures[0].error.message, 'bedrock request failed (AUTH)')
    assert.equal(failures[0].error.cause, undefined)
    assert.equal(
      JSON.stringify(failures[0].error).includes('sk-bedrock-synthetic-audit'),
      false,
    )
    assert.equal(api.resolveBedrockRegion(undefined, {}), 'us-east-1')
    assert.equal(api.resolveBedrockRegion(undefined, { AWS_REGION: 'eu-west-1' }), 'eu-west-1')
    assert.deepEqual(api.translateReasoning('anthropic.claude-sonnet-4-6', 'high'), {
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    })
    checks = {
      preparedEvidence: true,
      injectedRuntimeOnly: true,
      streamedReasoningTextToolsUsage: true,
      redactedFailure: true,
      providerWitnessContinuation: true,
      cappedDerivative: true,
      disposeLifecycle: true,
    }
    break
  }
  case 'image-validation': {
    const validInput = { mediaType: 'image/png', dataBase64: pngBase64 }
    const info = await api.validateImage(validInput, { signal })
    assert.deepEqual(info, { width: 1, height: 1, frames: 1 })
    const cached = await api.validateImage(validInput, { signal })
    assert.deepEqual(cached, info)
    assert.notEqual(cached, info)

    // Structural refusal happens before any decoder child starts.
    const wrongType = await api
      .validateImage({ mediaType: 'image/jpeg', dataBase64: pngBase64 })
      .then(() => null, (error) => error)
    assert(wrongType instanceof api.InvalidImageError)
    assert.equal(wrongType.name, 'InvalidImageError')
    assert.equal(wrongType.message, 'Invalid image: bytes do not match declared media type')

    // Decoder refusal: JPEG magic with a truncated body reaches the native child and fails there.
    const brokenJpeg = Buffer.from('/9j/4AAQSkZJRgABAQ', 'base64').toString('base64')
    const decodeFailure = await api
      .validateImage({ mediaType: 'image/jpeg', dataBase64: brokenJpeg })
      .then(() => null, (error) => error)
    assert(decodeFailure instanceof api.InvalidImageError)
    assert.equal(decodeFailure.name, 'InvalidImageError')
    assert.equal(decodeFailure.message, 'Invalid image: image cannot be fully decoded or exceeds dimension/frame limits')

    // Both children have settled; no decoder process or timer keeps this consumer alive.
    checks = { info, cachedCopy: true, structuralRefusal: true, decoderRefusal: true }
    break
  }
  case 'mcp-authorization': {
    const endpoint = 'https://docs.example.test/books/mcp'
    const issuer = 'https://login.example.test/library'
    const flow = api.createMcpAuthorization({ endpoint, wwwAuthenticate: 'Bearer scope="read"' }, signal)
    try {
      const resource = flow.acceptResourceMetadata({
        url: 'https://docs.example.test/.well-known/oauth-protected-resource/books/mcp',
        status: 200,
        body: { resource: endpoint, authorization_servers: [issuer], scopes_supported: ['read', 'write'] },
      })
      assert.deepEqual(resource.scopes, ['read'])
      const client = { issuer, clientId: 'reader', redirectUri: 'https://app.example.test/cb' }
      const [url] = flow.selectClient(client)
      assert.equal(url, 'https://login.example.test/.well-known/oauth-authorization-server/library')
      const body = {
        issuer: 'https://login.example.test/other',
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      }
      assert.throws(() => flow.acceptServerMetadata({ url, status: 200, body }), { code: 'ISSUER_MISMATCH' })
      assert.equal(flow.phase, 'failed')
      assert.equal(flow.signal.aborted, true)
      checks = { scopes: resource.scopes, issuerMismatchRejected: true }
    } finally {
      flow.dispose()
    }
    break
  }
  case 'media': {
    assert.equal(typeof api.openChromiumVideo, 'function')
    const source = new Blob(['fixture'])
    const elements = { video: () => assert.fail('Cancelled open requested a video element') }
    await assert.rejects(api.openChromiumVideo(source, elements, AbortSignal.abort()), { code: 'CANCELLED' })
    const png = Buffer.from(pngBase64, 'base64')
    const range = { startMs: 1, endMs: 11, count: 3 }
    const decoder = async () => ({
      info: { kind: 'video', durationMs: 11, width: 1, height: 1 },
      frame: async () => png,
    })
    const media = await api.openMedia(source, decoder, signal)
    try {
      const times = api.frameTimes(media.info.durationMs, range)
      assert.deepEqual(times, [1, 4, 7])
      const frames = await media.frames(range)
      assert.deepEqual(
        frames.map((frame) => frame.atMs),
        times,
      )
      assert.equal(frames[1].file.name, 'frame-4ms.png')
      assert.equal(frames[1].file.type, 'image/png')
      assert.deepEqual(Buffer.from(await frames[1].file.arrayBuffer()), png)
      await assert.rejects(media.frames({ atMs: 11 }), { code: 'INVALID_SELECTION' })
      checks = { times, type: frames[1].file.type }
    } finally {
      media.close()
    }
    await assert.rejects(media.frames({ atMs: 0 }), { code: 'CLOSED' })
    break
  }
  case 'model-catalog': {
    const source = { protocol: 'gemini', baseURL: 'https://catalog.invalid' }
    const [url] = api.catalogTargets(source)
    assert.equal(url, 'https://catalog.invalid/v1beta/models?pageSize=1000')
    assert.deepEqual(api.catalogTargets({ ...source, modelsURL: 'https://other.invalid/models' }), [])
    const first = api.parseCatalogPage(source.protocol, {
      models: [
        { name: 'models/chat', displayName: 'Remote', inputTokenLimit: 4096 },
        { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
      ],
      nextPageToken: 'two&x=1',
    })
    const next = api.nextCatalogUrl(source.protocol, url, first.next)
    const page = new URL(next)
    assert.deepEqual(page.searchParams.getAll('pageToken'), ['two&x=1'])
    page.searchParams.delete('pageToken')
    assert.equal(page.href, url)
    assert.equal(api.nextCatalogUrl(source.protocol, next, first.next), undefined)
    const second = api.parseCatalogPage(source.protocol, {
      models: [{ name: 'models/chat' }, { name: 'models/vision' }],
    })
    const local = [{ id: 'chat', name: 'Pinned', options: { enabled: true } }]
    const draft = api.mergeCatalog(local, [...first.models, ...second.models])
    assert.deepEqual(draft, [
      { id: 'chat', name: 'Pinned', options: { enabled: true }, contextWindow: 4096 },
      { id: 'vision', name: 'vision' },
    ])
    draft[0].options.enabled = false
    assert.equal(local[0].options.enabled, true)
    checks = { models: draft.map((model) => model.id), contextWindow: draft[0].contextWindow }
    break
  }
  case 'responses-video': {
    const videoId = 'clip'
    const request = api.createVideoRequest({ videoId, prompt: 'Describe the first frame.' })
    assert.equal(request.store, false)
    assert.deepEqual(request.input[0].content[1], {
      type: 'input_video_reference',
      execution: 'client',
      video_id: videoId,
    })
    assert.deepEqual(request.tools, [{ type: 'video_read', execution: 'client' }])
    const call = {
      type: 'video_read_call',
      id: 'item-1',
      call_id: 'read-1',
      video_id: videoId,
      status: 'completed',
      start_seconds: 0,
      end_seconds: 1,
      modalities: ['frames'],
      frames: { fps: 1 },
    }
    const body = Response.json({ status: 'completed', output: [call] })
    const response = await api.decodeVideoResponse(body, signal)
    const inspection = api.inspectVideoResponse(request, response)
    assert.deepEqual(inspection, {
      kind: 'calls',
      calls: [
        {
          kind: 'read',
          videoId,
          callId: 'read-1',
          startSeconds: 0,
          endSeconds: 1,
          modalities: ['frames'],
          frames: { fps: 1 },
        },
      ],
    })
    const reads = []
    const imageUrl = 'data:image/png;base64,' + pngBase64
    const read = (selection) => {
      reads.push(selection)
      return { frames: [{ timestampSeconds: 0, imageUrl }] }
    }
    const other = { ...call, id: 'item-2', call_id: 'read-2', video_id: 'other' }
    await assert.rejects(
      api.advanceVideoResponse(request, { ...response, output: [call, other] }, { read, signal }),
      { code: 'INVALID_CALL' },
    )
    assert.deepEqual(reads, [])
    const step = await api.advanceVideoResponse(request, response, { read, signal })
    assert.equal(step.kind, 'continue')
    assert.deepEqual(step.request.input, [
      ...request.input,
      { ...call, execution: 'client' },
      {
        type: 'video_read_call_output',
        status: 'completed',
        execution: 'client',
        call_id: 'read-1',
        output: { frames: [{ timestamp_seconds: 0, image_url: imageUrl }] },
      },
    ])
    const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] }
    const final = await api.advanceVideoResponse(
      step.request,
      { status: 'completed', output: [message] },
      { read, signal },
    )
    assert.deepEqual(final, { kind: 'final', text: answer })
    assert.deepEqual(reads, inspection.calls)
    checks = { reads: reads.length, result: final.kind }
    break
  }
  case 'runtime-install': {
    const dist = 'https://nodejs.org/dist/'
    const archive = 'node-v24.0.0-linux-arm64.tar.xz'
    const digest = sha256('synthetic archive')
    const metadata = new Map([
      [dist + 'index.json', JSON.stringify([{ version: 'v24.0.0', files: ['linux-arm64'], npm: '11.3.0' }])],
      [dist + 'v24.0.0/SHASUMS256.txt', digest + '  ' + archive + '\n'],
    ])
    const requested = []
    const installer = api.createNodeInstaller({
      async fetchOfficial(url) {
        requested.push(url)
        return new Response(metadata.get(url))
      },
      unpack: assert.fail,
      inspect: assert.fail,
    })
    const request = {
      version: 'v24.0.0',
      arch: 'arm64',
      source: { kind: 'official' },
      directory: path.resolve('planned-node'),
    }
    const range = { ...request, version: '24.x' }
    await assert.rejects(installer.prepare(range, signal), { code: 'INVALID_REQUEST' })
    const { release } = await installer.prepare(request, signal)
    assert.deepEqual(requested, [...metadata.keys()])
    assert.equal(release.archiveName, archive)
    assert.equal(release.url, dist + 'v24.0.0/' + archive)
    assert.equal(release.sha256, digest)
    assert.equal(release.npmVersion, '11.3.0')
    checks = { archive: release.archiveName, metadataRequests: requested.length }
    break
  }
  case 'sdk': {
    const { sessionId, inputId } = context
    const message = { inputId, prompt: 'Summarize the ledger.', signal }
    const chunk = { type: 'assistant/chunk', sessionId, inputId, text: answer }
    const result = { type: 'result', sessionId, inputId, input: { inputId, status: 'completed', answer } }
    const events = []
    let exitCode = 0
    const session = api.createSession({
      sessionId,
      workspace,
      async transport({ args, stdin, stdout }) {
        assert.equal(args[0], 'ask')
        assert.ok(args.includes('--input-id=' + inputId))
        assert.equal(stdin, message.prompt)
        await stdout(Buffer.from(JSON.stringify(chunk) + '\n' + JSON.stringify(result) + '\n'))
        return { exitCode }
      },
    })
    const unsubscribe = session.subscribe((event) => {
      events.push(event)
    })
    try {
      assert.deepEqual(await session.send(message), result)
      assert.deepEqual(events, [chunk, result])
      exitCode = 1
      await assert.rejects(session.send(message), { code: 'CLI_EXIT', exitCode })
      assert.deepEqual(events, [chunk, result, chunk])
    } finally {
      unsubscribe()
      await session.close()
    }
    await assert.rejects(session.send(message), { code: 'CLOSED' })
    checks = { status: result.input.status, mismatchedExitRejected: true }
    break
  }
  case 'session-title': {
    const text = '核對  運費 🦊'
    assert.equal(api.localSessionTitle('https://example.test\n# ' + text), '核對 運費 🦊')
    const snapshot = { sessionId: 'ledger', birth: 'first', revision: 2, title: null }
    const selection = [{ role: 'user', type: 'text', selected: true, confirmed: true, text }]
    const job = api.prepareTitleSuggestion(snapshot, selection, signal)
    assert.deepEqual(job.request.messages, [{ role: 'user', content: JSON.stringify([text]) }])
    const draft = job.parse('{"title":"運費核對"}', snapshot)
    assert.equal(draft, '運費核對')
    assert.deepEqual(job.change(draft, snapshot), { expected: snapshot, title: draft })
    assert.throws(() => job.change(draft, { ...snapshot, revision: 3 }), { code: 'STALE' })
    checks = { selected: selection.length, staleChangeRejected: true }
    break
  }
  case 'telemetry': {
    const report = api.createTelemetryReport()
    const inputId = 'sample-input'
    const admitted = { revision: 1, fact: { type: 'input/admitted', inputId, text: answer } }
    assert.equal(report.event(admitted), '{"type":"input/admitted"}\n')
    assert.equal(report.event(admitted), undefined)
    const start = report.event({ revision: 2, fact: { type: 'turn/start', inputId } })
    assert.deepEqual(JSON.parse(start), { type: 'turn/start', turn: 1 })
    const end = report.event({ revision: 3, fact: { type: 'turn/end', inputId, start: 2, answer } })
    assert.deepEqual(JSON.parse(end), { type: 'turn/end', turn: 1 })
    const summary = report.summary()
    assert.equal(summary.history, 'prefix')
    assert.equal(summary.inputs.admitted, 1)
    assert.equal(summary.turns.completed, 1)
    assert.equal(summary.turns.withoutEnd, 0)
    assert.equal(JSON.stringify(summary).includes(answer), false)
    assert.equal(JSON.stringify(summary).includes(inputId), false)
    checks = { history: summary.history, completed: summary.turns.completed, rawTextOmitted: true }
    break
  }
  case 'ui-language': {
    assert.deepEqual(api.languages.map(v => v.id), ['zh-Hant', 'zh-Hans', 'en'])
    assert.equal(api.label(api.languageFrom('zh-CN'), '介面語言'), '界面语言')
    assert.equal(api.label('en', '介面語言'), 'Interface language')
    assert.equal(api.message('en', '{file}', { file: '介面語言' }), '介面語言')
    break
  }
  case 'web-search': {
    const plan = api.prepareWebSearch('https://search.example.test/search', { query: ' A & B ', page: 2 })
    const params = new URL(plan.url).searchParams
    assert.equal(params.get('q'), 'A & B')
    assert.equal(params.get('pageno'), '2')
    const requests = []
    const page = await plan.execute(async (url, { method, credentials }) => {
      requests.push({ url, method, credentials })
      return Response.json({
        results: [
          { title: 'First', url: 'https://docs.example.test/page#one', content: 'A  & B' },
          { title: 'Duplicate', url: 'https://docs.example.test/page#two' },
        ],
      })
    }, signal)
    assert.deepEqual(requests, [{ url: plan.url, method: 'GET', credentials: 'omit' }])
    assert.equal(page.results.length, 1)
    assert.equal(page.results[0].url, 'https://docs.example.test/page#one')
    assert.equal(page.results[0].snippet, 'A & B')
    assert.equal(page.results[0].trust, 'untrusted-web-content')
    assert.equal(page.skipped, 1)
    assert.equal(page.nextPage, 3)
    checks = { trust: page.results[0].trust, skipped: page.skipped, nextPage: page.nextPage }
    break
  }
  case 'windows-sandbox': {
    const hostFolder = 'D:\\Fixtures\\A&B'
    const plan = api.createWindowsSandboxPlan({
      scope: 'ledger',
      sessionId: 'review',
      birth: 'first',
      hostFolder,
      snapshotSha256: sha256(answer),
    })
    const { configuration, summary } = plan
    assert.ok(configuration.includes('<HostFolder>D:\\Fixtures\\A&amp;B</HostFolder>'))
    assert.ok(configuration.includes('<ReadOnly>true</ReadOnly>'))
    assert.ok(configuration.includes('<Networking>Disable</Networking>'))
    assert.equal(summary.policy.readOnly, true)
    assert.equal(summary.configSha256, sha256(configuration))
    assert.equal(summary.policy.hostFolderSha256, sha256(hostFolder))
    const sandboxId = '12345678-1234-4321-8123-123456789abc'
    const receipt = { sandboxId, digest: summary.digest, started: true, stopped: true, outcome: 'completed' }
    assert.deepEqual(plan.verifyReceipt(sandboxId, receipt, null), { verified: false, reason: 'evidence' })
    checks = { readOnly: summary.policy.readOnly, missingEvidenceRejected: true }
    break
  }
  case 'workflow': {
    const scope = { sessionId: 'ledger', birth: 'first', runId: 'audit' }
    const definition = {
      name: 'Audit',
      steps: [
        { name: 'Read', text: 'Read the totals.\n' },
        { name: 'Check', text: 'Check for rounding errors.' },
      ],
    }
    const idle = api.replayWorkflow(scope)
    const first = api.transitionWorkflow(idle, { type: 'start', expected: idle.ref, definition })
    assert.equal(first.kind, 'applied')
    const { inputId, text } = first.input
    assert.equal(text, definition.steps[0].text)
    const waiting = api.replayWorkflow(scope, JSON.parse(JSON.stringify([first.event])))
    assert.deepEqual(waiting, first.state)
    const receipt = { type: 'receipt', expected: waiting.ref, inputId, text, status: 'completed' }
    assert.deepEqual(api.transitionWorkflow(waiting, { ...receipt, text: text.trim() }), {
      kind: 'rejected',
      reason: 'text-mismatch',
    })
    const ready = api.transitionWorkflow(waiting, receipt)
    assert.equal(ready.kind, 'applied')
    assert.equal(ready.state.phase, 'ready')
    assert.equal(ready.state.completed, 1)
    assert.equal(ready.input, null)
    const next = api.transitionWorkflow(ready.state, { type: 'continue', expected: ready.state.ref })
    assert.equal(next.kind, 'applied')
    assert.equal(next.input.stepIndex, 1)
    assert.notEqual(next.input.inputId, inputId)
    assert.equal(next.input.text, definition.steps[1].text)
    checks = { completed: ready.state.completed, nextStep: next.input.stepIndex }
    break
  }
  case 'tool-deadline': {
    const stoppedBeforeStart = new Error('Cancelled before tool admission')
    const skipped = api.startToolCall(() => assert.fail('Pre-cancelled producer ran'), {
      signal: AbortSignal.abort(stoppedBeforeStart),
    })
    const skippedOutcome = await skipped.outcome
    assert.equal(skippedOutcome.kind, 'cancelled')
    assert.equal(skippedOutcome.reason, stoppedBeforeStart)
    assert.equal(await skipped.settlement, 'not-started')

    const journal = path.join(workspace, 'synthetic-external-effect.log')
    await fs.writeFile(journal, '')
    const witnessed = {}
    for (const kind of ['cancelled', 'timed-out']) {
      const parent = new AbortController()
      const parentReason = new Error('Cancelled while the tool was active')
      const enableEffect = Promise.withResolvers()
      const timeoutMs = kind === 'timed-out' ? 5 : undefined
      let scoped,
        starts = 0,
        ended = false
      const call = api.startToolCall(
        async (child) => {
          scoped = child
          starts++
          await enableEffect.promise
          // Deliberately ignore the signal. The external effect still occurs
          // when the fixture releases it, after the caller observes the outcome.
          await fs.appendFile(journal, kind + '\n')
          return answer
        },
        { signal: parent.signal, timeoutMs },
      )
      const settlement = call.settlement.then((status) => {
        ended = true
        return status
      })
      const previous = await fs.readFile(journal, 'utf8')
      if (kind === 'cancelled') parent.abort(parentReason)

      const outcome = await call.outcome
      assert.equal(outcome.kind, kind)
      assert.equal(starts, 1)
      assert.notEqual(scoped, parent.signal)
      assert.equal(scoped.aborted, true)
      if (outcome.kind === 'cancelled') {
        assert.equal(outcome.reason, parentReason)
        assert.equal(scoped.reason, parentReason)
      } else {
        assert(outcome.error instanceof api.ToolDeadlineError)
        assert.equal(outcome.error.code, 'TOOL_TIMEOUT')
        assert.equal(outcome.error.timeoutMs, timeoutMs)
        assert.equal(scoped.reason, outcome.error)
        assert.equal(parent.signal.aborted, false)
      }
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(ended, false)
      assert.equal(await fs.readFile(journal, 'utf8'), previous)

      enableEffect.resolve()
      assert.equal(await settlement, 'fulfilled')
      assert.equal(await call.outcome, outcome)
      assert.equal(await fs.readFile(journal, 'utf8'), previous + kind + '\n')
      witnessed[kind] = { pendingAtOutcome: true, lateSettlement: 'fulfilled', externalEffectObserved: true }
    }
    checks = { skipped: 'not-started', ...witnessed }
    break
  }
  case 'session-diagnostics': {
    const fields = [
      'schema',
      'observer',
      'queuedCount',
      'active',
      'queueDormant',
      'hold',
      'composer',
      'draftReceipt',
      'modelStage',
      'fault',
      'completedWork',
    ].sort()
    const report = (evidence) => {
      const projected = api.projectSessionDiagnostics(evidence)
      const serialized = api.serializeSessionDiagnostics(evidence)
      const parsed = JSON.parse(serialized)
      assert.deepEqual(parsed, { ...projected })
      assert.deepEqual(Object.keys(parsed).sort(), fields)
      assert.equal(parsed.completedWork, 'not-checked')
      return projected
    }
    const unavailable = report({
      observer: 'unavailable',
      queuedCount: 0,
      active: 'started',
      modelStage: 'receiving',
      draftReceipt: 'matched',
      fault: 'observer',
    })
    assert.equal(unavailable.observer, 'unavailable')
    assert.equal(unavailable.queuedCount, null)
    assert.equal(unavailable.active, 'unknown')
    assert.equal(unavailable.modelStage, 'unknown')
    assert.equal(unavailable.composer, 'unknown')
    assert.equal(unavailable.draftReceipt, 'unknown')
    assert.equal(unavailable.fault, 'observer')
    assert.equal(report({ observer: 'unavailable', fault: 'tool-timeout' }).fault, 'unknown')
    const idle = report({
      observer: 'journal-only',
      queuedCount: 0,
      active: 'idle',
      completedWork: 'verified',
    })
    assert.equal(idle.queuedCount, 0)
    assert.equal(idle.completedWork, 'not-checked')

    const live = { observer: 'live', queuedCount: 7, active: 'started' }
    const receiving = report({ ...live, modelStage: 'receiving' })
    const retrying = report({ ...live, modelStage: 'retrying', draftReceipt: 'matched' })
    const journal = report({ ...live, observer: 'journal-only', modelStage: 'receiving' })
    assert.equal(receiving.queuedCount, 7)
    assert.equal(retrying.queuedCount, 7)
    assert.equal(journal.queuedCount, 7)
    assert.equal(receiving.modelStage, 'receiving')
    assert.equal(retrying.modelStage, 'retrying')
    assert.equal(journal.modelStage, 'unknown')
    assert.equal(receiving.draftReceipt, 'unknown')
    assert.equal(retrying.draftReceipt, 'matched')
    assert.equal(retrying.composer, 'unknown')
    const composerStates = ['empty', 'editing', 'attempted'].map((composer) => {
      const local = report({ observer: 'unavailable', composer })
      assert.equal(local.composer, composer)
      assert.equal(local.draftReceipt, 'unknown')
      assert.equal(local.queuedCount, null)
      return local.composer
    })

    const canary = 'private-診斷-canary'
    const json = api.serializeSessionDiagnostics({
      ...live,
      modelStage: canary,
      composer: canary,
      draftReceipt: canary,
      fault: canary,
      completedWork: canary,
      draftText: canary,
      sessionId: canary,
      transcript: [{ content: canary }],
      toolArguments: { value: canary },
      error: new Error(canary),
    })
    assert.deepEqual(JSON.parse(json), { ...report({ ...live, fault: 'unclassified' }) })
    assert.equal(json.includes(canary), false)
    checks = {
      unavailableQueue: unavailable.queuedCount,
      idleQueue: idle.queuedCount,
      completedWork: idle.completedWork,
      observedQueue: receiving.queuedCount,
      liveStages: [receiving.modelStage, retrying.modelStage],
      journalStage: journal.modelStage,
      observerFault: unavailable.fault,
      draftReceipts: [receiving.draftReceipt, retrying.draftReceipt],
      composerStates,
      privateTextOmitted: true,
    }
    break
  }
  case 'tool-retry': {
    const source = 'ledger.txt'
    const file = path.join(workspace, source)
    const bytes = Buffer.from(answer)
    await fs.writeFile(file, bytes)
    const identity = { operation: 'read-ledger', source, version: sha256(bytes) }
    const busy = Object.assign(new Error('Injected transient read contention'), { code: 'EBUSY' })
    const attempts = []
    const result = await api.runWithToolRetry({
      signal,
      policy: {
        scope: 'read-only',
        identity,
        getCurrentIdentity: () => identity,
        maxRetries: 1,
        initialDelayMs: 1,
        maxDelayMs: 5,
        classify: (error) => ({ kind: error === busy ? 'transient' : 'terminal' }),
      },
      async operation(attempt) {
        attempts.push(attempt.attempt)
        assert.deepEqual(attempt.identity, identity)
        assert.equal(attempt.signal, signal)
        if (attempt.attempt === 1) throw busy
        return fs.readFile(file, { signal: attempt.signal })
      },
    })
    assert.equal(result.status, 'succeeded')
    assert.deepEqual(attempts, [1, 2])
    assert.equal(result.attempts, attempts.length)
    assert.equal(result.lastFailure?.attempt, 1)
    assert.equal(result.lastFailure?.error, busy)
    assert.deepEqual(result.value, bytes)
    checks = {
      attempts,
      transientCode: busy.code,
      readBytes: result.value.length,
      version: sha256(result.value),
    }
    break
  }
  case 'workspace-watch': {
    const target = { kind: 'file', path: 'view.txt' }
    const destination = path.join(workspace, target.path)
    const swap = path.join(workspace, '.view-swap')
    await fs.writeFile(destination, 'before save')
    await fs.writeFile(swap, answer)
    const timeout = AbortSignal.timeout(10_000)
    const watcher = await api.createWorkspaceWatch(workspace)
    let lease
    let cursor
    let event
    try {
      lease = await watcher.subscribe(target, { signal: timeout })
      cursor = lease.cursor
      assert.equal(await fs.readFile(destination, 'utf8'), 'before save')
      const pending = lease.next(cursor)
      await fs.rename(swap, destination)
      event = await pending
      assert.ok(event, 'Timed out waiting for the atomic save hint')
      assert.equal(event.type, 'change')
      assert.notEqual(event.cursor, cursor)
      cursor = event.cursor
      assert.equal(await fs.readFile(destination, 'utf8'), answer)
    } finally {
      watcher.close()
    }
    assert.equal(await lease.next(cursor), null)
    assert.equal(timeout.aborted, false, 'Watcher shutdown must settle the lease before its deadline')
    await assert.rejects(watcher.subscribe(target))
    checks = { path: target.path, event: event.type, revision: String(event.revision), closed: true }
    break
  }
  case 'code-retrieval': {
    const entry = import.meta.resolve('@ih-neo/code-retrieval')
    assert((await fs.stat(new URL('../bench.mjs', entry))).isFile())
    const source = 'rates.mjs'
    const file = path.join(workspace, source)
    const prefix = '\uFEFFexport const currency = "€"\r\n'
    const index = api.createCodeIndex()
    const snippets = []
    let previous
    for (const label of ['運費🦊', '新運費🚚']) {
      const snippet = `export function estimateFreight() { return '${label}' }\r\n`
      const expected = Buffer.from(prefix + snippet)
      await fs.writeFile(file, expected)
      const bytes = await fs.readFile(file)
      assert.deepEqual(bytes, expected)
      const version = sha256(bytes)
      const update = await index.upsert({ path: source, version, bytes })
      assert.equal(update.status, 'indexed')
      if (previous) {
        assert.throws(() => index.search({ text: 'estimateFreight', expectedSnapshot: previous }), {
          code: 'STALE_SNAPSHOT',
        })
      }
      const result = index.search({ text: 'estimateFreight', expectedSnapshot: update.snapshot, limit: 1 })
      assert.equal(result.snapshot, update.snapshot)
      const [hit] = result.hits
      assert.ok(hit, 'Expected a lexical hit for estimateFreight')
      assert.equal(hit.symbol, 'estimateFreight')
      assert.equal(hit.path, source)
      assert.equal(hit.version, version)
      assert.equal(hit.startByte, Buffer.byteLength(prefix))
      assert.equal(hit.endByte, bytes.length)
      assert.equal(hit.startLine, 2)
      assert.equal(hit.endLine, 2)
      assert.deepEqual(Buffer.from(hit.text), bytes.subarray(hit.startByte, hit.endByte))
      snippets.push({ version: hit.version, startByte: hit.startByte, endByte: hit.endByte, text: hit.text })
      previous = update.snapshot
    }
    assert.notEqual(snippets[0].version, snippets[1].version)
    checks = { path: source, snippets, staleSnapshotRejected: true }
    break
  }
  case 'cache-checkpoints': {
    const gen = 'a'.repeat(64),
      series = 'c'.repeat(64),
      scope = 'b'.repeat(64)
    const local = api.createCheckpointVault({ directory: path.join(workspace, 'private'), scope })
    try {
      await local.provision(gen)
      const key = await local.seriesKey(gen, series)
      assert.equal(key.byteLength, 32)
      key.fill(0)
      await local.replace(gen, series, Buffer.from(answer))
      assert.equal(Buffer.from(await local.read(gen, series)).toString(), answer)
      await local.discard(gen)
      await assert.rejects(local.read(gen, series))
    } finally {
      local.close()
    }
    break
  }
  case 'process-input': {
    const binding = { sessionId: 'main', birth: 'first', jobId: 'command', runId: 'first-run' }
    const received = []
    const ch = api.createProcessInputChannel(binding, async (request) => {
      received.push(request.text)
      return true
    })
    const request = { ...binding, requestId: 'line-1', text: '輸入\n', eof: false }
    const ack = await ch.dispatch(request)
    assert.equal(ack.confirmed, true)
    assert.deepEqual(await ch.dispatch(request), ack)
    assert.deepEqual(received, ['輸入\n'])
    ch.close()
    await assert.rejects(ch.dispatch({ ...request, requestId: 'other' }), { code: 'PROCESS_INPUT_CLOSED' })
    break
  }
  case 'sandbox-policy': {
    const plan = api.createSandboxPlan(
      {
        scope: 'workspace',
        sessionId: 'main',
        birth: 'first',
        target: { platform: 'linux' },
        runtimeSha256: '1'.repeat(64),
        revision: '2'.repeat(40),
      },
      { command: 'wc -l journal.txt', interactive: false },
    )
    assert.equal(api.sameSandboxPlan(plan, structuredClone(plan)), true)
    assert.equal(api.sandboxSummary(plan).limits.workspace, 'read-only')
    assert.equal(api.verifySandboxReceipt(plan, 'job', {}, {}), false)
    break
  }
  case 'workspace-runtime': {
    const node = path.resolve('inert-node'),
      elf = Buffer.alloc(64)
    elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])
    elf.writeUInt16LE(2, 16)
    elf.writeUInt16LE(62, 18)
    elf.writeUInt32LE(1, 20)
    elf.writeUInt16LE(64, 52)
    await fs.writeFile(node, elf)
    const measured = await api.createRuntimeInspector(workspace).inspect(node, signal, sha256(elf))
    assert.equal(measured.arch, 'x64')
    assert.deepEqual(
      api.assessRuntime(
        { schema: 1, unresolved: 0, requirements: [{ name: 'addon', os: ['win32'] }] },
        measured,
      ),
      { state: 'incompatible', conflicts: [{ name: 'addon', field: 'os' }] },
    )
    break
  }
  case 'output-retention': {
    const root = path.resolve('output')
    await fs.mkdir(root, { mode: 0o700 })
    const store = await api.openOutputStore({
      root,
      workspaceId: 'project',
      sessionId: 'main.generation',
      spillBytes: 1,
    })
    try {
      const writer = store.begin({ signal })
      await writer.write('UTF-8 ')
      await writer.write('計算')
      const saved = await writer.finish()
      assert.equal(saved.sha256, sha256('UTF-8 計算'))
      assert.equal((await store.read(saved.ref, { offset: 6, limitBytes: 4 })).text, '計')
      assert.equal(await store.remove(saved.ref), true)
    } finally {
      await store.close()
    }
    break
  }
  case 'web-documents': {
    const bytes = Buffer.from(
      '<main><h1>Entries</h1><p>April &amp; May</p><script>untrusted()</script></main>',
    )
    const result = api.readWebDocument({ url: 'https://example.invalid/docs', mediaType: 'text/html', bytes })
    assert.equal(result.trust, 'untrusted-web-content')
    assert.equal(result.source.sha256, sha256(bytes))
    assert.equal(result.excerpts.at(-1).text, 'April & May')
    assert(!result.text.includes('untrusted()'))
    break
  }
  case 'test-support': {
    assert.equal(Buffer.from(api.PNG, 'base64').subarray(1, 4).toString(), 'PNG')
    assert.equal(Buffer.from(api.GIF, 'base64').subarray(0, 4).toString(), 'GIF8')
    assert.equal(Buffer.from(api.JPEG, 'base64').subarray(0, 3).toString('hex'), 'ffd8ff')
    assert.equal(Buffer.from(api.WEBP, 'base64').subarray(0, 4).toString(), 'RIFF')
    assert(api.patch.includes('*** Move to: price.mjs'))
    const peer = await api.startLocalModels()
    try {
      const response = await fetch(peer.baseUrl + '/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'synthetic', input: [] }),
      })
      assert.equal(response.status, 200)
      assert.match(await response.text(), /adapter-ok/)
      assert.deepEqual(peer.calls, ['responses'])
    } finally {
      await peer.close()
    }
    break
  }
  case 'test-catalog': {
    const p = api.inspectTestScripts(
      '{"scripts":{"test":"vitest run test","test:all":"node generate.mjs && vitest run"}}',
      'tools/book',
    )
    assert.equal(p.scripts.find((s) => s.name === 'test').supported, true)
    assert.deepEqual(p.scripts.find((s) => s.name === 'test').filters, ['test'])
    assert.equal(p.scripts.find((s) => s.name === 'test:all').supported, false)
    const paths = api.identifyTestInputs(['package.json', 'package-lock.json', 'src/bill.ts'])
    assert.equal(paths.length, 2)
    assert.match(
      api.testInputFingerprint(paths.map((path) => ({ path, oid: 'b'.repeat(40) }))),
      /^[a-f0-9]{64}$/,
    )
    break
  }
  case 'test-artifacts': {
    const { createHash } = await import('node:crypto')
    const original = Buffer.from('export const freight=2\n'),
      oid = createHash('sha1')
        .update('blob ' + original.length + '\0')
        .update(original)
        .digest('hex')
    const source = {
      revision: '4'.repeat(40),
      files: new Set(['src/rate.ts']),
      unsupported: new Set(),
      metadata() {
        return { oid, size: original.length, mode: '100644' }
      },
      async visit(paths, sink) {
        assert.deepEqual(paths, ['src/rate.ts'])
        sink.begin(paths[0], oid, original.length)
        sink.data(original)
        sink.end()
      },
    }
    const tar = await api.exportTestSource({ source, signal, directory: path.join(workspace, 'archives') })
    const bytes = await fs.readFile(tar.file)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), tar.sha256)
    assert(bytes.includes(original))
    break
  }
  case 'repeat-tool-guard': {
    const g = api.createRepeatToolGuard({ mode: 'pause' }),
      sample = {
        name: 'read_file',
        argumentsJson: '{"path":"calendar.txt"}',
        content: 'April 30',
        effect: 'read',
      }
    for (const seq of [2, 4, 6, 8, 10]) {
      const step = g.prepare({ request: seq, results: [sample] })
      if (seq === 6) assert.equal(step.notice.level, 'remind')
      if (seq === 10) assert.equal(step.notice.level, 'pause')
      assert.equal(step.commit(), true)
      assert.equal(step.commit(), false)
    }
    g.reset()
    assert.equal(g.prepare({ request: 12, results: [sample] }).notice, undefined)
    break
  }
  case 'automation-schedule': {
    const now = '2026-12-05T01:00:00.000Z',
      s = api.createSchedule({
        id: 'audit',
        scope: { workspaceId: 'suite', sessionId: 'ledger' },
        input: { kind: 'reminder', text: 'Read the monthly note' },
        timing: { kind: 'once', dueAt: now },
      })
    assert.equal(api.nextDeadline([s]), now)
    assert.equal(api.previewOccurrence(s, now).scheduleId, 'audit')
    assert.equal(api.transitionSchedule(s, { type: 'plan', now, expectedVersion: s.version }).kind, 'applied')
    break
  }
  case 'session-plan': {
    const s = api.replaySessionPlan('ledger'),
      r = api.transitionSessionPlan(s, {
        type: 'begin',
        sessionId: 'ledger',
        actor: 'operator',
        operationId: 'begin',
        expectedVersion: 0,
      })
    assert.equal(r.kind, 'applied')
    assert.equal(api.isSessionPlanReadOnly(api.replaySessionPlan('ledger', [r.event])), true)
    break
  }
  case 'review-evidence': {
    const text = '甲🙂B'
    const grant = {
      id: 'slice',
      content: text,
      source: { path: 'ledger.ts', version: sha256(text), offset: 61, bytes: 8, totalBytes: 125 },
    }
    const evidence = api.createReviewEvidence([grant], signal)
    try {
      assert.deepEqual(evidence.list(), [{ id: grant.id, source: grant.source }])
      assert.equal(evidence.read({ id: grant.id, maxBytes: 3 }).nextOffset, 64)
      assert.equal(evidence.read({ id: grant.id, offset: 64, maxBytes: 4 }).content, '🙂')
      assert.equal(evidence.search({ query: 'B' }).matches[0].offset, 68)
      const tools = api.createReviewTools(evidence)
      const {
        matches: [hit],
      } = JSON.parse(tools.execute('review_search', { query: '🙂' }))
      assert.deepEqual(hit, { id: 'slice', offset: 64, bytes: 4 })
      const page = JSON.parse(
        tools.execute('review_read', { id: hit.id, offset: hit.offset, maxBytes: hit.bytes }),
      )
      assert.equal(page.content, '🙂')
      assert.throws(() => tools.execute('review_read', { id: grant.id, path: 'other' }), {
        code: 'INVALID_REQUEST',
      })
      assert.throws(() => evidence.read({ id: 'other' }), { code: 'UNKNOWN_SOURCE' })
      assert.throws(() => evidence.read({ id: grant.id, offset: 65 }), { code: 'INVALID_RANGE' })
    } finally {
      evidence.dispose()
    }
    assert.throws(() => evidence.list(), { code: 'DISPOSED' })
    break
  }
  case 'plugin-registry': {
    const pin = (version) =>
      api.pluginContentSha256([
        { path: 'manifest.json', bytes: Buffer.from('{"version":"1.0"}') },
        { path: 'component.bin', bytes: Uint8Array.of(0, version, 255) },
      ])
    const workspaceId = 'books',
      release = {
        sourceId: 'local-repository',
        pluginId: 'review',
        sourceRevision: 'git:' + '1'.repeat(40),
        contentSha256: pin(1),
        version: '1.0.0',
        capabilities: ['files.read', 'files.write'],
      }
    const change = (state, action) =>
      api.changePluginRegistry(state, { workspaceId, expectedRevision: state.revision, ...action })
    const pending = change(api.createPluginRegistry(workspaceId), { action: 'add', release }).state
    assert.equal(api.getPluginGrant(pending, workspaceId, release), null)
    const allowed = change(pending, {
      action: 'approve',
      expected: release,
      capabilities: ['files.read'],
    }).state
    const read = api.inspectPluginRegistry(JSON.parse(JSON.stringify(allowed)), workspaceId)
    assert.deepEqual(api.getPluginGrant(read, workspaceId, release).capabilities, ['files.read'])
    assert.throws(() => api.getPluginGrant(read, 'other', release), { code: 'workspace-mismatch' })
    const next = { ...release, contentSha256: pin(2) }
    assert.equal(api.getPluginGrant(read, workspaceId, next), null)
    const update = change(read, { action: 'update', expected: release, release: next })
    assert.deepEqual(update.diff.revokedCapabilities, ['files.read'])
    assert.equal(api.getPluginGrant(update.state, workspaceId, next), null)
    assert.equal(change(read, { action: 'disable', expected: release }).state.entries[0].grant, null)
    assert.equal(change(read, { action: 'remove', expected: release }).state.entries.length, 0)
    break
  }
  case 'extension-catalog': {
    const c = api.createExtensionCatalog([
        { id: 'base', kind: 'core' },
        { id: 'notes', kind: 'optional', requires: ['base'], defaultEnabled: true },
      ]),
      p = api.createExtensionPreferences('suite')
    assert.deepEqual(c.inspect(p).snapshot.bundleIds, ['base', 'notes'])
    assert.equal(
      c.change(p, {
        workspaceId: 'suite',
        operationId: 'switch',
        expectedRevision: 0,
        bundleId: 'notes',
        action: 'disable',
      }).kind,
      'applied',
    )
    break
  }
  case 'extension-market': {
    const data = {
        name: 'ledger-tools',
        owner: { name: 'Local fixture' },
        plugins: [{ name: 'notes', source: './plugins/notes', description: 'Monthly notes' }],
      },
      c = api.parseMarketplace('claude-code', {
        sourceId: 'local-audit',
        revision: 'git:' + 'ab'.repeat(20),
        path: '.claude-plugin/marketplace.json',
        bytes: new TextEncoder().encode(JSON.stringify(data)),
      })
    assert.equal(c.entries[0].name, 'notes')
    assert.equal(c.entries[0].neoRuntime, 'unsupported')
    const common = { sourceId: 'local-audit', revision: 'git:' + 'ab'.repeat(20) }
    const body = Buffer.from('---\nname: journal\ndescription: Keep records\n---\nInstructions\n')
    const pin = api.prepareMarketSkillPin({
      catalog: c,
      plugin: 'notes',
      manifest: {
        ...common,
        path: 'plugins/notes/.claude-plugin/plugin.json',
        bytes: Buffer.from('{"name":"notes"}'),
      },
      skill: { ...common, path: 'plugins/notes/skills/journal/SKILL.md', bytes: body },
      review: { name: 'journal', description: 'Keep records', sha256: sha256(body) },
    })
    assert.equal(api.diffMarketSkillPins(null, pin).kind, 'install')
    const entry = 'plugins/notes/skills/journal/scripts/check.mjs'
    const manifestPath = 'plugins/notes/.claude-plugin/plugin.json'
    const skillPath = 'plugins/notes/skills/journal/SKILL.md'
    const files = new Set([entry, manifestPath, skillPath])
    assert.deepEqual(api.pluginScriptLocation(entry, files), {
      entry,
      manifestPath,
      skillPath,
      packageRoot: 'plugins/notes',
    })
    files.delete(skillPath)
    assert.throws(() => api.pluginScriptLocation(entry, files), api.MarketParseError)
    assert.equal(
      api
        .replayMarketSkillEvents([
          { type: 'install', pin, reviewedPinSha256: pin.pinSha256, expectedPinSha256: null },
        ])
        .get(pin.id).sha256,
      sha256(body),
    )
    break
  }
  case 'user-questions': {
    const q = api.request(
      { questions: [{ id: 'place', label: 'Location', question: 'Which directory?' }] },
      { sessionId: 'ledger', inputId: 'one', startId: '2.4', callId: 'ask' },
    )
    assert.deepEqual(api.readAnswers(q, { requestId: q.requestId, status: 'dismissed' }), {
      requestId: q.requestId,
      status: 'dismissed',
    })
    break
  }
  case 'approval-policy': {
    const call = {
        workspaceId: 'suite',
        toolId: 'read-file',
        operationId: 'read',
        effectId: 'local-file',
        arguments: { path: 'ledger.txt' },
      },
      r = api.bindApprovalRequest(
        { requestId: 'r', sessionId: 's', startId: '1.2', startedAt: 1, expiresAt: 10, call },
        'rule-1',
      )
    assert.ok(r)
    assert.equal(r.callDigest, api.fingerprintToolCall(call))
    break
  }
  case 'delegated-sessions': {
    const code = 'let n = 4\n'
    const version = createHash('sha1')
      .update('blob ' + Buffer.byteLength(code) + '\0' + code)
      .digest('hex')
    const task = await api.prepareCodingTask({
      revision: 'a'.repeat(40),
      brief: 'update value',
      files: [{ path: 'entry.ts', version, text: code }],
    })
    const suggested = api.parseCodingEdits(
      task,
      JSON.stringify({ edits: [{ file: 1, oldText: '4', newText: '5' }] }),
    )
    assert.equal(suggested.files[0].edits[0].newText, '5')
    let dispatched = 0
    const actor = api.createDelegatedSessions({
      parent: { kind: 'conversation', sessionId: 'ledger', workspaceId: 'project' },
      readGrants: ['ledger-row'],
      port: {
        async run(task, child) {
          dispatched++
          child.report({ status: 'completed', result: task.readRefs[0] })
        },
      },
    })
    const request = {
      kind: 'delegated-read-only',
      childId: 'review',
      purpose: 'review',
      brief: 'Check the ledger row',
      readRefs: ['ledger-row'],
    }
    actor.open(request)
    actor.open(request)
    assert.equal((await actor.join('review')).result, 'ledger-row')
    assert.equal(dispatched, 1)
    break
  }
  case 'compaction': {
    const makeTurn = (index) => ({
      inputId: 'turn-' + index,
      admitted: index * 10 + 1,
      start: index * 10 + 2,
      end: index * 10 + 4,
      revisions: [index * 10 + 1, index * 10 + 3],
      messages: [
        { role: 'user', content: 'request ' + index + ' ' + answer.repeat(40) },
        { role: 'assistant', content: 'answer ' + index + ' ' + answer.repeat(40) },
      ],
    })
    const turns = [makeTurn(0), makeTurn(1), makeTurn(2)]
    const perTurn = api.estimateTurnTokens(turns[0])
    const budget = api.resolveCompactionBudgetForCapacity(api.DEFAULT_COMPACTION_POLICY, {
      contextWindow: 100_000,
    })
    assert.equal(api.shouldCompact(perTurn, budget), false)
    const preparation = api.prepareCompaction({
      sessionId: 'standalone',
      completed: turns,
      retainTokens: perTurn,
    })
    assert(preparation)
    assert.equal(preparation.coveredTurns, 2)
    assert.deepEqual(preparation.firstKept, { turnIndex: 2, messageIndex: 0 })
    const applied = api.applyCompaction(
      turns,
      { summary: '## Goal\nContinue the work.', through: preparation.through },
      'standalone',
    )
    assert(applied)
    assert.equal(applied.messages[0].role, 'user')
    assert(applied.messages[0].content.includes('<compacted-summary>'))
    assert.equal(applied.keptMessages, 2)
    const message = api.compactionSummaryMessage('## Goal\nContinue the work.')
    assert(message.content.includes('<compacted-summary>'))
    const pruned = api.pruneToolResultText('x'.repeat(9000))
    assert(pruned.includes(api.TOOL_RESULT_PRUNE_MARKER))
    checks = {
      coveredTurns: preparation.coveredTurns,
      firstKept: preparation.through.inputId,
      keptMessages: applied.keptMessages,
      thresholdTokens: budget.thresholdTokens,
      retainTokens: budget.retainTokens,
      prunedChars: Array.from(pruned).length,
    }
    break
  }
  case 'mcp-client': {
    assert.equal(typeof api.createMcpStreamableHttpTransport, 'function')
    let observer
    const transport = {
      subscribe(o) {
        observer = o
        return () => {
          observer = undefined
        }
      },
      send(frame) {
        const envelope = { resultType: 'complete', cacheScope: 'private', ttlMs: 0 }
        const result =
          frame.method === 'server/discover'
            ? { ...envelope, supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
            : frame.method === 'tools/list'
              ? { ...envelope, tools: [{ name: 'period', inputSchema: { type: 'object' } }] }
              : { resultType: 'complete', content: [{ type: 'text', text: 'April' }] }
        queueMicrotask(() => observer?.message({ jsonrpc: '2.0', id: frame.id, result }))
      },
      close() {},
    }
    const session = await api.connectMcpClient(transport)
    try {
      assert.deepEqual(await session.listResources(), [])
      assert.equal((await session.listTools())[0].name, 'period')
      assert.equal((await session.callTool('period', {})).content[0].text, 'April')
    } finally {
      await session.close()
    }
    break
  }
  case 'language-service': {
    const register = () => ({ dispose() {} }),
      uri = pathToFileURL(path.join(workspace, 'ledger.ts')).href
    const transport = {
      onClose: register,
      onDispose: register,
      onError: register,
      onRequest: register,
      onNotification: register,
      listen() {},
      end() {},
      dispose() {},
      async sendNotification() {},
      async sendRequest(method) {
        if (method.method === 'initialize')
          return { capabilities: { textDocumentSync: 1, definitionProvider: true, referencesProvider: true } }
        if (method.method === 'textDocument/references')
          return [{ uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } } }]
        if (method.method === 'textDocument/definition')
          return { uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }
        return null
      },
    }
    const service = await api.startLanguageService({
      workspace: { rootUri: pathToFileURL(workspace).href, authorizeDocument: async (u) => u === uri },
      transport,
    })
    try {
      await service.openDocument({ uri, languageId: 'typescript', version: 1, text: 'const total = 2' })
      assert.equal((await service.definition({ uri, version: 1 }, { line: 0, character: 7 }))[0].uri, uri)
      assert.equal(
        (
          await service.references(
            { uri, version: 1 },
            { line: 0, character: 7 },
            { includeDeclaration: true },
          )
        )[0].range.start.character,
        6,
      )
    } finally {
      await service.close()
    }
    break
  }
  case 'token-meter': {
    const components = {
      system: 20,
      toolSchemas: 30,
      visibleText: 10,
      toolArguments: 8,
      toolResults: 16,
      replayedReasoning: 2,
      opaqueContinuation: 0,
      images: 0,
      otherInput: 4,
      framing: 10,
    }
    const sanitize = (counts) =>
      api.sanitizeInputBreakdown({
        coverage: 'complete',
        wireBody: 'private request body',
        components: {
          ...Object.fromEntries(
            Object.entries(counts).map(([key, heuristicTokens]) => [
              key,
              { heuristicTokens, capturedText: 'private component text' },
            ]),
          ),
          vendorExtension: { heuristicTokens: 999, capturedText: 'private extension' },
        },
      })
    const breakdown = sanitize(components)
    assert.deepEqual(breakdown, {
      coverage: 'complete',
      components,
      missing: [],
      knownSubtotal: 100,
      total: 100,
    })
    const partial = sanitize({ system: 20, visibleText: 10, images: 0, toolResults: -1 })
    assert.deepEqual(partial, {
      coverage: 'complete',
      components: { system: 20, visibleText: 10, images: 0 },
      missing: [
        'toolSchemas',
        'toolArguments',
        'toolResults',
        'replayedReasoning',
        'opaqueContinuation',
        'otherInput',
        'framing',
      ],
      knownSubtotal: 30,
    })
    assert.deepEqual(api.sanitizeInputBreakdown({ coverage: 'provider-private-mode' }), {
      coverage: 'unknown',
      components: {},
      missing: Object.keys(components),
      knownSubtotal: 0,
    })

    const comparison = api.compareEstimate(breakdown.total, 125)
    assert.deepEqual(comparison, { estimated: 100, reported: 125, errorTokens: -25, relativeError: -0.2 })
    assert.deepEqual(api.compareEstimate(partial.total, 125), { reported: 125 })
    assert.deepEqual(api.compareEstimate(10, 0), { estimated: 10, reported: 0, errorTokens: 10 })

    // This fixture's wire format preserves every prior byte when it appends messages.
    const { completed } = ledgerHistory()
    const encode = (settings, messages) =>
      Buffer.from([settings, ...messages].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    const settings = {
      system: 'Review ledger v1',
      tools: ['read_file', 'search_text'],
      framing: 'ledger-lines/v1',
    }
    const priorMessages = completed[0].messages
    const priorWire = encode(settings, priorMessages)
    const appendedMessages = [...priorMessages, ...completed[1].messages]
    const request = {
      routeKey: 'fixture:ledger',
      estimatorVersion: 'fixture-v1',
      sessionBirth: 'ledger-log-1',
      sequence: 4,
      attemptId: 'ledger-attempt-4',
      breakdown,
      hasImages: false,
      hasOpaqueContinuation: false,
    }
    const anchor = { request, report: { attemptId: request.attemptId, outcome: 'tools', inputTokens: 125 } }
    const current = {
      ...request,
      sequence: 5,
      attemptId: 'ledger-attempt-5',
      breakdown: sanitize({ ...components, visibleText: 14, toolArguments: 11, toolResults: 29 }),
    }
    const prove = (wire) => {
      if (!wire.subarray(0, priorWire.length).equals(priorWire)) return undefined
      return {
        anchorAttemptId: request.attemptId,
        currentAttemptId: current.attemptId,
        prefix: wire.length === priorWire.length ? 'identical' : 'append-only',
      }
    }
    const continuity = prove(encode(settings, appendedMessages))
    assert.equal(continuity?.prefix, 'append-only')
    const projection = api.projectNextInput(current, anchor, continuity)
    assert.deepEqual(projection, { kind: 'estimate', estimatedInputTokens: 145, deltaTokens: 20 })
    const identical = prove(encode(settings, priorMessages))
    assert.equal(identical?.prefix, 'identical')
    assert.deepEqual(api.projectNextInput({ ...current, breakdown }, anchor, identical), {
      kind: 'estimate',
      estimatedInputTokens: 125,
      deltaTokens: 0,
    })

    const rewritten = prove(encode({ ...settings, system: 'Review ledger v2' }, appendedMessages))
    assert.equal(rewritten, undefined)
    const rejected = {
      editedPrefix: api.projectNextInput(current, anchor, rewritten),
      skippedDispatch: api.projectNextInput({ ...current, sequence: 6 }, anchor, continuity),
      staleProof: api.projectNextInput(current, anchor, { ...continuity, currentAttemptId: 'other-attempt' }),
      wrongReport: api.projectNextInput(
        current,
        { request, report: { ...anchor.report, attemptId: 'other-attempt' } },
        continuity,
      ),
      partialEstimate: api.projectNextInput({ ...current, breakdown: partial }, anchor, continuity),
    }
    assert.deepEqual(rejected, {
      editedPrefix: { kind: 'unavailable', reason: 'unproven-prefix' },
      skippedDispatch: { kind: 'unavailable', reason: 'request-mismatch' },
      staleProof: { kind: 'unavailable', reason: 'unproven-prefix' },
      wrongReport: { kind: 'unavailable', reason: 'unusable-anchor' },
      partialEstimate: { kind: 'unavailable', reason: 'incomplete-estimate' },
    })
    checks = {
      componentCount: Object.keys(breakdown.components).length,
      missing: partial.missing,
      comparison,
      projection,
      rejected,
    }
    break
  }
  case 'usage-pricing': {
    await fs.access(new URL('../PUBLIC-TARIFFS.md', import.meta.resolve('@ih-neo/usage-pricing')))
    const priced = api.summarizeUsagePricing(
      [
        {
          version: 1,
          sessionId: 'local',
          inputId: 'a',
          start: 2,
          step: 2,
          purpose: 'turn',
          outcome: 'end',
          model: 'tool',
          protocol: 'chat',
          attempts: [
            {
              inputTokenSemantics: 'includes-cache',
              inputTokens: 1000,
              cacheReadTokens: 200,
              outputTokens: 10,
            },
          ],
        },
      ],
      {
        catalog: [
          {
            protocol: 'chat',
            model: 'tool',
            billing: 'api',
            rates: { currency: 'USD', input: 2, output: 3, cacheRead: 1, cacheWrite: 'input' },
          },
        ],
      },
    )
    assert.deepEqual(priced.costs, [{ currency: 'USD', amount: 0.00183 }])
    const { getPublicApiTariffScenarios } = await import('@ih-neo/usage-pricing/public-tariffs')
    const published = getPublicApiTariffScenarios('deepseek-flash')
    assert.equal(published.options.length, 2)
    const route = { model: 'deepseek-flash', protocol: 'openai-responses' }
    const estimate = api.createReceiptPricer({
      catalog: [{ ...route, billing: 'api', rates: published.options[1].rates }],
    })
    const receipt = {
      ...route,
      version: 1,
      sessionId: 'book',
      inputId: 'draft',
      purpose: 'turn',
      outcome: 'end',
      start: 1,
      step: 1,
      attempts: [
        { inputTokenSemantics: 'includes-cache', inputTokens: 1000, cacheReadTokens: 800, outputTokens: 100 },
      ],
    }
    assert.equal(estimate(receipt).cost, 0.0001848)
    assert.equal(estimate({ ...receipt, billingKind: 'subscription' }).cost, null)
    break
  }
  case 'session-todos': {
    let saved
    const todos = api.createSessionTodos({
      async load(id, op) {
        return saved
          ? {
              snapshot: saved.snapshot,
              ...(saved.receipt.request.operationId === op && { receipt: saved.receipt }),
            }
          : {}
      },
      async commit(write) {
        saved = write
        return true
      },
    })
    const request = {
      operationId: 'q',
      expectedRevision: 0,
      changes: [{ type: 'add', id: 'c', content: 'Review output' }],
    }
    assert.equal((await todos.update('session', request)).status, 'applied')
    assert.equal((await todos.update('session', request)).status, 'replayed')
    break
  }
  case 'project-skills': {
    const text = '---\nname: books\ndescription: Review entries.\n---\nCompare the totals.'
    const source = {
      kind: 'workspace',
      root: 'qa',
      async list(folder) {
        return folder === '.agents/skills' ? [{ name: 'books', kind: 'directory' }] : []
      },
      async read(path, offset) {
        return { path, offset, version: 'one', totalBytes: Buffer.byteLength(text), content: text }
      },
    }
    const catalog = await api.discoverSkills(source, { signal })
    assert.equal(
      (await api.openSkill(catalog, catalog.skills[0].id, { signal })).body.trim(),
      'Compare the totals.',
    )
    break
  }
  case 'typescript-check': {
    const texts = new Map([
      ['tsconfig.json', '{"files":["cost.ts"]}'],
      ['cost.ts', "const cost: number = 'unknown'"],
    ])
    const source = {
      revision: '9'.repeat(40),
      files: new Set(texts.keys()),
      unsupported: new Set(),
      async visit(paths, sink) {
        for (const file of paths) {
          const bytes = Buffer.from(texts.get(file))
          sink.begin(file, 'blob', bytes.length)
          sink.data(bytes)
          sink.end()
        }
      },
    }
    const check = await api.checkTypeScript({ source, workspace, signal })
    assert.equal(check.status, 'completed')
    assert(check.diagnostics.some((d) => d.code === 2322 && d.file === 'cost.ts' && d.line === 1))
    const refs = await api.findTypeScriptReferences({
      source,
      workspace,
      signal,
      file: 'cost.ts',
      line: 1,
      column: 8,
      includeDeclaration: true,
    })
    assert.equal(refs.status, 'completed')
    assert.equal(refs.locations[0].column, 7)
    assert.equal(refs.checkedFiles, 1)
    assert.equal(api.selectTypeScriptProjects(source.files, 'cost.ts').defaultProject, 'tsconfig.json')
    assert(api.TYPESCRIPT_SNAPSHOT_LIMITS.fileBytes > 0)
    texts.clear()
    for (const [f, t] of Object.entries({
      'tsconfig.json': '{"files":[],"references":[{"path":"./app"}]}',
      'lib/tsconfig.json': '{"compilerOptions":{"composite":true,"outDir":"dist"},"files":["rate.ts"]}',
      'app/tsconfig.json':
        '{"compilerOptions":{"composite":true,"outDir":"dist"},"files":["invoice.ts"],"references":[{"path":"../lib"}]}',
      'lib/rate.ts': 'export const rate = 2',
      'app/invoice.ts':
        'import {rate as shipping} from "../lib/dist/rate.js"; export const invoice=shipping;',
    }))
      texts.set(f, t)
    const graph = await api.findTypeScriptReferences({
      source: { ...source, files: new Set(texts.keys()) },
      workspace,
      signal,
      file: 'lib/rate.ts',
      line: 1,
      column: 14,
      includeDeclaration: true,
    })
    assert.equal(graph.status, 'completed', JSON.stringify(graph.issues))
    assert.equal(graph.checkedFiles, 2)
    assert.equal(graph.projects.filter((p) => p.checked).length, 2)
    assert.ok(graph.locations.some((h) => h.path === 'app/invoice.ts' && h.column > 50))
    texts.clear()
    texts.set('tsconfig.json', '{"files":["invoice.ts"]}')
    texts.set('invoice.ts', 'const rate = 2\nexport const total = rate * 3\n')
    const renameSource = { ...source, revision: 'a'.repeat(40), files: new Set(texts.keys()) }
    const rename = await api.planTypeScriptRename({
      source: renameSource,
      workspace,
      signal: AbortSignal.timeout(30_000),
      file: 'invoice.ts',
      line: 1,
      column: 7,
      newName: 'unitPrice',
    })
    assert.equal(rename.status, 'completed', JSON.stringify(rename.issues))
    assert.equal(rename.revision, renameSource.revision)
    assert.equal(rename.oldName, 'rate')
    assert.equal(rename.newName, 'unitPrice')
    assert.equal(rename.worker?.exitCode, 0)
    assert.deepEqual(
      rename.edits,
      [
        [1, 7],
        [2, 22],
      ].map(([line, column]) => ({
        path: 'invoice.ts',
        line,
        column,
        endLine: line,
        endColumn: column + 4,
        oldText: 'rate',
        newText: 'unitPrice',
      })),
    )
    checks = { revision: rename.revision, edits: rename.edits, worker: rename.worker }
    break
  }
  case 'tool_search': {
    const cat = api.createToolCatalog({
      tools: [
        { name: 'read_notes', description: 'List saved project notes.' },
        { name: 'edit_notes', description: 'Edit project notes.' },
      ],
      allowedNames: ['read_notes'],
    })
    assert.deepEqual(
      cat.search('notes').items.map((i) => i.name),
      ['read_notes'],
    )
    assert.equal(cat.read('edit_notes'), undefined)
    break
  }
  case 'session-goal': {
    const state = api.replaySessionGoal('session')
    const applied = api.transitionSessionGoal(state, {
      type: 'create',
      actor: 'user',
      commandId: 'g',
      expected: null,
      objective: 'Prepare monthly report',
    })
    assert.equal(applied.kind, 'applied')
    assert.equal(api.replaySessionGoal('session', [applied.event]).goal.objective, 'Prepare monthly report')
    const position = { birth: 'native-journal', runId: 'month', goalId: 'g', round: 2 }
    assert.match(api.goalRoundInputId(position), /^goal-round:[a-f0-9]{64}$/)
    assert.notEqual(api.goalRoundInputId(position), api.goalRoundInputId({ ...position, round: 3 }))
    assert.equal(
      api.assessGoalRound(
        { status: 'complete', reason: 'Report delivered', evidence: ['answer'] },
        { evidence: [], jobs: [] },
      ).status,
      'blocked',
    )
    break
  }
  case 'workspace-checks': {
    const fixture = path.join(workspace, 'check.mjs')
    const marker = path.join(process.cwd(), 'check-marker.txt')
    await fs.writeFile(fixture, "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.argv[2], 'ok')\nconsole.log('passed')\n")
    const approvals = []
    const runner = api.createWorkspaceCheckRunner({
      workspace,
      checks: [
        { id: 'fixture', title: 'Fixture check', description: 'literal fixture', argv: ['node', fixture, marker], timeoutMs: 5000 },
      ],
      approve: async (request) => {
        approvals.push(request)
        return request.checkId === 'fixture' && request.unconfined === true && request.warning === api.WORKSPACE_CHECK_UNCONFINED_WARNING
      },
    })
    assert.equal(api.WORKSPACE_CHECK_TOOL_NAME, 'run_workspace_check')
    assert.equal(api.validateCheckCatalog(runner.catalog())[0].id, 'fixture')
    const receipt = await runner.run('fixture')
    assert.equal(receipt.status, 'passed')
    assert.equal(receipt.exitCode, 0)
    assert.equal(receipt.closeObserved, true)
    assert.equal(receipt.truncated, false)
    assert.equal(await fs.readFile(marker, 'utf8'), 'ok')
    assert.equal(approvals.length, 1)
    const missing = await runner.run('absent')
    assert.equal(missing.status, 'unavailable')
    assert.equal(approvals.length, 1)
    checks = { status: receipt.status, denied: missing.status, approvals: approvals.length }
    break
  }
  case 'workspace-memory': {
    const notes = new Map(),
      store = {
        async read(workspace, id) {
          return notes.get(id)
        },
        async list() {
          return [...notes.values()]
        },
        async commit(change) {
          if ((notes.get(change.id)?.revision ?? null) !== change.expectedRevision) return false
          if (change.next) notes.set(change.id, change.next)
          else notes.delete(change.id)
          return true
        },
      }
    const memory = api.createWorkspaceMemory({ workspaceId: 'monthly', store })
    assert.equal(
      (await memory.create({ id: 'period', title: 'Period', body: 'April', provenance: { kind: 'user' } }))
        .status,
      'saved',
    )
    assert.equal((await memory.search('April'))[0].id, 'period')
    break
  }
  case 'model-usage': {
    for (const name of ['BASELINES.md', 'CACHE-EVIDENCE.md'])
      await fs.access(new URL('../' + name, import.meta.resolve('@ih-neo/model-usage')))
    const videoReport = {
      input_tokens: 120,
      output_tokens: 0,
      input_tokens_details: { cached_tokens: 80, cache_write_tokens: 20 },
    }
    const video = api.videoUsage({ usage: videoReport })
    assert.deepEqual(video, {
      inputTokens: 120,
      inputTokenSemantics: 'includes-cache',
      outputTokens: 0,
      cacheReadTokens: 80,
      cacheCreationTokens: 20,
    })
    assert.deepEqual(api.videoUsage({}), {})
    const inconsistent = api.videoUsage({ usage: { ...videoReport, input_tokens: 99 } })
    assert.equal(inconsistent.measurementValidity, 'invalid')
    const sum = api.createUsageSummary()
    sum.add({
      version: 1,
      sessionId: 's',
      inputId: 'i',
      start: 2,
      step: 2,
      purpose: 'turn',
      outcome: 'end',
      attempts: [{ inputTokens: 100, cacheReadTokens: 80, inputTokenSemantics: 'includes-cache' }],
    })
    assert.equal(sum.snapshot().cacheHitRate, 0.8)
    assert.equal(sum.snapshot().cacheMissTokens, 20)
    assert.equal(sum.snapshot().totalTokens, null)
    const step = { sessionId: 's', inputId: 'goal', start: 1, step: 1, purpose: 'turn' }
    assert.equal(api.goalUsageAttribution([step], []).tokens, null)
    const receipt = {
      version: 1,
      ...step,
      outcome: 'end',
      attempts: [
        { inputTokens: 100, outputTokens: 7, cacheReadTokens: 80, inputTokenSemantics: 'includes-cache' },
      ],
    }
    assert.equal(api.goalUsageAttribution([step], [receipt, receipt]).knownTokens, 107)
    const detail = api.describeUsageReceipt(receipt)
    assert.equal(detail.attempts[0].cacheMiss, 20)
    const selected = api.prepareInputBaseline(
      { model: 'm' },
      {
        sessionId: 's',
        inputId: 'goal',
        start: 1,
        step: 1,
        messages: [{ role: 'user', content: 'example' }],
        signal,
      },
    )
    const previous = api.readInputBaseline(selected.materialize(new Uint8Array(32).fill(75), 'consumer'))
    const first = api.compareInputBaselines(undefined, previous, 'turn').comparison
    assert.equal(api.describeCacheEvidence(detail, first).provider.hitRate, 0.8)
    assert.equal(first.checkpoint.state, 'first')
    const comparison = api.createInputComparisonTracker().observe(
      'book',
      { model: 'm' },
      {
        sessionId: 's',
        inputId: 'i',
        start: 1,
        step: 1,
        messages: [{ role: 'user', content: 'local' }],
        signal,
      },
    )
    assert.deepEqual(api.readInputComparison(comparison), { version: 1, messages: 1, tools: 0 })

    const original = {
      ...step,
      messages: [
        { role: 'user', content: 'ledger' },
        { role: 'user', content: 'detail' },
      ],
      signal,
    }
    const retry = { ...original, contextRetry: 1, messages: original.messages.slice(0, 1) }
    const recorded = [],
      dispatched = [],
      recordingErrors = []
    const tracker = api.createInputComparisonTracker()
    const rejected = Error('fixture input rejected')
    const model = api.meteredModel(
      {
        async generate(request) {
          dispatched.push(request.contextRetry)
          if (!request.contextRetry) throw rejected
          request.onUsage({
            attempt: 1,
            usage: {
              inputTokens: 40,
              outputTokens: 3,
              cacheReadTokens: 10,
              inputTokenSemantics: 'includes-cache',
            },
          })
          return { type: 'end' }
        },
      },
      {
        compareSelectedInput: (request) => tracker.observe('s', { model: 'm' }, request),
        record: (row) => recorded.push(row),
        recordError: (error) => recordingErrors.push(error),
      },
    )
    await assert.rejects(
      model.generate(original, () => {}),
      (error) => error === rejected,
    )
    assert.deepEqual(await model.generate(retry, () => {}), { type: 'end' })
    assert.deepEqual(dispatched, [undefined, 1])
    assert.deepEqual(recordingErrors, [])
    const rows = JSON.parse(JSON.stringify(recorded)).map(api.readUsageReceipt)
    const ids = rows.map(api.usageId)
    assert.deepEqual(ids, ['["goal",1,1,"turn"]', '["goal",1,1,"turn",1]'])
    assert.deepEqual(
      rows.map((row) => row.outcome),
      ['failed', 'end'],
    )
    assert.deepEqual(
      rows.map((row) => api.describeUsageReceipt(row).totals.total),
      [null, 43],
    )
    assert.deepEqual(rows[1].inputComparison.previous, {
      inputId: step.inputId,
      start: step.start,
      step: step.step,
    })
    const attribution = api.goalUsageAttribution([step, { ...step, contextRetry: 1 }], rows)
    assert.equal(attribution.expectedSteps, 2)
    assert.equal(attribution.missing, 0)
    assert.equal(attribution.knownTokens, 43)
    assert.equal(attribution.tokens, null)
    checks = {
      video,
      contextRetry: { ids, knownTokens: attribution.knownTokens, completeTotal: attribution.tokens },
    }

    const workspaceGuide = { role: 'user', source: 'workspace', content: 'Use the freight ledger.' }
    const sharedHistory = [
      { role: 'user', content: 'Check April freight 🧾.' },
      { role: 'assistant', content: 'April is reconciled.' },
    ]
    const earlierInput = { role: 'user', content: 'Verify the May adjustment.' }
    const recentHistory = [
      ...sharedHistory,
      earlierInput,
      { role: 'assistant', content: 'May is reconciled.' },
    ]
    const before = {
      sessionId: 'ledger',
      inputId: 'may',
      start: 3,
      step: 3,
      signal,
      historyMessageOffset: 1,
      historyMessageCount: 1 + sharedHistory.length,
      messages: [workspaceGuide, ...sharedHistory, earlierInput],
    }
    const after = {
      ...before,
      inputId: 'june',
      start: 8,
      step: 8,
      historyMessageCount: 1 + recentHistory.length,
      messages: [workspaceGuide, ...recentHistory, { role: 'user', content: 'Open the June ledger.' }],
    }
    const observationScope = {
      sessionBirth: 'ledger-birth',
      routeKey: 'fixture-route',
      privacyKey: 'workspace',
    }
    const receive = (request, inputComparison) => {
      const { sessionId, inputId, start, step } = request
      return api.readUsageReceipt({
        version: 1,
        sessionId,
        inputId,
        start,
        step,
        purpose: 'turn',
        outcome: 'end',
        attempts: [{}],
        ...(inputComparison && { inputComparison }),
      })
    }
    const history = api.createHistoryWindowTracker()
    const firstHistory = history.begin(before, observationScope)
    assert.equal(firstHistory.comparison.kind, 'unknown')
    const previousReceipt = receive(before)
    firstHistory.confirm(previousReceipt)
    const nextHistory = history.begin(after, observationScope)
    const live = nextHistory.comparison
    const previousHistoryBytes = Buffer.byteLength(JSON.stringify(sharedHistory))
    assert.equal(live.kind, 'compared')
    assert.equal(live.relation, 'append')
    assert.equal(live.commonMessages, sharedHistory.length)
    assert.equal(live.previous.jsonBytes, previousHistoryBytes)
    assert.equal(live.current.jsonBytes, Buffer.byteLength(JSON.stringify(recentHistory)))
    assert.equal(live.evidence.preamble, 'same')
    assert.equal(live.localFullInputEligibility, 'unknown')

    const route = { model: 'fixture-model', protocol: 'fixture-protocol', fingerprint: 'fixture-route' }
    const key = new Uint8Array(32).fill(19)
    const capture = (request) => api.prepareInputBaseline(route, request).materialize(key, 'workspace')
    const persisted = JSON.parse(JSON.stringify(capture(before)))
    const reopened = api.readInputBaseline(persisted, before)
    assert.ok(reopened)
    const restoredReceipt = (request) => {
      const { comparison, advance } = api.compareInputBaselines(reopened, capture(request), 'turn')
      assert.equal(advance, true)
      return receive(request, { ...comparison, checkpoint: { state: 'restored' } })
    }
    const protectedEvidence = {
      verified: true,
      previousBirth: observationScope.sessionBirth,
      currentBirth: observationScope.sessionBirth,
      previousReceipt,
      currentReceipt: restoredReceipt(after),
      previousRange: { sectionVersion: 2, offset: before.historyMessageOffset, count: sharedHistory.length },
    }
    const restored = api.restoreHistoryWindowCount(after, protectedEvidence)
    assert.deepEqual(restored, {
      kind: 'restored-count',
      scope: 'protected-checkpoint',
      commonMessages: sharedHistory.length,
      currentCommonJsonBytes: previousHistoryBytes,
    })
    assert.equal(api.restoreHistoryWindowCount(after, { ...protectedEvidence, live }), undefined)
    assert.equal(api.restoreHistoryWindowCount(after, { ...protectedEvidence, verified: false }), undefined)
    assert.equal(
      api.restoreHistoryWindowCount(after, {
        ...protectedEvidence,
        previousRange: { ...protectedEvidence.previousRange, sectionVersion: 1 },
      }),
      undefined,
    )
    assert.equal(api.restoreHistoryWindowCount({ ...after, purpose: 'review' }, protectedEvidence), undefined)

    const changedGuide = {
      ...after,
      messages: [{ ...workspaceGuide, content: 'Use the inventory.' }, ...after.messages.slice(1)],
    }
    nextHistory.confirm(receive(after))
    const changed = history.begin(
      { ...changedGuide, inputId: 'inventory', start: 10, step: 10 },
      observationScope,
    ).comparison
    assert.equal(changed.kind, 'compared')
    assert.equal(changed.relation, 'identical')
    assert.equal(changed.evidence.preamble, 'changed')
    assert.equal(changed.localFullInputEligibility, 'blocked')
    assert.equal(
      api.restoreHistoryWindowCount(changedGuide, {
        ...protectedEvidence,
        currentReceipt: restoredReceipt(changedGuide),
      }),
      undefined,
    )
    checks.historyComparison = { live: live.relation, preamble: live.evidence.preamble, restored }
    break
  }
  case 'contracts':
    assert(api.isApprovalPolicy('ask-changes'))
    assert(!api.isApprovalPolicy('other'))
    assert(Object.isFrozen(api.modelActivityPhases))
    break
  case 'project-instructions': {
    const chain = await api.discoverGuides(
      {
        kind: 'workspace',
        async read(path) {
          if (path === 'AGENTS.md') return { path, offset: 0, version: 'v1', totalBytes: 4, content: 'rule' }
        },
      },
      [],
      { signal: new AbortController().signal },
    )
    assert.equal(chain.files[0].text, 'rule')
    assert.equal(api.guideMetadata(chain).files[0].text, undefined)
    break
  }
  case 'session-fork': {
    const ticket = api.newForkRequest('source', '1.' + 'a'.repeat(64), 'before', { sourceInputId: 'one' })
    const header = api.forkBirth('workspace', ticket.operation, ticket.proof, {
      sourceBirth: 'b'.repeat(64),
      content: 'immutable',
    })
    assert.equal(
      api.verifyFork('workspace', ticket.operation, ticket.proof, header).operation.boundary,
      'before',
    )
    assert.throws(() => api.verifyFork('other', ticket.operation, ticket.proof, header), {
      code: 'FACT_OWNER_PROOF_REQUIRED',
    })
    const target = ticket.operation.targetSessionId
    const lineage = api.readForkLineage({ sessionId: target, ...header }, target)
    assert.deepEqual(lineage, {
      sourceSessionId: 'source',
      sourceBirth: 'b'.repeat(64),
      sourceAnchor: '1.' + 'a'.repeat(64),
      boundary: 'before',
      sourceInputId: 'one',
    })
    assert(Object.isFrozen(lineage))
    assert.throws(() => api.readForkLineage(header, 'another-session'), { code: 'FORK_SNAPSHOT_INVALID' })
    assert.throws(() => api.verifyFork('workspace', ticket.operation, lineage, header), {
      code: 'FACT_OWNER_PROOF_REQUIRED',
    })
    checks = { lineage, lineageCannotAuthorizeWriter: true }
    break
  }
  case 'session-relations': {
    const source = { sessionId: 'source', birth: 'a'.repeat(64), title: 'Source' }
    const cut = { sourceAnchor: '1.' + 'b'.repeat(64), boundary: 'before', sourceInputId: 'one' }
    const root = {
      sessionId: 'root',
      birth: 'c'.repeat(64),
      fork: { sourceSessionId: source.sessionId, sourceBirth: source.birth, ...cut },
    }
    const fork = { sourceSessionId: root.sessionId, sourceBirth: root.birth, ...cut }
    const child = {
      sessionId: 'child',
      birth: 'd'.repeat(64),
      title: 'Child',
      verified: true,
      fork,
      acquire() {
        assert.fail('Relation lookup must not acquire a writer')
      },
    }
    const review = {
      jobId: 'review',
      parentSessionId: root.sessionId,
      parentBirth: root.birth,
      verified: true,
      readOnly: true,
      status: 'completed',
      trigger: 'operator',
      relatedInputId: 'one',
      run() {
        assert.fail('Relation lookup must not execute a review')
      },
    }
    const oldBirth = 'e'.repeat(64)
    const input = {
      root,
      source,
      children: [child, { ...child, sessionId: 'stale-fork', fork: { ...fork, sourceBirth: oldBirth } }],
      reviews: [review, { ...review, jobId: 'stale-review', parentBirth: oldBirth }],
    }
    const relations = api.buildSessionRelations(input)
    assert.deepEqual(Reflect.ownKeys(relations), ['page'])
    const first = relations.page({ limit: 1 })
    assert.equal(typeof first.nextCursor, 'string')
    const firstExpected = {
      sessionId: root.sessionId,
      birth: root.birth,
      source: { kind: 'fork', ...source, ...cut },
      rows: [{ kind: 'fork', sessionId: child.sessionId, birth: child.birth, title: child.title, ...cut }],
      nextCursor: first.nextCursor,
      total: 2,
      incomplete: false,
    }
    const secondExpected = {
      ...firstExpected,
      rows: [
        { kind: 'review', jobId: 'review', status: 'completed', trigger: 'operator', relatedInputId: 'one' },
      ],
      nextCursor: null,
    }
    assert.deepEqual(first, firstExpected)
    const second = relations.page({ cursor: first.nextCursor, limit: 1 })
    assert.deepEqual(second, secondExpected)
    for (const value of [
      relations,
      first,
      first.source,
      first.rows,
      ...first.rows,
      second,
      second.rows,
      ...second.rows,
    ])
      assert(Object.isFrozen(value))

    const replacement = api.buildSessionRelations({
      ...input,
      root: { ...root, birth: oldBirth },
      children: [{ ...child, fork: { ...fork, sourceBirth: oldBirth } }],
      reviews: [{ ...review, parentBirth: oldBirth }],
    })
    assert.deepEqual(replacement.page().rows, [...firstExpected.rows, ...secondExpected.rows])
    assert.throws(() => replacement.page({ cursor: first.nextCursor }), { code: 'STALE_RELATIONS_CURSOR' })
    const replacedSource = api.buildSessionRelations({ ...input, source: { ...source, birth: oldBirth } })
    assert.deepEqual(replacedSource.page().source, { kind: 'unavailable' })

    child.title = 'Changed'
    review.status = 'failed'
    source.title = 'Changed'
    assert.deepEqual(relations.page({ limit: 1 }), firstExpected)
    assert.deepEqual(relations.page({ cursor: first.nextCursor, limit: 1 }), secondExpected)
    checks = { relationPages: [first.rows, second.rows], staleBirthRejected: true, immutable: true }
    break
  }
  case 'package-host': {
    const events = []
    const host = api.createPackageHost([
      {
        id: 'one',
        mount(ctx) {
          ctx.onDispose(() => events.push('released'))
          return 42
        },
      },
    ])
    assert.equal(await host.mount('one'), 42)
    await host.close()
    assert.deepEqual(events, ['released'])
    break
  }
  case 'core': {
    const rows = []
    let notify, observedOwner
    const journal = {
      sessionId: 'demo',
      supportsToolFacts: true,
      async read() {
        return rows.slice()
      },
      subscribe(fn) {
        notify = fn
        return () => {
          notify = undefined
        }
      },
      async append(after, fact) {
        assert.equal(after, rows.length)
        const record = { revision: rows.length + 1, fact }
        rows.push(record)
        notify(record)
        return record
      },
    }
    const s = await api.openTextSession(
      journal,
      {
        async generate(_req, emit) {
          emit(answer)
          return { type: 'end' }
        },
      },
      {
        toolsForInput(sessionId, inputId, owner) {
          assert.equal(owner.sessionId, sessionId)
          assert.equal(owner.inputId, inputId)
          assert.equal(owner.isActive(), true)
          assert.equal(owner.signal.aborted, false)
          observedOwner = owner
          return []
        },
      },
    )
    try {
      await s.submit('one', 'hello')
      assert.equal((await s.settled('one')).answer, answer)
    } finally {
      await s.close()
    }
    const completed = api.replayTextHistory(rows).inputs[0]
    assert.equal(completed.status, 'completed')
    assert.equal(observedOwner?.start, completed.start)
    assert.equal(observedOwner.isActive(), false)
    checks = { scopedOwnerObserved: true }
    break
  }
  case 'commit-log-journal': {
    const nativeRoot = path.join(workspace, 'uncreated-native-journal')
    assert.equal(
      await api.readDiagnosticTextGeneration(nativeRoot, 'missing', 15, {
        acceptBirth: () => assert.fail('A missing native generation has no birth to accept'),
        signal,
      }),
      undefined,
    )
    await assert.rejects(fs.lstat(nativeRoot), { code: 'ENOENT' })
    const header = api.toolJournalHeader('demo')
    const ops = [
      { kind: 'header', value: header },
      ...[
        { type: 'input/admitted', inputId: 'one', text: 'hello' },
        { type: 'turn/start', inputId: 'one' },
        { type: 'turn/end', inputId: 'one', start: 2, answer },
      ].map((neoTextFact) => ({ kind: 'meta', patch: { neoTextFact } })),
    ]
    const log = {
      sessionId: 'demo',
      open: true,
      header: () => header,
      records: () =>
        ops.map((op, i) => ({ seq: i + 1, digest: String(i).repeat(64), entries: [], ops: [op] })),
    }
    const view = api.openTextEventHistory(log)
    assert.equal(view.inputs[0].answer, answer)
    assert.equal(view.page({ limit: 1 }).events[0].revision, 3)
    const changed = api.readSelectedTextRecords(log, {
      inputIds: new Set(['one']),
      after: '2.' + '2'.repeat(64),
    })
    assert.equal(changed.head, '3.' + '3'.repeat(64))
    assert.deepEqual(
      changed.records.map((r) => r.record.fact.type),
      ['turn/end'],
    )
    const [birthRecord, ...committed] = log.records()
    const reference = {
      sourceSessionId: log.sessionId,
      sourceBirth: birthRecord.digest,
      sourceAnchor: changed.head,
      boundary: 'through',
    }
    const cut = api.inspectForkSourceCut(log, reference)
    assert.deepEqual(cut, { sourceAnchor: changed.head, boundary: 'through', sourceInputId: 'one' })
    assert(Object.isFrozen(cut))
    const before = { sourceAnchor: '1.' + committed[0].digest, boundary: 'before', sourceInputId: 'one' }
    assert.deepEqual(api.inspectForkSourceCut(log, { ...reference, ...before }), before)
    const replacement = {
      ...log,
      records: () => [{ ...birthRecord, digest: sha256('replacement birth') }, ...committed],
    }
    assert.equal(api.inspectForkSourceCut(replacement, reference), undefined)
    assert.equal(api.inspectForkSourceCut(log, { ...reference, sourceInputId: 'different-input' }), undefined)

    const outputHeader = api.toolContextJournalHeader('readonly-source')
    const outputText = '保留的原始輸出 🧾\r\n下一行\n'
    const modelContext = '{"excerpt":"private to the model projection"}'
    const outputFacts = [
      { type: 'input/admitted', inputId: 'receipt-input', text: 'Find the receipt.' },
      { type: 'turn/start', inputId: 'receipt-input' },
      {
        type: 'tool/request',
        inputId: 'receipt-input',
        start: 2,
        text: '',
        calls: [{ id: 'capture', name: 'read_receipt', argumentsJson: '{}' }],
      },
      {
        type: 'tool/result',
        inputId: 'receipt-input',
        start: 2,
        request: 3,
        callId: 'capture',
        content: outputText,
        modelContext,
      },
      { type: 'turn/failed', inputId: 'receipt-input', start: 2, code: 'MODEL_FAILED' },
    ]
    const outputRecords = [
      { kind: 'header', value: outputHeader },
      ...outputFacts.map((neoTextFact) => ({ kind: 'meta', patch: { neoTextFact } })),
    ].map((op, i) => ({ seq: i + 1, digest: sha256(JSON.stringify([i, op])), entries: [], ops: [op] }))
    const outputReader = Object.freeze({
      mode: 'read',
      open: true,
      sessionId: outputHeader.sessionId,
      header: () => outputHeader,
      records: () => outputRecords,
    })
    const outputAnchor = (revision) => revision + '.' + outputRecords[revision].digest
    const outputs = await api.enumerateCommittedOutputs(outputReader, { signal })
    assert.equal(outputs.sourceBirth, outputRecords[0].digest)
    assert.equal(outputs.headAnchor, outputAnchor(5))
    assert.equal(outputs.throughAnchor, outputs.headAnchor)
    assert.equal(outputs.rows.length, 1)
    const [row] = outputs.rows
    assert.equal(row.provenance, 'native')
    assert.equal(row.sourceSessionId, outputReader.sessionId)
    assert.equal(row.tool, 'read_receipt')
    assert.equal(row.content, outputText)
    assert.equal(row.modelContext, modelContext)
    assert.equal(row.requestAnchor, outputAnchor(3))
    assert.equal(row.resultAnchor, outputAnchor(4))
    assert.deepEqual(
      api.readCommittedOutputAt(outputReader, 4, {
        sourceBirth: outputs.sourceBirth,
        resultAnchor: row.resultAnchor,
      }),
      row,
    )
    assert.equal(api.readCommittedOutputAt(outputReader, 4, { throughAnchor: outputAnchor(3) }), undefined)
    assert.deepEqual(
      (await api.enumerateCommittedOutputs(outputReader, { throughAnchor: outputAnchor(4) })).rows,
      [row],
    )
    assert.throws(() => api.readCommittedOutputAt(outputReader, 4, { resultAnchor: outputAnchor(3) }), {
      code: 'STALE_OUTPUT_CUT',
    })
    checks = {
      forkSourceCut: cut,
      staleBirthRejected: true,
      exactReadOnlyOutputAfterFailure: true,
      missingNativeGenerationReadOnly: true,
    }
    break
  }
  case 'history-context': {
    const { session, completed } = ledgerHistory()
    checks = {}

    const completedHistory = structuredClone(completed)
    const evidenceTurn = completedHistory[2]
    const resultIndex = evidenceTurn.messages.findIndex((message) => message.role === 'tool')
    const rawContent = 'Archived May ledger row 🧾\n'.repeat(240)
    const originalResult = JSON.stringify({
      path: 'may.txt',
      version: sha256(rawContent),
      offset: 0,
      totalBytes: Buffer.byteLength(rawContent),
      content: rawContent,
    })
    evidenceTurn.messages[resultIndex].content = originalResult
    const budget = 4096
    const owner = {
      sessionId: session.sessionId,
      inputId: 'july',
      start: 100,
      text: 'Continue the ledger review.',
      signal,
    }
    const select = () => api.boundedHistory(budget, { stablePrefix: true })
    const warm = await select()(completedHistory, owner)
    const reopenedOwner = { ...owner, signal: new AbortController().signal }
    const cold = await select()(structuredClone(completedHistory), reopenedOwner)
    assert.ok(warm && cold)
    assert.deepEqual(cold.messages, warm.messages)
    assert.deepEqual(cold.window, warm.window)
    assert.equal(cold.window.selectedBytes, Buffer.byteLength(JSON.stringify(cold.messages)))
    assert.ok(cold.window.selectedBytes <= budget)
    assert.ok(cold.window.selectedBytes < cold.window.fullBytes)
    assert.deepEqual(cold.messages[0], completedHistory[0].messages[0])
    assert.ok(
      cold.messages.some((message) => message.content === completedHistory[1].messages.at(-1).content),
    )
    const latestMessages = completedHistory.at(-1).messages
    assert.deepEqual(cold.messages.slice(-latestMessages.length), latestMessages)
    const full = completedHistory
      .flatMap(({ messages }) => messages)
      .map((message) => JSON.stringify(message))
    let index = -1
    for (const message of cold.messages) {
      const next = full.indexOf(JSON.stringify(message), index + 1)
      assert.ok(next > index, 'Selected history must preserve chronological order')
      index = next
    }
    assert.ok(cold.messages.every((message) => message.content !== originalResult))

    const readHistory = cold.tools.find((tool) => tool.definition.name === 'read_history')
    assert.ok(readHistory)
    const revision = evidenceTurn.revisions[resultIndex]
    let offset = 0,
      recalled = ''
    do {
      const result = await readHistory.execute({ revision, offset }, { ...context, ...reopenedOwner })
      assert.equal(result.errorCode, undefined)
      const page = JSON.parse(result.content)
      assert.equal(page.revision, revision)
      assert.equal(page.role, 'tool')
      assert.ok(page.nextOffset === null || page.nextOffset > offset)
      recalled += page.text
      offset = page.nextOffset
    } while (offset !== null)
    assert.equal(recalled, originalResult)
    checks.coldHistory = { selectedBytes: cold.window.selectedBytes, originalResultSha256: sha256(recalled) }

    const active = api.openActiveTurnWindow({ ...context, isActive: () => true })
    const raw = 'Original freight 🦊 receipt\n' + 'ledger row\n'.repeat(180)
    const entries = [
      { revision: 1, message: { role: 'user', content: 'Check the ledger' } },
      {
        revision: 3,
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'ledger', name: 'read_file', argumentsJson: '{"path":"ledger.txt"}' },
            { id: 'check', name: 'inspect', argumentsJson: '{}' },
          ],
        },
      },
      {
        revision: 4,
        message: { role: 'tool', callId: 'ledger', content: 'Displayed ledger row\n'.repeat(100) },
        originalResult: { request: 3, callId: 'ledger', content: raw },
      },
      { revision: 5, message: { role: 'tool', callId: 'check', content: 'Verified' } },
    ]
    const original = structuredClone(entries)
    const prepared = active.prepare({ step: 6, entries })
    assert.ok(prepared)
    const projected = prepared.project(1, 'exchanges')
    assert.ok(projected?.savedBytes > 0)
    assert.equal(projected.throughRevision, 5)
    assert.equal(projected.coveredCalls, 2)
    assert.deepEqual(
      projected.messages.map(({ role }) => role),
      ['user', 'assistant', 'user'],
    )
    const [operator, receipt, checkpoint] = projected.messages
    assert.deepEqual(operator, entries[0].message)
    assert.equal(checkpoint.source, 'turn-checkpoint')
    const marker = JSON.parse(receipt.content)
    assert.equal(marker.projection, 'active-turn-evidence')
    assert.equal(marker.reader, active.reader.definition.name)
    assert.equal(marker.firstRequest, 3)
    assert.equal(marker.throughRevision, projected.throughRevision)
    const read = {
      kind: 'read',
      request: marker.firstRequest,
      callId: 'ledger',
      field: 'result',
      whole: true,
    }
    const found = await active.reader.execute(read, context)
    assert.equal(found.errorCode, undefined)
    const source = JSON.parse(found.content)
    assert.equal(source.resultRevision, 4)
    assert.equal(source.text, raw)
    assert.deepEqual(entries, original)
    const short = entries
      .slice(0, 2)
      .concat({ revision: 4, message: { role: 'tool', callId: 'ledger', content: 'One row' } }, entries[3])
    assert.equal(active.prepare({ step: 7, entries: short }), undefined)
    const shortResult = await active.reader.execute(read, context)
    assert.equal(shortResult.errorCode, undefined)
    assert.equal(JSON.parse(shortResult.content).text, short[2].message.content)

    assert.equal(active.prepare({ step: 8, entries: entries.slice(0, -1) }), undefined)
    assert.equal((await active.reader.execute(read, context)).errorCode, 'TURN_EVIDENCE_UNAVAILABLE')
    checks.activeTurn = {
      throughRevision: projected.throughRevision,
      coveredCalls: projected.coveredCalls,
      originalResultSha256: sha256(source.text),
      shortUnchanged: true,
      incompleteBatchRejected: true,
    }
    const birth = sha256('native catalog birth')
    const parentBirth = sha256('parent catalog birth')
    const headAnchor = '6.' + sha256('native catalog head')
    const nativeResult = '4.' + sha256('native result')
    const parentResult = '7.' + sha256('original parent result')
    const nativeText = '貨運 🧾稽核\r\n保留末尾  \n'
    const inherited = '上游來源 🦊\n保留原貌'
    const catalogScope = {
      sessionId: 'catalog',
      birth,
      headAnchor,
      records: [
        {
          provenance: 'native',
          sourceSessionId: 'catalog',
          sourceBirth: birth,
          inputId: 'native',
          start: 2,
          request: 3,
          revision: 4,
          requestAnchor: '3.' + sha256('native request'),
          resultAnchor: nativeResult,
          callId: 'native',
          tool: 'read_ledger',
          content: nativeText,
        },
        {
          provenance: 'inherited-original',
          sourceSessionId: 'parent',
          sourceBirth: parentBirth,
          inputId: 'past',
          start: 5,
          request: 6,
          revision: 7,
          requestAnchor: '6.' + sha256('parent request'),
          resultAnchor: parentResult,
          callId: 'source',
          tool: 'read_ledger',
          content: inherited,
        },
        {
          provenance: 'inherited-view',
          sourceSessionId: 'archived-parent',
          inputId: 'visible',
          start: 2,
          request: 3,
          revision: 4,
          callId: 'preview',
          tool: 'read_preview',
          content: '只保留顯示內容 🦊',
        },
      ],
    }
    const catalog = await api.createRecordedOutputIndex(catalogScope, signal)
    const otherHead = await api.createRecordedOutputIndex({
      ...catalogScope,
      headAnchor: '7.' + sha256('later head'),
    })
    try {
      const nativeRef = api.recordedOutputRef(birth, nativeResult)
      const inheritedRef = api.recordedOutputRef(parentBirth, parentResult)
      const page = await catalog.page({ kind: 'list', tool: 'read_ledger', limit: 1 }, signal)
      assert.equal(page.kind, 'list')
      assert.equal(page.rows.length, 1)
      assert.ok(page.nextCursor)
      assert.deepEqual(api.recordedOutputCursorScope(page.nextCursor), { birth, headAnchor })
      const next = await catalog.page({
        kind: 'list',
        tool: 'read_ledger',
        cursor: page.nextCursor,
        limit: 1,
      })
      assert.equal(next.kind, 'list')
      assert.equal(next.nextCursor, null)
      assert.deepEqual(
        new Set([...page.rows, ...next.rows].map(({ ref }) => ref)),
        new Set([nativeRef, inheritedRef]),
      )
      assert.deepEqual(await catalog.page({ kind: 'list', cursor: page.nextCursor }), {
        kind: 'unavailable',
        reason: 'stale-cursor',
      })
      assert.deepEqual(await otherHead.page({ kind: 'list', tool: 'read_ledger', cursor: page.nextCursor }), {
        kind: 'unavailable',
        reason: 'stale-cursor',
      })

      const needle = '🧾稽核'
      const found = await catalog.page({ kind: 'find', ref: nativeRef, query: needle })
      assert.equal(found.kind, 'find')
      assert.equal(found.rows.length, 1)
      assert.equal(found.rows[0].offset, nativeText.indexOf(needle))
      const read = await catalog.page({ kind: 'read', ref: nativeRef, line: 2 })
      assert.equal(read.kind, 'read')
      assert.equal(read.offsetUnit, 'utf16')
      assert.equal(read.text, nativeText.split('\n').slice(1).join('\n'))
      assert.equal(read.fingerprintScope, 'original')
      assert.equal(read.fieldSha256, sha256(nativeText))

      const inheritedReading = await catalog.page({ kind: 'read', ref: inheritedRef })
      assert.equal(inheritedReading.kind, 'read')
      assert.equal(inheritedReading.record.provenance, 'inherited-original')
      assert.equal(inheritedReading.record.sourceBirth, parentBirth)
      assert.equal(inheritedReading.record.resultAnchor, parentResult)
      assert.equal(inheritedReading.text, inherited)
      const views = await catalog.page({ kind: 'list', tool: 'read_preview' })
      assert.equal(views.kind, 'list')
      const [view] = views.rows
      assert.equal(view.provenance, 'inherited-view')
      assert.equal(view.resultAnchor, undefined)
      assert.equal(view.exact, false)
      const viewRead = await catalog.page({ kind: 'read', ref: view.ref })
      assert.equal(viewRead.kind, 'read')
      assert.equal(viewRead.fingerprintScope, 'view')
    } finally {
      catalog.dispose()
      otherHead.dispose()
    }
    checks.recordedOutputs = { scopedCursor: true, readOnlyOrigin: true, unicode: true }
    const id = 'd'.repeat(64),
      sample = {
        kind: 'symbol-references',
        schema: 1,
        status: 'completed',
        id,
        engine: 'lsp',
        source: 'workspace',
        query: {
          path: 'a.ts',
          version: id,
          line: 1,
          column: 1,
          offset: 0,
          includeDeclaration: false,
          instanceId: 'semantic',
        },
        total: 1,
        start: 0,
        cursor: null,
        nextCursor: null,
        matches: [
          {
            path: 'b.ts',
            version: id,
            line: 1,
            column: 2,
            endLine: 1,
            endColumn: 3,
            lineOffset: 0,
            offset: 1,
            matchBytes: 1,
            previewOffset: 0,
            preview: ' x',
          },
        ],
      }
    const ref = api.decodeRecordedSource({
      tool: 'read_references',
      argumentsJson: JSON.stringify({ id }),
      proposal: false,
      content: JSON.stringify(sample),
    })
    assert.equal(ref.kind, 'references')
    assert.equal(api.recordedExcerpt(ref, { index: 0 }).text, ' x')
    const src = api.decodeRecordedSource({
      tool: 'read_file',
      argumentsJson: '{"path":"samples.txt"}',
      proposal: false,
      content: JSON.stringify({
        path: 'samples.txt',
        version: 'a'.repeat(64),
        offset: 0,
        totalBytes: 5,
        content: 'x🦊',
      }),
    })
    assert.equal(api.recordedExcerpt(src, { index: 0, offset: 1, bytes: 4 })?.text, '🦊')
    assert.equal(api.recordedExcerpt(src, { index: 0, offset: 2, bytes: 3 }), undefined)
    const pages = api.openToolResultPages({ ...context, isActive: () => true })
    const text = 'large result\n'.repeat(12000) + answer
    assert.equal(JSON.parse(pages.present(4, 'read_file', { content: text })).revision, 4)
    const result = await pages.reader.execute({ revision: 4, find: answer }, context)
    assert(!result.errorCode)
    assert(result.content.includes(answer))
    break
  }
  case 'ih-text-model': {
    assert.equal(
      api.effectiveInstructions('Review', { purpose: 'review', instructions: 'Audit' }),
      'Review\n\nAudit',
    )
    assert.match(
      api.effectiveInstructions('Review', { purpose: 'review', toolBudgetExhausted: true }),
      /No further tool calls/,
    )
    const seen = []
    const model = api.ihTextModel({
      async *stream() {
        yield { type: 'text/chunk', text: answer }
        yield { type: 'end' }
      },
    })
    const end = await model.generate({ ...context, messages: [{ role: 'user', content: 'hello' }] }, (v) =>
      seen.push(v),
    )
    assert.deepEqual(seen, [answer])
    assert.equal(end.type, 'end')

    const protocol = 'openai-responses'
    const route = 'openai-responses-subscription'
    const reset = api.activeContextResetForGateway({
      source: 'named-profile',
      protocol,
      budgetBinding: {
        version: 1,
        capability: {
          version: 1,
          route,
          evidenceId: 'adapter-budget-v1:' + route,
          packetKind: 'http-json-body',
          outputParameter: 'unsupported',
        },
      },
    })
    const measurement = {
      packet: { sizeKind: 'http-json-body' },
      input: {
        version: 1,
        protocol: route,
        modelId: 'fixture',
        expectedModelId: 'fixture',
        coverage: 'complete',
        uncertainties: [],
        overriddenInputFields: [],
      },
    }
    const validation = {
      version: 1,
      route,
      contract: 'subscription-v1',
      coverage: 'final-protocol',
      status: 'checked',
      native: 'absent',
      issues: [],
      omittedIssueCount: 0,
      gaps: [],
    }
    const wires = []
    const providerError = Object.assign(Error('fixture context limit'), { code: 'context_length_exceeded' })
    const client = {
      protocol,
      activeContextReset: reset,
      reportsAllOutputBeforeError: true,
      async *stream(wire) {
        wires.push(wire)
        const text = wire.messages.at(-1).content
        if (text === 'reset evidence') {
          yield { type: 'end' }
        } else {
          if (text === 'ambiguous') yield { type: 'text/chunk', text: 'partial' }
          yield { type: 'error', error: providerError }
        }
      },
      async prepare(wire) {
        return { measurement, validation, stream: () => client.stream(wire) }
      },
    }
    const routed = api.ihTextModel(client, '', undefined, { namespace: 'offline-consumer' })
    assert.equal(routed.activeContextReset, 'request-scope')
    const request = { ...context, messages: [{ role: 'user', content: 'original' }] }
    const original = await routed.prepare(request)
    const stale = await routed.prepare(request)
    const emit = () => {}
    assert.equal(wires.length, 0)
    await assert.rejects(
      original.generate(emit),
      (error) =>
        error.code === api.MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT &&
        error.cause === providerError &&
        routed.isContextRejection(error),
    )
    const messages = [{ role: 'user', content: 'reset evidence' }]
    const retry = await routed.prepare({ ...request, activeContextEpoch: 1, contextRetry: 1, messages })
    assert.equal(wires.length, 1)
    assert.equal((await retry.generate(emit)).type, 'end')
    assert.deepEqual(wires[1].messages, messages)
    assert.notEqual(wires[1].requestScope.turnId, wires[0].requestScope.turnId)
    assert.equal(wires[1].promptCache.key, wires[0].promptCache.key)
    await assert.rejects(stale.generate(emit), { code: 'MODEL_ACTIVE_CONTEXT_EPOCH_STALE' })
    await assert.rejects(
      routed.generate(
        {
          ...request,
          activeContextEpoch: 1,
          messages: [{ role: 'user', content: 'ambiguous' }],
        },
        emit,
      ),
      (error) => error === providerError && !routed.isContextRejection(error),
    )
    assert.equal(wires.length, 3)
    checks = {
      contextReset: reset,
      confirmedRejection: api.MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT,
      ambiguousFailurePreserved: true,
      dispatches: wires.length,
    }
    break
  }
  case 'git-workspace': {
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@localhost',
          '-c',
          'commit.gpgSign=false',
          ...args,
        ],
        { cwd: workspace, windowsHide: true, encoding: 'utf8' },
      ).trim()
    git('init', '-q')
    await fs.writeFile(path.join(workspace, 'price'), 'old\n')
    git('add', 'price')
    git('commit', '-qm', 'base')
    const binding = await api.newProposalBinding(workspace),
      p = await api.openGitProposal(workspace, binding)
    const patch = p.tools(true).find((t) => t.definition.name === 'apply_patch')
    const result = await patch.execute(
      {
        revision: binding.base,
        input:
          '*** Begin Patch\n*** Update File: price\n@@\n-old\n+new\n*** Add File: caller\n+price\n*** End Patch',
      },
      context,
    )
    assert(!result.errorCode, result.content)
    const receipt = JSON.parse(result.content)
    assert.equal(receipt.changes.length, 2)
    assert.equal(git('show', receipt.revision + ':price'), 'new')
    const editContext = { ...context, callId: 'edit-proposal-text' }
    const editRequest = {
      revision: receipt.revision,
      files: [
        { path: 'price', oldText: 'new', newText: 'next' },
        { path: 'caller', oldText: 'price', newText: 'nextPrice' },
      ].map(({ path, oldText, newText }) => ({
        path,
        version: git('rev-parse', receipt.revision + ':' + path),
        edits: [{ line: 1, column: 1, endLine: 1, endColumn: oldText.length + 1, oldText, newText }],
      })),
    }
    const preview = await p.previewTextEdits(editRequest, signal)
    assert.equal(preview.revision, editRequest.revision)
    assert.equal(preview.totalEdits, 2)
    assert.equal((await p.status()).revision, receipt.revision)
    assert.equal(await p.observeTextEdits(editRequest, preview.digest, editContext), undefined)
    const applied = await p.applyTextEdits(editRequest, preview.digest, editContext)
    assert.equal(applied.base, receipt.revision)
    assert.equal(git('rev-parse', applied.revision + '^'), receipt.revision)
    assert.equal((await p.status()).revision, applied.revision)
    assert.deepEqual(
      applied.changes,
      preview.files.map(({ path, before, after }) => ({ path, before, after, count: 1 })),
    )
    for (const { path, after } of preview.files) {
      assert.equal(git('rev-parse', applied.revision + ':' + path), after)
    }
    assert.equal(git('show', applied.revision + ':price'), 'next')
    assert.equal(git('show', applied.revision + ':caller'), 'nextPrice')
    assert.deepEqual(await p.observeTextEdits(editRequest, preview.digest, editContext), applied)
    assert.equal(git('rev-parse', 'HEAD'), binding.base)
    assert.equal(await fs.readFile(path.join(workspace, 'price'), 'utf8'), 'old\n')
    checks = {
      base: applied.base,
      revision: applied.revision,
      changes: applied.changes,
      receiptRecovered: true,
    }
    break
  }
  case 'workspace-tools': {
    const index = api.indexSourceText('🚀引用')
    assert.equal(index.offsetAt(1, 3), 4)
    assert.equal(index.range({ line: 1, column: 3, endLine: 1, endColumn: 5 }).matchBytes, 6)
    await fs.writeFile(path.join(workspace, 'sample.txt'), answer)
    const read = await api.workspaceReadTool(workspace)
    const response = await read.execute({ path: 'sample.txt' }, context)
    assert.equal(JSON.parse(response.content).content, answer)
    break
  }
  case 'proposal-verifier': {
    assert.equal(typeof api.runNodeScript, 'function')
    assert.equal(typeof api.probeVitestRuntime, 'function')
    assert.equal(api.NODE_SCRIPT_LIMITS.network, 'isolated')
    assert.equal(typeof api.runVitestVerification, 'function')
    assert.equal(api.supportsVitestVersion('4.1.7'), true)
    assert.equal(api.supportsVitestVersion('1.0.0'), false)
    assert.ok(api.VITEST_ARCHIVE_LIMITS.dependencyBytes > api.VITEST_ARCHIVE_LIMITS.sourceBytes)
    assert.equal(api.judgeVitestRun({ treeDrained: false }, false), 'unconfirmed')
    assert.equal(api.judgeRun({ treeDrained: false }, false), 'unconfirmed')
    const tool = api.nodeTestTool(
      {
        capture() {
          throw Error('invalid revision must be rejected first')
        },
      },
      { workspace, node: process.execPath },
    )
    assert.equal((await tool.execute({ revision: 'x' }, context)).errorCode, 'VERIFY_REVISION_REQUIRED')
    const entry = import.meta.resolve('@ih-neo/proposal-verifier')
    assert.equal(typeof api.runShellCommand, 'function')
    for (const asset of ['guest.py', 'reporter.mjs', 'vitest-guest.py', 'shell-guest.py'])
      assert((await fs.stat(fileURLToPath(new URL(asset, entry)))).isFile())
    break
  }
  case 'local-session': {
    await fs.writeFile(path.join(workspace, 'rates.txt'), answer)
    const used = []
    const ws = await api.localWorkspace(workspace, {
      home: path.resolve('state'),
      runtime: {
        load(name) {
          used.push(name)
          throw new Error('Unexpected legacy runtime load: ' + name)
        },
      },
    })
    const found = await ws.searchText('demo', false, {}, { pattern: 'public entry' }, signal)
    assert.equal(found.matches[0].path, 'rates.txt')
    assert.deepEqual(used, [])
    if (process.env.IH_NEO_PACKAGE_TEST_GATEWAY) {
      const local = await api.localWorkspace(workspace, {
        home: path.resolve('durable'),
        runtime: process.env.IH_NEO_PACKAGE_TEST_GATEWAY,
      })
      const loc = local.location('demo'),
        writer = await loc.writer(false)
      await api.withResource(writer, async (log) => {
        const execution = await loc.execute(log, {
          async generate(request, emit) {
            assert.equal(request.format, 'ih-neo/model')
            assert.equal(request.version, 1)
            assert(request.instructions.length)
            emit(answer)
            return { type: 'end' }
          },
        })
        await api.withResource(execution, async (active) => {
          await active.submit('one', 'hello')
          assert.equal((await active.session.settled('one')).answer, answer)
        })
      })
      const list = await local.list()
      assert.equal(list[0].id, 'demo')
    }
    break
  }
  case 'codex-subscription': {
    const directory = path.join(workspace, 'openai-codex')
    const calls = []
    const injectedFetch = async (url, init) => {
      calls.push(String(url))
      assert.equal(init.redirect, 'error')
      assert(init.signal instanceof AbortSignal)
      if (String(url) === 'https://auth.openai.com/api/accounts/deviceauth/usercode')
        return Response.json({
          device_auth_id: 'audit-device',
          user_code: 'AUDIT-CODE',
          expires_in: 60,
          interval: 1,
        })
      if (String(url) === 'https://auth.openai.com/api/accounts/deviceauth/token')
        return new Response(null, { status: 403 })
      throw new Error('Unexpected audit request: ' + String(url))
    }
    injectedFetch.close = () => {
      throw new Error('Injected fetch must not be closed by the package')
    }
    const service = api.createCodexSubscription({
      directory,
      fetch: injectedFetch,
      now: () => 1_800_000_000_000,
      pollIntervalMs: 1000,
      attemptTimeoutMs: 60000,
    })
    try {
      assert.deepEqual(await service.state(), { status: 'disconnected' })
      assert.equal(api.createCodexManagement, api.createCodexSubscription)
      await service.start()
      let state
      for (let attempt = 0; attempt < 100; attempt++) {
        state = await service.state()
        if (state.login) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(state.status, 'pending')
      assert.deepEqual(state.login, {
        userCode: 'AUDIT-CODE',
        verificationUrl: 'https://auth.openai.com/codex/device',
      })
      assert.equal(JSON.stringify(state).includes('audit-device'), false)
      for (const key of ['accessToken', 'refreshToken', 'idToken', 'subject', 'workspaceId', 'sessionId', 'expiresAt'])
        assert.equal(key in state, false)
      await service.cancel()
      assert.equal(service.hasActiveLogin(), false)
      assert.deepEqual(await service.state(), { status: 'disconnected' })
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'management.json'), 'utf8')), {
        version: 1,
        redemptions: [],
      })
      assert.ok(calls.length >= 1)
      checks = {
        status: 'disconnected',
        pendingCodeFlow: true,
        cancelledLocally: true,
        offlineFetchOnly: true,
      }
    } finally {
      await service.close()
    }
    break
  }
  case 'computer-use': {
    // Pure policy core only: every provider, consent, input-gap and dispatch
    // effect below is an in-process fixture; no desktop or OS API is used.
    const registry = api.createComputerUseRegistry()
    assert.equal(registry.provider, undefined)
    const release = registry.register('fixture-only')
    assert.throws(() => registry.register('second'), /already registered: fixture-only/)
    release()
    assert.equal(registry.provider, undefined)

    const selector = { id: 'app-demo', name: 'Demo', attributes: { aumid: ['DEMO'] } }
    const scope = { conversationId: 'c1' }
    const store = new api.ConsentStore()
    assert.deepEqual(store.authorize(selector, scope), { decision: 'ask' })
    store.decide(selector, scope, 'allow', true)
    assert.deepEqual(store.authorize(selector, scope), { decision: 'allow', source: 'saved' })
    const consent = api.createConsentPort(store, async () => {
      throw new Error('A saved decision must not prompt.')
    })

    const sent = []
    const native = {
      async getCapabilities() {
        return {
          platform: 'fixture',
          methods: ['listApps', 'getApp', 'screenshot', 'windowSize', 'click'],
          appLevelAccessibility: false,
          systemInput: false,
          keyboard: [],
          browser: false,
          coordinateSpace: 'screenshot-pixels',
          sessionLocked: false,
        }
      },
      async listApps() {
        return [{ id: 'app-demo', name: 'Demo', identity: null, isRunning: true }]
      },
      async resolveApp() {
        return selector
      },
      async selectApp(appId) {
        assert.equal(appId, 'app-demo')
        return 'fixture-handle'
      },
      async windowSize() {
        return { width: 1000, height: 500 }
      },
      async screenshot() {
        return { attachment: 'fixture', width: 500, height: 250 }
      },
      async dispatch(appHandle, windowId, call) {
        sent.push({ appHandle, windowId, call })
        return { dispatched: true }
      },
    }
    // The standalone fake host owns the same input gate as a real host.
    // Verify fail-closed behavior before exercising the synthetic click.
    const unconfigured = api.createCua({ native, consent, session: scope })
    const gated = (await unconfigured.getApp('app-demo')).getWindow('w1')
    await gated.getScreenshot()
    await assert.rejects(() => gated.click({ x: 100, y: 50 }), (error) => error?.code === 'INPUT_GAP_TIMEOUT')
    assert.equal(sent.length, 0)
    const cua = api.createCua({
      native, consent, session: scope,
      beforeInput: async ({ method, useSystemInput }) => {
        assert.equal(method, 'click')
        assert.equal(useSystemInput, false)
        return 'proceed'
      },
    })
    assert.equal((await cua.getState()).browsers.length, 0)
    const app = await cua.getApp('app-demo')
    const window = app.getWindow('w1')
    await assert.rejects(() => window.click({ x: 100, y: 50 }), (error) => error?.code === 'SCREENSHOT_REQUIRED')
    await window.getScreenshot()
    await window.click({ x: 100, y: 50 })
    assert.deepEqual(sent, [
      {
        appHandle: 'fixture-handle',
        windowId: 'w1',
        call: {
          method: 'click',
          target: { x: 200, y: 100 },
          button: 'left',
          count: 1,
          modifiers: [],
          holdMs: 0,
          useSystemInput: false,
        },
      },
    ])

    const gap = api.normalizeInputGap({ quietForMs: 100, maxWaitMs: 300 })
    assert.deepEqual(
      api.decideInputGap({ policy: gap, startedAt: 0, now: 50, activity: { keyboardAt: 20 } }),
      { decision: 'wait', until: 120 },
    )
    assert.deepEqual(
      api.decideInputGap({ policy: gap, startedAt: 0, now: 300, activity: { keyboardAt: 290 } }),
      { decision: 'refuse', code: 'USER_ACTIVE' },
    )
    assert.deepEqual(
      api.decideInputGap({ policy: gap, startedAt: 0, now: 300, activity: null }),
      { decision: 'refuse', code: 'INPUT_GAP_TIMEOUT' },
    )
    assert.deepEqual(
      api.resolveWindowPoint(
        { window: { width: 1000, height: 500 }, observed: true },
        { x: 500, y: 500, relative: true },
      ),
      { x: 500, y: 250 },
    )
    checks = {
      providerRegistry: true,
      consentSaved: true,
      fixtureDispatches: sent.length,
      coordinateMapping: true,
      inputGap: true,
      nativeProvider: false,
    }
    break
  }
  case 'computer-use-host': {
    // Injectable host boundary and gated SessionTool package over a pure
    // in-process fake native port. No OS or desktop API is touched.
    let nativeDisposals = 0
    const dispatched = []
    const native = {
      async getCapabilities() {
        return {
          platform: 'fixture',
          methods: ['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot', 'click', 'scroll', 'typeText', 'paste', 'pressKey'],
          appLevelAccessibility: false,
          systemInput: true,
          keyboard: ['window'],
          browser: false,
          coordinateSpace: 'screenshot-pixels',
          sessionLocked: false,
        }
      },
      async listApps() {
        return [{ id: 'app-demo', name: 'Demo', identity: null, isRunning: true }]
      },
      async findApps() {
        return []
      },
      async resolveApp() {
        return { id: 'app-demo', name: 'Demo' }
      },
      async selectApp() {
        return 'fixture-raw-handle'
      },
      async launchApp() {
        return { dispatched: true }
      },
      async activate() {
        return { dispatched: true }
      },
      async show() {
        return { dispatched: true }
      },
      async listWindows() {
        return [{ windowId: 'fixture-window', title: 'Demo' }]
      },
      async windowSize() {
        return { width: 1000, height: 500 }
      },
      async readAccessibility() {
        return { nodes: [{ id: 'el-1', role: 'button', name: 'Save' }] }
      },
      async screenshot() {
        return { attachment: 'fixture-attachment', width: 500, height: 250, pixels: ['must-not-leak'] }
      },
      async dispatch(appHandle, windowId, call) {
        dispatched.push({ appHandle, windowId, call })
        return { dispatched: true }
      },
      async dispose() {
        nativeDisposals += 1
      },
    }
    let prompts = 0
    const host = api.createComputerUseHost({
      native,
      presenter: {
        async requestApplicationAccess() {
          prompts += 1
          return { decision: 'allow', remember: false }
        },
        async requestSystemInput() {
          return 'denied'
        },
      },
      inputGate: { beforeInput: () => 'proceed' },
    })
    assert.equal(host.providerAvailable, true)
    assert.equal(nativeDisposals, 0)
    const pkg = api.createComputerUseToolPackage({ host })
    assert.ok(pkg)
    assert.equal(pkg.id, 'computer-use')
    assert.equal(pkg.tools.length, 5)
    const disposers = []
    const service = await pkg.mount({
      signal: new AbortController().signal,
      onDispose: (release) => disposers.push(release),
    })
    const context = { sessionId: 'consumer-session', signal: new AbortController().signal }
    const observe = async (args) => {
      const output = await service.execute('cua_observe', args, context)
      assert.equal(output.errorCode, undefined)
      return JSON.parse(output.content)
    }
    const capabilities = await observe({ action: 'getCapabilities' })
    assert.equal(capabilities.available, true)
    const app = await observe({ action: 'getApp', selector: 'Demo' })
    assert.match(app.appHandle, /^app_/)
    assert.notEqual(app.appHandle, 'fixture-raw-handle')
    const windows = await observe({ action: 'listWindows', appHandle: app.appHandle })
    assert.match(windows[0].windowId, /^win_/)
    assert.notEqual(windows[0].windowId, 'fixture-window')
    await observe({ action: 'getAccessibilityTree', appHandle: app.appHandle, windowId: windows[0].windowId })
    const screenshot = await observe({ action: 'getScreenshot', appHandle: app.appHandle, windowId: windows[0].windowId })
    assert.deepEqual(screenshot, { attachment: 'fixture-attachment', width: 500, height: 250 })
    assert.equal(JSON.stringify(screenshot).includes('must-not-leak'), false)
    const clicked = await service.execute(
      'cua_click',
      { appHandle: app.appHandle, windowId: windows[0].windowId, target: { elementId: 'el-1' } },
      context,
    )
    assert.equal(clicked.errorCode, undefined)
    assert.deepEqual(JSON.parse(clicked.content), { dispatched: true })
    const blocked = await service.execute(
      'cua_type_text',
      { appHandle: app.appHandle, windowId: windows[0].windowId, text: 'blocked by default' },
      context,
    )
    assert.equal(blocked.errorCode, 'SYSTEM_INPUT_DISABLED')
    assert.equal(blocked.outcomeUnknown, undefined)
    assert.equal(JSON.parse(blocked.content).status, 'error')
    assert.equal(dispatched.length, 1)
    assert.equal(prompts, 1)
    await Promise.all(disposers.map((release) => release()))
    assert.equal(nativeDisposals, 0)
    await host.dispose()
    assert.equal(nativeDisposals, 1)
    checks = {
      hostProvider: true,
      toolPackage: true,
      metadataOnlyScreenshot: true,
      systemInputDisabled: true,
      nativeDisposeOnce: true,
    }
    break
  }
  case 'computer-use-runtime': {
    // Explicit opt-in read-only runtime over an in-process fake native port.
    let nativeCalls = 0
    let disposeCalls = 0
    const prompts = []
    const counted = async (value) => {
      nativeCalls += 1
      return value()
    }
    const native = {
      getCapabilities: () =>
        counted(async () => ({
          platform: 'fixture',
          methods: ['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'],
          appLevelAccessibility: false,
          systemInput: false,
          keyboard: [],
          browser: false,
          coordinateSpace: 'screenshot-pixels',
          sessionLocked: false,
        })),
      listApps: () => counted(async () => [{ id: 'app-demo', name: 'Demo', identity: null, isRunning: true }]),
      findApps: () => counted(async () => []),
      resolveApp: () =>
        counted(async () => ({
          id: 'app-demo',
          name: 'Demo',
          attributes: { executable: ['C:\\Apps\\Demo.exe'] },
        })),
      selectApp: () => counted(async () => 'raw-provider-handle'),
      launchApp: () => counted(async () => ({ dispatched: true })),
      listWindows: () => counted(async () => []),
      windowSize: () => counted(async () => ({ width: 800, height: 600 })),
      activate: () => counted(async () => ({ dispatched: true })),
      show: () => counted(async () => ({ dispatched: true })),
      readAccessibility: () => counted(async () => ({ nodes: [] })),
      screenshot: () => counted(async () => ({ attachment: 'never', width: 1, height: 1 })),
      dispatch: () => counted(async () => ({ dispatched: true })),
      dispose: async () => {
        disposeCalls += 1
      },
    }
    const runtime = api.createReadOnlyComputerUseRuntime({
      native,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return true
      },
    })
    assert.equal(runtime.enabled, true)
    assert.equal(runtime.mode, 'read')
    assert.equal(nativeCalls, 0)
    assert.equal(prompts.length, 0)
    assert.equal(runtime.toolPackage.id, 'computer-use')
    assert.deepEqual(
      runtime.toolPackage.tools.map((tool) => tool.definition.name),
      ['cua_observe'],
    )
    assert.equal(runtime.toolPackage.tools[0].effect, 'read')
    assert.equal(runtime.toolPackage.tools[0].requiresLiveAdmission, true)
    assert.deepEqual([...runtime.toolPackage.tools[0].definition.inputSchema.properties.action.enum], [
      'getCapabilities',
      'listApps',
      'findApps',
      'getApp',
      'listWindows',
      'getAccessibilityTree',
      'getScreenshot',
    ])
    const disposers = []
    const service = await runtime.toolPackage.mount({
      signal: new AbortController().signal,
      onDispose: (release) => disposers.push(release),
    })
    const context = { sessionId: 'consumer-runtime', signal: new AbortController().signal }
    const click = await service.execute(
      'cua_click',
      { appHandle: 'app_x', windowId: 'win_x', target: { elementId: 'el-1' } },
      context,
    )
    assert.equal(click.errorCode, 'CUA_UNKNOWN_TOOL')
    const screenshot = await service.execute('cua_observe', { action: 'getScreenshot' }, context)
    assert.equal(screenshot.errorCode, 'CUA_SCREENSHOT_PUBLISH_UNAVAILABLE')
    assert.equal(screenshot.images, undefined)
    assert.equal(nativeCalls, 0)
    const capabilities = await service.execute('cua_observe', { action: 'getCapabilities' }, context)
    assert.equal(capabilities.errorCode, undefined)
    assert.equal(JSON.parse(capabilities.content).systemInput, false)
    const appOutput = await service.execute('cua_observe', { action: 'getApp', selector: 'Demo' }, context)
    assert.equal(appOutput.errorCode, undefined)
    const app = JSON.parse(appOutput.content)
    assert.match(app.appHandle, /^app_/)
    assert.notEqual(app.appHandle, 'raw-provider-handle')
    assert.equal(prompts.length, 1)
    assert.deepEqual(prompts[0], { name: 'Demo', executablePaths: ['C:\\Apps\\Demo.exe'] })
    assert.equal(nativeCalls > 0, true)
    await Promise.all(disposers.map((release) => release()))
    assert.equal(disposeCalls, 0)
    await runtime.close()
    assert.equal(disposeCalls, 1)
    checks = {
      readOnlyRuntime: true,
      toolPackage: true,
      observeOnly: true,
      applicationPrompt: true,
      nativeDisposeOnce: true,
    }
    break
  }
  case 'computer-use-windows': {
    // Construction is synchronous and spawns no worker until the first
    // operation, so this audit only checks the public read-only port surface.
    const port = api.createWindowsNativeCuaPort({ requestTimeoutMs: 1000 })
    for (const method of [
      'getCapabilities',
      'listApps',
      'findApps',
      'resolveApp',
      'selectApp',
      'listWindows',
      'windowSize',
      'readAccessibility',
      'screenshot',
      'dispatch',
      'dispose',
    ]) {
      assert.equal(typeof port[method], 'function', method)
    }
    checks = { readOnlyPortSurface: true, workerStarted: false }
    break
  }
  case 'ptc-protocol': {
    const descriptor = api.parseToolDescriptor({
      name: 'read_file',
      description: 'Read a text file.',
      effect: 'read',
      concurrencySafe: true,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1 } },
        required: ['path'],
      },
      outputSchema: {
        type: 'object',
        properties: { content: { type: 'string' } },
        required: ['content'],
      },
    })
    const broker = api.createRunBroker({
      runId: 'standalone-protocol',
      tools: [descriptor],
      authorize: (request) => (request.args.path === 'deny.txt' ? 'deny' : 'allow'),
      execute: async (request) => ({ content: `read:${request.args.path}` }),
    })
    const admitted = broker.receiveGuestFrame({
      protocol: 1,
      type: 'call',
      callId: 'c1',
      tool: 'read_file',
      args: { path: 'notes.txt' },
    })
    assert.equal(admitted.kind, 'call-accepted')
    const reply = api.parseHostFrame(await admitted.response)
    assert.equal(reply.status, 'success')
    assert.deepEqual(JSON.parse(JSON.stringify(reply.value)), { content: 'read:notes.txt' })
    broker.receiveGuestFrame({ protocol: 1, type: 'call', callId: 'c2', tool: 'read_file', args: { path: 'deny.txt' } })
    const completion = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: { done: true } })
    assert.equal(completion.kind, 'complete')
    const result = await completion.result
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.calls.map((record) => record.outcome.kind), ['success', 'denied'])
    const replay = api.projectReplay(result)
    assert.deepEqual(replay.entries.map((entry) => entry.status), ['success', 'denied'])
    const rejected = broker.receiveGuestFrame({ protocol: 1, type: 'call', callId: 'late', tool: 'read_file', args: { path: 'late.txt' } })
    assert.equal(rejected.code, 'run-closed')
    const sdk = api.generateGuestSdk([descriptor])
    assert.equal(typeof sdk.javascript, 'string')
    assert.equal(typeof sdk.typescript, 'string')
    assert.ok(sdk.typescript.includes('"read_file"'))
    checks = { calls: result.calls.length, replayEntries: replay.entries.length, lateRejected: rejected.code }
    break
  }
  case 'ptc-quickjs': {
    const calls = []
    let authorized = 0
    const runtime = api.createQuickJsPtcRuntime({
      tools: [
        {
          name: 'add',
          description: 'Add two integers.',
          effect: 'read',
          concurrencySafe: true,
          inputSchema: {
            type: 'object',
            properties: { a: { type: 'integer' }, b: { type: 'integer' } },
            required: ['a', 'b'],
          },
          outputSchema: {
            type: 'object',
            properties: { sum: { type: 'integer' } },
            required: ['sum'],
          },
        },
      ],
      handlers: {
        add: async ({ args }) => {
          calls.push([args.a, args.b])
          return { sum: args.a + args.b }
        },
      },
      authorize: (request, callSignal) => {
        assert.equal(request.tool, 'add')
        assert.equal(callSignal.aborted, false)
        authorized += 1
        return 'allow'
      },
      limits: { maxCalls: 4, maxOutputBytes: 16 * 1024, maxFrameBytes: 32 * 1024 },
      execution: { timeoutMs: 4000, memoryLimitBytes: 16 * 1024 * 1024 },
    })
    try {
      assert.equal(runtime.closed, false)
      assert.equal(api.DEFAULT_QUICKJS_EXECUTION_LIMITS.timeoutMs > 0, true)
      const result = await runtime.run({
        code: 'const reply = await tools.add({ a: 20, b: 22 }); return { total: reply.sum };',
      })
      assert.equal(result.status, 'completed')
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), { total: 42 })
      assert.deepEqual(result.calls.map((record) => record.outcome.kind), ['success'])
      assert.deepEqual(calls, [[20, 22]])
      assert.equal(authorized, 1)
      const scope = api.createQuickJsPtcScope()
      try {
        const first = await runtime.run({
          scope, language: 'typescript', code: 'const saved: number = (await tools.add({ a: 2, b: 9 })).sum',
        })
        assert.equal(first.status, 'completed')
        const next = await runtime.run({ scope, language: 'typescript', code: 'inspect(saved)' })
        assert.equal(next.value, 11)
        assert.deepEqual(calls, [[20, 22], [2, 9]])
        assert.equal(authorized, 2)
        checks = { status: result.status, calls: calls.length, authorized, reusedValue: next.value }
      } finally { await scope.dispose() }
    } finally {
      await runtime.dispose()
    }
    assert.equal(runtime.closed, true)
    break
  }
  case 'teammates': {
    const options = {
      teamId: 'standalone-team',
      rootId: 'root',
      rootSessionId: 'standalone-root-session',
      rootAuthorizedCapabilities: ['read', 'search', 'edit'],
      availableCapabilities: ['read', 'search', 'edit'],
    }
    const initial = api.createTeammates(options)
    const rootActor = { kind: 'member', id: 'root' }
    const hostActor = { kind: 'host' }
    const events = []
    let state = initial
    const apply = (actor, fields) => {
      const result = api.transitionTeammates(state, actor, { ...fields, expectedRevision: state.revision })
      assert.equal(result.kind, 'applied')
      events.push(result.event)
      state = result.state
      return result
    }
    apply(rootActor, { type: 'spawn', operationId: 'standalone-spawn', name: 'alpha', role: 'implementer', description: 'independent worker', kind: 'fresh' })
    const alpha = state.members.find((member) => member.name === 'alpha')
    assert.ok(alpha)
    apply(hostActor, { type: 'member-launched', operationId: 'standalone-spawn', memberId: alpha.id, sessionId: 'standalone-child-session' })
    apply(rootActor, { type: 'send', messageId: 'standalone-message', target: { kind: 'id', id: alpha.id }, body: 'hello from packed consumer' })
    const effects = api.planTeammates(state)
    assert.ok(effects.some((effect) => effect.type === 'deliver-message' && effect.toMemberId === alpha.id))
    assert.deepEqual(JSON.parse(JSON.stringify(api.replayTeammates(initial, JSON.parse(JSON.stringify(events))))), JSON.parse(JSON.stringify(state)))
    checks = { events: events.length, members: state.members.length, pendingDeliveries: effects.length }
    break
  }
  case 'managed-command': {
    assert.equal(api.MANAGED_COMMAND_TOOL_NAME, 'run_command')
    assert.equal(api.DEFAULT_TIMEOUT_MS, 120000)
    assert.equal(api.MIN_TIMEOUT_MS, 100)
    assert.equal(api.MAX_TIMEOUT_MS, 600000)
    assert.equal(api.MAX_COMMAND_CHARS, 32768)
    assert.equal(api.MAX_OUTPUT_BYTES, 32768)
    assert.equal(api.MAX_SPILL_BYTES, 16 * 1024 * 1024)
    assert.match(api.RUN_COMMAND_DESCRIPTION, /checked against the active approval policy/)
    assert.match(api.RUN_COMMAND_DESCRIPTION, /Full access permits automatic execution/)
    assert.match(api.RUN_COMMAND_DESCRIPTION, /not a sandbox/)
    const request = api.validateManagedCommandRequest({ command: 'echo never executed' })
    assert.deepEqual(request, { command: 'echo never executed', timeoutMs: 120000 })
    assert.equal(Object.isFrozen(request), true)
    assert.equal(api.validateManagedCommandRequest({ command: 'echo', timeoutMs: 1500 }).timeoutMs, 1500)
    const invalidRequests = [
      undefined,
      null,
      [],
      {},
      { command: '' },
      { command: '   ' },
      { command: 42 },
      { command: 'echo', extra: true },
      { command: 'echo\0hidden' },
      { command: 'echo', timeoutMs: 99 },
      { command: 'echo', timeoutMs: 600001 },
      { command: 'echo', timeoutMs: 1.5 },
      { command: 'echo', timeoutMs: '100' },
      { command: 'x'.repeat(api.MAX_COMMAND_CHARS + 1) },
    ]
    for (const args of invalidRequests)
      assert.throws(() => api.validateManagedCommandRequest(args), { code: 'COMMAND_INVALID' })

    // The consumer directory is only inspected as a workspace identity. All spawn
    // seams below are injected refusals: this example never starts a shell or writes a file.
    const root = await fs.realpath(process.cwd())
    const info = await fs.stat(root, { bigint: true })
    assert.equal(info.isDirectory(), true)
    let spawnCalls = 0
    const refuseSpawn = () => {
      spawnCalls += 1
      throw Error('The packed consumer must never start a shell.')
    }
    const options = {
      workspace: root,
      identity: { dev: info.dev, ino: info.ino },
      assertWorkspace: async () => {},
      spawnImpl: refuseSpawn,
    }
    const controller = new AbortController()
    controller.abort()
    const cancelled = await api.runManagedCommand(request, { ...options, signal: controller.signal })
    assert.equal(spawnCalls, 0)
    assert.equal(Object.isFrozen(cancelled), true)
    assert.deepEqual(cancelled, {
      status: 'cancelled-before-spawn',
      environmentMode: 'managed-minimal',
      errorCode: 'COMMAND_CANCELLED',
      cancelled: true,
      timedOut: false,
      exitCode: null,
      signal: null,
      durationMs: 0,
      cwd: root,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      cleanupConfirmed: null,
      timeoutMs: 120000,
      authority: 'host-user',
      sandbox: false,
    })

    const spawnFailed = await api.runManagedCommand(
      { command: 'echo never spawned' },
      {
        ...options,
        signal: new AbortController().signal,
        spawnImpl: () => {
          spawnCalls += 1
          throw Object.assign(new Error('synthetic spawn refusal'), { code: 'EACCES' })
        },
      },
    )
    assert.equal(spawnCalls, 1)
    assert.equal(spawnFailed.status, 'spawn-failed')
    assert.equal(spawnFailed.errorCode, 'COMMAND_SPAWN_FAILED')
    assert.equal(spawnFailed.spawnErrorCode, 'EACCES')
    assert.equal(spawnFailed.exitCode, null)
    assert.equal(spawnFailed.cancelled, false)
    assert.equal(spawnFailed.timedOut, false)
    assert.equal(spawnFailed.cwd, root)
    assert.equal(spawnFailed.stdout, '')
    assert.equal(spawnFailed.stderr, '')
    assert.equal(spawnFailed.authority, 'host-user')
    assert.equal(spawnFailed.sandbox, false)

    const tool = api.managedCommandTool(options)
    assert.equal(tool.definition.name, 'run_command')
    assert.equal(tool.effect, 'execute')
    assert.equal(tool.confirmEachCall, true)
    assert.equal(tool.requiresLiveAdmission, true)
    assert.deepEqual(tool.definition.inputSchema.required, ['command'])
    assert.deepEqual(Object.keys(tool.definition.inputSchema.properties).sort(), ['command', 'timeoutMs'])
    assert.equal(tool.definition.inputSchema.properties.command.type, 'string')
    assert.equal(tool.definition.inputSchema.properties.timeoutMs.type, 'integer')
    assert.equal(tool.definition.inputSchema.additionalProperties, false)
    const spawnsBeforeTool = spawnCalls
    const invalidToolResult = await tool.execute({ command: '' }, context)
    assert.equal(invalidToolResult.errorCode, 'COMMAND_INVALID')
    assert.equal(JSON.parse(invalidToolResult.content).status, 'refused')
    const cancelledToolResult = await tool.execute(
      { command: 'echo never executed' },
      { ...context, signal: controller.signal },
    )
    assert.equal(JSON.parse(cancelledToolResult.content).status, 'cancelled-before-spawn')
    assert.equal(JSON.parse(cancelledToolResult.content).errorCode, 'COMMAND_CANCELLED')
    assert.equal(spawnCalls, spawnsBeforeTool)
    checks = {
      tool: tool.definition.name,
      invalidRequests: invalidRequests.length,
      cancelled: cancelled.status,
      spawnFailed: spawnFailed.status,
      spawnCalls,
    }
    break
  }
  default:
    throw Error('Add an independent public-use example for ' + name)
}
console.log(
  JSON.stringify({
    package: name,
    entry: path.relative(process.cwd(), fileURLToPath(import.meta.resolve('@ih-neo/' + name))),
    passed: true,
    ...(checks && { checks }),
  }),
)

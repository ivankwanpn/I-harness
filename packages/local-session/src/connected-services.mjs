import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { mcpResources } from './mcp-resources.mjs'
import { mcpLogins } from './mcp-logins.mjs'
import { localFailure } from './resource.mjs'
import { serviceProfiles, connectionEndpoint } from './service-profiles.mjs'
import { definitionWaitSettings } from './definition-wait.mjs'
import { serviceCalls } from './service-calls.mjs'
import { launchService, mcpStdio } from './stdio-service.mjs'

const fail = (code, message) => {
  throw localFailure(code, message)
}
export function connectedServices({ storage, stateRoot, scope, workspace, identity, assertWorkspace }) {
  const profiles = serviceProfiles(storage, path.join(stateRoot, 'services'), scope, assertWorkspace)
  const definitionWait = definitionWaitSettings(
    storage,
    path.join(stateRoot, 'definition-wait'),
    scope,
    assertWorkspace,
  )
  const instances = new Map(),
    observers = new Set()
  const login = mcpLogins(profiles, connect)
  const activeCalls = new Set()
  const receipts = (sessionId) =>
    serviceCalls(storage, path.join(stateRoot, 'service-calls'), scope, sessionId, assertWorkspace)
  let closed = false,
    shutdown
  const announce = (s) => {
    for (const fn of observers) {
      try {
        fn(s.sessionId)
      } catch {}
    }
  }
  const lookup = (sessionId, id, kind) => {
    const s = instances.get(id)
    if (!s || s.sessionId !== sessionId || s.state !== 'ready' || (kind && s.profile.kind !== kind))
      fail('SERVICE_NOT_RUNNING', '請先從此會話啟動相應的本機服務。')
    return s
  }
  async function checkDisconnect(s) {
    // Wait until the transport has distinguished an unsent request from a
    // sent call with an unknown outcome before shutting down the connection.
    if (s.state === 'ready' && s.error === 'MCP_SIGN_IN_REQUIRED') {
      try {
        await stop(s.sessionId, s.id)
      } catch {
        s.error = 'MCP_CLEANUP_UNCONFIRMED'
        announce(s)
      }
      return
    }
    if (s.state !== 'ready' || !s.peer?.closed) return
    s.state = 'closed'
    s.error = 'MCP_DISCONNECTED'
    s.operations.abort()
    resources.clear(s)
    s.releaseSecret?.()
    announce(s)
  }
  async function currentEndpoint(s) {
    if (s.profile.transport !== 'http') return
    const profile = (await profiles.read()).profiles.find((p) => p.id === s.profile.id)
    if (JSON.stringify(profile) !== JSON.stringify(s.profile))
      fail('SERVICE_RECONNECT_REQUIRED', '服務設定已變更。請中斷原連線再重新連線。')
  }
  const resources = mcpResources(lookup, checkDisconnect, currentEndpoint)
  const metadata = (s) => ({
    id: s.id,
    profileId: s.profile.id,
    label: s.profile.label,
    kind: s.profile.kind,
    state: s.state,
    ...(s.error && { error: s.error }),
    ...(s.peer && { protocol: s.peer.server.protocolVersion }),
    ...(s.peer?.server.capabilities.resources && { resources: true }),
    ...(s.profile.transport === 'http' && { endpoint: s.profile.endpoint }),
    ...(s.lang && {
      capabilities: s.lang.client.capabilities,
      diagnostics: [...s.lang.diagnostics.values()],
    }),
    ...(s.tools && {
      tools: s.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    }),
  })
  /** @param {string} sessionId @param {string} profileId @param {number} revision
   * @param {{endpoint:string,token?:string}} [access] */
  async function connect(sessionId, profileId, revision, access = undefined, grant, loginSignal) {
    if (closed) fail('SERVICE_HOST_CLOSED', '工作區已關閉。')
    // The caller can reuse its form object while we await the profile or client.
    // Retain only the two strings of this invocation, before the first suspension.
    if (access !== undefined) access = { endpoint: access?.endpoint, token: access?.token }
    const list = await profiles.read()
    const profile = list.profiles.find((p) => p.id === profileId)
    if (!profile || list.revision !== revision) fail('SERVICE_PROFILES_CHANGED', '請重新整理服務設定。')
    const remote = profile.transport === 'http'
    const endpoint = connectionEndpoint(profile, access)
    loginSignal?.throwIfAborted()
    if (grant && (!remote || grant.endpoint !== endpoint || access?.token))
      fail('SERVICE_ACCESS_INVALID', '請核對 MCP 端點。')
    if (
      access !== undefined &&
      (!remote ||
        typeof access?.endpoint !== 'string' ||
        (access.token !== undefined &&
          (typeof access.token !== 'string' ||
            access.token.length > 8192 ||
            !/^[A-Za-z0-9._~+\/-]+=*$/.test(access.token))))
    )
      fail('SERVICE_ACCESS_INVALID', '請確認所選的 MCP 端點與暫時存取權杖。')
    if (closed) fail('SERVICE_HOST_CLOSED', '工作區已關閉。')
    const previous = [...instances.values()].find(
      (s) => s.sessionId === sessionId && s.profile.id === profileId,
    )
    if (previous && ['starting', 'ready'].includes(previous.state)) {
      if (access !== undefined || JSON.stringify(profile) !== JSON.stringify(previous.profile))
        fail('SERVICE_RECONNECT_REQUIRED', '請先中斷原連線，再使用新設定或權杖重新連線。')
      return previous.ready
    }
    if (previous?.state === 'stopping') fail('SERVICE_STOPPING', '服務正在停止。')
    if (previous) instances.delete(previous.id)
    const s = {
      id: randomUUID(),
      sessionId,
      profile,
      state: 'starting',
      controller: new AbortController(),
      operations: new AbortController(),
    }
    instances.set(s.id, s)
    const abortLogin = () => s.controller.abort()
    loginSignal?.addEventListener('abort', abortLogin, { once: true })
    s.ready = (async () => {
      try {
        // Load only the selected client, before starting a process. Cancellation
        // during module loading must not leave a child or send a request.
        const client =
          profile.kind === 'mcp'
            ? await import('@ih-neo/mcp-client')
            : await import('./workspace-language.mjs')
        s.controller.signal.throwIfAborted()
        if (!remote) s.owner = await launchService(profile, workspace, s.controller.signal, assertWorkspace)
        void s.owner?.exited.then((exit) => {
          s.exit = exit
          if (s.state === 'ready') {
            s.state = 'closed'
            s.operations.abort()
            announce(s)
          }
        })
        if (profile.kind === 'mcp') {
          // The operator's optional token belongs only to this connection, never to the profile journal.
          let token = access?.token
          access = undefined
          s.releaseSecret = () => {
            token = undefined
            grant?.dispose()
          }
          const expired = () => {
            if (!grant || s.state === 'stopping' || s.state === 'closed') return
            s.error = 'MCP_SIGN_IN_REQUIRED'
          }
          const transport = remote
            ? client.createMcpStreamableHttpTransport({
                endpoint,
                fetch: async (url, init) => {
                  if (url !== endpoint || init.redirect !== 'error' || init.credentials !== 'omit')
                    fail('SERVICE_ENDPOINT_CHANGED', 'MCP 連線端點已變更。')
                  const response = await fetch(url, init)
                  if (response.status === 401) expired()
                  return response
                },
                getAuthorization: async (signal) => {
                  if (s.state === 'ready') await currentEndpoint(s)
                  signal.throwIfAborted()
                  if (!grant) return token ? 'Bearer ' + token : undefined
                  if (s.state !== 'ready') return grant.getAuthorization(signal)
                  if (s.error) throw localFailure('MCP_SIGN_IN_REQUIRED', 'MCP 授權已失效，請重新登入。')
                  let value
                  try {
                    // HTTP orders its writes. Queued requests may still need
                    // the same renewal when the first caller stops waiting.
                    value = await grant.authorizationForRequest(s.operations.signal)
                  } catch (err) {
                    expired()
                    throw err
                  }
                  signal.throwIfAborted()
                  await currentEndpoint(s)
                  s.operations.signal.throwIfAborted()
                  signal.throwIfAborted()
                  if (s.error) throw localFailure('MCP_SIGN_IN_REQUIRED', 'MCP 授權已失效，請重新登入。')
                  return value
                },
              })
            : mcpStdio(s.owner)
          s.peer = await client.connectMcpClient(transport, {
            mode: profile.mode,
            signal: s.controller.signal,
          })
          s.tools = await s.peer.listTools({ signal: s.controller.signal })
        } else {
          s.lang = await client.connectWorkspaceLanguage(
            s.owner,
            profile,
            { workspace, identity, assertWorkspace },
            s.controller.signal,
            () => announce(s),
          )
          void s.lang.client.closed.then((exit) => {
            if (s.state === 'ready' && exit.kind !== 'closed') {
              s.state = 'closed'
              s.operations.abort()
              void s.owner.close()
              announce(s)
            }
          })
        }
        s.controller.signal.throwIfAborted()
        if (s.exit) fail('SERVICE_EXITED', '服務在啟動完成前退出。')
        s.state = 'ready'
        announce(s)
        return metadata(s)
      } catch (cause) {
        s.error = typeof cause.code === 'string' ? cause.code : 'SERVICE_START_FAILED'
        try {
          await s.peer?.close()
        } catch {
          s.error = 'MCP_CLEANUP_UNCONFIRMED'
        } finally {
          s.operations.abort()
          s.releaseSecret?.()
          try {
            await s.owner?.close()
          } finally {
            s.state = 'closed'
            announce(s)
          }
        }
        if (s.error === 'MCP_CLEANUP_UNCONFIRMED')
          fail(s.error, '服務未啟動，已關閉本機連線。遠端未確認清理。')
        throw cause
      } finally {
        loginSignal?.removeEventListener('abort', abortLogin)
      }
    })()
    announce(s)
    return s.ready
  }
  function stop(sessionId, id) {
    const s = instances.get(id)
    if (!s || s.sessionId !== sessionId) fail('SERVICE_NOT_RUNNING', '找不到這個會話的服務程序。')
    // A failed HTTP startup already settled its one remote cleanup attempt and reported it.
    if (s.profile.transport === 'http' && s.state === 'closed') return Promise.resolve(metadata(s))
    if (s.stopping) return s.stopping
    const pending = s.state === 'starting'
    s.state = 'stopping'
    s.operations.abort()
    resources.clear(s)
    if (pending) s.controller.abort()
    announce(s)
    s.stopping = (async () => {
      try {
        await s.ready.catch(() => {})
        if (s.lang) await s.lang.close()
        if (s.peer) await s.peer.close()
      } finally {
        s.controller.abort()
        s.releaseSecret?.()
        try {
          await s.owner?.close()
        } finally {
          s.state = 'closed'
          announce(s)
        }
      }
      return metadata(s)
    })()
    return s.stopping
  }
  async function status(sessionId) {
    const settings = await profiles.read(),
      active = [...instances.values()].filter((s) => s.sessionId === sessionId)
    const profilesView = settings.profiles.map((p) => ({ id: p.id, label: p.label, kind: p.kind }))
    const instancesView = active.map((s) => ({
      id: s.id,
      profileId: s.profile.id,
      label: s.profile.label,
      kind: s.profile.kind,
      state: s.state,
      diagnostics: s.lang ? [...s.lang.diagnostics.values()].reduce((n, r) => n + r.items.length, 0) : 0,
      ...(s.lang?.client.capabilities.references && { references: true }),
      ...(s.lang?.client.capabilities.callHierarchy && { callHierarchy: true }),
    }))
    return { revision: settings.revision, profiles: profilesView, instances: instancesView }
  }
  async function list(sessionId) {
    const [settings, records] = await Promise.all([profiles.read(), receipts(sessionId).list()])
    return {
      ...settings,
      instances: [...instances.values()]
        .filter((s) => s.sessionId === sessionId)
        .map((s) => ({
          ...metadata(s),
          settingsChanged:
            JSON.stringify(settings.profiles.find((p) => p.id === s.profile.id)) !==
            JSON.stringify(s.profile),
        })),
      calls: records.map((r) =>
        activeCalls.has(JSON.stringify([sessionId, r.id])) ? { ...r, status: 'running' } : r,
      ),
    }
  }
  async function call(sessionId, id, name, args, signal) {
    const s = lookup(sessionId, id, 'mcp')
    await currentEndpoint(s)
    if (!s.tools.some((t) => t.name === name)) fail('MCP_TOOL_UNKNOWN', '請從此服務的工具清單選擇操作。')
    if (!args || typeof args !== 'object' || Array.isArray(args))
      fail('INVALID_MCP_ARGUMENTS', '工具參數須為 JSON 物件。')
    try {
      const result = await s.peer.callTool(name, args, {
        signal: AbortSignal.any([signal, s.operations.signal]),
      })
      if (result.resultType !== 'complete') return { status: 'input_required', name }
      return {
        status: result.isError ? 'tool-error' : 'completed',
        name,
        content: result.content.map((c) =>
          c.type === 'text'
            ? { type: 'text', text: c.text }
            : c.type === 'resource_link'
              ? { type: c.type, uri: c.uri, name: c.name }
              : { type: c.type, ...(c.mimeType && { mimeType: c.mimeType }) },
        ),
        ...(result.structuredContent !== undefined && { structuredContent: result.structuredContent }),
      }
    } catch (cause) {
      if (cause.outcomeUnknown) fail('MCP_OUTCOME_UNKNOWN', '已送出的工具呼叫未取得可核對的結果。')
      await currentEndpoint(s)
      if (s.error === 'MCP_SIGN_IN_REQUIRED') fail(s.error, 'MCP 授權已失效，請重新登入。')
      throw cause
    } finally {
      await checkDisconnect(s)
    }
  }
  /** @param {string} sessionId @param {string} id @param {string} file @param {number} line @param {number} column @param {AbortSignal} signal @param {{timeoutMs?: number|null}} [options] */
  async function definition(sessionId, id, file, line, column, signal, options = {}) {
    const s = lookup(sessionId, id, 'lsp')
    const active = AbortSignal.any([signal, s.operations.signal])
    active.throwIfAborted()
    const timeoutMs = await definitionWait.forQuery(options.timeoutMs)
    active.throwIfAborted()
    return s.lang.definition(file, line, column, active, timeoutMs)
  }
  function references(sessionId, args, signal) {
    const s = lookup(sessionId, args.instanceId, 'lsp')
    return s.lang.references(args, AbortSignal.any([signal, s.operations.signal]))
  }
  function calls(sessionId, args, signal) {
    const s = lookup(sessionId, args?.instanceId, 'lsp')
    return s.lang.calls(args, AbortSignal.any([signal, s.operations.signal]))
  }
  async function invoke(sessionId, input, signal) {
    const { instanceId: instance, operationId: id, name, args } = input
    if (
      typeof name !== 'string' ||
      typeof instance !== 'string' ||
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args)
    )
      fail('INVALID_MCP_ARGUMENTS', '請選擇工具並提供 JSON 物件。')
    const ledger = receipts(sessionId)
    const existing = await ledger.get(id)
    const live = existing ? undefined : lookup(sessionId, instance, 'mcp')
    if (live && !live.tools.some((t) => t.name === name)) fail('MCP_TOOL_UNKNOWN', '請從此服務選擇工具。')
    return ledger
      .run(
        { id, instance, name, label: existing?.label ?? live.profile.label, args },
        async () => {
          const key = JSON.stringify([sessionId, id])
          activeCalls.add(key)
          announce({ sessionId })
          try {
            return await call(sessionId, instance, name, args, signal)
          } finally {
            activeCalls.delete(key)
          }
        },
        signal,
      )
      .finally(() => announce({ sessionId }))
  }
  function tools(sessionId, proposal, jobs) {
    const schema = { type: 'object', properties: {}, additionalProperties: false }
    const catalog = {
      deferred: true,
      effect: 'read',
      requiresLiveAdmission: false,
      definition: {
        name: 'list_connected_services',
        description:
          'List local MCP tools and language servers the operator has started in this conversation.',
        inputSchema: schema,
      },
      async execute(args, ctx) {
        ctx.signal.throwIfAborted()
        if (Object.keys(args).length)
          return { errorCode: 'INVALID_SERVICE_QUERY', content: 'Provide no arguments.' }
        const active = [...instances.values()].filter((s) => s.sessionId === sessionId && s.state === 'ready')
        return {
          content: JSON.stringify(
            active.map((s) => ({
              instanceId: s.id,
              kind: s.profile.kind,
              label: s.profile.label,
              ...(s.tools && { tools: s.tools.map((t) => ({ name: t.name, description: t.description })) }),
              ...(s.lang && { ...s.lang.client.capabilities, source: 'workspace' }),
              ...(s.peer?.server.capabilities.resources && { resources: true }),
            })),
          ),
        }
      },
    }
    if (proposal) {
      if (!jobs) return [catalog, ...resources.tools(sessionId)]
      return [
        catalog,
        ...resources.tools(sessionId),
        {
          deferred: true,
          requiresLiveAdmission: true,
          confirmEachCall: true,
          effect: 'execute',
          definition: {
            name: 'start_mcp_call',
            description:
              'Request operator confirmation for these exact arguments on an already connected MCP service. Run the approved operation as a background job.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['instanceId', 'name', 'arguments'],
              properties: {
                instanceId: { type: 'string' },
                name: { type: 'string' },
                arguments: { type: 'object', additionalProperties: true },
              },
            },
          },
          async execute(args, ctx) {
            const s = lookup(sessionId, args.instanceId, 'mcp')
            if (
              !s.tools.some((t) => t.name === args.name) ||
              !args.arguments ||
              typeof args.arguments !== 'object' ||
              Array.isArray(args.arguments)
            )
              return {
                errorCode: 'INVALID_MCP_ARGUMENTS',
                content: 'Choose a listed tool and supply its exact JSON arguments.',
              }
            const { revision } = await proposal.status()
            const origin = {
              sessionId,
              inputId: ctx.inputId,
              start: ctx.start,
              request: ctx.request,
              callId: ctx.callId,
              kind: 'mcp_call',
              revision,
            }
            const operationId = createHash('sha256')
              .update(JSON.stringify([scope, sessionId, ctx.inputId, ctx.start, ctx.request, ctx.callId]))
              .digest('hex')
            const accepted = await jobs.start(
              origin,
              async (signal, stage) => {
                stage('running', s.id)
                const result = await invoke(
                  sessionId,
                  { instanceId: s.id, operationId, name: args.name, args: args.arguments },
                  signal,
                )
                const status =
                  result.status === 'completed'
                    ? 'completed'
                    : result.status === 'unconfirmed'
                      ? 'unconfirmed'
                      : result.status === 'input_required'
                        ? 'incomplete'
                        : 'failed'
                return {
                  status,
                  result: { ...result, operationId, service: s.profile.label },
                  code: result.code,
                }
              },
              ctx.signal,
            )
            return { content: JSON.stringify(accepted) }
          },
        },
      ]
    }
    return [
      catalog,
      ...resources.tools(sessionId),
      {
        deferred: true,
        effect: 'read',
        requiresLiveAdmission: false,
        definition: {
          name: 'workspace_calls',
          description:
            'Inspect callers (incoming) or callees (outgoing) using a connected working-tree language server with callHierarchy. Line and UTF-16 column start at 1. If several roots are returned, repeat the same query with the selected rootKey. Call sites belong to the caller.',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['instanceId', 'path', 'line', 'column', 'direction'],
            properties: {
              instanceId: { type: 'string' },
              path: { type: 'string' },
              line: { type: 'integer', minimum: 1 },
              column: { type: 'integer', minimum: 1 },
              direction: { type: 'string', enum: ['incoming', 'outgoing'] },
              rootKey: { type: 'string' },
              version: { type: 'string' },
            },
          },
        },
        async execute(args, ctx) {
          try {
            return { content: JSON.stringify(await calls(sessionId, args, ctx.signal)) }
          } catch (e) {
            ctx.signal.throwIfAborted()
            return {
              errorCode: typeof e.code === 'string' ? e.code : 'LSP_QUERY_FAILED',
              content: e.publicMessage ?? 'The working-tree call hierarchy could not be verified.',
            }
          }
        },
      },
      {
        deferred: true,
        effect: 'read',
        requiresLiveAdmission: false,
        definition: {
          name: 'workspace_definition',
          description:
            'Go to a definition in the working tree using an already started local language server. Line and UTF-16 column start at 1.',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['instanceId', 'path', 'line', 'column'],
            properties: {
              instanceId: { type: 'string' },
              path: { type: 'string' },
              line: { type: 'integer', minimum: 1 },
              column: { type: 'integer', minimum: 1 },
            },
          },
        },
        async execute(args, ctx) {
          try {
            return {
              content: JSON.stringify(
                await definition(sessionId, args.instanceId, args.path, args.line, args.column, ctx.signal),
              ),
            }
          } catch (e) {
            ctx.signal.throwIfAborted()
            return { errorCode: e.code ?? 'LSP_QUERY_FAILED', content: e.publicMessage ?? e.message }
          }
        },
      },
    ]
  }
  function close() {
    if (!shutdown) {
      closed = true
      shutdown = Promise.allSettled([
        login.close(),
        ...[...instances.values()].map((s) => stop(s.sessionId, s.id)),
      ]).then((results) => {
        observers.clear()
        instances.clear()
        const failures = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
        if (failures.length) throw new AggregateError(failures, 'Local service shutdown failed')
      })
    }
    return shutdown
  }
  function locate(sessionId, id, hit, signal) {
    const s = lookup(sessionId, id, 'lsp')
    return s.lang.locate(hit, AbortSignal.any([signal, s.operations.signal]))
  }
  function approvalSource(sessionId, call) {
    if (!['start_mcp_call', 'read_mcp_resource', 'list_mcp_resources'].includes(call.name)) return
    const args = JSON.parse(call.argumentsJson)
    const s = lookup(sessionId, args.instanceId, 'mcp')
    if (call.name === 'start_mcp_call' && !s.tools.some((t) => t.name === args.name))
      fail('MCP_TOOL_UNKNOWN', '服務未提供這項工具。')
    const tool =
      call.name === 'read_mcp_resource'
        ? '讀取 ' + resources.resolve(s, args.resourceId).name
        : call.name === 'list_mcp_resources'
          ? '列出資源'
          : args.name
    return {
      label: s.profile.label,
      ...(s.profile.endpoint ? { endpoint: s.profile.endpoint } : { executable: s.profile.executable }),
      tool,
      instance: s.id,
    }
  }
  return {
    profiles,
    definitionWait,
    status,
    list,
    start: (sessionId, profileId, revision, access) => connect(sessionId, profileId, revision, access),
    login,
    stop,
    invoke,
    listResources: resources.list,
    readResource: resources.read,
    receipt: (sessionId, id) => receipts(sessionId).get(id),
    definition,
    references,
    calls,
    locate,
    tools,
    approvalSource,
    close,
    onChange(fn) {
      observers.add(fn)
      return () => observers.delete(fn)
    },
  }
}

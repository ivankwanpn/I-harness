import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import spawn from 'cross-spawn'

const repo = fileURLToPath(new URL('../', import.meta.url))
const packageRoot = path.join(repo, 'packages')
async function run(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '',
    stderr = ''
  child.stdout.on('data', (c) => (stdout += c))
  child.stderr.on('data', (c) => (stderr += c))
  const [code, signal] = await once(child, 'close')
  if (code !== 0)
    throw Error(
      [command, args.join(' '), code ?? signal, stderr.slice(-1800), stdout.slice(-1200)].join('\n'),
    )
  return stdout
}
const filename = (pkg) => pkg.name.replace(/^@/, '').replace('/', '-') + '-' + pkg.version + '.tgz'
const MISSING_DEPENDENCY_CODES = new Set(['ENOENT', 'ENOTDIR', 'MODULE_NOT_FOUND'])
export async function installedDependency(dir, name) {
  const lookup = createRequire(path.join(dir, 'package.json')).resolve.paths(name) ?? []
  for (const base of lookup) {
    try {
      const installed = await fs.realpath(path.join(base, ...name.split('/')))
      const json = JSON.parse(await fs.readFile(path.join(installed, 'package.json'), 'utf8'))
      if (json.name === name) return { folder: installed, pkg: json }
    } catch (cause) {
      if (cause.code !== 'ENOENT' && cause.code !== 'ENOTDIR') throw cause
    }
  }
  throw Object.assign(Error('Cannot locate installed dependency ' + name + ' from ' + dir), { code: 'ENOENT' })
}
/** Only a genuinely absent optional dependency is skipped; other resolver failures stay visible. */
export async function resolveInstalledDependency(parent, name, optional = false) {
  try {
    return await installedDependency(parent.folder, name)
  } catch (cause) {
    if (optional && MISSING_DEPENDENCY_CODES.has(cause?.code)) return undefined
    const detail =
      cause instanceof Error ? `${cause.message}${cause.code ? ` (${cause.code})` : ''}` : String(cause)
    throw new Error(
      `Cannot inspect ${optional ? 'optional ' : ''}dependency ${name} of ${parent.pkg?.name ?? 'unknown package'} (${parent.folder}): ${detail}`,
      { cause },
    )
  }
}

function consumerOverride(node, seen = new Set()) {
  if (seen.has(node) || !node.children.size) return node.tar
  const ancestors = new Set(seen).add(node)
  return {
    '.': node.tar,
    ...Object.fromEntries(
      [...node.children].map(([name, child]) => [name, consumerOverride(child, ancestors)]),
    ),
  }
}

function offlineOverrides(root) {
  const visited = new Set(),
    byName = new Map()
  function visit(node) {
    if (visited.has(node)) return
    visited.add(node)
    for (const [name, child] of node.children) {
      const files = byName.get(name) ?? new Set()
      files.add(child.tar)
      byName.set(name, files)
      visit(child)
    }
  }
  visit(root)
  const overrides = {}
  let hasMultiple = false
  for (const [name, files] of byName) {
    if (files.size === 1) overrides[name] = [...files][0]
    else hasMultiple = true
  }
  if (hasMultiple) overrides[root.pkg.name] = consumerOverride(root)
  return overrides
}

export const publicTypeExamples = new Map([
  [
    'acp',
    `
    const connection: api.AcpConnection = api.startAcpStdio({
      workspace: '/workspace',
      openSession(options: api.AcpSessionOptions): api.AcpSession {
        return {
          async prompt(turn: api.AcpPrompt): Promise<api.AcpStopReason> {
            if (options.signal.aborted || turn.signal.aborted) return 'cancelled'
            const write: Promise<void> = turn.emit(turn.text)
            await write
            return 'end_turn'
          },
          dispose() {},
        }
      },
    })
    const done: Promise<void> = connection.done
    await connection.dispose()
    // @ts-expect-error ACP requires a protocol stop reason.
    const invalid: api.AcpStopReason = 'completed'
    void [done, invalid]
  `,
  ],
  [
    'agent-preset',
    `
    const model: api.PresetModel = { profile: null, model: 'demo' }
    const catalog: api.AgentPresetCatalog = { models: [model], allowedTools: ['read_file'] }
    const preset: api.AgentPreset = api.parseAgentPreset({
      name: 'Review', instructions: 'Review the changes.', model, tools: ['read_file', 'edit_file'],
    })
    const preview: api.AgentPresetPreview = api.previewAgentPreset(preset, catalog)
    const missing: readonly string[] = preview.unavailableTools
    if (preview.rejection === null) {
      const selected: api.AgentPreset = api.selectAgentPreset(preview, catalog, new AbortController().signal)
      void [selected.tools, missing]
    }
    // @ts-expect-error Selection requires the reviewed preview, including tool availability.
    api.selectAgentPreset(preset, catalog)
  `,
  ],
  [
    'agent-roles',
    `
    const reviewer: api.RoleDefinition = api.exampleTeamRoles.reviewer
    const leader: api.RoleModel = { profile: null, model: 'demo', reasoningEffort: 'low' }
    const choice: api.RoleChoice = {
      profile: null, model: 'demo', protocol: 'openai-responses', reasoningEfforts: ['low'],
    }
    const options: api.TeamRoleOptions = { roles: { reviewer }, leader, choices: [choice] }
    const team: api.ResolvedTeamRoles = api.resolveTeamRoles(options)
    const review: api.ResolvedRole = team.reviewer
    const access: 'read-only' | 'proposal-only' = review.access
    const selection: api.RoleSelection = review.selection
    const saved: api.RoleModel = { ...selection, protocol: review.protocol }
    api.resolveTeamRoles({ ...options, overrides: { reviewer: saved } })
    // @ts-expect-error A role definition cannot grant proposal access.
    const elevated: api.RoleDefinition = { ...reviewer, access: 'proposal-only' }
    void [access, review.promptPrefix, elevated]
  `,
  ],
  [
    'agent-team',
    `
    const task: api.TeamTask = {
      id: 'check', role: 'reader', brief: 'Check the guide.', files: ['guide.md'], dependsOn: [],
    }
    const plan: api.TeamPlan = {
      type: 'start', scope: 'docs', fingerprint: 'guide-v1',
      roles: { reader: 'read' }, policy: { concurrency: 1 }, tasks: [task],
    }
    const initial: api.TeamState = api.replayTeam('docs')
    const started: api.TeamTransition = api.transitionTeam(initial, plan)
    if (started.kind === 'applied') {
      const event: api.TeamEvent = started.event
      const state = api.replayTeam(initial.teamId, [event])
      const ready: readonly api.TeamTaskState[] = api.readyTasks(state)
      for (const { operationId } of ready) {
        const claim: api.TeamCommand = { type: 'claim', operationId, workerId: 'reader-1' }
        const result = api.transitionTeam(state, claim)
        if (result.kind === 'applied' && result.claim) {
          const receipt: api.TeamReceipt = {
            type: 'receipt', operationId: result.claim.operationId, status: 'completed', evidence: 'report-1',
          }
          api.transitionTeam(result.state, receipt)
        }
        // @ts-expect-error A claim must identify the worker.
        api.transitionTeam(state, { type: 'claim', operationId })
      }
    } else {
      // @ts-expect-error Only an applied transition supplies a replayable event.
      void started.event
    }
  `,
  ],
  [
    'code-mode',
    `
    declare const execute: api.CodeModeTool['execute']
    const mode: api.CodeMode = api.createCodeMode({
      tools: [{ name: 'read_file', effect: 'read', execute }],
      authorize: (call, signal) => !signal.aborted && call.tool === 'read_file' ? 'allow' : 'deny',
    })
    const plan: api.CodeModePlan = {
      steps: [{ id: 'page', tool: 'read_file', args: { path: 'README.md' } }],
    }
    const report: api.CodeModeReport = await mode.run(mode.preview(plan), new AbortController().signal)
    const output: api.CodeModeOutput | undefined = report.results.page
    const rows: readonly api.CodeModePreview[] = api.previewCodeModeRun(report, 128)
    // @ts-expect-error Write tools cannot be registered as code mode tools.
    const write: api.CodeModeTool = { name: 'read_file', effect: 'write', execute }
    void [output?.content, rows[0]?.dispatched, write]
  `,
  ],
  [
    'hooks',
    `
    const notify: api.HookHandler = (event, signal) => {
      if (signal.aborted) return
      if (event.type === 'turn/end') {
        const revision: number = event.revision
        void revision
      }
      // @ts-expect-error A live wait has no committed revision.
      if (event.type === 'approval/pending') void event.revision
    }
    const hooks: api.SessionHooks = api.createSessionHooks({
      workspaceId: 'docs', afterRevision: 0, handlers: { notify },
      grants: [{ workspaceId: 'docs', name: 'notify', events: ['turn/end', 'approval/pending'] }],
    })
    await hooks.pending('approval/pending', true)
    await hooks.pending('approval/pending', false)
    const results: readonly api.HookResult[] = await hooks.committed({ revision: 1, fact: { type: 'turn/end' } })
    void results[0]?.status
    hooks.dispose()
  `,
  ],
  [
    'mcp-authorization',
    `
    declare function discover(urls: readonly string[], signal: AbortSignal): Promise<api.McpOAuthResponse>
    declare function chooseClient(resource: api.McpProtectedResource): api.McpPublicClient
    declare function authorize(provider: api.McpAuthorizationProvider, start: () => string): Promise<string>
    declare function exchange(request: api.McpTokenRequest, signal: AbortSignal): Promise<api.McpOAuthResponse>
    const flow: api.McpAuthorization = api.createMcpAuthorization({ endpoint: 'https://example.invalid/mcp' })
    const resource = flow.acceptResourceMetadata(await discover(flow.resourceMetadataUrls, flow.signal))
    const urls = flow.selectClient(chooseClient(resource))
    const provider = flow.acceptServerMetadata(await discover(urls, flow.signal))
    const redirect = await authorize(provider, () => flow.start())
    const request = flow.acceptRedirect(redirect)
    const method: 'POST' = request.method
    const grant: api.McpGrant = flow.acceptTokenResponse(await exchange(request, flow.signal))
    const scopes: readonly string[] | undefined = grant.scopes
    // @ts-expect-error The public grant contains binding metadata only.
    void grant.access_token
    void [method, scopes, grant.issuer]
    flow.dispose()
  `,
  ],
  [
    'media',
    `
    declare const recording: Blob
    declare const decoder: api.MediaDecoder
    const media: api.MediaSession = await api.openMedia(recording, decoder, new AbortController().signal)
    const info: api.MediaInfo = media.info
    if (info.kind === 'video') {
      const range: api.FrameSelection = { startMs: 0, endMs: info.durationMs, count: 1 }
      const times: readonly number[] = api.frameTimes(info.durationMs, range)
      const frames: readonly api.MediaFrame[] = await media.frames({ atMs: times[0] })
      const preview: File = frames[0].file
      void [preview, info.width, info.height]
    } else {
      // @ts-expect-error Audio metadata has no frame dimensions.
      void info.width
    }
    media.close()

    const signal = new AbortController().signal
    const video: api.VideoSession = await api.openChromiumVideo(recording, {
      video: () => document.createElement('video'),
      canvas: () => document.createElement('canvas'),
      audioContext: (sampleRate) => new OfflineAudioContext(1, 1, sampleRate),
    }, signal)
    try {
      const metadata: api.VideoInfo = video.info
      const fps: number | null = metadata.sourceFps
      const hasAudio: boolean | null = metadata.hasAudio
      const request: api.VideoRequest = {
        startSeconds: 0, endSeconds: 1, frames: { fps: 2 }, audio: true,
      }
      const segment: api.VideoSegment = await video.read(request, signal)
      const preview: File = segment.frames[0].file
      const audio: File | undefined = segment.audio?.file
      // @ts-expect-error A video may have no audio track even when audio was requested.
      const soundtrack: File = segment.audio.file
      void [fps, hasAudio, preview, segment.frames[0].timestampSeconds, audio, soundtrack]
    } finally {
      video.close()
    }
  `,
  ],
  [
    'model-catalog',
    `
    declare const body: unknown
    const protocol: api.CatalogProtocol = 'gemini'
    const target: api.CatalogTarget = { protocol }
    const urls: readonly string[] = api.catalogTargets(target)
    const page: api.CatalogPage = api.parseCatalogPage(protocol, body)
    const next: string | undefined = api.nextCatalogUrl(protocol, urls[0], page.next)
    const draft = api.mergeCatalog([{ id: 'demo', enabled: true }], page.models)
    for (const model of draft) {
      const entry: api.CatalogModel = model
      const enabled: boolean | undefined = model.enabled
      // @ts-expect-error Newly discovered models may lack the host's local setting.
      const required: boolean = model.enabled
      void [entry.contextWindow, enabled, required]
    }
    const version: string = api.codexCatalogVersion
    void [next, version]
  `,
  ],
  [
    'model-usage',
    `
    declare const response: unknown
    const usage = api.videoUsage(response)
    const input: number | undefined = api.observedInputTokens(usage)
    const output: number | undefined = usage.outputTokens
    const cached: number | undefined = usage.cacheReadTokens
    const validity: 'invalid' | undefined = usage.measurementValidity
    const receipt: api.UsageReceipt = {
      version: 1, sessionId: 'docs', inputId: 'clip', start: 1, step: 1,
      purpose: 'review', outcome: 'tools', attempts: [usage],
    }
    const summary = api.createUsageSummary()
    summary.add(receipt)
    const report: api.ModelUsageSummary = summary.snapshot()
    // @ts-expect-error A response may omit its output token count.
    const required: number = usage.outputTokens
    void [input, output, cached, validity, report.attempts, required]
  `,
  ],
  [
    'responses-video',
    `
    declare const response: Response
    declare function approve(calls: readonly api.VideoCall[]): boolean
    declare function readSegment(
      call: Extract<api.VideoCall, { kind: 'read' }>, signal: AbortSignal, limits: Required<api.VideoLimits>,
    ): Promise<api.VideoMedia | null>
    const metadata: api.VideoMetadata = {
      durationSeconds: 3, width: 640, height: 360, sourceFps: null, hasAudio: null,
    }
    const read: api.VideoReader = (call, signal, remaining) =>
      call.kind === 'metadata' ? metadata : readSegment(call, signal, remaining)
    const signal = new AbortController().signal
    const request: api.VideoRequest = api.createVideoRequest({ videoId: 'clip', prompt: 'Describe the clip.' })
    const execution: 'client' = request.tools[0].execution
    const store: false = request.store
    const completed = await api.decodeVideoResponse(response, signal)
    const status: 'completed' = completed.status
    const limits: api.VideoLimits = { maxFrames: 4 }
    const inspection: api.VideoInspection = api.inspectVideoResponse(request, completed, limits)
    if (inspection.kind === 'calls' && !approve(inspection.calls)) throw new Error('Read declined')
    const step: api.VideoStep = await api.advanceVideoResponse(request, completed, { read, signal, limits })
    if (step.kind === 'continue') {
      const next: api.VideoRequest = step.request
      void next.input
    } else {
      const answer: string = step.text
      // @ts-expect-error A final answer or refusal has no continuation request.
      void step.request
      void answer
    }
    void [execution, store, status]
  `,
  ],
  [
    'runtime-install',
    `
    declare const host: api.NodeInstallHost
    declare const signal: AbortSignal
    declare function confirmVersion(release: api.NodeRelease): string
    const installer: api.NodeInstaller = api.createNodeInstaller(host)
    const request: api.NodeInstallRequest = {
      version: '24.24.0', arch: 'x64', source: { kind: 'official' }, directory: '/opt/managed/node-24.24.0',
    }
    const plan: api.NodeInstallPlan = await installer.prepare(request, signal)
    const saved: api.NodeInstallation = await plan.install(confirmVersion(plan.release), signal)
    const reopened = await installer.reopen(saved, signal)
    const arch: api.NodeArch = reopened.node.arch
    // @ts-expect-error Installation requires an explicit version string.
    await plan.install(true, signal)
    void [arch, reopened.npm.treeSha256]
  `,
  ],
  [
    'sdk',
    `
    declare const transport: api.CliTransport
    const session: api.Session = api.createSession({ workspace: '/workspace', sessionId: 'docs', transport })
    const unsubscribe: () => void = session.subscribe((event: api.TurnEvent) => {
      const inputId: string = event.inputId
      void inputId
    })
    const message: api.Message = { inputId: 'review', prompt: 'Review the guide.' }
    const result: api.TurnResult = await session.send(message)
    if (result.input.status === 'completed') {
      const answer: string = result.input.answer
      void answer
    } else if (result.input.status === 'failed') {
      const code: string = result.input.code
      void code
    }
    const history: api.History = await session.history({ limit: 1 })
    if (history.nextBefore) await session.history({ before: history.nextBefore })
    const usage: api.UsageReport = await session.usage()
    // @ts-expect-error A caller must supply a stable input ID for each send.
    await session.send({ prompt: 'Review the guide.' })
    void usage.usage.attempts
    unsubscribe()
    await session.close()
  `,
  ],
  [
    'session-title',
    `
    declare const current: api.TitleSnapshot
    declare function complete(request: api.TitleRequest): Promise<string>
    declare function approve(draft: string): string
    const excerpt: api.SelectedTitleText = {
      role: 'user', type: 'text', selected: true, confirmed: true, text: 'Review the guide.',
    }
    const local: string | undefined = api.localSessionTitle(excerpt.text)
    const prepared: api.PreparedTitleSuggestion = api.prepareTitleSuggestion(current, [excerpt])
    const draft: string = prepared.parse(await complete(prepared.request), current)
    const change: api.TitleChange = prepared.change(approve(draft), current)
    // @ts-expect-error Only confirmed selections can enter the title request.
    api.prepareTitleSuggestion(current, [{ ...excerpt, confirmed: false }])
    void [local, change.expected.revision, change.title]
  `,
  ],
  [
    'telemetry',
    `
    const report: api.TelemetryReport = api.createTelemetryReport()
    const event: string | undefined = report.event({ revision: 1, fact: { type: 'turn/start' } })
    const job: string = report.job({ status: 'completed' })
    const diagnostics: string = report.diagnostics({ observer: 'live', queuedCount: 0 })
    const summary: api.TelemetrySummary = report.summary()
    const history: 'unknown' | 'prefix' | 'partial' = summary.history
    const unfinished: number | null = summary.turns.withoutEnd
    // @ts-expect-error Incomplete evidence can leave the missing result count unknown.
    const assumedCount: number = summary.tools.withoutResult
    void [event, job, diagnostics, history, unfinished, assumedCount]
  `,
  ],
  [
    'ui-language',
    `
    const language: api.Language = api.languageFrom('zh-TW')
    const label: string = api.label(language, '介面語言')
    const text: string = api.message(language, '{file}', {file: label})
    const known: boolean = api.hasLabel('介面語言')
    // @ts-expect-error A new locale must have a shipped catalog.
    api.label('zz', '介面語言')
    void [text, known, api.languages]
    `,
  ],
  [
    'web-search',
    `
    const request: api.WebSearchRequest = { query: 'TypeScript', page: 1 }
    const plan: api.PreparedWebSearch = api.prepareWebSearch('https://example.invalid/search', request)
    const method: 'GET' = plan.method
    const transport: api.WebSearchFetch = async () => Response.json({ results: [] })
    const page: api.WebSearchPage = await plan.execute(transport, new AbortController().signal)
    for (const result of page.results) {
      const citation: api.WebSearchResult = result
      const trust: 'untrusted-web-content' = citation.trust
      void [trust, citation.source, citation.url]
    }
    const offline: api.WebSearchPage = api.decodeWebSearch('{"results":[]}', plan.page)
    // @ts-expect-error A response may have no next page.
    const next: number = page.nextPage
    void [method, offline.skipped, next]
  `,
  ],
  [
    'windows-sandbox',
    `
    declare const request: api.WindowsSandboxRequest
    declare const sandboxId: string
    declare const receipt: api.WindowsSandboxReceipt
    declare const evidence: api.WindowsSandboxEvidence
    const diagnostics: api.WindowsSandboxDiagnostics = await api.probeWindowsSandbox()
    if (diagnostics.platform === 'win32') void diagnostics.feature
    const plan: api.WindowsSandboxPlan = api.createWindowsSandboxPlan(request)
    const summary: api.WindowsSandboxSummary = plan.summary
    const readOnly: true = summary.policy.readOnly
    const check: api.WindowsSandboxCheck = plan.verifyReceipt(sandboxId, receipt, evidence)
    if (check.verified) {
      const outcome: 'completed' | 'cancelled' | 'failed' = check.outcome
      void outcome
    } else {
      const reason: 'sandbox-id' | 'receipt' | 'evidence' = check.reason
      void reason
    }
    // @ts-expect-error The shareable summary excludes the original host path.
    void summary.hostFolder
    void [readOnly, summary.policy.hostFolderSha256]
  `,
  ],
  [
    'workflow',
    `
    const scope: api.WorkflowScope = { sessionId: 'docs', birth: 'generation-1', runId: 'review' }
    const state: api.WorkflowState = api.replayWorkflow(scope)
    const definition: api.WorkflowDefinition = {
      name: 'Review', steps: [{ name: 'Read', text: 'Review the guide.' }],
    }
    const start: api.WorkflowCommand = { type: 'start', expected: state.ref, definition }
    const result: api.WorkflowTransition = api.transitionWorkflow(state, start)
    if (result.kind === 'applied') {
      const event: api.WorkflowEvent = result.event
      const restored = api.replayWorkflow(scope, [event])
      const input: api.WorkflowInput | null = result.input
      if (input) {
        const receipt: api.WorkflowTransition = api.transitionWorkflow(restored, {
          type: 'receipt', expected: restored.ref, inputId: input.inputId, text: input.text, status: 'completed',
        })
        void receipt.kind
      }
    } else {
      // @ts-expect-error Rejected and ignored commands have no event to persist.
      void result.event
      void result.reason
    }
  `,
  ],
  [
    'ih-text-model',
    `
    const effective:string=api.effectiveInstructions('Reply',{purpose:'review',toolBudgetExhausted:true})
    void effective
  `,
  ],
  [
    'extension-market',
    `
    declare const paths:ReadonlySet<string>
    const location:api.PluginScriptLocation|null=api.pluginScriptLocation('skills/ledger/scripts/test.mjs',paths)
    void location?.manifestPath
  `,
  ],
  [
    'review-evidence',
    `
    declare const selection: api.ReviewExcerpt
    const evidence:api.ReviewEvidence=api.createReviewEvidence([selection])
    const cursor: api.ReviewCursor|undefined=evidence.search({query:'rate'}).nextCursor
    const page:api.ReviewSlice=evidence.read({id:selection.id})
    const tools=api.createReviewTools(evidence)
    const hit:string=tools.execute('review_read',{id:selection.id})
    void [page.bytes,cursor?.offset,tools.definitions[0]?.inputSchema,hit]
    evidence.dispose()
  `,
  ],
  [
    'plugin-registry',
    `
    const contentSha256:string=api.pluginContentSha256([{path:'plugin.json',bytes:new Uint8Array(2)}])
    declare const release:api.PluginRelease
    const empty:api.PluginRegistry=api.createPluginRegistry('work')
    const decision:api.PluginChange=api.changePluginRegistry(empty,{action:'add',release,expectedRevision:0,workspaceId:'work'})
    const grant:api.PluginGrant|null=api.getPluginGrant(decision.state,'work',release)
    void grant?.capabilities
  `,
  ],
  [
    'sandbox-policy',
    `
    declare const plan:api.SandboxPlan
    const summary:api.SandboxSummary=api.sandboxSummary(plan)
    const checked:boolean=api.verifySandboxReceipt(plan,'run',summary,{})
    void checked
  `,
  ],
  [
    'process-input',
    `
    declare const bound:api.ProcessInputBinding
    const channel:api.ProcessInputChannel=api.createProcessInputChannel(bound,async()=>true)
    const receipt:api.ProcessInputReceipt=await channel.dispatch({...bound,requestId:'1',text:'',eof:true})
    void receipt.confirmed
    channel.close()
  `,
  ],
  [
    'workspace-checks',
    `
    const checks: readonly api.WorkspaceCheck[] = [
      { id: 'demo', title: 'Demo check', argv: ['node', 'demo.mjs'] as const, timeoutMs: 1000 },
    ]
    const catalog: api.CheckCatalog = api.validateCheckCatalog(checks)
    const runner: api.WorkspaceCheckRunner = api.createWorkspaceCheckRunner({
      workspace: '/workspace',
      checks: catalog,
      approve: async (request: api.WorkspaceCheckApprovalRequest) => request.unconfined && request.warning.length > 0,
    })
    const receipt: Promise<api.WorkspaceCheckReceipt> = runner.run('demo')
    const request: api.WorkspaceCheckApprovalRequest | null = runner.approvalRequestFor('demo')
    void [receipt, request, api.WORKSPACE_CHECK_TOOL_NAME satisfies string]
    `,
  ],
  [
    'workspace-runtime',
    `
    const target: api.LinuxTarget = { platform:'linux', arch:'x64', libc:'glibc' }
    const status:api.PlatformAssessment=api.assessRuntime({schema:1,unresolved:0,requirements:[]},target)
    const measurement:Promise<api.LinuxExecutable> = api.createRuntimeInspector('/w').inspect('/tools/node',new AbortController().signal)
    void [status,measurement]
  `,
  ],
  [
    'output-retention',
    `
    const store:api.OutputStore = await api.openOutputStore({root:'/host',workspaceId:'w',sessionId:'s'})
    const saved:api.OutputReceipt=await store.save('document')
    const page:api.OutputPage=await store.read(saved.ref,{limitBytes:32})
    void page.text
  `,
  ],
  [
    'web-documents',
    `
    const result:api.WebDocument=api.readWebDocument({url:'https://example.invalid/',mediaType:'text/plain',bytes:new Uint8Array()})
    const source:api.WebDocumentSource=result.source
    void source.sha256
  `,
  ],
  [
    'mcp-client',
    `
    const transport=api.createMcpStreamableHttpTransport({endpoint:'https://example.invalid/mcp', fetch})
    const reader:api.McpResourceClient=await api.connectMcpClient(transport)
    const list:readonly api.McpResource[]=await reader.listResources()
    void list
  `,
  ],
  [
    'proposal-verifier',
    `
    declare const plan:api.NodeScriptPlan
    const output:api.NodeScriptReceipt=await api.runNodeScript(plan,new AbortController().signal,e=>{if(e.kind==='output')void e.bytes})
    const profile:api.VitestRuntimeProfile|undefined=output.runtimeProfile
    void profile
    declare const shell:api.ShellCommandPlan
    const end:api.ShellCommandReceipt=await api.runShellCommand(shell,new AbortController().signal,event=>{
      if(event.kind==='input')void event.send({text:'',eof:true,requestId:'1'},new AbortController().signal)
    })
    void end.launcher
  `,
  ],
  [
    'tool-deadline',
    `
    type Receipt = { readonly reference: string }
    declare const pending: Promise<Receipt>
    const parent = new AbortController()
    const options: api.ToolCallOptions = { signal: parent.signal, timeoutMs: 250 }
    const admitted = api.startToolCall((signal) => {
      const child: AbortSignal = signal
      void child
      return pending
    }, options)
    const call: api.ToolCall<Receipt> = admitted
    const settlement: Promise<api.ToolCallSettlement> = call.settlement
    const outcome: api.ToolCallOutcome<Receipt> = await admitted.outcome
    switch (outcome.kind) {
      case 'completed': {
        const reference: string = outcome.value.reference
        void reference
        break
      }
      case 'failed': {
        const error: unknown = outcome.error
        void error
        break
      }
      case 'cancelled': {
        const reason: unknown = outcome.reason
        // @ts-expect-error Parent cancellation reasons may be any value.
        const assumedError: Error = outcome.reason
        void [reason, assumedError]
        break
      }
      case 'timed-out': {
        const error: api.ToolDeadlineError = outcome.error
        const code: 'TOOL_TIMEOUT' = error.code
        const duration: number = error.timeoutMs
        void [code, duration]
        break
      }
      default: {
        const exhaustive: never = outcome
        void exhaustive
      }
    }
    const local: 'fulfilled' | 'rejected' | 'not-started' = await settlement
    // @ts-expect-error The producer's local settlement cannot attest an external stop.
    const externalEffectStopped: 'stopped' = await settlement
    void [local, externalEffectStopped]
  `,
  ],
  [
    'session-diagnostics',
    `
    const evidence: api.SessionDiagnosticsEvidence = {
      observer: 'live',
      queuedCount: 7,
      active: 'started',
      modelStage: 'receiving',
      composer: 'attempted',
      draftReceipt: 'matched',
    }
    const report: api.SessionDiagnosticsReport = api.projectSessionDiagnostics(evidence)
    const count: number | null = report.queuedCount
    const stage: api.SessionDiagnosticsModelStage | 'unknown' = report.modelStage
    const composer: api.SessionDiagnosticsComposer | 'unknown' = report.composer
    const completedWork: 'not-checked' = report.completedWork
    const receipt: api.SessionDiagnosticsDraftReceipt | 'unknown' = report.draftReceipt
    const failure: api.SessionDiagnosticsFault = 'observer'
    const json: string = api.serializeSessionDiagnostics({ observer: 'unavailable', fault: failure })
    // @ts-expect-error Missing queue evidence must be narrowed before treating it as a number.
    const assumedCount: number = report.queuedCount
    // @ts-expect-error The fault accepts a coarse classification instead of raw observer text.
    api.projectSessionDiagnostics({ observer: 'unavailable', fault: 'private observer error' })
    // @ts-expect-error The optional composer field accepts an observed state instead of raw draft text.
    api.serializeSessionDiagnostics({ observer: 'unavailable', composer: 'private draft' })
    void [count, stage, composer, completedWork, receipt, json, assumedCount]
  `,
  ],
  [
    'core',
    `
    const observing: api.SessionOptions = {
      toolsForInput(sessionId, inputId, owner) {
        const current: api.ResultOwner = owner
        const signal: AbortSignal = current.signal
        const start: number = current.start
        void [sessionId, inputId, signal, start, current.isActive()]
        return []
      },
    }
    const existing: api.SessionOptions = { toolsForInput(_sessionId, _inputId) { return [] } }
    void [observing, existing]
    declare const session: api.TextSession
    const current = session.approvalState()
    // @ts-expect-error The session may have no active turn.
    void current.revision
    if (current) {
      const { inputId, start, revision } = current
      const change: Promise<NonNullable<typeof current>> =
        session.setApproval(inputId, start, revision, 'ask-changes')
      const updated = await change
      const policy: api.ApprovalPolicy = updated.policy
      const nextRevision: number = updated.revision
      // @ts-expect-error A policy change must include the observed revision.
      await session.setApproval(inputId, start, 'ask-all')
      // @ts-expect-error A single tool decision cannot serve as a turn policy.
      await session.setApproval(inputId, start, revision, 'allow')
      void [policy, nextRevision]
    }
  `,
  ],
  [
    'git-workspace',
    `
    declare const binding: api.ProposalBinding
    declare const signal: AbortSignal
    const proposal = await api.openGitProposal('/workspace', binding)
    const parent = 'a'.repeat(40)
    const revision = 'b'.repeat(40)
    const steps: readonly api.ProposalTurnStep[] = [{ parent, revision, operation: 'c'.repeat(64) }]
    const request = { steps } satisfies api.ProposalTurnReviewRequest
    const pending: Promise<api.ProposalTurnReviewSummary> = proposal.reviewTurn(request, signal)
    const summary = await pending
    const statistics: api.ReviewStatistics = summary.statistics
    const file: api.ReviewFileStatistics | undefined = summary.files.at(0)
    if (file) {
      const detail: api.ProposalTurnReviewDetail = await proposal.reviewTurn({
        steps, path: file.path, version: summary.version,
      }, signal)
      const source: 'proposal' = detail.source
      const diff: string = detail.diff
      void [statistics.files, source, diff]
    }
    // @ts-expect-error Every turn step must identify its operation.
    await proposal.reviewTurn({ steps: [{ parent, revision }] })
  `,
  ],
  [
    'commit-log-journal',
    `
    declare const log: Parameters<typeof api.enumerateCommittedOutputs>[0]
    const snapshot: api.CommittedOutputSnapshot = await api.enumerateCommittedOutputs(log)
    for (const row of snapshot.rows) {
      const same: api.CommittedOutput | undefined = api.readCommittedOutputAt(log, row.revision, {
        sourceBirth: snapshot.sourceBirth, throughAnchor: snapshot.throughAnchor, resultAnchor: row.resultAnchor,
      })
      if (same) {
        const origin: 'native' = same.provenance
        const context: string | undefined = same.modelContext
        void [origin, context, same.content]
      }
    }
    declare const journalRoot: string
    declare const nativeGeneration: number
    declare const expectedBirth: string
    const reader: api.DiagnosticTextGenerationReader | undefined = await api.readDiagnosticTextGeneration(
      journalRoot, 'main', nativeGeneration, {
        acceptBirth(header, digest) {
          return header.sessionId === 'main' && digest === expectedBirth
        },
        signal: new AbortController().signal,
      },
    )
    if (reader) {
      const history: ReturnType<typeof api.openTextEventHistory> = reader.history()
      const next: string | null = history.page({ limit: 1 }).nextBefore
      const records: readonly api.DiagnosticTextGenerationRecord[] = reader.records()
      void [next, records]
    }
  `,
  ],
  [
    'local-session',
    `
    declare const workspace: Awaited<ReturnType<typeof api.localWorkspace>>
    const optIn: NonNullable<Parameters<typeof api.localWorkspace>[1]> = { ptc: { mode: 'registry' } }
    void optIn
    async function listTeam(service: Awaited<ReturnType<typeof api.createTeammatesService>>) {
      await service.listAgents()
      await service.listAgents({ includeUsage: true, signal: new AbortController().signal })
      // @ts-expect-error Pass an abort signal, not the controller or a boolean.
      await service.listAgents({ includeUsage: true, signal: false })
      // @ts-expect-error Selection is boolean even when the caller supplies a signal.
      await service.listAgents({ includeUsage: 'yes' })
    }
    async function readDiagnostics(birth: string) {
      const report = await workspace.diagnostics('main', {
        birth,
        composer: 'attempted',
        draft: { inputId: 'pending', text: 'Check the ledger.', attemptBirth: birth },
      })
      const queuedCount: number | null = report.queuedCount
      const completedWork: 'not-checked' = report.completedWork
      // @ts-expect-error Composer evidence is a recognized state.
      await workspace.diagnostics('main', { birth, composer: 'private draft text' })
      return { queuedCount, completedWork }
    }
    async function readRelations() {
      const first = await workspace.relations.page('main')
      const next = await workspace.relations.page('main', {birth:first.birth, limit:2, cursor:first.nextCursor ?? undefined})
      for (const row of next.rows) {
        if (row.kind==='fork') { const dest=await workspace.relations.target('main', first.birth, row); void dest.birth }
        else { const review=await workspace.relations.review('main',first.birth,row.jobId); void review.sources.map(s=>s.excerptSha256) }
      }
    }
  `,
  ],
  [
    'token-meter',
    `
    declare const current: api.InputSnapshot
    declare const anchor: api.InputAnchor
    declare const continuity: api.InputContinuity
    const breakdown: api.InputBreakdown = api.sanitizeInputBreakdown({ coverage: 'incomplete' })
    const comparison: api.EstimateComparison = api.compareEstimate(breakdown.total, anchor.report.inputTokens)
    const projection: api.InputProjection = api.projectNextInput(current, anchor, continuity)
    if (projection.kind === 'estimate') {
      const estimate: number = projection.estimatedInputTokens
      void estimate
    }
    void comparison
  `,
  ],
  [
    'compaction',
    `
    declare const completed: Parameters<typeof api.prepareCompaction>[0]['completed']
    declare const turns: readonly Parameters<typeof api.turnBoundary>[0][]
    const policy: api.CompactionPolicy = api.DEFAULT_COMPACTION_POLICY
    const budget: api.CompactionBudget = api.resolveCompactionBudgetForCapacity(policy, {
      contextWindow: 200000,
      reservedCompletionTokens: 16000,
    })
    const fires: boolean = api.shouldCompact(100000, budget)
    const sample: Parameters<typeof api.estimateTokens>[0] = { role: 'user', content: 'Hello' }
    const tokens: number = api.estimateTokens(sample)
    const boundaries: ReturnType<typeof api.turnBoundary>[] = turns.map((turn) => api.turnBoundary(turn))
    const selection: api.CompactionSelection | undefined = api.prepareCompaction({
      sessionId: 'session',
      completed,
      retainTokens: budget.retainTokens,
    })
    if (selection) {
      const applied: api.AppliedCompaction | undefined = api.applyCompaction(
        completed,
        { summary: 'Compacted summary.', through: selection.through },
        'session',
      )
      const summaryMessage = api.compactionSummaryMessage('Compacted summary.')
      const messageRole: 'user' = summaryMessage.role
      void [selection.firstKeptIndex, selection.coveredMessages, applied?.keptMessages, messageRole]
    }
    const pruned: string | undefined = api.pruneToolResultText('x'.repeat(9000))
    const prunedMany: api.PruneToolResultsResult = api.pruneToolResults([])
    declare const options: api.IncrementalHistorySummaryOptions
    const summaryInput: api.PreparedIncrementalHistorySummary = api.prepareIncrementalHistorySummary(options)
    const summaryBytes: number = summaryInput.transcriptBytes
    const summaryRun = await summaryInput.generate({ summarize: () => ({ complete: true, text: 'Ledger verified.' }) })
    if (summaryRun.status === 'generated') {
      const saved: api.HistoricalSummary = summaryRun.summary
      const restored: api.HistoricalSummary | undefined = api.prepareHistorySummary({
        ...options, recipeId: saved.recipeId, maxSummaryBytes: saved.maxSummaryBytes,
      }).restore(saved)
      void restored
    }
    const transcript: string = api.serializeConversation([])
    const rendered: string = api.summaryTranscriptPrompt(JSON.stringify({ kind: 'historical-transcript', version: 1, turns: [] }))
    const instructions: string = api.summaryInstructions(4096, true)
    void [fires, tokens, boundaries, pruned, prunedMany.charsRemoved, transcript, summaryBytes, rendered, instructions]
    // @ts-expect-error A completed boundary needs an input ID.
    api.turnBoundary({ end: 1 })
  `,
  ],
  [
    'fs-lock',
    `
    const options: api.AcquireOptions = { lockPath: '/tmp/example.lock', mode: 'exclusive', deadlineMs: 100 }
    const pending: Promise<api.SessionLock> = api.acquireSessionLock(options)
    const lease: api.SessionLock = await pending
    const held: boolean = lease.held
    await lease.release()
    const lockPath: string = api.lockPathFor('/tmp/store', 'session')
    const retirement: api.LeaseRetirement = new api.LeaseRetirement(lease)
    const failed: boolean = retirement.failed
    const failure: unknown = retirement.error
    retirement.assertSettled()
    const conflict: api.SessionLockConflictError = new api.SessionLockConflictError('example')
    const unsupported: api.SessionLockUnsupportedError = new api.SessionLockUnsupportedError('example')
    // @ts-expect-error Only shared and exclusive lock modes are valid.
    const invalid: api.AcquireOptions = { lockPath: '/tmp/example.lock', mode: 'write' }
    void [held, lockPath, failed, failure, conflict.message, unsupported.message, invalid]
  `,
  ],
  [
    'session-commit-log',
    `
    const options: api.CommitLogOptions = {
      root: '/tmp/store',
      sessionId: 'example',
      now: () => new Date(0),
      lease: { retryMs: 5, deadlineMs: 50 },
    }
    const first: api.CreateInput = {
      header: { kind: 'neo-example', schema: 1 },
      entries: [{ type: 'input/admitted', inputId: 'one', text: 'hello' }],
      ops: [{ kind: 'meta', patch: { phase: 'ready' } }],
    }
    const pending: Promise<api.CommitLog> = api.createCommitLog(options, first)
    const writer: api.CommitLog = await pending
    const mode: api.CommitLogMode = writer.mode
    const generation: number = api.COMMIT_LOG_GENERATION
    const record: api.CommitRecord = await writer.append({
      entries: [{ type: 'turn/end', inputId: 'one', answer: 'done' }],
      ops: [{ kind: 'meta', patch: { completed: true } }],
    })
    const view: api.CommitView = writer.view()
    const entry: api.CommitEntry | undefined = writer.entryAt(0)
    const payload: api.CommitPayload = {
      v: api.COMMIT_FORMAT_VERSION,
      seq: 1,
      prev: api.GENESIS_PREV,
      at: record.at,
      entries: [],
      ops: [{ kind: 'header', value: { kind: 'neo-example' } }],
    }
    const line: string = api.encodeCommit(payload)
    const decoded: api.CommitRecord = api.decodeCommit(line)
    const digest: string = api.commitDigest(payload)
    const canonical: string = api.canonicalJsonData({ b: 1, a: [undefined, -0, Infinity] })
    const frozen: api.JsonObject = api.freezeJsonData({ a: [1, 'two'] })
    const scan: api.CommitScan = api.scanCommitLog(new TextEncoder().encode(line + '\\n'))
    const document: api.CommitDocument = await writer.writeSidecar(new Uint8Array([1, 2]))
    const bytes: Uint8Array = await writer.readSidecar(document.digest)
    const reader: api.CommitLog = await api.openCommitLog({ root: '/tmp/store', sessionId: 'example' }, 'read')
    const entries: number = reader.entryCount()
    const cleanup: api.CommitLogCleanupError = new api.CommitLogCleanupError([new Error('example')], { async close() {} })
    const io: api.CommitLogIo = api.nodeIo
    const unsafe: (id: string) => void = api.assertSafeSessionId
    await reader.close()
    await writer.close()
    // @ts-expect-error Commit log writer modes are read or write.
    const invalidMode: api.CommitLogMode = 'append'
    void [mode, generation, view, entry, decoded.digest, digest, canonical, frozen, scan.records.length, bytes, entries, cleanup.code, io, unsafe, invalidMode]
  `,
  ],
  [
    'private-files',
    `
    const options: api.WriteFileAtomicOptions = {
      mode: 0o600,
      encoding: 'utf8',
      prepareTemp: async (tempPath: string): Promise<void> => {
        await api.protectWindowsPath(tempPath)
      },
    }
    const pending: Promise<void> = api.writeFileAtomic('/tmp/example', 'text', options)
    await pending
    await api.writeFileAtomic('/tmp/raw', new Uint8Array([1, 2]), 0o600)
    await api.ensurePrivateDirectory('/tmp/private')
    await api.restrictPrivateDirectory('/tmp/private')
    await api.restrictPrivateFile('/tmp/private/example')
    await api.protectWindowsPath('/tmp/private/example')
    // @ts-expect-error Atomic writes accept only string or Uint8Array content.
    await api.writeFileAtomic('/tmp/example', { unsupported: true })
  `,
  ],
  [
    'credential-refs',
    `
    const document: api.CredentialDocument = { refs: { AUDIT_KEY: 'example' } }
    const options: api.CredentialStoreOptions = {
      env: { PATH: '' },
      warn: (message: string): void => {
        void message
      },
    }
    const store: api.CredentialStore = api.createCredentialStore('/tmp/credentials.json', options)
    const source: api.CredentialSource = 'file'
    const info: api.CredentialInfo = store.describe(['AUDIT_KEY']).AUDIT_KEY!
    const writable: boolean = info.writable
    const pending: Promise<void> = store.set('AUDIT_KEY', 'example')
    await pending
    await store.unset('AUDIT_KEY')
    const value: string | undefined = store.resolve('AUDIT_KEY')
    const resolver: api.ProviderAuthResolver = api.createProviderAuthResolver(store)
    const authRef: api.ProviderAuthRef = { kind: 'api-key-ref', ref: 'AUDIT_KEY' }
    const context: api.ProviderAuthResolverContext = { providerId: 'audit', purpose: 'inference' }
    const resolved: api.ResolvedProviderAuth | undefined = await resolver.resolve(authRef, context)
    void [document, source, writable, value, resolved]
    // @ts-expect-error Only environment or file credential sources exist.
    const badSource: api.CredentialSource = 'keychain'
    const invalid = new api.CredentialRefError('example')
    const shadowed = new api.CredentialShadowedError('example')
    const code: 'credential-rejected' = shadowed.code
    void [badSource, invalid.code, code]
  `,
  ],
  [
    'provider-config',
    `
    const pathOptions: api.ProviderConfigPathOptions = {
      path: '/tmp/settings.json',
      env: { IH_CONFIG_DIR: '/tmp' },
      homeDir: '/tmp/home',
    }
    const resolved: string = api.resolveSettingsPath(pathOptions)
    const storeOptions: api.ProviderConfigStoreOptions = {
      ...pathOptions,
      writeDocument: async (destination: string, text: string): Promise<void> => {
        void [destination, text]
      },
    }
    const store: api.ProviderConfigStore = api.createProviderConfig(storeOptions)
    const observed: api.ProviderConfigObservation = await store.readObserved()
    if (observed.kind === 'loaded') {
      const snapshot: api.ProviderConfigSnapshot = observed.snapshot
      const llm: api.ProviderConfigLlm = snapshot.llm
      const canonical: api.ProviderConfigLlm = snapshot.canonicalLlm
      const revision: number = snapshot.revision
      const stamp: api.ProviderConfigSourceStamp = snapshot.stamp
      const provider: api.ProviderConfig | undefined = llm.providers['audit']
      const model: api.ProviderModel | undefined = provider?.models?.[0]
      const op: api.ProviderConfigOp = {
        op: 'set',
        path: ['providers', 'audit', 'displayName'],
        value: 'Audit',
      }
      const next: api.ProviderConfigSnapshot = await store.mutateLlm([op], {
        expectedRevision: revision,
        expectedStamp: observed.stamp,
      })
      const input: api.ProviderConfigLlmInput = {
        providers: {
          audit: {
            protocol: 'openai-completions',
            baseURL: 'https://example.test',
            apiKeyEnv: 'AUDIT_KEY',
            models: [{ id: 'm', contextWindow: 4096 }],
          },
        },
        defaultModel: { provider: 'audit', model: 'm' },
      }
      const replaced: api.ProviderConfigSnapshot = await store.setLlm(input, { expectedRevision: next.revision })
      const dropped: api.ProviderConfigSnapshot = await store.dropLegacyTuiProvider('legacy', {
        expectedRevision: replaced.revision,
      })
      const conflict = new api.ProviderConfigConflictError(1, 2)
      const conflictCode: 'settings-section-conflict' = conflict.code
      const invalidCode = new api.ProviderConfigValidationError('example')
      const readError = new api.ProviderConfigReadError('example')
      const normalized: api.ProviderConfigLlm = api.normalizeLlm({ providers: {} })
      const legacy: api.ProviderConfigLlm = api.normalizeLlmWithLegacy({}, {})
      const protocol: api.ProviderProtocol = api.PROVIDER_PROTOCOLS[0]
      const modalities: readonly api.InputModality[] = api.INPUT_MODALITIES
      const maxField: api.MaxTokensField = 'max_tokens'
      void [
        resolved, canonical, stamp, model, dropped, conflictCode,
        invalidCode.code, readError.code, normalized, legacy, protocol, modalities, maxField,
      ]
    }
    // @ts-expect-error Conflict guard revisions are numbers.
    const invalidGuard: api.ProviderConfigMutationOptions = { expectedRevision: '1' }
    // @ts-expect-error Only closed provider protocols are assignable.
    const invalidProtocol: api.ProviderProtocol = 'openai-compatible'
    // @ts-expect-error Mutation ops are set or unset with string path segments.
    const invalidOp: api.ProviderConfigOp = { op: 'remove', path: ['providers', 'x'] }
    void [invalidGuard, invalidProtocol, invalidOp]
  `,
  ],
  [
    'codex-subscription',
    `
    const options: api.CodexSubscriptionOptions = {
      directory: '/tmp/codex-profile',
      trustedTestDependencies: { now: () => 0, pollIntervalMs: 1, attemptTimeoutMs: 1000 },
    }
    const service: api.CodexSubscription = api.createCodexSubscription(options)
    const legacy: api.CodexManagement = api.createCodexManagement({ directory: '/tmp/codex-profile' })
    const starting: Promise<void> = service.start()
    await starting
    const state: api.CodexSubscriptionState = await service.state()
    const status: api.CodexSubscriptionStatus = state.status
    const login: api.CodexLogin | undefined = state.login
    const windows: readonly api.CodexUsageWindow[] | undefined = state.windows
    const balance: api.CodexCreditBalance | undefined = state.creditBalance
    const credits: readonly api.CodexCredit[] | undefined = state.credits
    const authorized: api.CodexAuthorizeResult = await service.authorize('account', new AbortController().signal)
    const accessToken: string = authorized.accessToken
    const epoch: string | undefined = authorized.authEpoch
    const token: api.CodexAuthorizeResult = await service.token('account')
    const active: boolean = service.hasActiveLogin()
    await service.cancel()
    await service.refresh()
    await service.signOut('account')
    await service.close()
    const failure: api.CodexSubscriptionError = new api.CodexSubscriptionError('example')
    void [legacy, status, login, windows, balance, credits, accessToken, epoch, token, active, failure.message]
    // @ts-expect-error Bearer capabilities are only returned by authorize/token, never safe state.
    void state.accessToken
    // @ts-expect-error Workspace credentials are never exposed in safe state.
    void state.workspaceId
    // @ts-expect-error Login state exposes only usercode and verification URL.
    void state.login?.verificationUrl.raw
  `,
  ],
  [
    'model-runtime',
    `
    declare const configStore: api.ModelConfigStore
    declare const credentials: api.CredentialStore
    const registry: api.ProtocolRegistry = {
      list: (): readonly api.ProviderProfile[] => [],
      get: (_name: string): api.ProviderProfile | undefined => undefined,
    }
    const buildClient: api.BuildModelClient = (
      profile: api.ProviderProfile,
      model: string,
    ): api.ModelClient => ({
      async *stream(request: api.ModelRequest): AsyncIterable<api.ModelStreamEvent> {
        const effort: api.ReasoningEffort | undefined = request.reasoningEffort
        void [profile.protocol, model, effort]
        yield { type: 'text/chunk', text: 'ok' }
        yield { type: 'end' }
      },
    })
    const runtime: api.ModelRuntime = api.createModelRuntime({
      configStore,
      credentials,
      registry,
      buildClient,
      modelWait: { firstResponseSeconds: 300, progressSeconds: 300 },
      modelRetryLimit: 5,
    })
    const pending: Promise<api.ModelResolutionState> = runtime.resolveModel({
      sessionSelection: { provider: 'alpha', model: 'demo', reasoningEffort: 'high' },
    })
    const state: api.ModelResolutionState = await pending
    if (state.status === 'ready') {
      const binding: api.SessionModelBinding = state.binding
      const metadata: api.ContextBindingMetadata | undefined = binding.contextMetadata
      const evidence: api.ModelBudgetBinding | undefined = binding.budgetBinding
      const evidenceId: string | undefined = evidence?.capability.evidenceId
      const efforts: api.ReasoningEffort[] | undefined = binding.reasoningEfforts
      const missingClient: api.ModelClient = binding.client
      // @ts-expect-error A binding has no API key material.
      const leakedKey: string = binding.apiKey
      void [metadata, evidenceId, efforts, missingClient, leakedKey]
    } else if (state.status === 'invalid') {
      const providerId: string | undefined = state.providerId
      // @ts-expect-error Only ready states carry a model binding.
      void state.binding
      void providerId
    }
    const rows: api.ProviderRuntimeEntry[] = await runtime.directory()
    const first: api.ProviderRuntimeEntry | undefined = rows[0]
    void [first?.cardFamily, first?.auth.writable, rows.length]
    const provider: api.ProviderConfig = { protocol: 'openai-completions', models: [{ id: 'demo' }] }
    const patch: api.ProviderPatch = { displayName: 'Example' }
    await runtime.upsertProvider('alpha', provider)
    await runtime.patchProvider('alpha', patch)
    await runtime.setDefaultModel({ provider: 'alpha', model: 'demo' })
    const file: api.ModelRuntime = api.createFileModelRuntime({
      settingsPath: '/tmp/settings.json',
      credentialsPath: '/tmp/credentials.json',
      registry,
    })
    await file.setApiKey('alpha', 'example')
    await file.close?.()
    // @ts-expect-error Legacy analyzeVideoAudio is intentionally not part of the Neo runtime.
    void runtime.analyzeVideoAudio
    `,
  ],
  [
    'image-validation',
    `
    const input: api.ImageInput = { mediaType: 'image/png', dataBase64: 'AA==' }
    const options: api.ValidateImageOptions = { signal: new AbortController().signal }
    const pending: Promise<api.ImageInfo> = api.validateImage(input, options)
    const info: api.ImageInfo = await pending
    const [width, height, frames]: [number, number, number] = [info.width, info.height, info.frames]
    const failure: api.InvalidImageError = new api.InvalidImageError('example')
    const message: string = failure.message
    // @ts-expect-error Only PNG, JPEG, GIF and WebP are supported media types.
    const unsupported: api.ImageMediaType = 'image/svg+xml'
    void [width, height, frames, message, unsupported]
  `,
  ],
  [
    'model-wire',
    `
    const request: api.ModelRequest = {
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      systemPrompt: 'You are helpful.',
      signal: new AbortController().signal,
    }
    const snapshot: api.ModelRequest = api.snapshotModelData(request)
    const counter = new api.ProjectionCounter('projected-pricing-v2', 'one-unit-per-assistant')
    counter.text('visibleText', 'hello')
    const facts: api.ProjectedInputFacts = counter.finish(
      { protocol: 'demo', modelId: 'm' },
      { text: 'hello' },
      { text: 'hello' },
    )
    const measurement: api.PreparedRequestMeasurement = {
      projectionId: facts.inputFingerprint,
      input: facts,
      output: { capSupport: 'unknown', minimumCap: 1, source: 'request' },
      packet: { sizeKind: 'neutral-envelope-estimate', inlineBinaryBytes: 0, cacheMetadataBytes: 0, signatureBytes: 0 },
    }
    const validation: api.PreparedValidation = api.createPreparedValidation({
      version: 1, route: 'custom', contract: 'neutral-only-v1', status: 'partial',
      coverage: 'neutral-only', native: 'unverified', issues: [], gaps: ['custom-client'], omittedIssueCount: 0,
    })
    const control: api.PreparedStreamControl = api.preparedControls({ signal: request.signal }, {})
    const raw: api.ModelClient = {
      async *stream(): AsyncIterable<api.LLMStreamEvent> {
        yield { type: 'text/chunk', text: 'ok' }
        yield { type: 'end' }
      },
    }
    const guarded: api.ModelClient = api.createWaitingGuard(raw, { firstResponseMs: 100, progressMs: 100 })
    const retrying: api.ModelClient = api.createRetryingClient(
      guarded,
      api.resolveRetryPolicy({ mode: 'normal', maxRetries: 1 }),
    )
    const prepared: api.PreparedModelRequest = await api.prepareModelRequest(retrying, snapshot)
    const loose: api.RuntimeModelRequest = { model: 'demo', signal: request.signal }
    const preparedFromLoose: api.PreparedModelRequest = await api.prepareModelRequest(retrying, loose)
    const size: api.ComponentFacts = facts.components.visibleText
    const failure: api.ModelFailureFacts | undefined = api.modelFailureFacts(new Error('failed'))
    const route: string = api.responsesEndpoint('https://gateway.example.test', false)
    // @ts-expect-error Only package-branded generation controls are accepted.
    const unownedGeneration: api.GenerationControl = {
      signal: new AbortController().signal,
      async reserve() { return { issue() {}, async settle() {} } },
      async invokeLocal() { return { issue() {}, async settle() {} } },
    }
    // @ts-expect-error Validation status is a closed union.
    const status: api.PreparedValidation['status'] = 'ok'
    // @ts-expect-error The strong LLMRequest still requires structured messages/tools/systemPrompt.
    const incompleteRequest: api.LLMRequest = { tools: [], systemPrompt: '' }
    void [measurement, validation, control, prepared.measurement, preparedFromLoose, size, failure, route, unownedGeneration, status, incompleteRequest]
  `,
  ],
  [
    'model-openai-compatible',
    `
    const config: api.OpenAICompatibleConfig = {
      apiKey: 'sk-synthetic',
      baseUrl: 'https://gateway.example.test/v1',
      model: 'model-a',
      providerId: 'route',
      inputModalities: ['text', 'image'],
      maxTokensField: 'max_completion_tokens',
      usageInStream: false,
      promptCache: { mode: 'automatic', retention: '5m' },
      headers: { 'x-gateway-feature': 'one' },
      fetch: async (_input, _init) => new Response('data: [DONE]\\n\\n'),
    }
    const client = api.createOpenAICompatibleClient(config)
    const request = {
      messages: [{ role: 'user' as const, content: 'hello' }],
      tools: [],
      systemPrompt: 'You are concise.',
      maxOutputTokens: 128,
      signal: new AbortController().signal,
    }
    const prepared = await client.prepare!(request)
    const runtimeLoose = { model: 'model-a', messages: [] as unknown[], requestScope: { opaque: true } }
    const loosePrepared = await client.prepare!(runtimeLoose)
    const looseEvents: AsyncIterable<unknown> = client.stream(runtimeLoose)
    const facts: unknown = prepared.measurement
    const validation: unknown = prepared.validation
    const capped = prepared.withOutputCap(64)
    const streamed: AsyncIterable<{ type: string }> = client.stream(request)
    for await (const event of client.stream(request)) {
      if (event.type === 'text/chunk') {
        const text: string = event.text
        void text
      }
      if (event.type === 'tool_call') {
        const call: { id?: string; name: string; args: unknown } = event.call
        void call
      }
    }
    const translated: { reasoning_effort: string } | undefined = api.translateReasoning('model-a', 'off')
    const frames: Record<string, unknown>[] = api.parseSSE('data: [DONE]\\n\\n')
    // @ts-expect-error Only the documented max token field spellings exist.
    const badField: api.OpenAICompatibleConfig['maxTokensField'] = 'max_output_tokens'
    void [facts, validation, capped, streamed, loosePrepared, looseEvents, translated, frames, badField]
  `,
  ],
  [
    'model-openai-responses',
    `
    const config: api.OpenAIConfig = {
      apiKey: 'sk-synthetic',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      model: 'gpt-5.1-codex',
      providerId: 'route',
      codexSubscription: true,
      resolveCodexAuth: async () => ({ accessToken: 'synthetic-access', accountId: 'synthetic-account', authEpoch: 'synthetic-epoch' }),
      inputModalities: ['text', 'image'],
      options: { temperature: 0.2 },
      promptCache: { mode: 'automatic' },
      headers: { 'x-extra': 'one' },
      fetch: async (_input, _init) => new Response('data: [DONE]\\n\\n'),
    }
    const client = api.createOpenAIClient(config)
    const request = {
      messages: [{ role: 'user' as const, content: 'hello' }],
      tools: [],
      systemPrompt: 'You are concise.',
      reasoningEffort: 'high' as const,
      maxOutputTokens: 128,
      signal: new AbortController().signal,
    }
    const prepared = await client.prepare!(request)
    const runtimeLoose = { model: 'gpt-5.1-codex', messages: [] as unknown[], requestScope: { opaque: true } }
    const loosePrepared = await client.prepare!(runtimeLoose)
    const looseEvents: AsyncIterable<unknown> = client.stream(runtimeLoose)
    const facts: unknown = prepared.measurement
    const validation: unknown = prepared.validation
    const capped = prepared.withOutputCap(64)
    const streamed: AsyncIterable<{ type: string }> = client.stream(request)
    for await (const event of client.stream(request)) {
      if (event.type === 'text/chunk') {
        const text: string = event.text
        void text
      }
      if (event.type === 'reasoning') {
        const text: string = event.text
        void text
      }
      if (event.type === 'tool_call') {
        const call: { id?: string; name: string; args: unknown } = event.call
        void call
      }
    }
    const translated: ReturnType<typeof api.translateReasoning> = api.translateReasoning('gpt-5.2', 'high')
    const frames: Record<string, unknown>[] = api.parseSSE('data: [DONE]\\n\\n')
    // @ts-expect-error Input modalities are closed to text and image.
    const badModality: api.OpenAIConfig['inputModalities'] = ['audio']
    // @ts-expect-error The injected fetch must be callable.
    const badFetch: api.OpenAIConfig = { apiKey: 'k', model: 'm', fetch: 'fetch' }
    // @ts-expect-error OpenAI Responses config requires a model id.
    const badConfig: api.OpenAIConfig = { apiKey: 'k' }
    // @ts-expect-error The Codex resolver requires string accessToken and accountId.
    const badResolver: api.OpenAIConfig = { apiKey: '', model: 'm', resolveCodexAuth: async () => ({ accessToken: 1 }) }
    void [facts, validation, capped, streamed, loosePrepared, looseEvents, translated, frames, badModality, badFetch, badConfig, badResolver]
  `,
  ],
  [
    'model-anthropic',
    `
    const config: api.AnthropicConfig = {
      apiKey: 'sk-ant-synthetic',
      baseUrl: 'https://gateway.example.test',
      model: 'claude-sonnet-4-6',
      providerId: 'route',
      inputModalities: ['text', 'image'],
      promptCache: { mode: 'automatic', retention: '1h' },
      headers: { 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
      fetch: async (_input, _init) =>
        new Response('event: message_stop\\ndata: {"type":"message_stop"}\\n\\n'),
    }
    const client = api.createAnthropicClient(config)
    const request = {
      messages: [{ role: 'user' as const, content: 'hello' }],
      tools: [],
      systemPrompt: 'You are concise.',
      reasoningEffort: 'high' as const,
      maxOutputTokens: 256,
      signal: new AbortController().signal,
    }
    const prepared = await client.prepare!(request)
    const runtimeLoose = { model: 'claude-sonnet-4-6', messages: [] as unknown[], requestScope: { opaque: true } }
    const loosePrepared = await client.prepare!(runtimeLoose)
    const looseEvents: AsyncIterable<unknown> = client.stream(runtimeLoose)
    const facts: unknown = prepared.measurement
    const validation: unknown = prepared.validation
    const capped = prepared.withOutputCap(128)
    const streamed: AsyncIterable<{ type: string }> = client.stream(request)
    for await (const event of client.stream(request)) {
      if (event.type === 'text/chunk') {
        const text: string = event.text
        void text
      }
      if (event.type === 'reasoning') {
        const text: string = event.text
        void text
      }
      if (event.type === 'tool_call') {
        const call: { id?: string; name: string; args: unknown } = event.call
        void call
      }
    }
    const translated: ReturnType<typeof api.translateReasoning> = api.translateReasoning('claude-sonnet-4-6', 'high')
    const frames: Record<string, unknown>[] = api.parseSSE('data: [DONE]\\n\\n')
    // @ts-expect-error Input modalities are closed to text and image.
    const badModality: api.AnthropicConfig['inputModalities'] = ['audio']
    // @ts-expect-error Prompt cache retention is a closed TTL union.
    const badRetention: api.AnthropicConfig['promptCache'] = { mode: 'automatic', retention: '24h' }
    // @ts-expect-error The injected transport must be a callable fetch-shaped function.
    const badFetch: api.AnthropicConfig = { ...config, fetch: 'fetch' }
    void [facts, validation, capped, streamed, loosePrepared, looseEvents, translated, frames, badModality, badRetention, badFetch]
  `,
  ],
  [
    'model-gemini',
    `
    const config: api.GeminiConfig = {
      apiKey: 'sk-gemini-synthetic',
      baseUrl: 'https://gateway.example.test',
      model: 'gemini-3.8-flash',
      providerId: 'route',
      inputModalities: ['text', 'image'],
      promptCache: { mode: 'off' },
      headers: { 'x-gateway-feature': 'one' },
      fetch: async (_input, _init) =>
        new Response('data: {"candidates":[{"index":0,"finishReason":"STOP"}]}\\n\\n'),
    }
    const client = api.createGeminiClient(config)
    const request = {
      messages: [{ role: 'user' as const, content: 'hello' }],
      tools: [],
      systemPrompt: 'You are concise.',
      reasoningEffort: 'high' as const,
      maxOutputTokens: 256,
      signal: new AbortController().signal,
    }
    const prepared = await client.prepare!(request)
    const runtimeLoose = { model: 'gemini-3.8-flash', messages: [] as unknown[], requestScope: { opaque: true } }
    const loosePrepared = await client.prepare!(runtimeLoose)
    const looseEvents: AsyncIterable<unknown> = client.stream(runtimeLoose)
    const facts: unknown = prepared.measurement
    const validation: unknown = prepared.validation
    const capped = prepared.withOutputCap(128)
    const streamed: AsyncIterable<{ type: string }> = client.stream(request)
    for await (const event of client.stream(request)) {
      if (event.type === 'text/chunk') {
        const text: string = event.text
        void text
      }
      if (event.type === 'reasoning') {
        const text: string = event.text
        void text
      }
      if (event.type === 'tool_call') {
        const call: { id?: string; name: string; args: unknown } = event.call
        void call
      }
    }
    const continuation = {
      kind: 'gemini' as const,
      model: 'gemini-3.8-flash',
      providerId: 'route',
      callSignatures: ['sig'],
      partOrder: [{ kind: 'tool' as const, index: 0 }],
    }
    const translated: ReturnType<typeof api.translateReasoning> = api.translateReasoning('gemini-3.8-flash', 'high')
    const frames: Record<string, unknown>[] = api.parseSSE('data: [DONE]\\n\\n')
    const url: string = api.geminiModelsURL('https://gateway.example.test/v1beta')
    // @ts-expect-error Input modalities are closed to text and image.
    const badModality: api.GeminiConfig['inputModalities'] = ['audio']
    // @ts-expect-error Prompt cache retention is a closed TTL union.
    const badRetention: api.GeminiConfig['promptCache'] = { mode: 'automatic', retention: '24h' }
    // @ts-expect-error The injected transport must be a callable fetch-shaped function.
    const badFetch: api.GeminiConfig = { ...config, fetch: 'fetch' }
    void [facts, validation, capped, streamed, loosePrepared, looseEvents, continuation, translated, frames, url, badModality, badRetention, badFetch]
  `,
  ],
  [
    'model-bedrock',
    `
    const config: api.BedrockConfig = {
      model: 'anthropic.claude-sonnet-4-6',
      providerId: 'route',
      region: 'us-east-1',
      options: { temperature: 0.2 },
      inputModalities: ['text', 'image'],
      runtimeOptions: {
        endpoint: 'https://bedrock.example.test',
        credentials: { accessKeyId: 'synthetic-access', secretAccessKey: 'synthetic-secret' },
      },
    }
    const runtime = {
      async send() {
        return {
          stream: (async function* () {
            yield { messageStop: { stopReason: 'end_turn' } }
          })(),
        }
      },
      destroy() {},
    } as unknown as api.BedrockRuntimeFace
    const client = api.createBedrockClient(config, runtime)
    const request = {
      messages: [{ role: 'user' as const, content: 'hello' }],
      tools: [],
      systemPrompt: 'You are concise.',
      reasoningEffort: 'high' as const,
      maxOutputTokens: 256,
      signal: new AbortController().signal,
    }
    const prepared = await client.prepare!(request)
    const runtimeLoose = { model: 'anthropic.claude-sonnet-4-6', messages: [] as unknown[], requestScope: { opaque: true } }
    const loosePrepared = await client.prepare!(runtimeLoose)
    const looseEvents: AsyncIterable<unknown> = client.stream(runtimeLoose)
    const maybeDispose: (() => Promise<void> | void) | undefined = client.dispose
    const facts: unknown = prepared.measurement
    const validation: unknown = prepared.validation
    const capped = prepared.withOutputCap(128)
    const streamed: AsyncIterable<{ type: string }> = client.stream(request)
    for await (const event of client.stream(request)) {
      if (event.type === 'text/chunk') {
        const text: string = event.text
        void text
      }
      if (event.type === 'reasoning') {
        const text: string = event.text
        void text
      }
      if (event.type === 'tool_call') {
        const call: { id?: string; name: string; args: unknown } = event.call
        void call
      }
    }
    const translated: ReturnType<typeof api.translateReasoning> = api.translateReasoning('anthropic.claude-sonnet-4-6', 'high')
    const reasoning: api.BedrockReasoningFields | undefined = translated
    const region: string = api.resolveBedrockRegion(undefined, { AWS_REGION: 'us-east-1' })
    // @ts-expect-error Input modalities are closed to text and image.
    const badModality: api.BedrockConfig['inputModalities'] = ['audio']
    // @ts-expect-error The injected runtime must expose send and destroy.
    const badRuntime: api.BedrockRuntimeFace = { send: 'send', destroy() {} }
    // @ts-expect-error Bedrock config requires a model id.
    const badConfig: api.BedrockConfig = { providerId: 'route' }
    void [facts, validation, capped, streamed, loosePrepared, looseEvents, maybeDispose, reasoning, region, badModality, badRuntime, badConfig]
  `,
  ],
  [
    'history-context',
    `
    declare const scope: api.RecordedOutputScope
    const index: api.RecordedOutputIndex = await api.createRecordedOutputIndex(scope)
    const ref: string = api.recordedOutputRef(scope.birth, scope.headAnchor)
    const query: api.RecordedOutputQuery = { kind: 'read', ref, line: 1 }
    const page: api.RecordedOutputPage = await index.page(query)
    if (page.kind === 'read') {
      const origin: api.RecordedOutputMetadata['provenance'] = page.record.provenance
      const units: 'utf16' = page.offsetUnit
      void [origin, units, index.describe(ref)]
    }
    index.dispose()
  `,
  ],
  [
    'computer-use',
    `
    declare const native: api.NativeCuaPort
    const store: api.ConsentStore = new api.ConsentStore({
      onChange: (saved: readonly api.SavedDecision[]): void => { void saved },
    })
    const consent: api.CuaConsent = api.createConsentPort(store, async (): Promise<api.ConsentAnswer> => ({
      decision: 'allow',
      remember: false,
    }))
    const policy: api.CuaPolicy = { blockSystemInput: true, maxClickHoldMs: 250 }
    const host: api.CuaHost = {
      native,
      consent,
      session: { conversationId: 'c1' },
      policy,
      beforeInput: async ({ method, useSystemInput }): Promise<api.InputGateResult> => {
        void [method, useSystemInput]
        return 'proceed'
      },
      requestSystemInput: async (): Promise<api.SystemInputAnswer> => 'denied',
    }
    const cua: api.Cua = api.createCua(host)
    const capabilities: Promise<api.CuaCapabilities> = cua.getCapabilities()
    const registry: api.ComputerUseRegistry = api.createComputerUseRegistry()
    const release: () => void = registry.register('fixture')
    release()
    const gap: api.InputGapSettings = api.normalizeInputGap({ quietForMs: 100 })
    const decision: api.InputGapDecision = api.decideInputGap({
      policy: gap,
      startedAt: 0,
      now: 1,
      activity: null,
    })
    const point: api.WindowPoint = api.resolveWindowPoint(
      { window: { width: 100, height: 50 }, observed: true },
      { x: 500, y: 500, relative: true },
    )
    const modifiers: readonly api.Modifier[] = api.normalizeModifiers(['ctrl'], { pointer: false })
    // @ts-expect-error maxClickHoldMs must be a non-negative integer, not a string.
    const invalidPolicy: api.CuaPolicy = { maxClickHoldMs: '500' }
    // @ts-expect-error Consent answers that allow or deny must carry a boolean remember choice.
    const invalidAnswer: api.ConsentAnswer = { decision: 'allow', remember: 'yes' }
    void [capabilities, decision, point, modifiers, invalidPolicy, invalidAnswer]
  `,
  ],
  [
    'computer-use-host',
    `
    declare const native: api.ComputerUseNativePort
    const presenter: api.ComputerUsePresenter = {
      async requestApplicationAccess(input: api.ApplicationAccessRequest) {
        void [input.selector, input.scope]
        return { decision: 'allow', remember: false }
      },
      async requestSystemInput(input: api.SystemInputRequest) {
        void input.scope
        return 'denied'
      },
    }
    const hostOptions: api.ComputerUseHostOptions = {
      native,
      presenter,
      allowSystemInput: false,
      maxClickHoldMs: 500,
      inputGate: {
        async beforeInput(request) {
          void [request.method, request.useSystemInput]
          return 'proceed' as const
        },
      },
    }
    const host: api.ComputerUseHost = api.createComputerUseHost(hostOptions)
    const report: Promise<api.ComputerUseCapabilitiesReport> = host.getCapabilities()
    const toolPackage: api.ComputerUseToolPackage | undefined = api.createComputerUseToolPackage({ host })
    if (toolPackage) {
      const metadata: readonly api.ComputerUseToolMetadata[] = toolPackage.tools
      void metadata
    }
    // @ts-expect-error allowSystemInput is a boolean, not a string.
    const invalidOptions: api.ComputerUseHostOptions = { allowSystemInput: 'yes' }
    void [report, toolPackage, invalidOptions]
  `,
  ],
  [
    'computer-use-windows',
    `
    const port: api.WindowsNativeCuaPort = api.createWindowsNativeCuaPort({
      requestTimeoutMs: 5000,
      screenshotTimeoutMs: 10000,
      saveAttachment: async (input: api.WindowsScreenshotInput): Promise<string> => {
        const [png, width, height]: [Uint8Array, number, number] = [input.png, input.width, input.height]
        void [png, width, height]
        return 'attachment-id'
      },
    })
    const options: api.WindowsNativeCuaPortOptions = { requestTimeoutMs: 1000 }
    const save: api.WindowsSaveAttachment = ({ width, height }) => 'a-' + width + 'x' + height
    const disposed: Promise<void> = port.dispose()
    // @ts-expect-error requestTimeoutMs must be a number.
    const invalidOptions: api.WindowsNativeCuaPortOptions = { requestTimeoutMs: 'fast' }
    void [options, save, disposed, invalidOptions]
  `,
  ],
  [
    'computer-use-runtime',
    `
    declare const native: NonNullable<api.ReadOnlyComputerUseRuntimeOptions['native']>
    const presenter: api.PresentApplicationAccess = async (
      info: api.ApplicationAccessInfo,
    ): Promise<boolean> => {
      const name: string = info.name
      const paths: readonly string[] = info.executablePaths
      void [name, paths]
      return true
    }
    const options: api.ReadOnlyComputerUseRuntimeOptions = {
      native,
      presentApplicationAccess: presenter,
    }
    const runtime: api.ReadOnlyComputerUseRuntime = api.createReadOnlyComputerUseRuntime(options)
    const enabled: true = runtime.enabled
    const mode: 'read' = runtime.mode
    const actions: readonly string[] = api.READ_ONLY_OBSERVE_ACTIONS
    const unavailableCode: 'CUA_SCREENSHOT_PUBLISH_UNAVAILABLE' = api.CUA_SCREENSHOT_PUBLISH_UNAVAILABLE
    const failedCode: 'CUA_SCREENSHOT_PUBLISH_FAILED' = api.CUA_SCREENSHOT_PUBLISH_FAILED
    const publisher: api.ComputerUseImagePublisher = async (sessionId, payloads, signal) => {
      const [first]: readonly api.ComputerUseScreenshotPayload[] = payloads
      const bytes: Uint8Array = first.bytes
      void [sessionId, bytes, signal]
      return []
    }
    const nativeFactory: api.ComputerUseNativeFactory = (saveAttachment) =>
      ({ ...native, screenshot: async () => ({ attachment: await saveAttachment({ png: new Uint8Array(), width: 1, height: 1 }), width: 1, height: 1 }) })
    runtime.bindImagePublisher(publisher)
    const packageId: 'computer-use' = runtime.toolPackage.id
    const capabilities: Promise<api.ComputerUseCapabilitiesReport> = runtime.getCapabilities()
    const closing: Promise<void> = runtime.close()
    runtime.revoke()
    // @ts-expect-error Only an exact boolean true allows; "remember" is not a supported answer.
    const invalidPresenter: api.PresentApplicationAccess = async () => 'remember'
    void [enabled, mode, actions, unavailableCode, failedCode, publisher, nativeFactory, packageId, capabilities, closing, invalidPresenter]
  `,
  ],
  [
    'ptc-protocol',
    `
    const descriptor: api.PtcToolDescriptor = api.parseToolDescriptor({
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
    const sdk: api.PtcGeneratedSdk = api.generateGuestSdk([descriptor])
    const limits: api.PtcLimits = api.mergeLimits({ maxCalls: 4, maxOutputBytes: 8192 })
    const broker: api.PtcRunBroker = api.createRunBroker({
      runId: 'run-1',
      tools: [descriptor],
      limits,
      authorize: (request) => (request.args.path === 'deny.txt' ? 'deny' : 'allow'),
      execute: async (request): Promise<api.PtcJsonValue> => ({ content: 'read:' + String(request.args.path) }),
    })
    const receipt: api.PtcGuestFrameReceipt = broker.receiveGuestFrame({
      protocol: 1, type: 'call', callId: 'c1', tool: 'read_file', args: { path: 'notes.txt' },
    })
    if (receipt.kind === 'call-accepted') {
      const frame: api.PtcCallResultFrame | null = await receipt.response
      if (frame !== null && frame.status === 'success') {
        const content: api.PtcJsonValue | undefined = (frame.value as api.PtcJsonObject).content
        void content
      }
    }
    const completion = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: { ok: true } })
    const result: Promise<api.PtcRunResult> = completion.kind === 'complete' ? completion.result : broker.result()
    const replay: api.PtcReplayProjection = api.projectReplay(await result)
    const encoded: string = api.encodeFrame({ protocol: 1, type: 'ready' })
    // @ts-expect-error Protocol version is the literal 1.
    const invalid: api.PtcGuestToHostFrame = { protocol: 2, type: 'ready' }
    void [sdk.javascript, sdk.typescript, replay, encoded, limits, invalid]
  `,
  ],
  [
    'ptc-quickjs',
    `
    const add: api.QuickJsPtcToolHandler = async ({ args }) => ({ sum: Number(args.a) + Number(args.b) })
    const runtime: api.QuickJsPtcRuntime = api.createQuickJsPtcRuntime({
      tools: [{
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
      }],
      handlers: { add },
      authorize: (request) => (request.tool === 'add' ? 'allow' : 'deny'),
      limits: { maxCalls: 4 },
      execution: { timeoutMs: 1000, memoryLimitBytes: 1024 * 1024 },
    })
    const defaults: api.QuickJsExecutionLimits = api.DEFAULT_QUICKJS_EXECUTION_LIMITS
    const scope: api.QuickJsPtcScope = api.createQuickJsPtcScope()
    await runtime.run({ scope, language: 'typescript', code: 'const x: number = 7' })
    await scope.dispose()
    const result = await runtime.run({ code: 'return await tools.add({ a: 20, b: 22 });' })
    const status = result.status
    const closed: boolean = runtime.closed
    const closing: Promise<void> = runtime.dispose()
    // @ts-expect-error Guest code must be a string.
    runtime.run({ code: 42 })
    void [defaults.timeoutMs, status, closed, closing]
  `,
  ],
  [
    'managed-command',
    `
    const toolName: 'run_command' = api.MANAGED_COMMAND_TOOL_NAME
    const defaultTimeoutMs: number = api.DEFAULT_TIMEOUT_MS
    const request: Readonly<Required<api.ManagedCommandRequest>> = api.validateManagedCommandRequest({
      command: 'echo never executed',
      timeoutMs: api.MIN_TIMEOUT_MS,
    })
    const options: api.ManagedCommandOptions = {
      workspace: '/workspace',
      identity: { dev: 1n, ino: 2n },
      assertWorkspace: async () => {},
    }
    const tool: ReturnType<typeof api.managedCommandTool> = api.managedCommandTool(options)
    const receipt: Promise<api.ManagedCommandReceipt> = api.runManagedCommand(request, {
      ...options,
      signal: new AbortController().signal,
    })
    const status: api.ManagedCommandStatus = 'cancelled-before-spawn'
    // @ts-expect-error A command receipt can never claim a sandbox.
    const sandboxed: api.ManagedCommandReceipt['sandbox'] = true
    // @ts-expect-error Only command and timeoutMs are accepted by the public request type.
    const invalid: api.ManagedCommandRequest = { command: 'echo', cwd: '/tmp' }
    void [toolName, defaultTimeoutMs, request, tool, receipt, status, sandboxed, invalid]
  `,
  ],
])

/** Optional `only` limits consumer installation/typecheck/tests to selected package folder ids; needed tarballs are still built through the normal pack path. */
export async function checkPackages(output, { only } = {}) {
  await fs.mkdir(output, { recursive: true })
  const stage = await fs.mkdtemp(path.join(output, 'neo-packages-')),
    artifacts = path.join(stage, 'packages'),
    upstream = path.join(stage, 'upstream')
  await Promise.all([fs.mkdir(artifacts), fs.mkdir(upstream)])
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    NODE_PATH: '',
    npm_config_cache: path.join(stage, 'npm-cache'),
    npm_config_offline: 'true',
  }
  delete env.IH_NEO_RUNTIME
  const local = new Map(),
    external = new Map(),
    report = [],
    types = []
  for (const dir of await fs.readdir(packageRoot, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const folder = path.join(packageRoot, dir.name),
      pkg = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'))
    local.set(pkg.name, {
      folder,
      pkg,
      name: pkg.name,
      id: dir.name,
      children: new Map(),
      tar: 'file:' + path.join(artifacts, filename(pkg)).split(path.sep).join('/'),
    })
  }
  const requestedIds = only === undefined ? null : new Set(only)
  if (requestedIds !== null) {
    for (const id of requestedIds) {
      if (![...local.values()].some((entry) => entry.id === id)) throw Error('Unknown package id for --only: ' + id)
    }
  }
  const consumerRoots =
    requestedIds === null ? [...local.values()] : [...local.values()].filter((entry) => requestedIds.has(entry.id))
  // An --only consumer still needs the complete workspace dependency tree.
  // Every local node must contribute its own external, offline overrides.
  const selected = new Set()
  const include = (entry) => {
    if (selected.has(entry)) return
    selected.add(entry)
    for (const name of Object.keys({ ...entry.pkg.dependencies, ...entry.pkg.optionalDependencies })) {
      const child = local.get(name)
      if (child) include(child)
    }
  }
  for (const entry of consumerRoots) include(entry)
  const packFilters = requestedIds === null ? ['./packages/*'] : [...selected].map(entry => entry.name)
  await run(
    'pnpm',
    [
      ...packFilters.flatMap((filter) => ['--filter', filter]),
      '--workspace-concurrency=3',
      '-r',
      'pack',
      '--pack-destination',
      artifacts,
    ],
    repo,
    env,
  )
  const pending = [...selected]
  const installed = new Map()
  const packed = new Set()
  for (const parent of pending) {
    const optional = new Set(Object.keys(parent.pkg.optionalDependencies ?? {}))
    const requested = new Set([...Object.keys(parent.pkg.dependencies ?? {}), ...optional])
    for (const name of requested) {
      let child = local.get(name)
      if (!child) {
        // Optional dependencies are platform-specific; pack only those installed for this host.
        const resolved = await resolveInstalledDependency(parent, name, optional.has(name))
        if (!resolved) continue
        child = installed.get(resolved.folder)
        if (!child) {
          const archive = filename(resolved.pkg)
          if (!packed.has(archive)) {
            // pnpm may hardlink equal declarations at different export paths. npm's install
            // filters hardlink entries from tar archives, so materialize each public path first.
            const materialized = path.join(stage, 'upstream-source', archive.slice(0, -4))
            await fs.mkdir(path.dirname(materialized), { recursive: true })
            await fs.cp(resolved.folder, materialized, {
              recursive: true,
              filter: (file) =>
                !path.relative(resolved.folder, file).split(path.sep).includes('node_modules'),
            })
            // Installed external packages already ship their build output. npm pack
            // otherwise runs their prepare/prepack hooks (quickjs-emscripten's
            // variants invoke yarn/make), which are irrelevant to offline install
            // verification and unavailable in this environment.
            const materializedManifest = path.join(materialized, 'package.json')
            const externalPackage = JSON.parse(await fs.readFile(materializedManifest, 'utf8'))
            if (externalPackage.scripts) {
              for (const lifecycle of ['prepack', 'prepare', 'postpack']) delete externalPackage.scripts[lifecycle]
              await fs.writeFile(materializedManifest, JSON.stringify(externalPackage, null, 2) + '\n')
            }
            await run(
              'npm',
              ['pack', materialized, '--ignore-scripts', '--pack-destination', upstream],
              stage,
              env,
            )
            packed.add(archive)
            const key =
              external.has(name) && external.get(name) !== resolved.pkg.version
                ? name + '@' + resolved.pkg.version
                : name
            external.set(key, resolved.pkg.version)
          }
          child = {
            ...resolved,
            tar: 'file:' + path.join(upstream, archive).split(path.sep).join('/'),
            children: new Map(),
          }
          installed.set(resolved.folder, child)
          pending.push(child)
        }
      }
      parent.children.set(name, child)
    }
  }
  for (const { name, pkg, id } of consumerRoots) {
    const cwd = path.join(stage, 'consumer-' + id),
      tar = path.join(artifacts, filename(pkg))
    await fs.mkdir(cwd)
    const rootPackage = local.get(name)
    const overridesForConsumer = offlineOverrides(rootPackage)
    await fs.writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        name: 'neo-package-consumer',
        private: true,
        type: 'module',
        dependencies: { [name]: rootPackage.tar },
        overrides: overridesForConsumer,
      }),
    )
    await run(
      'npm',
      [
        'install',
        '--offline',
        '--ignore-scripts',
        '--omit=dev',
        '--no-audit',
        '--no-fund',
        '--install-strategy=nested',
      ],
      cwd,
      env,
    )
    const manifest = JSON.parse(
      await fs.readFile(path.join(cwd, 'node_modules', name, 'package.json'), 'utf8'),
    )
    assert.equal(manifest.name, name)
    assert.equal(manifest.version, pkg.version)
    for (const range of Object.values(manifest.dependencies ?? {})) assert(!range.startsWith('workspace:'))
    const publicEntry = manifest.exports['.']
    assert(/\.(?:mjs|js)$/.test(publicEntry.default), name + ' must export executable JavaScript')
    await fs.access(path.join(cwd, 'node_modules', name, publicEntry.types))
    await fs.copyFile(new URL('./standalone-consumer.mjs', import.meta.url), path.join(cwd, 'use.mjs'))
    const noStripTypes = process.allowedNodeEnvironmentFlags.has('--no-strip-types') ? ['--no-strip-types'] : []
    const observed = JSON.parse(await run(process.execPath, [...noStripTypes, 'use.mjs', id], cwd, env))
    assert.equal(observed.package, id)
    assert.equal(observed.passed, true)
    const installed = await fs.realpath(path.join(cwd, observed.entry))
    assert(!path.relative(cwd, installed).startsWith('..') && !path.isAbsolute(path.relative(cwd, installed)))
    assert.deepEqual(await fs.readdir(path.join(cwd, 'node_modules', '@ih-neo')), [id])
    const typefile = path.join(cwd, 'consumer.mts')
    await fs.writeFile(
      typefile,
      'import * as api from ' +
        JSON.stringify(name) +
        ';\nexport const received: typeof api = api;\n' +
        (id === 'usage-pricing'
          ? "import {getPublicApiTariffScenarios} from '@ih-neo/usage-pricing/public-tariffs';\nconst scenarios=getPublicApiTariffScenarios('deepseek-flash');\nif(scenarios){const quote=api.createReceiptPricer({catalog:[{model:'deepseek-flash',protocol:'openai-responses',billing:'api',rates:scenarios.options[0].rates}]});const r:api.ReceiptPriceDetail=quote({version:1,inputId:'a',sessionId:'b',start:1,step:1,purpose:'turn',outcome:'end',attempts:[{}],billingKind:'subscription'});void r;}\n"
          : '') +
        (publicTypeExamples.get(id) ?? ''),
    )
    types.push(typefile)
    report.push({
      name,
      version: pkg.version,
      entry: publicEntry.default,
      types: publicEntry.types,
      dependencies: Object.keys(manifest.dependencies ?? {}),
      ...(observed.checks && { checks: observed.checks }),
      sha256: createHash('sha256')
        .update(await fs.readFile(tar))
        .digest('hex'),
    })
  }
  // Only the TypeScript toolchain and Node platform types are supplied by the audit runner.
  // Each consumer's package declarations resolve against that consumer's own nested npm installation.
  await run(
    process.execPath,
    [
      path.join(repo, 'node_modules/typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--target',
      'ES2023',
      '--module',
      'NodeNext',
      '--types',
      'node',
      '--typeRoots',
      path.join(repo, 'node_modules/@types'),
      ...types,
    ],
    stage,
    env,
  )
  const evidence = {
    archives: artifacts,
    node: process.versions.node,
    npm: (await run('npm', ['--version'], stage, env)).trim(),
    external: Object.fromEntries(external),
    packages: report,
  }
  await fs.writeFile(path.join(stage, 'receipt.json'), JSON.stringify(evidence, null, 2) + '\n')
  return evidence
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2)
  let only
  const onlyIndex = args.indexOf('--only')
  if (onlyIndex !== -1) {
    if (onlyIndex + 1 >= args.length || (args.length !== 2 && args.length !== 3)) {
      throw Error('Usage: node audit/probe-independent-packages.mjs [output-directory] [--only folder-id[,folder-id...]]')
    }
    only = args[onlyIndex + 1].split(',').filter(Boolean)
    if (only.length === 0) throw Error('--only requires at least one package folder id')
    args.splice(onlyIndex, 2)
  }
  console.log(
    JSON.stringify(
      await checkPackages(
        path.resolve(args[0] ?? process.env.IH_NEO_TEST_ROOT ?? os.tmpdir()),
        only === undefined ? {} : { only },
      ),
    ),
  )
}

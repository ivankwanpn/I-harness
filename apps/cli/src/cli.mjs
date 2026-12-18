#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { runModelWork, modelWorkHelp } from './model-work.mjs'
import { runOutputs, outputsHelp } from './outputs.mjs'
import { runDiagnostics, diagnosticsHelp } from './diagnostics.mjs'
import { runEditor, editorHelp } from './editor.mjs'
import { runTelemetry, telemetryHelp } from './telemetry.mjs'
import { runWorkflow, workflowHelp } from './workflow.mjs'
import { runTeam, teamHelp } from './team.mjs'
import { runRuntime, runtimeHelp } from './runtime.mjs'
import { runPreset, presetHelp } from './preset.mjs'
import { runLookup, lookupHelp } from './lookup.mjs'
import { runRelations, relationsHelp } from './relations.mjs'
import { runContext, contextHelp } from './context.mjs'
import { runRelocate, relocateHelp } from './relocate.mjs'
import { runRelated, relatedHelp } from './related.mjs'
import { runRename, renameHelp } from './rename.mjs'
import { runReferences, referencesHelp } from './references.mjs'
import { runProjectTests, projectTestHelp } from './project-tests.mjs'
import { runRewind, rewindHelp } from './rewind.mjs'
import { runCommand, commandHelp } from './project-commands.mjs'
import { runGoal, goalHelp } from './goal.mjs'
import { runComputerUse, computerUseHelp } from './computer-use.mjs'
import {
  closeAskComputerUse,
  computerUseAskHelp,
  computerUseExecutionOptions,
  computerUseSubmitApproval,
  prepareAskComputerUse,
  resolveComputerUseMode,
} from './ask/computer-use.mjs'
import path from 'node:path'
import { readForkTicket, saveForkTicket } from '@ih-neo/session-fork/tickets'
import { isToolDeadlineMs } from '@ih-neo/tool-deadline'
import {
  localWorkspace,
  publicJobReceipt,
  localFailure as failure,
  withResource,
  selectModel,
  proposalStatus,
  patchStatus,
  submittedInput,
  historyByteBudget,
  readImageFiles,
  readForkHistory,
} from '@ih-neo/local-session'
import { requestPriceLines } from './request-prices.mjs'
import { terminalText as display, turnOutput } from './turn-output.mjs'
import { acknowledgeInterruptedTurn, replayTextHistory } from '@ih-neo/core'
import { commitLogJournal, openTextEventHistory, readTextJournal } from '@ih-neo/commit-log-journal'
import { openGitProposal } from '@ih-neo/git-workspace'
import { closeSystemFetch } from '@ih-neo/http-transport'

const help = `ih-neo ask [--workspace DIR] [--session ID] [--input-id ID] [--propose] [--computer-use read|control] [--ih-profile ID] [--model ID] [--json | --stream-json] "question"
ih-neo history [--workspace DIR] [--session ID] [--json] [--events [--limit N] [--before CURSOR]]
ih-neo usage-cache status|enable|disable|clear|retry-erasure [--workspace DIR] [--json]
ih-neo usage [--workspace DIR] [--session ID | --all-sessions] [--json]
ih-neo usage --requests [--workspace DIR] [--session ID] [--purpose turn|aside|review|summary] [--prices] [--public-prices deepseek] [--limit N] [--before CURSOR] [--json]
ih-neo instructions [--workspace DIR] [--session ID] [--path RELATIVE_FILE] [--json]
ih-neo skills [--workspace DIR] [--session ID] [--directory DIR] [--skill NAME] [--json]
ih-neo todos [--workspace DIR] [--session ID] [--json]
ih-neo typecheck [--workspace DIR] [--session ID] [--revision COMMIT] [--tsconfig FILE] [--json]
ih-neo services [--workspace DIR] [--session ID] [--json]
${modelWorkHelp}
${goalHelp}
ih-neo mcp-tools --service-id ID [--workspace DIR] [--json]
${referencesHelp}
${renameHelp}
${relocateHelp}
${contextHelp}
${relatedHelp}
${projectTestHelp}
${rewindHelp}
${commandHelp}
ih-neo definition --service-id ID --file RELATIVE --line N --column N [--timeout-ms N|none] [--workspace DIR] [--json]
${relationsHelp}
${outputsHelp}
${diagnosticsHelp}
${telemetryHelp}
${workflowHelp}
${teamHelp}
${runtimeHelp}
${presetHelp}
${lookupHelp}
${editorHelp}
${computerUseHelp}
ih-neo fork --session SOURCE --ticket PRIVATE_FILE [--before-input ID | --through-input ID] [--source-ticket FILE] [--json]
ih-neo fork --recover --ticket PRIVATE_FILE [--workspace DIR] [--json]
ih-neo diff [--workspace DIR] [--session ID] [--json]
ih-neo patch-status --request REV --call-id ID [--workspace DIR] [--session ID] [--json]
ih-neo apply [--workspace DIR] [--session ID] (--path FILE ... | --all) [--show FILE] [--confirm PREVIEW_ID] [--json]
ih-neo apply [--workspace DIR] [--session ID] --receipt ID [--original FILE | --json]
ih-neo jobs [--workspace DIR] [--session ID] [--job-id ID] [--json]
ih-neo acknowledge --input-id ID --start REV [--workspace DIR] [--session ID] [--json]

ask also accepts a prompt on stdin. A session defaults to "main" within the selected workspace.
--propose starts an isolated Git proposal from HEAD for a new session; each writing ask requires this flag.
apply previews the exact changes against the current worktree. Only --confirm writes the selected changes; the original Git index is retained.
Configure IH_NEO_BASE_URL, IH_NEO_MODEL and (if required) IH_NEO_API_KEY.
IH_NEO_PROTOCOL selects chat, responses, messages, gemini or bedrock. Bedrock uses the AWS SDK region and credential chain.
IH_NEO_HOME selects the local session directory.
--ih-profile ID and --model ID use the configured IH service for that invocation.
--image FILE attaches an original PNG, JPEG, GIF or WebP; repeat for more images. Named models declare image input in IH. For a direct image-capable route set IH_NEO_IMAGE_INPUT=1.
Tools run until the task ends or you stop it. --max-tool-calls N opts into a per-turn allowance.
--max-output-tokens N limits each provider response.
--stream-json emits live NDJSON on stdout and a final result after cleanup.
--history-bytes N sets the byte budget for prior conversation messages. The current turn stays intact.
--request-bytes N sets a hard limit on the whole prepared HTTP JSON body.
--verify-node FILE enables isolated Node tests for an explicitly selected Git proposal, using a trusted Linux Node binary.
${computerUseAskHelp}`

async function getPrompt(positionals, hasImages) {
  if (positionals.length > 1)
    throw failure('INVALID_ARGUMENT', 'Quote a multiword prompt or supply it on stdin.')
  if (positionals.length) return positionals[0]
  if (process.stdin.isTTY) {
    if (hasImages) return ''
    throw failure('MISSING_PROMPT', 'Supply a prompt or pipe text on stdin.')
  }
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}
async function run() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'usage-cache') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { workspace: { type: 'string' }, json: { type: 'boolean' } },
    })
    const [action] = positionals
    if (
      positionals.length !== 1 ||
      !['status', 'enable', 'disable', 'clear', 'retry-erasure'].includes(action)
    )
      throw failure(
        'INVALID_ARGUMENT',
        'Choose usage-cache status, enable, disable, clear, or retry-erasure.',
      )
    return withResource(await localWorkspace(values.workspace ?? process.cwd()), async (ws) => {
      const p = await ws.cacheComparison.status()
      const result =
        action === 'status' ? p : await ws.cacheComparison.configure({ action, expected: p.revision })
      console.log(
        values.json
          ? JSON.stringify(result)
          : 'Cross-restart input comparison ' +
              (result.enabled ? 'enabled' : 'disabled') +
              ' · revision ' +
              result.revision +
              ' · ' +
              result.protection +
              (result.cleanupPending ? ' · old key erasure pending' : ''),
      )
    })
  }
  if (command === 'test') return runProjectTests(args)
  if (command === 'rewind') return runRewind(args)
  if (command === 'command') return runCommand(args)
  if (command === 'model-work') return runModelWork(args)
  if (command === 'context') return runContext(args)
  if (command === 'relations') return runRelations(args)
  if (command === 'diagnostics') return runDiagnostics(args)
  if (command === 'telemetry') return runTelemetry(args)
  if (command === 'workflow') return runWorkflow(args)
  if (command === 'team') return runTeam(args)
  if (command === 'runtime') return runRuntime(args)
  if (command === 'preset') return runPreset(args)
  if (command === 'computer-use') return runComputerUse(args)
  if (['code-mode', 'search', 'windows-sandbox'].includes(command)) return runLookup(command, args)
  if (command === 'acp') return runEditor(args, process.argv[1])
  if (command === 'outputs') return runOutputs(args)
  if (command === 'relocate') return runRelocate(args)
  if (command === 'related') return runRelated(args)
  if (command === 'rename') return runRename(args)
  if (command === 'references') return runReferences(args)
  if (command === 'goal') return runGoal(args)
  if (!command || command === '--help' || command === 'help') {
    console.log(help)
    return
  }
  if (
    ![
      'ask',
      'history',
      'usage',
      'instructions',
      'skills',
      'todos',
      'typecheck',
      'services',
      'mcp-tools',
      'definition',
      'fork',
      'diff',
      'patch-status',
      'apply',
      'jobs',
      'acknowledge',
    ].includes(command)
  )
    throw failure('INVALID_COMMAND', help)
  let parsed
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        workspace: { type: 'string' },
        'service-id': { type: 'string' },
        'timeout-ms': { type: 'string' },
        file: { type: 'string' },
        line: { type: 'string' },
        column: { type: 'string' },
        directory: { type: 'string' },
        skill: { type: 'string' },
        revision: { type: 'string' },
        tsconfig: { type: 'string' },
        ticket: { type: 'string' },
        'source-ticket': { type: 'string' },
        'before-input': { type: 'string' },
        'through-input': { type: 'string' },
        recover: { type: 'boolean' },
        session: { type: 'string' },
        'all-sessions': { type: 'boolean' },
        requests: { type: 'boolean' },
        prices: { type: 'boolean' },
        'public-prices': { type: 'string' },
        purpose: { type: 'string' },
        'input-id': { type: 'string' },
        request: { type: 'string' },
        'call-id': { type: 'string' },
        'job-id': { type: 'string' },
        start: { type: 'string' },
        json: { type: 'boolean' },
        'stream-json': { type: 'boolean' },
        events: { type: 'boolean' },
        limit: { type: 'string' },
        before: { type: 'string' },
        propose: { type: 'boolean' },
        path: { type: 'string', multiple: true },
        all: { type: 'boolean' },
        show: { type: 'string' },
        confirm: { type: 'string' },
        receipt: { type: 'string' },
        original: { type: 'string' },
        'verify-node': { type: 'string' },
        'ih-profile': { type: 'string' },
        model: { type: 'string' },
        image: { type: 'string', multiple: true },
        'max-tool-calls': { type: 'string' },
        'history-bytes': { type: 'string' },
        'request-bytes': { type: 'string' },
        'max-output-tokens': { type: 'string' },
        'computer-use': { type: 'string' },
      },
    })
  } catch {
    throw failure('INVALID_ARGUMENT', help)
  }
  const { values, positionals } = parsed
  const computerUseMode = resolveComputerUseMode({
    command,
    value: values['computer-use'],
    help,
  })
  if (
    (command !== 'ask' && (positionals.length || values.image !== undefined)) ||
    (!['mcp-tools', 'definition'].includes(command) && values['service-id'] !== undefined) ||
    (['mcp-tools', 'definition'].includes(command) && !values['service-id']?.trim()) ||
    (command !== 'definition' &&
      [values.file, values.line, values.column, values['timeout-ms']].some((v) => v !== undefined)) ||
    (command === 'definition' &&
      (!values.file?.trim() || values.line === undefined || values.column === undefined)) ||
    (command !== 'skills' && (values.directory !== undefined || values.skill !== undefined)) ||
    (command !== 'typecheck' && (values.revision !== undefined || values.tsconfig !== undefined)) ||
    (command !== 'fork' &&
      ['ticket', 'source-ticket', 'before-input', 'through-input', 'recover'].some(
        (k) => values[k] !== undefined,
      )) ||
    (command === 'fork' &&
      (!values.ticket?.trim() ||
        (values['before-input'] !== undefined && values['through-input'] !== undefined) ||
        (values.recover &&
          [values.session, values['before-input'], values['through-input'], values['source-ticket']].some(
            (v) => v !== undefined,
          )))) ||
    (values['all-sessions'] && (command !== 'usage' || values.session !== undefined || values.requests)) ||
    (values.requests && command !== 'usage') ||
    ((values.prices || values['public-prices'] !== undefined) && (command !== 'usage' || !values.requests)) ||
    (values['public-prices'] !== undefined && values['public-prices'] !== 'deepseek') ||
    (values.purpose !== undefined && (command !== 'usage' || !values.requests)) ||
    (values['stream-json'] && (command !== 'ask' || values.json)) ||
    (command !== 'history' && values.events) ||
    ((values.limit !== undefined || values.before !== undefined) &&
      !((command === 'history' && values.events) || (command === 'usage' && values.requests))) ||
    (command !== 'ask' && values.propose) ||
    (command !== 'jobs' && values['job-id'] !== undefined) ||
    (command !== 'acknowledge' && values.start !== undefined) ||
    (command !== 'patch-status' && (values.request !== undefined || values['call-id'] !== undefined))
  )
    throw failure('INVALID_ARGUMENT', help)
  if (
    ['history', 'usage', 'diff', 'jobs', 'patch-status', 'skills', 'todos', 'typecheck'].includes(command) &&
    values['input-id'] !== undefined
  )
    throw failure('INVALID_ARGUMENT', help)
  if (
    command !== 'ask' &&
    [
      'ih-profile',
      'model',
      'max-tool-calls',
      'max-output-tokens',
      'verify-node',
      'history-bytes',
      'request-bytes',
    ].some((key) => values[key] !== undefined)
  )
    throw failure('INVALID_ARGUMENT', help)
  const positive = (key) => {
    if (values[key] === undefined) return undefined
    const value = Number(values[key])
    if (!Number.isSafeInteger(value) || value < 1)
      throw failure('INVALID_ARGUMENT', 'Expected a positive integer for --' + key + '.')
    return value
  }
  const maxToolCalls = positive('max-tool-calls'),
    maxOutputTokens = positive('max-output-tokens')
  const historyBytes =
    command === 'ask' && values['history-bytes'] !== undefined
      ? historyByteBudget(positive('history-bytes'))
      : undefined
  const maxRequestBytes = positive('request-bytes')
  const inputId = values['input-id'] ?? (command === 'ask' ? randomUUID() : undefined)
  const start = Number(values.start)
  const deliveryOptions = ['path', 'all', 'show', 'confirm', 'receipt', 'original']
  if (
    command !== 'apply' &&
    deliveryOptions.some((k) => values[k] !== undefined && !(command === 'instructions' && k === 'path'))
  )
    throw failure('INVALID_ARGUMENT', help)
  if (
    command === 'apply' &&
    (values['input-id'] !== undefined ||
      (values.receipt !== undefined
        ? values.path !== undefined ||
          values.all ||
          values.show !== undefined ||
          values.confirm !== undefined ||
          (values.original !== undefined && values.json)
        : Boolean(values.all) === Boolean(values.path?.length) ||
          values.original !== undefined ||
          (values.show !== undefined && values.confirm !== undefined)))
  )
    throw failure('INVALID_ARGUMENT', help)
  if (command === 'acknowledge' && (!inputId?.trim() || !Number.isSafeInteger(start) || start < 1))
    throw failure(
      'INVALID_ARGUMENT',
      'Acknowledgement requires the original --input-id and --start revision.',
    )
  const sessionId = values.session ?? 'main'
  const request = {
    command,
    values,
    positionals,
    inputId,
    start,
    sessionId,
    maxOutputTokens,
    maxToolCalls,
    historyBytes,
    maxRequestBytes,
    requestRevision: positive('request'),
    historyLimit: positive('limit'),
  }
  let computerUse
  let failed = false
  try {
    // Explicit opt-in only: mode is undefined for every default invocation and
    // prepareAskComputerUse then loads no runtime, provider or tool package.
    computerUse = await prepareAskComputerUse({ mode: computerUseMode })
    const ws = await localWorkspace(
      values.workspace ?? process.cwd(),
      computerUse === undefined ? undefined : { toolPackages: computerUse.toolPackages },
    )
    // Bind the trusted workspace image publisher before any tool dispatch so
    // getScreenshot can publish validated captures to the model; close clears it.
    if (computerUse !== undefined) computerUse.bindWorkspace(ws)
    return await withResource(ws, (services) => dispatchWorkspace(request, services, computerUse))
  } catch (error) {
    failed = true
    throw error
  } finally {
    await closeAskComputerUse(computerUse, { failed, stderr: process.stderr })
  }
}
async function dispatchWorkspace(
  {
    command,
    values,
    positionals,
    inputId,
    start,
    sessionId,
    maxOutputTokens,
    maxToolCalls,
    historyBytes,
    maxRequestBytes,
    requestRevision,
    historyLimit,
  },
  {
    workspace,
    load,
    location,
    backgroundJobs,
    autoSummary,
    inspectImages,
    deliveries,
    usageStatistics,
    usageRequests,
    forks,
    instructions,
    skills,
    typecheck,
    services,
  },
  computerUse,
) {
  const target = location(sessionId, {
    propose: values.propose === true,
    verifyNode: values['verify-node'],
  })
  const print = (data, human) =>
    console.log(values.json ? JSON.stringify(data) : display(typeof human === 'function' ? human() : human))
  if (command === 'services' || command === 'mcp-tools' || command === 'definition') {
    const state = await services.list(sessionId)
    if (command === 'services') {
      print(
        state,
        () =>
          state.profiles.map((p) => p.id + ' · ' + p.kind + ' · ' + p.label).join('\n') ||
          'No local services configured.',
      )
      return
    }
    const profile = state.profiles.find((p) => p.id === values['service-id'])
    if (!profile || profile.kind !== (command === 'mcp-tools' ? 'mcp' : 'lsp'))
      throw failure('SERVICE_PROFILE_INVALID', 'Choose a configured service of the requested type.')
    const line = Number(values.line),
      column = Number(values.column)
    if (
      command === 'definition' &&
      (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1)
    )
      throw failure('LSP_POSITION_INVALID', 'Line and column start at 1.')
    const rawWait = values['timeout-ms']
    const timeoutMs = rawWait === undefined ? undefined : rawWait === 'none' ? null : Number(rawWait)
    if (
      rawWait !== undefined &&
      rawWait !== 'none' &&
      (!/^\d+$/.test(rawWait) || !isToolDeadlineMs(timeoutMs))
    )
      throw failure(
        'DEFINITION_TIMEOUT_INVALID',
        'Use --timeout-ms with a positive integer up to 2147483647, or none.',
      )
    const running = await services.start(sessionId, profile.id, state.revision)
    try {
      if (command === 'mcp-tools')
        print({ protocol: running.protocol, tools: running.tools }, () =>
          running.tools.map((t) => t.name + ' · ' + (t.description ?? '')).join('\n'),
        )
      else {
        const result = await services.definition(
          sessionId,
          running.id,
          values.file,
          line,
          column,
          load.signal,
          { timeoutMs },
        )
        print(
          result,
          () =>
            result.locations.map((v) => v.path + ':' + v.line + ':' + v.column).join('\n') ||
            'No definition found.',
        )
      }
    } finally {
      await services.stop(sessionId, running.id)
    }
    return
  }
  if (command === 'todos') {
    const log = await target.read(true)
    const snapshot = log ? await withResource(log, target.todos) : { sessionId, revision: 0, items: [] }
    print(snapshot, () => snapshot.items.map((i) => i.status + ' · ' + i.content).join('\n') || 'No tasks.')
    return
  }
  if (command === 'skills') {
    const browser = await skills(sessionId)
    const catalog = await browser.list(values.directory, load.signal)
    if (values.skill === undefined) {
      print(
        catalog,
        () =>
          catalog.skills.map((s) => s.name + ' · ' + s.description + ' · ' + s.provenance.path).join('\n') ||
          'No project skills.',
      )
    } else {
      const skill = catalog.skills.find((s) => s.name === values.skill)
      if (!skill) throw failure('SKILL_NOT_FOUND', 'No such skill in the selected directory.')
      const opened = await browser.open(skill.id, 'manual', load.signal)
      print(opened, opened.body)
    }
    return
  }
  if (command === 'typecheck') {
    const receipt = await typecheck(sessionId, { revision: values.revision, project: values.tsconfig })
    print(receipt, () =>
      [
        receipt.verdict + ' · ' + receipt.revision,
        ...(receipt.diagnostics ?? []).map(
          (d) =>
            [d.file, d.line, d.column].filter((v) => v != null).join(':') + ' TS' + d.code + ' ' + d.message,
        ),
        ...(receipt.issues ?? []).map((i) => i.message),
        ...(receipt.reason ? [receipt.reason] : []),
      ].join('\n'),
    )
    if (!receipt.ok) process.exitCode = receipt.verdict === 'failed' ? 1 : 2
    return
  }
  if (command === 'instructions') {
    const chain = await instructions(sessionId, values.path)
    print(chain, () =>
      chain.files.length
        ? chain.files
            .map((f) =>
              [f.path + ' (' + f.status + ', ' + f.bytes + ' bytes)', f.text ?? f.code ?? ''].join('\n'),
            )
            .join('\n\n')
        : chain.limit
          ? 'No applicable project instructions.'
          : 'Automatic project instructions are disabled.',
    )
    return
  }
  if (command === 'fork') {
    const file = path.resolve(values.ticket)
    const saved = await readForkTicket(file)
    if (values.recover && !saved) throw failure('FORK_TICKET_REQUIRED', '找不到這次分支的私人收據。')
    const before = values['before-input'],
      through = values['through-input']
    const sourceTicket =
      values['source-ticket'] && (await readForkTicket(path.resolve(values['source-ticket'])))
    if (values['source-ticket'] && sourceTicket?.operation.targetSessionId !== sessionId)
      throw failure('FORK_TICKET_CONFLICT', '來源收據與所選會話不符。')
    const sourceProof = sourceTicket?.proof
    if (
      saved &&
      !values.recover &&
      (saved.operation.sourceSessionId !== sessionId ||
        saved.operation.sourceInputId !== (before ?? through) ||
        saved.operation.boundary !== (before === undefined ? 'through' : 'before'))
    )
      throw failure('FORK_TICKET_CONFLICT', '這份收據已用於另一個分支。')
    const ticket =
      saved ?? (await saveForkTicket(file, await forks.request(sessionId, { before, through, sourceProof })))
    return withResource(await forks.open(ticket, { recover: !!values.recover, sourceProof }), (lease) => {
      const history = readForkHistory(lease.writer.header())
      const result = {
        ...lease.ready(),
        sessionId: ticket.operation.targetSessionId,
        inheritedTurns: history.turns.length,
        ...(history.draft && { draft: history.draft }),
      }
      print(
        result,
        () =>
          result.sessionId +
          ' · ' +
          result.inheritedTurns +
          ' inherited turns' +
          (result.draft ? '\nDraft: ' + result.draft.content : ''),
      )
    })
  }
  if (command === 'apply') {
    if (values.receipt !== undefined && values.original !== undefined) {
      process.stdout.write(await deliveries.original(sessionId, values.receipt, values.original))
      return
    }
    const selection = values.all ? { all: true } : { paths: values.path }
    const data =
      values.receipt !== undefined
        ? await deliveries.get(sessionId, values.receipt, true)
        : values.confirm !== undefined
          ? await deliveries.confirm(sessionId, { ...selection, confirm: values.confirm })
          : await deliveries.preview(sessionId, { ...selection, detail: values.show })
    if (!data) throw failure('DELIVERY_RECEIPT_NOT_FOUND', '找不到這份會話的套用收據。')
    print(data, () =>
      [
        data.workspace + ' · ' + (data.branch ?? 'detached HEAD'),
        'Proposal ' + data.revision + ' → worktree',
        ...data.files.map((f) => f.state + '  ' + f.path + (f.message ? '  ' + f.message : '')),
        ...(data.detail?.diff ? [data.detail.diff] : []),
        ...(data.phase
          ? [
              'Receipt ' + data.id + ' · ' + data.status,
              ...(data.current ?? data.observations ?? []).map((f) => f.state + '  ' + f.path),
            ]
          : data.canApply
            ? ['Confirm the same selection with --confirm ' + data.id]
            : []),
      ].join('\n'),
    )
    if (
      (values.confirm !== undefined && data.status !== 'applied') ||
      (!data.phase && data.files.some((f) => f.state === 'conflict'))
    )
      process.exitCode = 1
    return
  }
  if (command === 'jobs') {
    const jobs = backgroundJobs()
    return withResource(jobs, async () => {
      if (values['job-id'] !== undefined) {
        const job = publicJobReceipt(await jobs.get(sessionId, values['job-id']))
        if (!job) throw failure('JOB_NOT_FOUND', 'No background job at that ID in this session.')
        print({ sessionId, job }, () => JSON.stringify(job, null, 2))
      } else {
        const items = await jobs.list(sessionId)
        print(
          { sessionId, jobs: items },
          () =>
            items.map((j) => j.id + ' ' + j.status + ' ' + j.revision).join('\n') || 'No background jobs.',
        )
      }
    })
  }
  if (command === 'patch-status') {
    const revision = requestRevision,
      callId = values['call-id']
    if (!revision || !callId?.trim())
      throw failure('INVALID_ARGUMENT', 'Use --request REV and --call-id ID from the original tool request.')
    return withResource(await target.read(), async (log) => {
      const status = await patchStatus(workspace, log, revision, callId, new AbortController().signal)
      print(status, () =>
        [
          'Patch ' + status.publication + ' · ' + (status.receipt?.revision ?? status.code),
          'Turn ' +
            status.turnStatus +
            ' · tool result ' +
            (status.resultRecorded ? 'recorded' : 'unrecorded'),
          ...(status.receipt?.changes ?? []).map((c) => c.kind + '  ' + c.path + (c.to ? ' → ' + c.to : '')),
        ].join('\n'),
      )
      if (status.publication !== 'confirmed') process.exitCode = 1
    })
  }
  if (command === 'usage') {
    if (values.requests) {
      const data = await usageRequests(sessionId, {
        ...(values.limit !== undefined && {
          limit: /^[1-9]\d*$/.test(values.limit) ? Number(values.limit) : NaN,
        }),
        ...(values.before !== undefined && { cursor: values.before }),
        ...(values.purpose !== undefined && { purpose: values.purpose }),
        ...(values['public-prices']
          ? { prices: 'deepseek-public' }
          : values.prices
            ? { prices: 'configured' }
            : {}),
      })
      const n = (x) => x ?? 'unreported'
      print(data, () =>
        [
          data.sessionId + ' · ' + data.totalRequests + ' recorded requests',
          ...data.rows.flatMap((r) => [
            (r.recordedAt ?? 'time unknown') +
              ' · ' +
              r.origin +
              ' · ' +
              (r.model ?? 'unknown model') +
              ' · ' +
              r.outcome +
              ' · ' +
              r.inputId +
              ' / ' +
              r.start +
              ' / ' +
              r.step,
            '  provider cache ' +
              r.cacheEvidence.provider.status +
              ' · local input ' +
              r.cacheEvidence.local.prefix +
              ' · route ' +
              r.cacheEvidence.local.route +
              (r.cacheEvidence.local.changed.length
                ? ' · changed ' + r.cacheEvidence.local.changed.join(', ')
                : '') +
              (r.inputComparison?.checkpoint ? ' · ' + r.inputComparison.checkpoint.state : '') +
              (r.inputComparison?.previous
                ? ' · previous ' + r.inputComparison.previous.start + '/' + r.inputComparison.previous.step
                : ''),
            ...r.attempts.map(
              (a) =>
                '  attempt ' +
                a.attempt +
                ' (' +
                a.state +
                ') · input ' +
                n(a.input) +
                ' · hit ' +
                n(a.cacheRead) +
                ' · miss ' +
                n(a.cacheMiss) +
                ' · write ' +
                n(a.cacheWrite) +
                ' · output ' +
                n(a.output) +
                ' · total ' +
                n(a.total),
            ),
            ...requestPriceLines(r, data.priceRevision),
          ]),
          ...(data.unconfirmedJobs
            ? [data.unconfirmedJobs + ' dispatched background model jobs have no final usage receipt.']
            : []),
          ...(data.next ? ['Next page: --before ' + data.next] : []),
        ].join('\n'),
      )
      return
    }
    const counts = (u) =>
      [
        ...(u.pendingRetrySteps ? [u.pendingRetrySteps + ' pending retries (known usage only)'] : []),
        'input ' + (u.knownInputTokens ?? 'unreported'),
        'cache hit ' + (u.cacheReadTokens ?? 'unreported'),
        'cache miss ' + (u.cacheMissTokens ?? 'unreported'),
        'output ' + (u.outputTokens ?? 'unreported'),
        'total ' + (u.totalTokens ?? 'unreported'),
      ].join(' · ')
    const modelRow = (m) =>
      [m.model ?? 'unknown model', m.profile, m.protocol].filter(Boolean).join(' / ') + ' · ' + counts(m)
    if (values['all-sessions']) {
      const report = await usageStatistics()
      print(report, () =>
        [
          'Workspace · ' + counts(report.usage),
          ...report.usage.models.map(modelRow),
          ...report.sessions.map((s) => s.sessionId + ' · ' + (s.usage ? counts(s.usage) : 'unavailable')),
          ...(report.issues ? [report.issues + ' sources unavailable'] : []),
        ].join('\n'),
      )
      return
    }
    return withResource(await target.read(), async (log) => {
      const priced = await target.pricedUsage(log)
      const usage = priced.usage
      const percent =
        usage.cacheHitRate === null ? 'unavailable' : (usage.cacheHitRate * 100).toFixed(1) + '%'
      print({ sessionId, ...priced }, () =>
        [
          sessionId + ' · ' + counts(usage),
          'Cache hit rate: ' +
            percent +
            ' (' +
            usage.comparableAttempts +
            '/' +
            usage.attempts +
            ' recorded attempts comparable)',
          ...(usage.comparableInputTokens != null && usage.comparableCacheReadTokens != null
            ? [
                'Comparable cache-read / input tokens: ' +
                  usage.comparableCacheReadTokens +
                  ' / ' +
                  usage.comparableInputTokens,
              ]
            : []),
          ...(usage.invalidAttempts ? ['Inconsistent attempts excluded: ' + usage.invalidAttempts] : []),
          'Cache-read tokens: ' +
            (usage.cacheReadTokens ?? 'unreported') +
            ' · cache-write tokens: ' +
            (usage.cacheWriteTokens ?? 'unreported'),
          ...usage.models.map(modelRow),
        ].join('\n'),
      )
    })
  }
  if (command === 'history' || command === 'diff') {
    return withResource(await target.read(), async (log) => {
      if (command === 'diff') {
        if (!log.header().proposal) throw failure('NO_PROPOSAL', 'This session has no Git proposal.')
        const change = await (await openGitProposal(workspace, log.header().proposal)).diff()
        print({ sessionId, ...change }, change.diff || 'No proposal changes.')
        return
      }
      if (values.events && (values.limit !== undefined || values.before !== undefined)) {
        const page = openTextEventHistory(log).page({ limit: historyLimit, before: values.before })
        print({ sessionId, ...page }, () =>
          [
            ...page.events.map((event) => JSON.stringify(event)),
            ...(page.nextBefore ? ['Older events: --before ' + page.nextBefore] : []),
          ].join('\n'),
        )
        return
      }
      const records = readTextJournal(log),
        snapshot = replayTextHistory(records)
      if (values.events) {
        print({ sessionId, events: records }, () => records.map((e) => JSON.stringify(e)).join('\n'))
        return
      }
      const inherited = readForkHistory(log.header())
      const messages = inherited
        ? [...inherited.turns.flatMap((t) => t.messages), ...snapshot.messages]
        : snapshot.messages
      if (values.json)
        return print(
          { sessionId, ...snapshot, messages, ...(inherited && { inheritedTurns: inherited.turns.length }) },
          '',
        )
      const unresolved = snapshot.inputs.find((i) => i.status === 'started')
      const transcript = messages
        .map(
          (m) =>
            m.role +
            ': ' +
            m.content +
            (m.toolCalls ? ' [' + m.toolCalls.map((c) => c.name).join(', ') + ']' : ''),
        )
        .join('\n')
      print(
        { sessionId, ...snapshot },
        transcript +
          (unresolved ? '\nUnconfirmed: ' + unresolved.inputId + ' at revision ' + unresolved.start : ''),
      )
    })
  }
  // Opening a journal for acknowledgement cannot dispatch queued work without an explicit execution owner.
  const prompt = command === 'ask' ? await getPrompt(positionals, values.image?.length) : undefined
  const imageData = values.image && (await readImageFiles(values.image))
  const checked = imageData && (await inspectImages(imageData)),
    refs = checked?.map((item) => item.ref)
  if (command === 'ask' && (!inputId.trim() || (!prompt.trim() && !refs?.length)))
    throw failure('INVALID_INPUT', 'A nonempty prompt and input ID are required.')
  const output = turnOutput({
    sessionId,
    inputId,
    mode: values['stream-json'] ? 'stream' : values.json ? 'json' : 'terminal',
  })
  const finish = (input, proposal) => {
    output.finish(input, proposal)
    if (input.status !== 'completed')
      process.exitCode = input.status === 'stopped' || input.status === 'cancelled' ? 130 : 1
  }
  const checkReceipt = (log) => {
    if (command !== 'ask' || values['input-id'] === undefined) return
    const choice =
      values.model !== undefined || values['ih-profile'] !== undefined
        ? { profile: values['ih-profile'] ?? null, model: values.model }
        : undefined
    return submittedInput(log, inputId, prompt, choice, refs)
  }
  const reader = await target.read(command === 'ask')
  // A passive snapshot can answer a duplicate while the original writer is still alive.
  // Older writable opens can repair a torn tail; complete this check before acquiring one.
  const previous =
    reader &&
    (await withResource(reader, (log) => {
      const header = log.header()
      return {
        tip: log.records().at(-1).digest,
        binding: header.proposal,
        input: checkReceipt(log),
        preset: header.preset,
      }
    }))
  const isSettled = (input) => input && input.status !== 'queued' && input.status !== 'started'
  const checkStartedReceipt = (input) => {
    if (input?.status === 'started')
      throw failure(
        'TURN_OUTCOME_UNKNOWN',
        'The original input has started and its final result is unconfirmed. Read history for its current receipt.',
      )
  }
  checkStartedReceipt(previous?.input)
  if (isSettled(previous?.input))
    return finish(previous.input, await proposalStatus(workspace, previous.binding))
  const storedSelection =
    previous?.input?.binding ??
    (values.model === undefined && values['ih-profile'] === undefined ? previous?.preset?.model : undefined)
  const client =
    command === 'ask'
      ? await selectModel(load, {
          profile: values['ih-profile'] ?? storedSelection?.profile ?? undefined,
          model: values.model ?? storedSelection?.model,
          reasoningEffort: storedSelection?.reasoningEffort,
          maxOutputTokens,
        })
      : undefined
  let completion
  try {
    if (refs?.length && !client?.imageInput)
      throw failure('IMAGE_INPUT_UNSUPPORTED', 'The selected route does not declare image input.')
    const closeTransport = client
      ? async () => {
          await closeSystemFetch()
        }
      : undefined
    completion = await withResource(
    {
      close: async () => {
        try {
          await client?.dispose?.()
        } finally {
          await closeTransport?.()
        }
      },
    },
    async () => {
      return withResource(await target.writer(Boolean(previous)), async (log) => {
        target.check(log.header())
        if (command === 'acknowledge') {
          const receipt = await acknowledgeInterruptedTurn(commitLogJournal(log), inputId, start)
          print({ sessionId, input: receipt }, receipt.status + ' ' + inputId)
          return
        }
        const binding = log.header().proposal
        // The generation may have advanced after the passive read, before this writer won the lease.
        if (previous && previous.tip !== log.records().at(-1).digest) {
          const input = checkReceipt(log)
          checkStartedReceipt(input)
          if (isSettled(input)) return { input, proposal: await proposalStatus(workspace, binding) }
        }
        if (command === 'ask' && values.propose === true && binding && !checkReceipt(log)) {
          const access = target.priorReadOnly(log, () => true)
          if (await access.restricted()) {
            if (
              replayTextHistory(readTextJournal(log)).inputs.some(
                (i) => i.status === 'queued' || i.status === 'started',
              )
            )
              throw failure(
                'SESSION_BUSY',
                'Wait for previously admitted read-only work to finish before allowing proposal edits.',
              )
            await access.release()
          }
        }
        const execution = await target.execute(log, client, {
          onModelUsage: output.notice,
          onProjectGuidance: output.notice,
          historyBytes,
          maxRequestBytes,
          maxToolCalls,
          onVerificationStage: (stage) => output.notice({ type: 'verification/activity', ...stage }),
          ...computerUseExecutionOptions(computerUse),
        })
        return withResource(execution, async ({ session: s, submit, proposal }) => {
          let admitted = false,
            interrupted = false,
            stopping
          const stop = () => {
            interrupted = true
            if (admitted && !stopping) {
              stopping = s.cancel(inputId)
              void stopping.catch(() => {})
            }
          }
          const unsubscribe = s.subscribe(output.notice)
          process.on('SIGINT', stop)
          const cooperate = (message) => {
            if (message?.type === 'ih-neo/cancel' && message.inputId === inputId) stop()
          }
          const submitApproval = computerUseSubmitApproval(computerUse)
          if (process.connected && process.send) {
            process.on('message', cooperate)
            process.on('disconnect', stop)
            process.send({ type: 'ih-neo/ready', inputId }, (error) => {
              if (error) stop()
            })
          }
          try {
            if (interrupted) throw failure('CANCELLED', 'Message cancelled before admission.')
            const existing = s.input(inputId)
            if (existing)
              await s.submit(inputId, prompt, {
                images: refs,
                // Re-admission keeps the original attribution, never a new human claim.
                ...(existing.origin && { origin: existing.origin }),
              })
            else
              await submit(
                inputId,
                prompt,
                client,
                true,
                checked,
                refs,
                submitApproval,
                undefined,
                undefined,
                undefined,
                { kind: 'human' },
              )
            admitted = true
            output.admitted()
            if (interrupted) stop()
            const result = await s.settled(inputId)
            await autoSummary.drain(sessionId)
            if (stopping) await stopping
            const review = await proposalStatus(workspace, binding, proposal)
            return { input: result, proposal: review }
          } finally {
            process.off('SIGINT', stop)
            process.off('message', cooperate)
            process.off('disconnect', stop)
            unsubscribe()
          }
        })
      })
    },
    )
  } catch (error) {
    await client?.dispose?.().catch(() => {})
    throw error
  }
  if (completion) finish(completion.input, completion.proposal)
}

run().catch((error) => {
  const code = typeof error?.code === 'string' ? error.code : error?.name || 'ERROR'
  const message = error?.publicMessage || (error?.component ? error.component + ' ' + code : code)
  console.error(display(message.includes(code) ? message : code + ' · ' + message))
  process.exitCode = 1
})

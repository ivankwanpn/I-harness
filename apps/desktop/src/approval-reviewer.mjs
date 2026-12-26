import { bindApprovalRequest, evaluateApproval } from '@ih-neo/approval-policy'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const reserved =
  /api.?key|(?:access|refresh|auth|id).?token|password|passphrase|credential|\.env\b|\.(?:ssh|npmrc|netrc|git-credentials)\b|\bid_(?:rsa|ed25519)\b|private.?key|authorization|bearer\s+|(?:secret|cookie|token)[\\"']*\s*[:：=]|密碼|密码|金鑰|密鑰|密钥|私鑰|私钥|\b(?:sk-[\w-]{8,}|gh[pousr]_\w{12,}|github_pat_\w+|AKIA[A-Z0-9]{16})|:\/\/[^/\s"]+:[^/\s"]+@/i
const nonblank = value => typeof value === 'string' && !!value.trim()
const only = (args, fields) => Object.keys(args).every(key => fields.includes(key))
const childRoles = new Set(['architect', 'implementer', 'test_engineer', 'reviewer', 'diagnostician'])

// Use only the foreground instruction and applied human directions read by the
// host. Never drop an intervening restriction to make the review fit a limit.
async function humanInstructions(read) {
  if (typeof read !== 'function') return
  try {
    const rows = await read()
    if (!Array.isArray(rows) || !rows.length) return
    const instructions = []
    let bytes = 0
    for (const row of rows) {
      if (row?.origin?.kind !== 'human' || !nonblank(row.text)) return
      bytes += Buffer.byteLength(row.text)
      if (bytes > 4096 || reserved.test(row.text)) return
      instructions.push({ origin: { kind: 'human' }, text: row.text })
    }
    return instructions
  } catch {
    return
  }
}

function workspaceOperation(name, args, effect, source, roleCapabilities) {
  const additional = source.projectSource
  const proposal = !!source.proposalRef
  if (additional && (!additional.id || additional.id !== args.sourceId)) return
  const origin = additional ? ['sourceId'] : []
  if (effect === 'write' && proposal) {
    if (name === (additional ? 'apply_source_patch' : 'apply_patch') &&
        only(args, [...origin, 'revision', 'input', 'versions']) && nonblank(args.revision) && nonblank(args.input))
      return { proposal: true, impact: 'Apply a patch to the selected Git proposal.' }
    if (!additional && name === 'apply_symbol_rename' && source.rename?.complete === true &&
        only(args, ['id', 'digest', 'revision']) && nonblank(args.id) && nonblank(args.digest) && nonblank(args.revision) &&
        source.rename.digest === args.digest && source.rename.id === args.id && source.rename.revision === args.revision)
      return { proposal: true, impact: 'Commit the verified rename preview to the Git proposal.' }
    return
  }
  if (proposal || source.confirmEachCall !== true) return
  if (effect === 'write' && source.workspaceEdits === true && (!additional || additional.workspaceEdits === true)) {
    if (!nonblank(args.path) || /[\\:]/.test(args.path) ||
        args.path.split('/').some(part => !part || part === '.' || part === '..')) return
    if (name === (additional ? 'create_source_workspace_file' : 'create_workspace_file') &&
        only(args, [...origin, 'path', 'content']) && typeof args.content === 'string')
      return { workspaceEdits: true, impact: 'Create a real file and any missing parent directories.' }
    if (name === (additional ? 'edit_source_workspace_file' : 'edit_workspace_file') &&
        only(args, [...origin, 'path', 'version', 'oldText', 'newText']) && nonblank(args.version) &&
        typeof args.oldText === 'string' && args.oldText && typeof args.newText === 'string')
      return { workspaceEdits: true, impact: 'Replace an exact span in a real file, including uncommitted work.' }
  }
  if (additional || effect !== 'execute') return
  if (name === 'run_command' && source.workspaceCommands === true && nonblank(args.command) &&
      only(args, ['command', 'timeoutMs']) && (args.timeoutMs === undefined || Number.isSafeInteger(args.timeoutMs)))
    return {
      workspaceCommands: true,
      impact: 'Run one foreground shell command as the current OS user. It can affect files outside the workspace and use the network.',
    }
  if (source.teamMode !== true) return
  if (name === 'subagent' && childRoles.has(args.role) && nonblank(args.prompt) && nonblank(args.description) &&
      only(args, ['role', 'name', 'description', 'prompt']) && (args.name === undefined || nonblank(args.name))) {
    const caps = roleCapabilities?.(args.role)
    if (!caps || (caps.edit && args.role !== 'implementer') ||
        ![caps.read, caps.search, caps.edit].every(value => typeof value === 'boolean')) return
    return {
      child: {
        role: args.role, read: caps.read === true, search: caps.search === true, edit: caps.edit === true,
        configuredChecks: Object.keys(caps.checks ?? {}).length > 0,
      },
      impact: 'Start a teammate within the listed role limits. May incur model costs. No general shell access. Configured checks require separate approval.',
    }
  }
  if (!nonblank(args.target)) return
  if (name === 'send_message' && only(args, ['target', 'message']) && nonblank(args.message))
    return { teamMode: true, impact: 'Send another task to an existing teammate within its current role. May incur model costs.' }
  if (name === 'interrupt_agent' && only(args, ['target']))
    return { teamMode: true, impact: 'Request interruption of an active teammate. Changes already made can remain.' }
}

export function createApprovalReviewer({ scope, review, settings }) {
  const admissions = new Map(),
    coord = (s, i) => JSON.stringify([s, i])
  async function currentSettings() {
    try {
      // Keep an immutable comparison point even if a settings adapter
      // updates its in-memory value in place.
      return structuredClone(await settings.read())
    } catch {
      return null
    }
  }
  return {
    admit(id, input, birth) {
      admissions.set(coord(id, input), { birth })
    },
    finish(id, input) {
      admissions.delete(coord(id, input))
    },
    async decide({ call, ctx, effect, source, audit, human: ask, jobs, instructions, roleCapabilities, policyRevision = ctx.start }) {
      const policy = source.policy
      if (policy !== 'delegate') return ask(source)
      // A failed or withdrawn review needs a fresh decision, even when a
      // reusable grant happens to exist for the same proposal operation.
      const human = value => ask({ ...value, confirmEachCall: true })
      if (source.reevaluated || source.service) return human(source)
      const key = coord(ctx.sessionId, ctx.inputId)
      const owner = admissions.get(key)
      const workspaceId = source.projectSource?.id ?? scope
      if (!owner?.birth || owner.birth !== source.birth ||
          (source.workspaceId !== undefined && source.workspaceId !== workspaceId) ||
          !Number.isSafeInteger(policyRevision) || policyRevision < ctx.start) return human(source)
      ctx.signal.throwIfAborted()
      if (typeof call.argumentsJson !== 'string' || Buffer.byteLength(call.argumentsJson) > 6500) return human(source)
      let args, operation
      try {
        args = JSON.parse(call.argumentsJson)
        if (args && typeof args === 'object' && !Array.isArray(args))
          operation = workspaceOperation(call.name, args, effect, source, roleCapabilities)
      } catch {
        return human(source)
      }
      if (!operation) return human(source)
      const { impact, ...grant } = operation
      const reviewedArguments =
        call.name === 'apply_symbol_rename' ? { ...args, verifiedPreview: source.rename } : args
      const described = JSON.stringify(reviewedArguments)
      if (Buffer.byteLength(described) > 6500 || reserved.test(described)) return human(source)
      const directions = await humanInstructions(instructions)
      ctx.signal.throwIfAborted()
      if (!directions || admissions.get(key) !== owner) return human(source)
      // Bind both revisions so a replay cannot reuse a paid decision after
      // switching reviewer or withdrawing and renewing the same policy.
      const capture = await currentSettings()
      ctx.signal.throwIfAborted()
      if (!Number.isSafeInteger(capture?.revision) || capture.revision < 0 ||
          !nonblank(capture.reviewer?.selection?.model) || admissions.get(key) !== owner) return human(source)
      const description = {
        tool: call.name,
        effect,
        source: (source.projectSource ? 'additional project ' : 'current session ') +
          (source.proposalRef ? 'Git proposal' : 'workspace'),
        instructions: directions,
        authorization: { policy, ...grant },
        impact,
        arguments: reviewedArguments,
      }
      const at = Date.now(),
        parentCall = { inputId: ctx.inputId, start: ctx.start, request: ctx.request, callId: ctx.callId }
      const envelope = {
        workspaceId,
        toolId: call.name,
        operationId: call.name,
        effectId: effect,
        arguments: {
          description,
          birth: owner.birth,
          proposal: source.proposalRef ?? null,
          policyRevision,
          reviewerRevision: capture.revision,
        },
      }
      const request = {
        requestId: randomUUID(),
        sessionId: ctx.sessionId,
        startId: ctx.start + '.' + ctx.request + '.' + ctx.callId,
        startedAt: at,
        expiresAt: Number.MAX_SAFE_INTEGER,
        call: envelope,
      }
      const reviewer = capture.reviewer,
        revision = 'review-' + capture.revision,
        binding = bindApprovalRequest(request, revision)
      if (!binding) return human(source)
      const host = {
        now: at,
        policyRevision: revision,
        requestStatus: 'pending',
        activeBinding: binding,
        operation: {
          toolId: call.name,
          operationId: call.name,
          requiresExplicitHuman: false,
          allowsModelReview: true,
        },
        scope: 'within-scope',
        selection: { kind: 'model-review', reviewerId: reviewer.fingerprint },
      }
      let seen
      const initial = evaluateApproval(request, host)
      if (initial.route !== 'model-review') return human(source)
      try {
        seen = await review(
          ctx.sessionId,
          {
            birth: source.birth,
            parentCall,
            selection: reviewer.selection,
            fingerprint: reviewer.fingerprint,
            scopeDigest: binding.callDigest.slice(7),
            description,
          },
          jobs,
          ctx.signal,
        )
      } catch (cause) {
        ctx.signal.throwIfAborted()
        return human({
          ...source,
          review: {
            model: reviewer.selection.model,
            reason: '無法核對代審結果。',
            code: typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(cause.code)
              ? cause.code
              : 'REVIEW_UNAVAILABLE',
          },
        })
      }
      ctx.signal.throwIfAborted()
      if (!seen || !nonblank(seen.reason) || seen.reason.length > 1000 || reserved.test(seen.reason))
        return human(source)
      // Saving a reviewer does not change the turn's policy revision. Both
      // the paid request and the independent audit append can outlive it.
      async function stillAuthorized() {
        ctx.signal.throwIfAborted()
        const latest = await humanInstructions(instructions)
        const current = await currentSettings()
        ctx.signal.throwIfAborted()
        if (admissions.get(key) !== owner || source.birth !== owner.birth || source.policy !== policy ||
            source.reevaluated || source.service || (source.projectSource?.id ?? scope) !== workspaceId ||
            (source.workspaceId !== undefined && source.workspaceId !== workspaceId) ||
            (source.proposalRef ?? null) !== envelope.arguments.proposal ||
            !isDeepStrictEqual(current, capture) || !isDeepStrictEqual(directions, latest)) return false
        try {
          return isDeepStrictEqual(workspaceOperation(call.name, args, effect, source, roleCapabilities), operation)
        } catch {
          return false
        }
      }
      const changed = () => human({
        ...source,
        review: { model: reviewer.selection.model, code: 'REVIEW_SCOPE_CHANGED' },
      })
      if (!(await stillAuthorized())) return changed()
      const received = Date.now()
      const outcome = evaluateApproval(request, {
        ...host,
        now: received,
        reviewDecision: {
          kind: 'model-review',
          binding,
          reviewerId: reviewer.fingerprint,
          evidenceId: seen.jobId,
          issuedAt: received,
          verdict: seen.decision,
        },
      })
      if (outcome.outcome === 'allow' || outcome.outcome === 'deny') {
        await audit({
          kind: 'delegated-decision',
          binding,
          decision: outcome.outcome,
          job: seen.jobId,
          reason: seen.reason,
          ...parentCall,
        })
        if (await stillAuthorized()) return outcome.outcome
        // The original decision is already in the append-only audit. Mark
        // it withdrawn before a one-shot human decision can take its place.
        await audit({ kind: 'delegated-withdrawn', job: seen.jobId, ...parentCall })
        ctx.signal.throwIfAborted()
        return changed()
      }
      if (outcome.route !== 'native-user') return human(source)
      return human({ ...source, review: { model: reviewer.selection.model, reason: seen.reason, jobId: seen.jobId } })
    },
  }
}

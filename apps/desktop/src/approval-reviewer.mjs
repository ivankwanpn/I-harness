import { bindApprovalRequest, evaluateApproval } from '@ih-neo/approval-policy'
import { randomUUID } from 'node:crypto'
const reviewable = new Set([
  'read_file',
  'find_files',
  'search_text',
  'read_todos',
  'read_session_goal',
  'project_skills',
  'read_project_notes',
  'apply_patch',
  'apply_symbol_rename',
])
const reserved =
  /api.?key|access.?token|refresh.?token|password|credential|\.env(?:[.\/"'\s]|$)|private.key|authorization\s*[:=]|bearer\s+/i
const neverAutomatic = new Set([
  'start_mcp_call',
  'list_mcp_resources',
  'read_mcp_resource',
  'read_official_docs',
  'start_project_command',
  'start_project_shell',
  'write_project_input',
  'start_readonly_review',
  'start_history_summary',
  'ask_user_questions',
])
export function createApprovalReviewer({ scope, review, settings }) {
  const admissions = new Map(),
    coord = (s, i) => JSON.stringify([s, i])
  return {
    admit(id, input, birth) {
      admissions.set(coord(id, input), birth)
    },
    finish(id, input) {
      admissions.delete(coord(id, input))
    },
    async decide({ call, ctx, effect, source, audit, human, jobs }) {
      const policy = source.policy
      if (policy !== 'delegate') return human(source)
      const owner = admissions.get(coord(ctx.sessionId, ctx.inputId))
      if (!owner || owner !== source.birth) return human(source)
      if (
        policy === 'delegate' &&
        source.liveGoalControl === true &&
        effect === 'read' &&
        ['report_goal_round', 'read_goal_evidence', 'find_tools', 'tool_search', 'search_tools', 'get_tool_details'].includes(call.name)
      ) {
        ctx.signal.throwIfAborted()
        await audit({
          kind: 'goal-control',
          decision: 'allow',
          tool: call.name,
          birth: source.birth,
          inputId: ctx.inputId,
          start: ctx.start,
          request: ctx.request,
          callId: ctx.callId,
        })
        ctx.signal.throwIfAborted()
        return 'allow'
      }
      let args
      try {
        args = JSON.parse(call.argumentsJson)
      } catch {
        return human(source)
      }
      const registered =
        (reviewable.has(call.name) ||
          (source.projectSource?.listing && call.name === 'list_project_sources' && effect === 'read') ||
          (source.projectSource?.id &&
            source.projectSource.id === args?.sourceId &&
            ((effect === 'read' &&
              ['read_source_file', 'find_source_files', 'search_source_text'].includes(call.name)) ||
              (effect === 'write' && call.name === 'apply_source_patch' && !!source.proposalRef)))) &&
        ['read', 'write'].includes(effect) &&
        !(call.name === 'apply_patch' && !source.proposalRef) &&
        (call.name !== 'apply_symbol_rename' ||
          (!!source.proposalRef &&
            source.rename?.complete === true &&
            source.rename.digest === args?.digest &&
            source.rename.id === args?.id &&
            source.rename.revision === args?.revision))
      const reviewedArguments =
        call.name === 'apply_symbol_rename' ? { ...args, verifiedPreview: source.rename } : args
      const described =
        call.name === 'apply_symbol_rename' ? JSON.stringify(reviewedArguments) : call.argumentsJson
      const humanOnly =
        neverAutomatic.has(call.name) ||
        !registered ||
        reserved.test(described) ||
        Buffer.byteLength(described) > 6500
      if (humanOnly) return human(source)
      const at = Date.now(),
        parentCall = { inputId: ctx.inputId, start: ctx.start, request: ctx.request, callId: ctx.callId }
      const envelope = {
        workspaceId: source.projectSource?.id ?? scope,
        toolId: call.name,
        operationId: call.name,
        effectId: effect,
        arguments: { args: reviewedArguments, birth: source.birth, proposal: source.proposalRef },
      }
      const request = {
        requestId: randomUUID(),
        sessionId: ctx.sessionId,
        startId: ctx.start + '.' + ctx.request + '.' + ctx.callId,
        startedAt: at,
        expiresAt: Number.MAX_SAFE_INTEGER,
        call: envelope,
      }
      // Check the operator's current reviewer before each new paid request.
      // Never carry an account or model from an earlier window preference.
      const capture = await settings.read().catch(() => null)
      ctx.signal.throwIfAborted()
      if (!capture?.reviewer) return human(source)
      const reviewer = capture.reviewer,
        revision = 'review-' + capture.revision,
        binding = bindApprovalRequest(request, revision)
      if (!binding || !reviewer) return human(source)
      const host = {
        now: at,
        policyRevision: revision,
        requestStatus: 'pending',
        activeBinding: binding,
        operation: {
          toolId: call.name,
          operationId: call.name,
          requiresExplicitHuman: false,
          allowsModelReview: registered,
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
            description: {
              tool: call.name,
              effect,
              source: source.projectSource?.id
                ? source.proposalRef
                  ? 'additional project Git proposal'
                  : 'additional read-only project folder'
                : source.proposalRef
                  ? 'current session Git proposal'
                  : 'read-only workspace',
              arguments: reviewedArguments,
            },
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
            code: cause.code ?? 'REVIEW_UNAVAILABLE',
          },
        })
      }
      ctx.signal.throwIfAborted()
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
          ...(seen && { job: seen.jobId, reason: seen.reason }),
          ...parentCall,
        })
        ctx.signal.throwIfAborted()
        return outcome.outcome
      }
      return human(
        seen
          ? { ...source, review: { model: reviewer.selection.model, reason: seen.reason, jobId: seen.jobId } }
          : source,
      )
    },
  }
}

import path from 'node:path'
import { checkTypeScript } from '@ih-neo/typescript-check'

export function typeCheckTool(proposal, workspace, onStage) {
  const definition = {
    name: 'verify_types',
    description:
      'Check TypeScript at an observed Git proposal commit using its tsconfig. Return exact diagnostic locations.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['revision'],
      properties: {
        revision: { type: 'string' },
        project: {
          type: 'string',
          description: 'Workspace-relative tsconfig path; defaults to tsconfig.json.',
        },
      },
    },
  }
  function validate(args) {
    if (
      Object.keys(args).some((k) => k !== 'revision' && k !== 'project') ||
      typeof args.revision !== 'string' ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(args.revision)
    )
      return {
        errorCode: 'VERIFY_REVISION_REQUIRED',
        content: 'Supply the full observed Git proposal revision.',
      }
    if (
      args.project !== undefined &&
      (typeof args.project !== 'string' ||
        path.win32.isAbsolute(args.project) ||
        args.project
          .split('/')
          .some((part) => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part)))
    )
      return {
        errorCode: 'TYPECHECK_PROJECT_INVALID',
        content: 'Choose a workspace-relative TypeScript configuration file.',
      }
  }
  return {
    deferred: true,
    requiresLiveAdmission: true,
    effect: 'execute',
    definition,
    validate,
    async execute(args, ctx) {
      const invalid = validate(args)
      if (invalid) return invalid
      try {
        const source = await proposal.contentSource(ctx.signal, args.revision)
        if (source.revision !== args.revision)
          throw Object.assign(Error('The selected proposal revision changed.'), { code: 'STALE_PROPOSAL' })
        const receipt = await checkTypeScript({
          source,
          workspace,
          project: args.project,
          signal: ctx.signal,
          onStage: (stage, detail) => {
            if (stage === 'checking')
              onStage?.({
                stage: 'launched',
                runId: detail?.workerThreadId ? 'thread-' + detail.workerThreadId : undefined,
              })
          },
        })
        const verdict =
          receipt.status === 'completed'
            ? receipt.ok
              ? 'passed'
              : 'failed'
            : receipt.status === 'aborted'
              ? 'stopped'
              : 'incomplete'
        return {
          content: JSON.stringify({ ...receipt, verdict }),
          ...(receipt.ok
            ? {}
            : {
                errorCode:
                  verdict === 'failed'
                    ? 'TYPECHECK_DIAGNOSTICS'
                    : verdict === 'stopped'
                      ? 'TYPECHECK_STOPPED'
                      : 'TYPECHECK_BLOCKED',
              }),
        }
      } catch (e) {
        if (ctx.signal.aborted)
          return {
            errorCode: 'TYPECHECK_STOPPED',
            content: JSON.stringify({ revision: args.revision, verdict: 'stopped' }),
          }
        return {
          errorCode: e.code ?? 'TYPECHECK_SOURCE_UNAVAILABLE',
          content: JSON.stringify({
            revision: args.revision,
            verdict: 'incomplete',
            reason: e.publicMessage ?? e.message,
          }),
        }
      }
    },
  }
}

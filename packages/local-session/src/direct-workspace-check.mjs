// A direct check is not a shell. Only the live desktop lead can supply
// consume(), which spends the per-call host decision even on malformed input.
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { nativeWorkspaceChecks } from './discover-workspace-checks.mjs'
import { checkedWorkspaceFiles } from './teammate-verification.mjs'

export function directWorkspaceCheck(workspace, sessionId, log, consume) {
  return {
    effect: 'execute', requiresLiveAdmission: true, confirmEachCall: true,
    requiredApprovalPolicy: 'full-access',
    definition: {
      name: 'run_workspace_check',
      description: 'Run one built-in workspace test without a teammate (unconfined). Supply exactly one Node test path or listed checkId. No shell or custom arguments. Read relevant files first for version evidence. Inspect exitCode and output; do not infer test counts.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: { path: { type: 'string', description: 'Exact relative Node test file, e.g. test/unit.test.js.' },
          checkId: { type: 'string', description: 'Exact discovered Node or Vitest ID.' } },
      },
    },
    async execute(args, ctx) {
      const current = consume(ctx, args)
      const denied = { errorCode: 'TOOL_APPROVAL_DENIED', content: 'A fresh full-access workspace check decision is required.' }
      if (!current || ctx.sessionId !== sessionId || !current()) return denied
      const keys = Object.keys(args)
      if (keys.length !== 1 || !['path', 'checkId'].includes(keys[0]) || typeof args[keys[0]] !== 'string' || !args[keys[0]])
        return { errorCode: 'INVALID_WORKSPACE_CHECK_ARGUMENT', content: 'Use one exact built-in checkId or Node test path only.' }
      // Each invocation owns its snapshot. Never reuse one call's selection for another.
      const catalog = nativeWorkspaceChecks(workspace, () => false)
      await catalog.refresh(ctx.signal)
      const entries = catalog.catalog()
      const entry = keys[0] === 'path'
        ? entries.find(item => item.id.startsWith('node-') && item.description === args.path)
        : entries.find(item => item.id === args.checkId)
      if (!entry) return {
        errorCode: 'INVALID_WORKSPACE_CHECK_ARGUMENT',
        content: JSON.stringify({ message: 'No matching built-in check. Nothing ran.',
          available: entries.map(({ id, description }) => ({ id, path: description })) }),
      }
      const checkId = entry.id
      const runner = await catalog.open(ctx.signal, { id: checkId, entry: catalog.snapshot().get(checkId), current },
        { maxOutputBytes: 8192 })
      if (!runner || !current()) return denied
      const confirm = await checkedWorkspaceFiles(openTextEventHistory(log), ctx, runner.workspace,
        key => workspace.ptcRuns(sessionId, log.records()[0].digest).recover(log, key),
      ).catch(() => undefined)
      if (!current()) return denied
      const receipt = await runner.run(checkId, { signal: ctx.signal })
      const checkedFiles = await confirm?.().catch(() => undefined)
      return { content: JSON.stringify({ ...receipt, ...(checkedFiles && { checkedFiles }) }) }
    },
  }
}

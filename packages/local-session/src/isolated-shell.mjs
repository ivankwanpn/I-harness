import { createSandboxPlan, sandboxSummary, verifySandboxReceipt } from '@ih-neo/sandbox-policy'
import { runShellCommand } from '@ih-neo/proposal-verifier'
import { release } from 'node:os'
import { localFailure } from './resource.mjs'

// Selection belongs to this host. A command never chooses an executable, distribution,
// host path or a less restrictive fallback. The same approved bytes go to a private snapshot.
export function shellPlan(
  { scope, sessionId, birth, revision, distribution, runtimeSha256 },
  { command, interactive = false, timeoutMs },
) {
  const target =
    process.platform === 'win32'
      ? { platform: 'wsl2', distribution }
      : process.platform === 'linux' && /microsoft-standard-wsl2/i.test(release())
        ? { platform: 'wsl2', distribution: process.env.WSL_DISTRO_NAME }
        : { platform: process.platform }
  try {
    return createSandboxPlan(
      { scope, sessionId, birth, revision, runtimeSha256, target },
      { command, interactive, ...(timeoutMs !== undefined && { timeoutMs }) },
    )
  } catch {
    throw localFailure('SHELL_PLAN_INVALID', '請檢查 Linux 執行環境、指令及輸入設定。')
  }
}

export function verifyShellEvidence(plan, native, observedRunId) {
  const summary = sandboxSummary(plan)
  const { runId, limits, launcher, interpreter, isolation } = native
  if (
    runId !== observedRunId ||
    native.recipe !== summary.recipe ||
    native.interactive !== summary.interactive ||
    native.timeoutMs !== summary.timeoutMs ||
    interpreter?.name !== 'sh' ||
    !launcher?.capabilitiesDropped ||
    launcher.uid !== isolation?.uid ||
    !native.runtimeProfile ||
    native.runtimeProfile.runtimeSha256 !== summary.runtimeSha256 ||
    !Object.entries(summary.limits).every(([key, value]) => limits?.[key] === value)
  )
    return false
  const receipt = { ...summary, runId, launched: native.launched, treeDrained: native.treeDrained }
  const evidence = {
    runId,
    digest: native.policyDigest,
    target: native.observedTarget,
    revision: native.revision,
    runtimeSha256: native.runtimeSha256,
    commandSha256: native.commandSha256,
    systemd: isolation,
    bwrap: {
      cwd: launcher.cwd,
      workspace: launcher.workspaceReadOnly ? 'read-only' : null,
      network: launcher.networkNamespaceIsolated && launcher.loopbackOnly ? 'isolated' : null,
      tmpBytes: launcher.tmpBytes,
    },
    stdin: launcher.stdin,
    streamBytes: limits.streamBytes,
  }
  return verifySandboxReceipt(plan, observedRunId, receipt, evidence)
}

/** @returns {Promise<import('@ih-neo/proposal-verifier').ShellCommandReceipt & {verified:boolean}>} */
export async function executeShell(plan, common, signal, emit) {
  let observed
  const result = await runShellCommand(
    {
      ...common,
      target: plan.target,
      command: plan.command,
      interactive: plan.interactive,
      policyDigest: plan.digest,
    },
    signal,
    (event) => {
      if (event.kind === 'stage' && event.stage === 'launched') observed = event.runId
      emit(event)
    },
  )
  const verified = verifyShellEvidence(plan, result, observed)
  if (result.launched && !verified)
    return {
      ...result,
      verdict: 'unconfirmed',
      diagnostic: result.diagnostic ?? 'SHELL_LIMITS_UNCONFIRMED',
      verified: false,
    }
  return { ...result, verified }
}

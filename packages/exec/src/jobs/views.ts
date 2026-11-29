import type { NativeBackgroundJobView } from "../index.ts"
import type { Job } from "./contracts.ts"
import { clean } from "../capture/completion.ts"
import { execOutputReader, registerRetainedOutput } from "../retained-output.ts"

export function view(job: Job): NativeBackgroundJobView {
  const { stdout, stderr } = job.capture.output()
  const receipt = job.capture.execution.handle.receipt
  const result: NativeBackgroundJobView = {
    id: job.id, nativeJob: job.nativeJob, status: job.status, stdout: clean(stdout.text), stderr: clean(job.failure ?? stderr.text),
    ...(job.capture.lifetime === undefined ? {} : { lifetime: job.capture.lifetime }),
    ...(stdout.truncated || stderr.truncated ? { stdoutSpillPath: stdout.spillPath, stderrSpillPath: stderr.spillPath,
      truncated: { stdout: stdout.truncated, stderr: stderr.truncated } } : {}),
    owner: job.owner.sessionId, ...(job.owner.parentSessionId === undefined ? {} : { parentSessionId: job.owner.parentSessionId }),
    receipt: { ...receipt, owner: { ...receipt.owner } },
    ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
    ...(job.root === undefined ? {} : { root: { ...job.root } }),
    ...(job.settlement === undefined ? {} : { settlement: job.settlement.kind === "settled"
      ? { ...job.settlement, root: { ...job.settlement.root } } : { ...job.settlement } }),
    ...(job.cleanupDetail === undefined ? {} : { cleanupDetail: job.cleanupDetail }),
    ...(job.status === "running" && (job.settlement?.kind === "incomplete" || job.cleanupDetail !== undefined)
      ? { cleanupPending: true } : {}),
    ...(job.capture.diagnostics() === undefined ? {} : { outputDiagnostics: job.capture.diagnostics() }),
    ...(job.retained === undefined ? {} : { retained: job.retained }),
    ...(job.retentionFailure === undefined ? {} : { retentionFailure: job.retentionFailure }),
  }
  registerRetainedOutput(result, execOutputReader([stdout, stderr]))
  return result
}

import type { SessionTool } from '@ih-neo/contracts'

export const MANAGED_COMMAND_TOOL_NAME: 'run_command'
export const DEFAULT_TIMEOUT_MS: number
export const MAX_TIMEOUT_MS: number
export const MIN_TIMEOUT_MS: number
export const MAX_COMMAND_CHARS: number
export const MAX_OUTPUT_BYTES: number
export const MAX_SPILL_BYTES: number
export const OUTPUT_RETENTION_MS: number
export const MAX_RETAINED_RUNS: number
export const RUN_COMMAND_DESCRIPTION: string

export interface ManagedCommandOptions {
  readonly workspace: string
  readonly identity: { readonly dev: bigint; readonly ino: bigint }
  readonly assertWorkspace?: () => Promise<void>
  readonly outputDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
}
export interface ManagedCommandRequest { readonly command: string; readonly timeoutMs?: number }
export type ManagedCommandStatus = 'completed' | 'timed-out' | 'cancelled' | 'cancelled-before-spawn' | 'spawn-failed' | 'cleanup-unconfirmed'
export interface ManagedCommandReceipt {
  readonly status: ManagedCommandStatus
  readonly errorCode?: string
  readonly spawnErrorCode?: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly durationMs: number
  readonly cwd: string
  readonly stdout: string
  readonly stderr: string
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly stdoutBytes: number
  readonly stderrBytes: number
  readonly cleanupConfirmed: boolean | null
  readonly timeoutMs: number
  readonly authority: 'host-user'
  /** Fixed environment policy, not a report of login state or successful launch. */
  readonly environmentMode: 'managed-minimal'
  readonly sandbox: false
  readonly outputError?: true
  readonly outputFiles?: Readonly<{ stdout?: string; stderr?: string; truncated?: true }>
}
export function validateManagedCommandRequest(args: unknown): Readonly<Required<ManagedCommandRequest>>
export function runManagedCommand(args: unknown, options: ManagedCommandOptions & { readonly signal?: AbortSignal }): Promise<ManagedCommandReceipt>
export function managedCommandTool(options: ManagedCommandOptions): SessionTool

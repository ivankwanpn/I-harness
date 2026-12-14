import type { ProviderCommand } from "@i-harness/desktop-gateway"
import type { PluginCommand } from "@i-harness/desktop-gateway"
import type { ModelReviewTarget } from "@i-harness/desktop-gateway/src/model-review-contract.ts"
import type { ForkOperationV2, ForkPrepareRequestV2, ImageInput, ResendNewInput, ResumeSelectedInputs, SessionDashboardResult, SessionModelSelection, StartNewTurnInput } from "@i-harness/sdk"
import type { AgentDefaults } from "@i-harness/desktop-gateway"
import type { SubagentSettingsCommand } from "@i-harness/desktop-gateway"
import type { HookSettingsCommand } from "@i-harness/desktop-gateway"
import type { McpSettingsCommand } from "@i-harness/desktop-gateway"
import type { ResourceKind, ResourceAuthoringRequest } from "@i-harness/desktop-gateway"
import type { HookAuthoringRequest } from "@i-harness/desktop-gateway"
import type { ProjectFilesRequest } from "@i-harness/desktop-gateway"
import type { GlobalProviderRequest, GlobalPreferencesRequest } from "../main/global-provider-settings.ts"
import type { ExecutionRequest } from "@i-harness/desktop-gateway"
import type { AgentProcessesRequest } from "@i-harness/desktop-gateway"
import type { DiagnosticsRequest } from "@i-harness/desktop-gateway"
import type { NotificationHistoryRequest } from "../main/notification-history.ts"
import type { MemoryAuthoringRequest } from "@i-harness/desktop-gateway"
import type { DraftRequest } from "./attachment-drafts.ts"
import type { ForkPrepareRequest, ForkOperation } from '@i-harness/sdk/fork'
import type { ContextSubsystemRequest } from "@i-harness/desktop-gateway"
/** Channel names shared by preload and main; nothing else crosses the bridge. */
export const DESKTOP_REQUEST_CHANNEL = "ih-desktop:request"
export const DESKTOP_EVENT_CHANNEL = "ih-desktop:event"
export type TerminalShellChoice = "auto" | "git-bash" | "pwsh" | "powershell" | "cmd" | "bash" | "zsh" | "sh"
/** A saved opening snapshot verifies stored rows but has no live activity. */
export type DesktopSessionDashboard = SessionDashboardResult & { committedOnly?: true }

export type DesktopRequest =
  | import("./result-pages.ts").ResultReadRequest
  | import("./runtime-diagnostics.ts").RuntimeDiagnosticsRequest
  | import("./runtime-diagnostics.ts").GlobalRetryRequest
  | import("./runtime-diagnostics.ts").GlobalModelWaitRequest
  | { kind: "desktop/usage/query"; query: import("@i-harness/usage-stats/observation-snapshot").ObservationQuery }
  | { kind: "desktop/usage/pricing"; price: import("@i-harness/usage-stats/types").UsagePrice }
  | import("@i-harness/desktop-gateway").WslSettingsRequest
  | ContextSubsystemRequest
  | ProjectFilesRequest | ResourceAuthoringRequest | HookAuthoringRequest | MemoryAuthoringRequest | GlobalProviderRequest | GlobalPreferencesRequest | NotificationHistoryRequest | DraftRequest | ExecutionRequest | AgentProcessesRequest | DiagnosticsRequest
  | import("./coding-plans.ts").CodingPlansRequest
  | { kind: "desktop/session/batch"; workspaceId: string; command: import("@i-harness/desktop-gateway").SessionBatchCommand; confirmed?: true }
  | { kind: "desktop/approval-rules/state"; workspaceId: string }
  | { kind: "desktop/approval-rules/revoke"; workspaceId: string; ruleId: string }
  | { kind: "desktop/approval-rules/add"; workspaceId: string; requestId: string; sessionId: string; remember: import("@i-harness/desktop-gateway/src/approval-rules.ts").RememberApprovalOptions }
  | { kind: "desktop/about/info" | "desktop/about/copy" }
  | { kind: "desktop/notifications/target"; workspaceId: string; sessionId: string }
  | { kind: "desktop/context/search"; workspaceId: string; sessionId?: string; projectId?: string; query: string; contextKind: "files" | "sessions"; offset: number }
  | { kind: "desktop/context/read"; workspaceId: string; sessionId?: string; projectId?: string; reference: import("@i-harness/desktop-gateway/src/context-picker.ts").ContextReference }
  | { kind: "projects/list" }
  | { kind: "projects/save"; input: import("../main/projects.ts").ProjectInput }
  | { kind: "projects/appearance"; id: string; expectedUpdatedAt: string; pinned?: boolean; color?: import("./project-colors.ts").ProjectColor }
  | { kind: "projects/remove"; id: string }
  | { kind: "workspace/reveal"; workspaceId: string }
  | { kind: "desktop/session/navigation/state"; workspaceId: string; includeCoverage?: true }
  | { kind: "desktop/session/project/bind"; workspaceId: string; sessionId: string; projectId?: string }
  | { kind: "desktop/session/project/state"; workspaceId: string; sessionId: string }
  | { kind: "desktop/session/input/submit"; workspaceId: string; sessionId: string; text: string; delivery: "queue" | "steer"; context?: string; images?: ImageInput[]; clientToken?: string }
  | { kind: "desktop/session/input/state"; workspaceId: string; sessionId: string }
  | ({ kind: "desktop/session/input/resume-selected"; workspaceId: string } & ResumeSelectedInputs)
  | ({ kind: "desktop/session/input/start-new-turn"; workspaceId: string } & StartNewTurnInput)
  | ({ kind: "desktop/session/input/resend-new-input"; workspaceId: string } & ResendNewInput)
  | { kind: "desktop/session/input/cancel" | "desktop/session/input/stop"; workspaceId: string; sessionId: string; inputId: string }
  | { kind: "desktop/agent-shell/state"; workspaceId: string }
  | { kind: "desktop/agent-shell/configure"; workspaceId: string; patch: { shell: import("@i-harness/desktop-gateway/src/agent-shell.ts").AgentShellOption["id"] } }
  | { kind: "desktop/session/workflow/read"; workspaceId: string; sessionId: string }
  | { kind: "desktop/session/workflow/mutate"; workspaceId: string; sessionId: string; command: import("@i-harness/desktop-gateway/src/workflow.ts").WorkflowCommand }
  | { kind: "desktop/session/job/output"; workspaceId: string; sessionId: string; id: string }
  | { kind: "workspace/files/pick"; workspaceId: string }
  | { kind: "workspace/attachments/pick"; workspaceId: string; allowImages: boolean }
  | { kind: "desktop/resources/suggestions"; workspaceId: string; query: string }
  | { kind: "desktop/resources/list"; workspaceId: string; resourceKind: ResourceKind; query: string; offset: number; includeShadowed?: boolean }
  | { kind: "desktop/resources/read"; workspaceId: string; resourceKind: ResourceKind; name: string; source?: "workspace" | "global" | "plugin"; pluginId?: string }
  | { kind: "desktop/mcp/state" | "desktop/mcp/refresh"; workspaceId: string }
  | { kind: "desktop/mcp/mutate"; workspaceId: string; command: McpSettingsCommand }
  | { kind: "desktop/hooks/state" | "desktop/hooks/refresh"; workspaceId: string }
  | { kind: "desktop/hooks/mutate"; workspaceId: string; command: HookSettingsCommand }
  | { kind: "desktop/workspace/repair"; workspaceId: string }
| { kind: "desktop/subagents/state"; workspaceId: string }
  | { kind: "desktop/subagents/mutate"; workspaceId: string; command: SubagentSettingsCommand }
  | { kind: "desktop/session/subagents/list"; workspaceId: string; sessionId: string }
  | { kind: "desktop/session/subagents/history"; workspaceId: string; sessionId: string; childSessionId: string; afterSeq?: number; limit?: number }
  | { kind: "desktop/session/subagents/result"; workspaceId: string; sessionId: string; childSessionId: string; offset?: number; maxBytes?: number; resultRevision?: string; refId?: string; refRevision?: string }
  | { kind: "desktop/session/subagents/control"; workspaceId: string; sessionId: string; childSessionId: string; action: "followup" | "message" | "interrupt" | "close"; text?: string }
  | { kind: 'desktop/surface/subscribe'; workspaceId:string; surface:'execution'; sessionId:string }
  | { kind:'desktop/surface/snapshot';workspaceId:string;subscriptionId:string;epoch:string;offset?:number;limit?:number }
  | {kind:'desktop/surface/unsubscribe';workspaceId:string;subscriptionId:string}
  | { kind: 'desktop/instructions/state' | 'desktop/instructions/refresh' | 'desktop/instructions/subscribe'; workspaceId: string; sessionId: string; childSessionId?: string }
  | { kind: 'desktop/instructions/unsubscribe'; workspaceId: string; subscriptionId: string }
  | { kind: 'desktop/instructions/settings'; workspaceId: string }
  | { kind: 'desktop/instructions/configure'; workspaceId: string; patch: { enabled?: boolean; maxBytes?: number; globalSources?: string[] } }
  | { kind: "desktop/agent-settings/state"; workspaceId: string }
  | { kind: "desktop/agent-settings/configure"; workspaceId: string; patch: Partial<AgentDefaults> }
  | { kind: "browser/list" | "browser/open" | "browser/hide"; workspaceId: string }
  | { kind: "browser/close"; workspaceId: string; id: string }
  | { kind: "browser/navigate"; workspaceId: string; id: string; url: string }
  | { kind: "browser/action"; workspaceId: string; id: string; action: "back" | "forward" | "reload" | "stop" }
  | { kind: "browser/show"; workspaceId: string; id: string; bounds: { x: number; y: number; width: number; height: number } }
  | { kind: "desktop/terminal/list" | "desktop/terminal/open"; workspaceId: string }
  | { kind: "desktop/terminal/options"; workspaceId?: string }
  | { kind: "desktop/terminal/close"; workspaceId: string; id: string }
  | { kind: "desktop/terminal/read"; workspaceId: string; id: string; offset: number }
  | { kind: "desktop/terminal/write"; workspaceId: string; id: string; data: string }
  | { kind: "desktop/terminal/resize"; workspaceId: string; id: string; cols: number; rows: number }
  | { kind: "desktop/schedule/list"; workspaceId: string; sessionId: string }
  | { kind: "desktop/schedule/create"; workspaceId: string; sessionId: string; command: { prompt: string; after_seconds?: number; at?: string; every_seconds?: number } }
  | { kind: "desktop/schedule/delete"; workspaceId: string; sessionId: string; id: string }
  | { kind: "desktop/session/work-state"; workspaceId: string; sessionId: string }
  | { kind: "desktop/session/reload"; workspaceId: string; sessionId: string }
| { kind: "desktop/session/force-stop"; workspaceId: string; sessionId: string }
  | { kind: "desktop/session/todo/write"; workspaceId: string; sessionId: string; input: import("@i-harness/desktop-gateway/src/work-state.ts").DesktopTodoWriteInput }
  | { kind: "desktop/plugins/state" | "desktop/plugins/commands" | "desktop/plugins/refresh"; workspaceId: string }
  | { kind: "desktop/plugins/mutate"; workspaceId: string; command: PluginCommand }
  | { kind: "desktop/rewind/points"; workspaceId: string; sessionId: string }
  | { kind: "desktop/rewind/plan"; workspaceId: string; sessionId: string; target: number; mode: "all" | "files" | "conversation" }
  | { kind: "desktop/rewind/execute"; workspaceId: string; sessionId: string; target: number; mode: "all" | "files" | "conversation"; fingerprint: string }
  | { kind: "desktop/session/archived"; workspaceId: string; includeCoverage?: true }
  | { kind: 'desktop/session/fork/prepare'; workspaceId: string; request: ForkPrepareRequest }
  | { kind: 'desktop/session/fork/begin' | 'desktop/session/fork/retry'; workspaceId: string; operation: ForkOperation; proof?: string }
  | { kind: 'desktop/session/fork/capabilities'; workspaceId: string }
  | { kind: 'desktop/session/fork/results/prepare'; workspaceId: string; request: ForkPrepareRequestV2 }
  | { kind: 'desktop/session/fork/results/begin' | 'desktop/session/fork/results/retry'; workspaceId: string; operation: ForkOperationV2; proof?: string }
  | { kind: "desktop/session/manage"; workspaceId: string; sessionId: string; action: "rename" | "archive" | "restore" | "pin" | "unpin" | "read" | "unread"; title?: string }
  | { kind: "session/model/set"; workspaceId: string; sessionId: string; selection: SessionModelSelection }
  | { kind: "desktop/provider/directory"; workspaceId: string }
  | { kind: "desktop/provider/probe"; workspaceId: string; id: string; token: string }
  | { kind: "desktop/provider/probe/cancel"; workspaceId: string; token: string }
  | { kind: "desktop/provider/mutate"; workspaceId: string; command: ProviderCommand }
  | { kind: "window/control"; action: "minimize" | "toggle-maximize" | "close" }
  | { kind: "window/state" }
  | { kind: "window/reset-bounds" | "desktop/local/state" }
  | { kind: "desktop/local/configure"; notifications?: boolean; notificationRule?: import("./notification-preferences.ts").NotificationRuleChange; locale?: "zh-TW" | "en"; terminalShell?: TerminalShellChoice; terminalFontFamily?: string; followupDelivery?: "queue" | "steer" }
  | { kind: "desktop/session/search"; workspaceId: string; query: string; sessionId?: string; limit?: number }
  | { kind: "desktop/session/compact"; workspaceId: string; sessionId: string; instructions?: string; operationId?: string }
  | { kind: "desktop/session/compact/cancel"; workspaceId: string; sessionId: string; operationId: string }
  | { kind: "desktop/memory/state" | "desktop/memory/summary"; workspaceId: string }
  | { kind: "desktop/memory/configure"; workspaceId: string; enabled: boolean }
  | { kind: "desktop/memory/list"; workspaceId: string; limit?: number }
  | { kind: "desktop/memory/search"; workspaceId: string; query: string; limit?: number }
  | { kind: "desktop/memory/read" | "desktop/memory/forget"; workspaceId: string; id: string }
  | { kind: "desktop/memory/note"; workspaceId: string; title: string; text: string }
  | { kind: "workspace/open"; path: string }
  | { kind: "workspace/pick" }
  | { kind: "workspace/list" }
  | { kind: "workspace/sandbox/state"; workspaceId: string }
  | { kind: "desktop/capabilities"; workspaceId: string }
  | { kind: "desktop/runtime/status"; workspaceId: string }
  | { kind: "desktop/runtime/host-status" }
  | { kind: "desktop/runtime/recover"; workspaceId: string }
  | { kind: "session/list"; workspaceId: string }
  | { kind: "session/dashboard"; workspaceId: string; opening?: true }
  | { kind: "session/create"; workspaceId: string; projectId?: string; clientToken?: string; worktree?: import("./worktrees.ts").WorktreeSelection }
  | { kind: "desktop/worktrees/list"; workspaceId: string; projectId: string }
  | { kind: "desktop/worktrees/state"; workspaceId: string }
  | { kind: "desktop/worktrees/offer"; workspaceId: string; projectId: string; offered: boolean }
  | { kind: "desktop/worktrees/relink"; workspaceId: string }
  | { kind: "session/history"; workspaceId: string; sessionId: string; afterSeq: number; beforeSeq?: number; limit: number }
| { kind: "desktop/session/open"; workspaceId: string; sessionId: string }
| { kind: "desktop/session/warm"; workspaceId: string; sessionId: string }
  | { kind: "session/prompt"; workspaceId: string; sessionId: string; prompt: string; context?: string; images?: ImageInput[]; clientToken?: string }
  | { kind: "session/cancel"; workspaceId: string; sessionId: string }
  | { kind: "session/queue"; workspaceId: string; sessionId: string }
  | { kind: "session/queue/cancel"; workspaceId: string; sessionId: string; id: string }
  | { kind: "session/tasks"; workspaceId: string; sessionId: string }
  | { kind: "session/tasks/cancel"; workspaceId: string; sessionId: string; id: string }
  | { kind: "session/model/state"; workspaceId: string; sessionId: string }
  | { kind: "session/context"; workspaceId: string; sessionId: string }
  | { kind: "desktop/interaction/pending"; workspaceId: string; sessionId?: string }
  | {
      kind: "desktop/interaction/reply"
      workspaceId: string
      requestId: string
      sessionId: string
      decision: { kind: "approval"; approved: boolean; remember?: import("@i-harness/desktop-gateway/src/approval-rules.ts").RememberApprovalOptions } | { kind: "question"; answer: string } | { kind: "question"; deferred: true }
    }
  | { kind: "desktop/review/changes"; workspaceId: string }
  | ({ workspaceId: string; projectId: string; sessionId?: string } & (
      | { kind: "desktop/model-review/prepare"; target: ModelReviewTarget }
      | { kind: "desktop/model-review/list" }
      | { kind: "desktop/model-review/start" | "desktop/model-review/read" | "desktop/model-review/compare" | "desktop/model-review/cancel"; id: string }
    ))
  | { kind: "desktop/review/diff"; workspaceId: string; path: string; maxBytes?: number }
  | { kind: "desktop/review/file"; workspaceId: string; path: string; maxBytes?: number }
  | { kind: "desktop/review/file/save"; workspaceId: string; path: string; text: string; expectedRevision: string }
  | { kind: "desktop/review/stage" | "desktop/review/unstage"; workspaceId: string; path: string }
  | { kind: "desktop/review/commit"; workspaceId: string; message: string }

/** Every gateway notification the Desktop forwards to the renderer. Kept as a
 * named union + a runtime array so the forwarder is a lookup, not a hand-written
 * `!==` chain: the chain and the union had to be edited together and a missed
 * name was silently dropped. The exhaustiveness assertion at the bottom of this
 * block makes a new member fail typecheck until it is listed. */
export type DesktopNotificationMethod =
  | "session/event"
  | "session/status"
  | "session/execution-state"
  | "desktop/interaction/request"
  | "desktop/interaction/closed"
  | "desktop/workflow/changed"
  | "desktop/session/navigation/changed"
  | "desktop/session/subagents/changed"
  | "desktop/usage/recording-warning"
  | "desktop/context/diagnostic"
  | "desktop/tasks/projection"
  | "desktop/approval-rules/changed"
  | "desktop/instructions/changed"
  | "desktop/surface/changed"

export const DESKTOP_NOTIFICATION_METHODS = [
  "session/event",
  "session/status",
  "session/execution-state",
  "desktop/interaction/request",
  "desktop/interaction/closed",
  "desktop/workflow/changed",
  "desktop/session/navigation/changed",
  "desktop/session/subagents/changed",
  "desktop/usage/recording-warning",
  "desktop/context/diagnostic",
  "desktop/tasks/projection",
  "desktop/approval-rules/changed",
  "desktop/instructions/changed",
  "desktop/surface/changed",
] as const satisfies readonly DesktopNotificationMethod[]

type UnforwardedNotification = Exclude<DesktopNotificationMethod, (typeof DESKTOP_NOTIFICATION_METHODS)[number]>
const _everyNotificationIsForwarded: UnforwardedNotification extends never ? true : never = true
void _everyNotificationIsForwarded

export type WorkspaceConnection = "online" | "offline" | "connecting" | "reconnecting" | "idle"

export interface DesktopHostStatus {
  process: "standby" | "running" | "stopping"
  pid?: number
  scopes: { workspaceId: string; connection: WorkspaceConnection }[]
}

export interface NotificationOpenTarget {
  workspaceId: string
  sessionId: string
  id: string
}

export type DesktopEvent =
  | { kind: "runtime/host-changed" }
  | {kind:"sdk/ready";workspaceId:string;runtimeGeneration:number;method:"sdk/ready";params?:never}
  | {kind:"sdk/idle";workspaceId:string;runtimeGeneration:number;method:"sdk/idle";params?:never}
  | { kind: "runtime/diagnostic"; entry: import("./runtime-diagnostics.ts").RuntimeDiagnosticEntry }
  | ({ kind: "runtime/activity" } & import("./runtime-diagnostics.ts").RuntimeActivity)
  | { kind: "window/state"; maximized: boolean; visible?: boolean }
  | ({ kind: "notifications/open" } & NotificationOpenTarget)
  | { kind: "notifications/changed" }
  | {
      kind: "sdk/notification"
      workspaceId: string
      method: DesktopNotificationMethod
      params: unknown
    }
  | { kind: "sdk/disconnected"; workspaceId: string; message: string; close?: import("./runtime-diagnostics.ts").RuntimeDiagnosticEntry["close"] }

export interface DesktopBridge {
  request(request: DesktopRequest): Promise<unknown>
  onEvent(listener: (event: DesktopEvent) => void): () => void
}

/**
 * @ih-neo/codex-subscription — Neo-owned safe OpenAI Codex subscription account service.
 *
 * Exposes safe account/usage state, device login lifecycle, token refresh,
 * local/remote sign-out and a short-lived authorize() capability for model
 * transport. Legacy reset-card redemption and model-catalog mutation endpoints
 * are intentionally omitted.
 */
export { createCodexSubscription, createCodexManagement } from "./codex-subscription.ts"
export { CodexSubscriptionError } from "./errors.ts"
export type {
  CodexAuthorizeResult,
  CodexCredit,
  CodexCreditBalance,
  CodexLogin,
  CodexManagement,
  CodexManagementOptions,
  CodexSubscription,
  CodexSubscriptionDependencies,
  CodexSubscriptionOptions,
  CodexSubscriptionState,
  CodexSubscriptionStatus,
  CodexUsageWindow,
  OpenAiManagementState,
} from "./types.ts"

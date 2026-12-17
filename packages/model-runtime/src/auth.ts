import {
  createProviderAuthResolver,
  type ProviderAuthResolver,
} from "@ih-neo/credential-refs"
import type { CodexSubscriptionAdapter, CreateModelRuntimeOptions } from "./types.ts"

export function createRuntimeAuth(
  options: Pick<CreateModelRuntimeOptions, "auth" | "credentials" | "codex">,
): ProviderAuthResolver {
  const baseAuth = options.auth ?? createProviderAuthResolver(options.credentials)
  return {
    async describe(ref) {
      if (ref.kind !== "oauth-account-ref") return baseAuth.describe(ref)
      const account = await options.codex?.state()
      return {
        configured: account?.accountId === ref.accountId && account?.status === "connected",
        source: "oauth",
        writable: false,
      }
    },
    async resolve(ref, context) {
      if (ref.kind !== "oauth-account-ref") return baseAuth.resolve(ref, context)
      if (!options.codex) return undefined
      const token = await options.codex.token(ref.accountId, context.signal)
      return {
        kind: "bearer",
        accessToken: token.accessToken,
        ...(token.authEpoch ? { authEpoch: token.authEpoch } : {}),
      }
    },
  }
}

export type { CodexSubscriptionAdapter }

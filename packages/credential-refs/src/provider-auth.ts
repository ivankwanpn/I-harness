/**
 * Provider-facing auth projection over a credential store.
 *
 * Only API-key refs are backed by the store. Ambient auth is delegated to the
 * host/client environment and OAuth account refs belong to the subscription
 * owner; this resolver reports their safe status but never resolves an OAuth
 * token from the credential file.
 */
import type {
  CredentialStore,
  ProviderAuthRef,
  ProviderAuthResolver,
  ProviderAuthResolverContext,
  ResolvedProviderAuth,
} from "./types.ts"

export function createProviderAuthResolver(store: CredentialStore): ProviderAuthResolver {
  return {
    async describe(ref) {
      if (ref.kind === "ambient") return { configured: true, source: "ambient", writable: false }
      if (ref.kind === "oauth-account-ref") return { configured: false, source: "oauth", writable: false }
      return store.describe([ref.ref])[ref.ref]!
    },
    async resolve(ref: ProviderAuthRef, _context: ProviderAuthResolverContext): Promise<ResolvedProviderAuth | undefined> {
      if (ref.kind === "ambient") return { kind: "ambient" }
      if (ref.kind === "oauth-account-ref") return undefined
      const value = store.resolve(ref.ref)
      return value === undefined ? undefined : { kind: "api-key", value }
    },
  }
}

/**
 * @ih-neo/credential-refs — durable credential references with redacted
 * describe output, environment-over-file precedence and atomic private
 * persistence. This package owns no OAuth account flow, UI, provider catalog
 * or settings schema.
 */
export { CredentialRefError, CredentialShadowedError } from "./errors.ts"
export { createCredentialStore } from "./store.ts"
export { createProviderAuthResolver } from "./provider-auth.ts"
export type {
  CredentialDocument,
  CredentialInfo,
  CredentialSource,
  CredentialStore,
  CredentialStoreOptions,
  ProviderAuthRef,
  ProviderAuthResolver,
  ProviderAuthResolverContext,
  ResolvedProviderAuth,
} from "./types.ts"

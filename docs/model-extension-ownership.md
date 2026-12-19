# Model extension ownership boundary refactor

Post-rc4 whole-project coupling remediation. Baseline7d0c421f8.

## Problem

Native protocol strategies introduced for rc4 lived in generic contracts/core/config/runtime/ih-text-model bridge. Core matched provider mode strings and built client-search schema or executed host lookup; generic text-model bridge owned OpenAI client-search loop, replay shape rewriting and provider-kind continuation selection. Adding a provider thus required editing generic layers, against AGENTS.md.

## Implemented neutral boundary

- contracts exports ModelExtensionCapability (opaque string), ModelExtensionOptions (adapter-owned bind options), ModelExtensionRequest {capability,payload}, ModelExtensionLookup authorized ToolDefinition callback, adapter-published ModelExtensionPort.bind(candidates,lookup,options?). Core SessionOptions selects opaque modelExtension.capability and forwards optional options only to the selected port; no provider enum/name/schema in contracts or core. Portable ModelBody/ModelInput no longer carry or project provider-live native request fields.
- core selects adapter-published port by opaque capability match, mounts only authorized nativeCandidates, filters lookup to those names, calls port.bind, validates returned capability matches. No client-search schema construction, mode branch, or provider wire mechanics in core.
- OpenAI Responses and Anthropic adapters own extension modules/bind encoding, continuation predicates and client-search follow-up loop through their own raw clients. Providers no longer share one cross-provider public config mode union at runtime ownership boundary.
- Adapter port catalogues publish only their exported canonical capability names. rc4 mode-string aliases are no longer published or accepted as neutral capabilities. Programmatic bind options (`programmaticOnly`, `explicitDirect`) are validated by the owning adapter, encoded into its opaque extension payload, and translated to outgoing wire; core never interprets them.
- ih-text-model is generic transport/bridge: no client-search loop, provider continuation dialect branches, OpenAI replay rewrites or legacy request fields; it forwards adapter extension ports and opaque request extension unchanged. model-runtime bindings and binding wrappers forward only opaque `extensions` and `retainProviderContinuation`, not adapter-native capability props. meteredModel, ih-text-model and local-session wrappers forward opaque extension ports only; the former manual programmatic reattachment hack is removed.
- local-session host composition maps explicit legacy host `nativeToolSearch`/`nativeProgrammatic` requests to the owning adapter's canonical public capability through exported adapter constants and emits neutral `SessionOptions.modelExtension` (with host classification as opaque bind options). `selectModel` exposes the resolved adapter's first canonical extension capability as `modelExtension`; provider-config legacy keys remain adapter configuration input only.
- Provider-config was left unchanged after attempting helper dependency caused strict build issues; it still retains legacy mode vocabulary/validation. This is an explicit residual.
- Core/SessionOptions legacy `nativeToolSearch`/`nativeProgrammatic` fields and the `legacyProgrammatic` fallback are removed. Legacy request fields on model-wire and adapter client internals remain only at the adapter wire boundary for direct adapter tests/back-compat; production core reaches native flows solely through neutral extension ports.

## Evidence

- Direct root Node24 final cutover suite: contracts, model-wire, model-anthropic, model-openai-responses, ih-text-model, provider-config, model-runtime, model-usage, all core suites, local-session native client search / Anthropic server search / programmatic E2E / durable replay / provider-config wiring / tool-discovery / direct production composition cutover regression, neutrality, boundaries and adapter contract guard: 80 passed + 1 skipped, 978 tests passed, 1 skipped. Root tsc, check:boundaries (92 packages, 0 violations, 0 legacy debt) and import audit clean.
- The composition regression enters through real `localWorkspace` + `selectModel` with legacy host `nativeToolSearch`/`nativeProgrammatic` options and provider settings, asserts the resolved canonical adapter capability and `modelExtension` emission, and drives an actual local-session turn through the production HTTP adapter to verify hosted-tool-search / programmatic wire plus host classification (`explicitDirect`) arrive through the neutral extension port.
- Neutrality regression rejects provider names/modes/wire-schema terms in portable contracts and core, rejects `nativeToolSearch`/`nativeProgrammatic`/`legacyProgrammatic`/classification branches in core and portable contracts, and rejects legacy provider-live request fields plus client-search/provider dialect orchestration in ih-text-model.
- Import audit reports 92 workspace packages and 0 cycles; root tsc and check-boundaries clean.
- Added @ih-neo/contracts dependency to model-openai-responses/model-anthropic and lockfile locked offline.

## Residuals

Provider-config still recognizes vendor mode literals and adapter config/profile types still name legacy native settings (translated to ports/wire inside owning adapters). Adapter wire requests and provider continuation metadata keep their existing provider-native spellings. Local-session host options still accept legacy native aliases for compatibility, translating them before core into neutral capability plus opaque bind options. Test-only cross-package private/root helper imports, undeclared app devDeps, test SCC and commit-log-journal raw copy duplication remain whole-project backlog; see coupling audit findings.

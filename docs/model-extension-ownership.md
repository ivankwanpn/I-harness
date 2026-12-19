# Model extension ownership boundary refactor

Post-rc4 whole-project coupling remediation. Baseline7d0c421f8.

## Problem

Native protocol strategies introduced for rc4 lived in generic contracts/core/config/runtime/ih-text-model bridge. Core matched provider mode strings and built client-search schema or executed host lookup; generic text-model bridge owned OpenAI client-search loop, replay shape rewriting and provider-kind continuation selection. Adding a provider thus required editing generic layers, against AGENTS.md.

## Implemented neutral boundary

- contracts exports ModelExtensionCapability (opaque string), ModelExtensionRequest {capability,payload}, ModelExtensionLookup authorized ToolDefinition callback, adapter-published ModelExtensionPort.bind(candidates,lookup). Core SessionOptions selects opaque modelExtension.capability; no provider enum/name/schema in contracts or core.
- core selects adapter-published port by opaque capability match, mounts only authorized nativeCandidates, filters lookup to those names, calls port.bind, validates returned capability matches. No client-search schema construction, mode branch, or provider wire mechanics in core.
- OpenAI Responses and Anthropic adapters own extension modules/bind encoding, continuation predicates and client-search follow-up loop through their own raw clients. Providers no longer share one cross-provider public config mode union at runtime ownership boundary.
- ih-text-model is generic transport/bridge: removed client-search loop, provider continuation dialect branches and OpenAI replay rewrites; forwards adapter extension ports and opaque request extension. model-runtime and local-session host/composition wrappers forward adapter-attested capabilities generically (meteredModel separately forwards arbitrary attested capabilities).
- Provider-config was left unchanged after attempting helper dependency caused strict build issues; it still retains legacy mode vocabulary/validation. This is an explicit residual.
- Legacy programmaticOnly/explicitDirect core fallback retained for rc4 direct callers; should migrate/remove later; it is neutral payload forwarding of host-selected options rather than provider wire implementation.

## Evidence

- Direct root Node24 full affected suite: model-wire/model-anthropic/model-openai-responses/ih-text-model/provider-config/model-runtime/model-usage/contracts, core continuation/turn/event suites and local-session native search/programmatic/durable/provider wiring/tool-discovery + neutrality/boundaries: 77 files / 871 tests pass after updating stale tool-discovery fixture to opaque port.
- Neutrality regression rejects provider names/modes/wire-schema terms in portable contracts and core; rejects client-search/provider dialect orchestration in ih-text-model.
- Whole-project imports:91 packages/534 edges/all package access/0 undeclared/0 cycles; root tsc and check-boundaries clean.
- Added @ih-neo/contracts dependency to model-openai-responses/model-anthropic and lockfile locked offline.

## Residuals

Provider-config still recognizes vendor mode literals. New legacy aliases need eventual removal. Test-only cross-package private/root helper imports, undeclared app devDeps, test SCC and commit-log-journal raw copy duplication remain whole-project backlog; see coupling audit findings.

# @ih-neo/ptc-protocol

This package defines the host and guest contract for programmatic tool calling. It provides strict JSON validation, SDK generation, and a broker for a single program. Each subsequent program gets its own broker even when the same execution scope stays alive. The host supplies authorization and handlers. QuickJS is packaged separately.

## Public surface

| Module | Exports |
| --- | --- |
| `json.ts` | `PtcJsonValue`, `PtcJsonObject`, `PtcDataLimits`, `PtcValidationError`, `parseJsonValue`, `parseJsonObject`, `mergeDataLimits`, `isWellFormedUnicode`, `jsonUtf8ByteLength` |
| `protocol.ts` | `PTC_PROTOCOL_VERSION = 1`, frame types, `TOOL_ERROR_CODES`, `PtcLimits`, `DEFAULT_PTC_LIMITS`, `mergeLimits`, `parseProtocolFrame`, `parseGuestFrame`, `parseHostFrame`, `encodeFrame`, `decodeFrame`, canonical name/id/reason predicates |
| `tool.ts` | `PtcToolDescriptor`, `PtcJsonSchema` subset, `parseJsonSchema`, `parseToolDescriptor`, `parseToolDescriptors`, `validateToolArguments`, `validateToolOutput`, `validateValueAgainstSchema` |
| `sdk.ts` | `generateGuestSdk(descriptors) -> { javascript, typescript }`, `PtcToolCallError`, guest bridge/request types |
| `broker.ts` | `PtcRunBroker`, `createRunBroker`, `PtcRunBrokerOptions`, `PtcCallRecord`, `PtcCallOutcome`, `PtcRunResult`, guest frame receipts, `projectReplay` |

Everything is exported from `@ih-neo/ptc-protocol`. Source imports use `.ts`
extensions; `tsconfig.build.json` emits JavaScript and declarations into
`dist/`, which is the packed public entry.

```sh
cd packages/ptc-protocol
pnpm test                 # node --test test/*.test.mjs (Node >= 24; also passes on local Node 22.23)
pnpm run build            # tsc -p tsconfig.build.json
```

## Versioned wire protocol

Every frame has `protocol: 1` and a `type`. Unknown protocol versions, unknown
types, unknown fields, missing fields and direction mismatches are rejected.
The transport is deliberately unspecified. `encodeFrame` returns canonical
JSON text; `decodeFrame` accepts UTF-8 text/bytes, rejects invalid UTF-8 and
malformed JSON, and returns validated copied data.

Guest → host (`parseGuestFrame`):

| Type | Fields | Meaning |
| --- | --- | --- |
| `ready` | `protocol, type` | Optional once-per-run SDK readiness announcement. It makes no capability claims. |
| `call` | `protocol, type, callId, tool, args?` | Request one concrete tool invocation. `args` is an optional JSON object; omitted means `{}`. |
| `complete` | `protocol, type, value` | Guest program finished with one structured JSON value. Closes admission immediately. |
| `fail` | `protocol, type, error` | Guest program failed with `{ code, message }`. Closes admission immediately. |

Host → guest (`parseHostFrame`):

| Type | Fields | Meaning |
| --- | --- | --- |
| `start` | `protocol, type, runId` | Start a run. |
| `call-result` | `protocol, type, callId, status: "success", value` | Authoritative successful result. |
| `call-result` | `protocol, type, callId, status: "error", error: { code, message, toolCode? }` | `code` is one of `TOOL_ERROR_CODES`. Host responses with `tool-error` or `denied` may also carry an application code. |
| `cancel` | `protocol, type, callId, reason` | Ask the guest to stop waiting for one call. Cancellation is not rollback. |
| `revoke` | `protocol, type, reason` | Close the run and abort outstanding calls. |

Canonical formats are intentionally narrow:

- tool names: `/^[a-z][a-z0-9_]{0,63}$/`, excluding `constructor`, `prototype`, `__proto__`
- `runId` / `callId`: `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/`
- error `code` / cancel or revoke `reason`: `/^[a-z][a-z0-9_-]{0,47}$/`
- error `message`: non-empty, well-formed Unicode, within the string limit

### Limits (exact, host-owned, no truncation)

`DEFAULT_PTC_LIMITS`:

| Limit | Default | Applies to |
| --- | --- | --- |
| `maxCalls` | 32 | Admitted call requests in one run, including calls later denied. Invalid/unknown/duplicate/late requests do not consume admission. |
| `maxFrameBytes` | 262144 | UTF-8 bytes of one encoded protocol frame. Checked before parsing wire bytes and after normalizing object input. |
| `maxOutputBytes` | 131072 | UTF-8 bytes of the JSON encoding of call `args`, tool success `value`, guest `complete.value`, or host call-result success `value`. |
| `maxStructuredDepth` | 32 | Maximum nesting below the root (root is depth 0). |
| `maxStructuredKeys` | 2048 | Total object keys plus array elements in one value. |
| `maxStructuredStringLength` | 32768 | UTF-16 code units in one string value, object key or error message. |

Wall/CPU deadlines are not protocol-owned. A later runtime must enforce them
externally and call `revoke(reason, { abandonInFlight: true })` when it stops
waiting. `mergeLimits` rejects unknown keys and non-integer/non-positive
values. Exceeding a limit throws `PtcValidationError` (`LIMIT_EXCEEDED` or
`INVALID_LIMIT`) or rejects the frame; data is never trimmed.

### Structured JSON rules

`parseJsonValue` and frame validation copy values into fresh null-prototype
objects and arrays. They reject:

- non-finite numbers (`NaN`, `±Infinity`), `undefined`, bigint, function and symbol values
- cycles (shared acyclic references are copied), sparse arrays, arrays with extra properties or symbol keys
- non-plain prototypes (`Date`, `Map`, class instances), accessor properties, non-enumerable data properties and symbol keys
- keys `__proto__`, `constructor`, `prototype` at any depth
- lone UTF-16 surrogates in strings, keys or error messages (well-formed Unicode and astral emoji are accepted)

`-0` is copied as `0`. Decoding uses strict UTF-8 and `JSON.parse`, followed by
the structural validator; duplicate JSON object names in raw text are not
separately detected (last value wins before validation) — a future transport
adapter that needs that must reject them before `decodeFrame`. Passing live
guest realm proxies to these functions is outside the trust model.

## Trusted tool descriptors and schema subset

`parseToolDescriptor` accepts only these fields, all required except
`outputSchema`:

```ts
interface PtcToolDescriptor {
  name: string                    // canonical tool name
  description: string             // non-empty human text, <= 4096 code units
  effect: 'read' | 'write' | 'execute' | 'unclassified'
  concurrencySafe: boolean        // explicit host metadata; never inferred
  inputSchema: PtcObjectSchema    // tool arguments are always an object
  outputSchema?: PtcJsonSchema
}
```

`effect` and `concurrencySafe` are host-only policy metadata. They stay on
`PtcCallRecord` and in `PtcCallRequest.descriptor`, and are not emitted into
the guest SDK. `unclassified` must be treated conservatively by host policy.

Supported JSON Schema subset:

- `type`: `object`, `array`, `string`, `number`, `integer`, `boolean`, `null` (one string type only)
- object: `properties`, `required`, `additionalProperties` (boolean only). **Omitted `additionalProperties` means `false`.** `required` entries must name declared properties.
- array: required `items`, optional `minItems`, `maxItems`
- Strings accept `minLength` and `maxLength` in UTF-16 code units and an optional list of distinct strings in `enum`. The only accepted patterns are the two built-in identifier formats and the nonblank format.
- `anyOf` accepts one to 32 supported alternatives. An explicit null alternative is preserved for nullable fields.
- number/integer: finite `minimum`, `maximum`
- boolean/null: no other keywords

Unknown keywords (for example `format`, `oneOf`, `$ref`,
`patternProperties`) are rejected. Parameter names must match
`/^[A-Za-z_][A-Za-z0-9_]{0,63}$/` and may not be dangerous prototype names.
Schemas are checked for cycles and bounded depth. `validateToolArguments`
deep-copies and validates concrete args; `validateToolOutput` deep-copies a
handler result and enforces the optional output schema. There is no implicit
coercion or default injection.

## Generated guest SDK

`generateGuestSdk(trustedDescriptors)` validates descriptors and returns:

- `javascript`: a self-contained expression that evaluates to `createPtcTools(sendCall)`.
  The only host capability passed in is the injected async `sendCall(request)` callback.
  `request` is `{ callId, tool, args }` with a fresh copied args object; the callback
  must resolve to a host `call-result` frame.
- `typescript`: `PtcGuestBridge`, `PtcTools` declarations with JSDoc and closed object
  input/result types. It references types from `@ih-neo/ptc-protocol`.

The returned tools object has a null prototype and is frozen. Tool names are
validated and embedded as JSON string literals; descriptions are emitted only
as escaped JSDoc (`*/` neutralized) in the TypeScript declaration and not in
the JavaScript. No tool function, host object or host function is injected
except `sendCall`.

Each generated async tool function:

1. Deep-copies `args` through strict guest JSON (`undefined` becomes an empty
   object; non-object args and non-JSON values/prototype dangers throw
   `PtcToolCallError` with code `invalid-argument`) before invoking `sendCall`.
2. Allocates a per-instance id `c1`, `c2`, … so concurrent promises have
   distinct ids.
3. Checks the returned result belongs to that id. `success` copies `value`
   through strict guest JSON before returning it; `error` throws
   `PtcToolCallError` with `{ code, message, tool, callId, toolCode? }`. Malformed
   responses map to `protocol-error` / `invalid-result`; callback rejection
   preserves a thrown `{ code, message }` or maps to `bridge-error`.

SDK-side JSON checks are convenience/defense, not descriptor schema
enforcement: the host broker validates each concrete call against the trusted
descriptor. `new Function(...)` is used only by tests with a mock bridge to
evaluate the generated source; the library never evaluates it and does not
claim a sandbox.

## Host run broker

`new PtcRunBroker({ runId, tools, limits?, authorize, execute })`

- `authorize(request, signal)` is called once per valid admitted call and must
  return `'allow'` or `'deny'`. An outer run approval is never blanket call
  approval; each callback sees `{ runId, callId, tool, args, descriptor }`.
  Rejection, exceptions or invalid decisions become `authorization-failed`
  for that call only and never dispatch it.
- `execute(request, signal)` runs only after that call is allowed. Its returned
  value is copied and validated against the descriptor/limits before success
  is recorded. Exceptions become `tool-error`; schema/JSON/limit violations
  become `invalid-result`. Error messages that exceed the host string limit
  are replaced with a bounded fallback, not truncated.
- An adapter can throw `new PtcHostToolError(toolCode, message, denied)` to
  provide the host code on the guest reply. `toolCode` must match
  `/^[A-Za-z][A-Za-z0-9_.-]{0,95}$/` and fit the string limit.
  Ordinary exceptions do not supply this field. Guest failure frames cannot set it.
- `receiveGuestFrame(input)` validates untrusted guest frames and never throws
  for malformed wire data. It returns a frozen receipt: `ready`,
  `call-accepted { callId, response }`, `complete`/`fail { result }`, or
  `rejected { code, message, callId, reply }`. Only valid concrete calls for a
  known tool, with schema-valid args, unique id and available admission, ever
  invoke callbacks. `reply` is an error `call-result` frame when a call id is
  known; `response` resolves `null` when the host abandons a call without an
  authoritative result.

Call records (`PtcCallRecord`), in admission order:

| Status | Meaning |
| --- | --- |
| `pending` | Admitted; waiting for authorization. `dispatched: false`. |
| `submitted` | Allowed and `execute` entered; awaiting its promise. `dispatched: true`. |
| `settled` | Terminal known outcome: `success`, `error`, `denied`, or `cancelled` (handler rejected after its signal was aborted). |
| `abandoned` | Host stopped waiting. Outcome `{ kind: 'abandoned', dispatched, reason }`: `dispatched: false` means never executed; `dispatched: true` means it may still be running and its result is unknown. |

### Completion, cancellation and truthfulness

- A valid guest `complete` or `fail` immediately closes admission and starts
  draining all previously admitted calls (including unawaited ones). The
  `result()` promise resolves **only** when every admitted call is terminal.
  Its `status` is `completed` (with the guest `value`), `failed` (with the
  guest `error`), or `cancelled` (host revocation before a guest outcome).
- Late `call`, `ready`, `complete` and `fail` frames receive a `rejected`
  receipt with code `run-closed`; they never invoke callbacks or add records.
  Exhausting `maxCalls` returns `call-limit`. Reusing any admitted call id
  returns `duplicate-call-id`, even after that call settled.
- `cancelCall(callId, reason)` on `pending` abandons it without dispatch and
  aborts its controller; a later authorization decision can never revive it.
  On `submitted` it aborts the signal and lets the handler settle truthfully:
  if the handler rejects it is recorded `cancelled`; if it still resolves, it
  is recorded `success`. Side effects are **not rolled back**. A handler that
  ignores abort remains `submitted`, so cancellation does not pretend it was
  stopped. `cancelCall` returns the host `cancel` frame (or `null` for an
  unknown/terminal call).
- `revoke(reason, { abandonInFlight? })` closes admission immediately, aborts
  call signals and abandons pending calls without dispatch. By default it
  drains submitted handlers (so a handler ignoring abort can keep the result
  pending). With `abandonInFlight: true`, submitted calls become
  `abandoned { dispatched: true }`, the result resolves immediately with
  `partial: true`, and their late settlement is ignored (`ignoredSettlement`
  on later `records()` snapshots). If a guest completion/failure was accepted
  before revocation, its status is kept while `partial` flags lost outcomes.
  Revocation never claims a side effect was undone.
- `records()` returns fresh immutable snapshots. An already-resolved
  `PtcRunResult` is a fixed snapshot; later late-handler events are visible
  only through subsequent `records()` calls. `partial` is true when at least
  one dispatched call was abandoned without a known result.

### Replay projection

`projectReplay(result)` is a pure data transform over an already-recorded
`PtcRunResult`. It has no callbacks, broker reference, authorize or execute
access, and copies args/values into fresh structures. It returns run status,
`partial`, and entries `{ callId, tool, effect, concurrencySafe, dispatched,
status, value?, error? }` where status is `pending`, `success`, `error`,
`denied`, `cancelled`, or `abandoned`. Replay never re-executes or
re-authorizes calls.

## Host integration

Use the [local-session adapter](../../docs/ptc-host-brokered.md) with either the current tool registry or a fixed catalog. Its QuickJS worker consumes the generated SDK. A policy denial is recorded as a denied call. The host stores receipts and can project selected results to the model without adding all intermediate values to the message.

The standalone consumer check installs the packed dependencies, type-checks the public declarations and runs an example outside the repository.

```sh
node audit/probe-independent-packages.mjs <output-dir> --only ptc-protocol,ptc-quickjs
```

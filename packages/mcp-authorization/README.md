# @ih-neo/mcp-authorization

Authorize one selected HTTPS MCP server with a **pre-registered public client**. Import `prepareMcpLogin`, `createMcpAuthorization` and `McpAuthorizationError` from the package root. Node 24 ESM, zero runtime dependencies. The workspace entry is `src/index.ts`. The distribution exposes `dist/index.js` and `dist/index.d.ts`.

## One login for one MCP session

`prepareMcpLogin({ endpoint, registration, allowRefresh? }, { fetch }, signal?)` runs discovery through the supplied fetch and returns a frozen `McpPreparedLogin`. The host selects the endpoint and exact registration before discovery. Pass `allowRefresh: true` only for an operator's explicit choice to renew during this connection. Show the public `approval` to the user as untrusted text, including that choice. Calling `login` signifies approval of that exact selection. On refusal, dispose of the attempt without calling `login`.

```js
import { prepareMcpLogin } from '@ih-neo/mcp-authorization'
import { connectMcpClient, createMcpStreamableHttpTransport } from '@ih-neo/mcp-client'

export async function listAfterApproval(host, signal, allowRefresh = false) {
  const endpoint = 'https://docs.example/tenant/mcp'
  const registration = {
    issuer: 'https://auth.example/tenant',
    clientId: 'reader',
    redirectUri: 'http://127.0.0.1:12345/return',
  }
  const attempt = await prepareMcpLogin(
    { endpoint, registration, allowRefresh },
    { fetch: host.oauthFetch },
    signal,
  )
  try {
    if (!(await host.approve(attempt.approval, signal))) return
    const grant = await attempt.login(host.openAndWait, signal)
    try {
      let operating = false
      const transport = createMcpStreamableHttpTransport({
        endpoint: grant.endpoint,
        getAuthorization: (signal) => operating
          ? grant.authorizationForRequest(signal)
          : grant.getAuthorization(signal),
        fetch: host.mcpFetch,
      })
      const session = await connectMcpClient(transport, { signal })
      try {
        operating = true
        return await session.listTools({ signal })
      } finally {
        operating = false
        await session.close()
      }
    } finally {
      grant.dispose()
    }
  } finally {
    attempt.dispose()
  }
}
```

- `approval` includes `endpoint`, `resource`, `issuer`, `clientId`, `redirectUri`, `authorizationEndpoint`, `tokenEndpoint`, `requiresIssuer` and frozen `scopes`. Only an opt-in adds `allowRefresh: true`. The optional `scope` is the exact space-separated request value. An empty list omits it and requests server defaults. Resource metadata cannot automatically request `offline_access`. Supply public identifiers and public URL parameters only.
- The injected `fetch(url: string, init: RequestInit): Promise<Response>` must enforce TLS, DNS, IP, destination and deadline policy, honor the abort signal and preserve the actual `Response.url`. Requests use `redirect: 'error'`, `credentials: 'omit'`, `cache: 'no-store'` and `referrerPolicy: 'no-referrer'`. Never add credentials, follow redirects or retry. Keep the MCP fetch restricted to the selected endpoint.
- Discovery tries the selected resource's path and root, then the registered issuer's OAuth and OpenID locations. Only HTTP 404 advances to another candidate. The issuer must be advertised and match exactly. Both authorization and token endpoints must share its HTTPS origin. Missing or changed response URLs and redirects fail even for fallback candidates. Each JSON body is limited to 1 MiB of streamed UTF-8 bytes.
- `login(openAndWait, signal?)` starts one fresh PKCE attempt. The host's `openAndWait(url: string, redirectUri: string, signal: AbortSignal): Promise<string>` starts the registered callback listener before opening the supplied URL externally. Return the full callback URL, including query parameters. Stop listening on completion or abort. A validated denial rejects with `ACCESS_DENIED` before any POST. Retry by preparing a new login.
- The preparation signal covers discovery, approval and login. The login signal covers interaction and exchange. `attempt.dispose()` cancels pending work. Both signals stop governing the result once login succeeds. Call `grant.dispose()` when the connection ends, including setup failures. Dispose immediately to cancel a pending exchange or revoke local use.
- Never record the authorization URL, callback, form, response or Authorization header. Host exceptions and cancellation reasons are excluded from package errors.

### Request authorization and expiry

The frozen `McpLoginGrant` belongs to one connection at `grant.endpoint`. Both authorization methods return the complete private Bearer header value for one request. Pass the request signal for each POST or DELETE.

| Method | Behavior |
| --- | --- |
| `grant.getAuthorization(signal)` | Synchronous read. Throws `TOKEN_REJECTED` at expiry, including while another caller is renewing. |
| `await grant.authorizationForRequest(signal)` | Reads the same value while valid. At expiry, renews only if explicitly approved and a refresh token was issued. Otherwise rejects with `TOKEN_REJECTED`. |
| `grant.dispose()` | Clears the grant and aborts any pending renewal. Repeated disposal is safe. Further use rejects with `DISPOSED`. |

Each lifetime starts when the corresponding exchange begins. With no `expires_in` the package has no local expiry to act on. There are no timers, background checks or persistent credentials. With renewal omitted or false, the package discards any refresh token. The authorization server decides whether to issue one. [MCP refresh tokens](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#refresh-tokens)

Renewal sends a single form POST to the approved issuer's exact token endpoint with `grant_type=refresh_token`, `refresh_token`, `client_id` and `resource`. Omitting `scope` retains the original grant. A returned scope must match the originally granted set, including any named server defaults. A newly reported scope is rejected if the original set was unknown. A successful rotation replaces the old refresh token. A successful response without a replacement retains the current one while renewal remains possible. [OAuth 2.1 §4.3](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13#section-4.3) · [MCP public-client rotation](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations#token-theft)

Concurrent requests on the same grant share one exchange. Cancelling one caller rejects it with `CANCELLED`. The last cancellation aborts the exchange. If the POST was dispatched, a failed or interrupted exchange may have consumed the refresh token, so it is discarded. Late replies cannot restore a disposed grant.

On `TOKEN_REJECTED` or an MCP HTTP 401, end the connection and ask the operator to sign in again. Handle any additional scope approval separately. The package never dispatches or replays MCP operations and cannot extend an in-flight tool call.

## Synchronous flow for host-managed I/O

`createMcpAuthorization` consumes plain data synchronously, generates fresh PKCE and state values, and validates each transition. The host controls all HTTP traffic, provider trust, consent, browser and callback handling, storage and MCP sessions.

The functions on `host` below are supplied by the caller. `discover` tries the given URLs in order, stopping at the first available document. Both `discover` and `postForm` return a plain `{ url, status, body }` record with the actual response URL, numeric HTTP status and decoded JSON. Only advance to another discovery location on a missing document. Treat a malformed or mismatched document as a failure.

```js
import { createMcpAuthorization } from '@ih-neo/mcp-authorization'

export async function signIn(options, host, signal) {
  const flow = createMcpAuthorization(options, signal)
  try {
    const resource = flow.acceptResourceMetadata(await host.discover(flow.resourceMetadataUrls, flow.signal))
    const client = await host.chooseRegistration(resource, flow.signal)
    if (!client) return

    const urls = flow.selectClient(client)
    const provider = flow.acceptServerMetadata(await host.discover(urls, flow.signal))
    if (!(await host.approve(provider, flow.signal))) return

    const callback = await host.openAndWait(flow.start(), provider.redirectUri, flow.signal)
    const request = flow.acceptRedirect(callback)
    const reply = await host.postForm(request, flow.signal)
    const grant = flow.acceptTokenResponse(reply)

    // The attempt has ended. Use the host's own lifetime for saving and later requests.
    signal.throwIfAborted()
    const handle = await host.storePrivateGrant(grant, reply.body.access_token, signal)
    return {
      endpoint: grant.endpoint,
      getAuthorization: (requestSignal) => host.authorizationFor(handle, grant, requestSignal),
    }
  } finally {
    flow.dispose()
  }
}
```

Call `signIn({ endpoint: 'https://docs.example/tenant/mcp' }, host, signal)` after an explicit selection. An example registration returned by `chooseRegistration` is `{ issuer: 'https://auth.example/tenant', clientId: 'reader', redirectUri: 'http://127.0.0.1:12345/return' }`. Select the registration for that exact issuer. Have the callback listener ready before opening the URL. Return the complete callback URL to the same attempt.

The returned pair fits `createMcpStreamableHttpTransport({ ...pair, fetch: restrictedFetch })` from `@ih-neo/mcp-client` when sign-in succeeds. `authorizationFor` must check the private handle, endpoint, resource, issuer, client, user context, expiry and cancellation on **each** POST or DELETE. Supply the complete `Bearer <access-token>` header value or reject if unavailable. Keep one authorization context per session. Close the old session when changing selection or revoking access. The host decides how to reconcile any previously dispatched tool operation.

### Synchronous flow contract

`createMcpAuthorization({ endpoint, wwwAuthenticate? }, signal?)` returns a frozen `McpAuthorization` handle. Its `phase` tracks the next step. Inputs are plain records and dense arrays. Configuration rejects extra choices. Metadata extensions are ignored. Public results are frozen.

| Phase | Operation and result |
| --- | --- |
| `resource-metadata` | Read `resource` and `resourceMetadataUrls`. Pass one response to `acceptResourceMetadata`. It verifies the resource and returns `{ endpoint, resource, issuers, scopes }`. |
| `client` | `selectClient({ issuer, clientId, redirectUri })` returns ordered OAuth and OpenID Connect metadata URLs for exactly one advertised issuer. |
| `server-metadata` | `acceptServerMetadata(response)` returns the provider description for approval, including the registration, endpoint, resource, scopes, authorization and token endpoints and `requiresIssuer`. |
| `ready` | `start()` returns the authorization URL. Each attempt generates independent random state and S256 PKCE material. |
| `redirect` | `acceptRedirect(url)` validates the registered target, unique parameters, state and issuer on both success and error. Success yields a single private `{ url, method, headers, body }` POST. The encoded form contains the code and verifier. Both requests carry the selected resource. |
| `exchange` | `acceptTokenResponse(response)` checks the token endpoint, HTTP 200, Bearer syntax, optional lifetime and scopes. It returns `{ endpoint, resource, issuer, clientId, scopes?, expiresIn? }`. The host retains the original response. The synchronous flow neither stores nor returns tokens. |

`flow.signal` aborts and the parent listener detaches on `complete`, `denied`, `failed`, `cancelled` or `disposed`. Use this signal for pending host operations and an independent host signal for later storage and MCP calls. `dispose()` is idempotent. Close listeners and discard private request data in the host too. Restart by creating a fresh flow, including after a process restart. A new attempt cannot resume an old redirect.

`McpAuthorizationError.code` and its message contain only a fixed code. `INVALID_STATE` rejects out-of-order or repeated operations without advancing. Invalid selections, metadata or responses end an active attempt. A validated `access_denied` produces `ACCESS_DENIED`. Cancellation and early disposal produce `CANCELLED` and `DISPOSED` on later calls. See [all codes](src/data.ts).

### Discovery and limits for host-managed I/O

- Use a canonical HTTPS endpoint with only public query parameters. The resource uses the normalized origin and exact path and query, omitting a bare root slash. A document must identify that exact resource even at the root fallback. Parent paths cannot expand the selection. [Resource validation](https://www.rfc-editor.org/rfc/rfc9728.html#section-3.3)
- For a 401, the host can capture `WWW-Authenticate` in its restricted fetch and pass it as `wwwAuthenticate` for that exact endpoint. `McpHttpError` exposes only the HTTP status for this purpose. One Bearer challenge can supply `resource_metadata` and `scope`. Otherwise use the path then root for discovery and the protected resource's `scopes_supported` for scopes, excluding `offline_access`. With no scope guidance the request omits `scope`. Challenge scopes take precedence even when different from advertised scopes. [MCP discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery) · [Scope selection and issuer validation](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
- Require HTTPS authorization server endpoints, exact issuer equality, code responses, advertised `S256` and explicit `none` token authentication. Accept query callbacks to a canonical registered HTTPS or HTTP loopback URI without an existing query or fragment. Compare a present `iss` literally after form decoding. Require it when advertised. [MCP authorization security](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations) · [Registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)
- When explicit scopes were requested, a reported grant must match as a set. With no request or response scope, grant scopes remain unspecified. `expiresIn` is in seconds when supplied. Only the resource server can enforce token audience and permissions.
- The host must vet all destinations, including cross-origin metadata and provider URLs, restrict DNS and network access, enforce TLS, reject redirects, bound time and body size, and keep private data out of logs. Never forward MCP credentials during discovery. Send the form once to its exact destination. Never log the browser URL, callback, token form or token response.
- The synchronous flow ends at the code exchange. Only `prepareMcpLogin` supports opt-in renewal. Both flows exclude dynamic registration, client metadata document discovery, confidential clients, pushed authorization requests, DPoP, automatic retries and scope upgrades on 403.

## Verification and references

[Login tests](test/login.test.mjs), [renewal tests](test/refresh.test.mjs), [discovery tests](test/discovery.test.mjs) and [flow tests](test/flow.test.mjs) exercise the public entry with synthetic data and no network or account access.

| Local reference | Implementation decision |
| --- | --- |
| Pi `8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2`, `packages/mcp/src/oauth/discovery.ts` lines 39–145 and `flow.ts` lines 174–222 | Ordered discovery, fresh PKCE and the same resource on both requests. Neo requires exact issuer and resource matches. |
| DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90`, `packages/mcp/mcp-client/src/oauth-options.ts` lines 6–16 | Explicit registration for a selected server. The host owns deadlines. |
| ZCode `82a618d43999f50b22115cfba5d602ec2c6b9e8b`, `apps/zcode-cli/packages/adapters/src/mcp/oauth-interactive.ts` lines 121–208 and 409–417 | Scope state and the verifier to one attempt. The host owns browser and listener cleanup. |
| Codex 0.177.4 `50c90d2e9294930c2a5ee77eb106498f1e2a096e`, `codex-rs/rmcp-client/src/oauth/issuer_binding.rs` lines 11–50 and `oauth_http_client.rs` lines 37 and 295–317 | Check issuer binding before interaction and bound each streamed response. Neo's one-login helper requires both provider endpoints on the registered issuer origin and rejects redirects. |
| OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385`, `packages/core/src/mcp/oauth.ts` lines 513–534 | Bind renewal to the original issuer and resource. Neo reuses the approved endpoints for the lifetime of the grant. |

Pi `packages/mcp/src/oauth/flow.ts` lines 306–315 shows replacement handling. DSH `oauth-credentials.ts` lines 178–198, ZCode `oauth-refresh.ts` lines 91–138 and Codex `oauth/refresh_transaction.rs` lines 104–183 coordinate concurrent renewal. Neo keeps that coordination inside a single in-memory grant.

# @ih-neo/acp

Serve an editor on one local Agent Client Protocol v1 connection. This Node 24 ESM package has no runtime dependencies. The host starts the adapter in its own command and supplies an approved workspace and a session factory.

## Entry point

```ts
import { startAcpStdio, type AcpSession, type AcpSessionOptions } from '@ih-neo/acp'

declare const workspace: string
declare function openSession(options: AcpSessionOptions): Promise<AcpSession>

const connection = startAcpStdio({ workspace, openSession })
await connection.done
```

Point the editor's agent command at that host process. Reserve stdout exclusively for ACP. The optional `input` and `output` are Node `Readable` and `Writable` streams and default to `process.stdin` and `process.stdout`. Use a fresh connection per editor. The source tree includes a runnable synthetic host in `test/stdio-agent.mjs`.

- `startAcpStdio(options: AcpStdioOptions): AcpConnection` validates the existing absolute `workspace` and any host-approved `additionalWorkspaces` at startup. Only a nonempty list of distinct extra roots enables `sessionCapabilities.additionalDirectories`. The editor must match the primary directory exactly. It can select only approved extra roots. The adapter checks the pinned directories again on each open, rejects traversal and passes canonical host paths to the factory.
- `openSession({ sessionId, workspace, additionalWorkspaces, signal })` returns a fresh `AcpSession` or a promise for one. The ID belongs to this connection. The signal covers the connection lifetime and cancellation while opening. The host owns history, model selection, access checks at time of use and any underlying resources. Only enable additional roots if the driver enforces the selected set.
- `session.prompt({ text, signal, emit }: AcpPrompt)` returns an `AcpStopReason` or a promise for one. Await `emit(delta)` for each user-visible text fragment in order. Return `end_turn`, `max_tokens`, `max_turn_requests`, `refusal` or `cancelled`. Exceptions become generic internal errors. Never pass private diagnostics to `emit`.
- Each session has one prompt slot. Different sessions may run concurrently. Stop work through the turn's signal and settle the driver after cleanup. Late emissions are ignored. A further prompt can reuse the driver.

## Cancellation and output

Both cancellation methods are notifications without an ID or reply of their own. The [v1 request cancellation rules](https://agentclientprotocol.com/protocol/v1/cancellation) and [schema](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/schema/v1/schema.json) use the original JSON-RPC ID for `requestId`. String and number IDs are distinct. Unknown, completed and duplicate cancellations have no effect.

```jsonl
{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s"}}
{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":2}}
```

Either notification can stop a prompt. Aborting releases a driver awaiting `emit()` immediately, even with a stalled reader. Check `signal.aborted` before continuing. The connection preserves accepted updates in order, then sends the original prompt a `cancelled` stop reason when the editor reads again. Cancelling a pending `session/new` aborts that factory, disposes any late driver and replies to the original request with `-32800`. Cleanup errors are reported to the host through `connection.done`.

The adapter writes one frame at a time. The total in-flight and queued output limit is 8 MiB of encoded JSON lines. Exceeding it aborts the connection and rejects `done`. Emit smaller fragments and await each call. With non-TTY process stdout, the adapter starts one local Node writer using `process.execPath`, a private IPC channel and an inherited fd 1. Keep `stdio-writer.js` alongside the compiled modules. [Windows pipe writes can block the Node event loop](https://nodejs.org/docs/latest-v24.x/api/process.html#a-note-on-process-io). The writer uses [asynchronous file writes](https://nodejs.org/docs/latest-v24.x/api/fs.html#fscreatewritestreampath-options) on Windows and can be terminated even with a pending OS write. Hosts that cannot spawn Node can inject a nonblocking `Writable`. The caller owns injected streams and any write already handed to them.

EOF aborts drivers immediately and allows up to 500 ms for output to drain. `await connection.dispose()` stops output immediately. On a blocked pipe either shutdown path can leave a partial last line. The adapter waits for its writer to exit, removes its listeners and disposes each session once. Drivers must cooperate with abort and finish cleanup. The drain budget only bounds output waiting.

## Wire contract

Use one UTF-8 JSON-RPC 2.0 object per LF-terminated line, with up to 1 MiB per input line. Use string or safe integer request IDs. The following requests illustrate the sequence. Replace `/project` with the host's absolute path and `s` with the ID returned by `session/new`.

```jsonl
{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}
{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/project","mcpServers":[]}}
{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"s","prompt":[{"type":"text","text":"Hello"}]}}
```

The editor receives streamed updates and a final response.

```jsonl
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello!"}}}}
{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}
```

[Initialization](https://agentclientprotocol.com/protocol/v1/initialization) negotiates v1 and advertises no authentication, session loading or optional prompt formats. Adjacent text blocks concatenate without added spaces. Baseline [resource links](https://agentclientprotocol.com/protocol/v1/content) become a newline-delimited JSON reference containing only type, name and URI. Treat that text as untrusted input. The adapter never opens a link or requests editor tools, files or terminals.

This is a restricted [session setup](https://agentclientprotocol.com/protocol/v1/session-setup) profile. ACP v1 expects stdio MCP support. This adapter requires `mcpServers: []` and rejects configured servers and client system prompts. It provides no remote transport, persistence, load, resume or session-close method. Sessions are released together when the connection ends.

[Errors](https://agentclientprotocol.com/protocol/v1/error) use `-32700` for unreadable frames, `-32600` for invalid requests or initialization order, `-32601` for unsupported methods, `-32602` for invalid inputs or an occupied prompt slot, `-32002` with `data.sessionId` for an unknown session, and `-32603` for driver failures. See the [stdio framing](https://agentclientprotocol.com/protocol/v1/transports) and [prompt turn and cancellation](https://agentclientprotocol.com/protocol/v1/prompt-turn) rules.

## Verification

The Vitest suite in `test/acp.test.mjs` launches the synthetic Node consumer over real pipes. It stops reading after the first bytes of a 4 MiB update and observes driver abort and return on stderr. For each cancellation method it resumes reading and checks the complete update before the cancelled response. Separate EOF and host disposal cases require driver cleanup and process exit while the reader remains paused. Closing the reader mid-write must release the driver and reject `connection.done`.

The Windows regression run on Node 24.22.3 passed the package's `tsc --noEmit` check and all 22 Vitest cases, including the five stalled-pipe cases.

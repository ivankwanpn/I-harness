# @ih-neo/test-support

Public test-only helpers for Neo consumers. The package has no runtime dependencies and never talks to an external service.

```js
import {
  startLocalModels,
  seedReferences,
  seedProjectReferences,
  fixture,
  patch,
  PNG,
  GIF,
  JPEG,
  WEBP,
} from '@ih-neo/test-support'
```

## Local model peer

`startLocalModels(options?)` starts a loopback-only HTTP peer for synthetic requests and returns `{ baseUrl, bedrockUrl?, calls, toolExchanges, settings, holdNextEnd, close }`. It serves Chat Completions, Responses, Messages, Gemini, and, with `{ bedrock: true }`, an HTTP/2 Bedrock event stream. It is intended for tests of the shipped model adapters; all requests, keys, and responses are synthetic. Call `close()` when the test finishes.

Useful options:

- `readFile` advertises `read_file` and completes a synthetic page-read tool exchange.
- `handleTool(request)` can return `{ tool, args, id }` to request a tool call or `{ text }` for the final answer. The request includes the parsed body, offered tool names, prior tool result, encoded byte length, SHA-256 digest, and AWS signature presence.
- `catalog(url)`, `usage(protocol)`, `port`, `bedrock`, and `onError` customize catalog replies, reported usage, binding, HTTP/2 support, and error observation.
- `holdNextEnd(timeout?)` pauses the next terminal SSE frame until `release()` or the timeout expires, and reports whether it expired.
- `settings.truncateMessages` suppresses the Messages `message_stop` frame; `settings.omitExtraTerminal` suppresses terminal Gemini/Bedrock events.

## Workspace fixtures

- `seedReferences(workspace)` creates and commits a small TypeScript project and returns `{ files, revision, git, query }` for reference-query tests.
- `seedProjectReferences(workspace, { extraScopes?, extraCandidates? })` creates and commits a composite TypeScript project graph and returns `{ files, revision, git, path, consumer, offset, column }`.
- `fixture(root)` creates the repository used by proposal tests under `root/repo`, with committed, staged, and unstaged data. It returns `{ repo, git, head, localState }`.
- `patch` is the deterministic multi-file patch consumed by those proposal tests.
- `PNG`, `GIF`, `JPEG`, and `WEBP` are base64 strings containing deterministic transport samples. They have no data URL prefix.

All workspace-scoped helpers are synchronous Git operations wrapped in async functions; supply a fresh or dedicated directory. They use the caller's installed `git` executable.

## Verification

Requires Node.js 24 or later. From this package directory run `npm test` (or `node --test`). Tests use the Node test runner and create only temporary local repositories and loopback listeners, which they clean up themselves.

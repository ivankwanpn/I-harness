# @ih-neo/workspace-memory

An opt-in note library for project decisions, conventions, and working knowledge. A host mounts it with an authorized workspace ID and a durable store. Notes are read or written through explicit library calls.

```ts
import { createWorkspaceMemory, type WorkspaceMemoryStore } from '@ih-neo/workspace-memory'

async function recordDecision(workspaceId: string, store: WorkspaceMemoryStore) {
  const notes = createWorkspaceMemory({ workspaceId, store })
  const result = await notes.create({
    id: 'release-checks',
    title: 'Release checks',
    body: 'Run the smoke tests against the staging release before publishing.',
    provenance: { kind: 'user', reference: 'Release review' },
  })
  return result
}
```

## Mount and note operations

| Method | Behavior |
| --- | --- |
| `read(id)` | Return the full `WorkspaceNote` or `undefined`. |
| `list()` | Return metadata for all notes in this workspace, ordered by update time descending and then ID ascending. |
| `search(query)` | Return metadata in the same order, matching a non-blank literal substring of title or body. Matching ignores case and uses NFC normalization. |
| `create({ id, title, body, provenance })` | Insert at the caller-supplied stable ID if it is absent. |
| `edit(id, { expectedRevision, title?, body?, provenance })` | Require a current revision and at least one content field. Return the saved note with a new revision. |
| `remove(id, expectedRevision)` | Delete if the revision is still current. |

A note carries the bound workspace ID, note ID, opaque revision, title, body, creation and update times in epoch milliseconds, creation `origin`, and `lastEdit` provenance. Provenance contains a `kind` of `user` or `project` and an optional reference. The host supplies it from the action that authorized the write. The reference is text and is never resolved. Titles are trimmed, bodies preserve whitespace, and both must contain text. Workspace IDs, note IDs, and revision tokens must be non-empty strings free of surrounding whitespace and control characters.

List and search results omit the body. Successful writes return `{ status: 'saved', note }` or `{ status: 'removed' }`. A stale write or duplicate create returns `{ status: 'conflict' }`. An edit or removal that starts with a missing note returns `{ status: 'not-found' }`. Concurrent changes after that initial read can produce a conflict. Invalid inputs and adapter errors reject the call. Read again before deciding whether to retry a conflict or an ambiguous storage error. A recreated ID gets a fresh revision, so old revisions cannot edit the new note.

## Durable store

Implement `WorkspaceMemoryStore` with plain JSON-compatible records:

| Call | Adapter contract |
| --- | --- |
| `read(workspaceId, id)` | Read a note at the exact key or return `undefined`. |
| `list(workspaceId)` | Read the notes for exactly this workspace, or an empty array. |
| `commit({ workspaceId, id, expectedRevision, next })` | Atomically compare and apply at that workspace and ID. A null expected revision requires absence and is used for create. A null `next` deletes an existing note at the expected revision. Return `true` after the change is durable, `false` if the comparison fails, and reject on storage failure. |

The host owns authorization, workspace ID canonicalization, and durable storage. Treat IDs as opaque keys. Use the same workspace ID across mounts that should share notes. Reads must leave storage unchanged, including for missing workspaces. The package rejects records returned for the wrong workspace or note ID, and rejects duplicate IDs in a store's list. Creation and editing return the committed value once the adapter acknowledges it. The adapter must preserve the supplied records and enforce the comparison across concurrent callers.

List and search scan the workspace's notes and are intended for a local collection. The package does not read files or transcripts, schedule work, inject prompts, or register tools. It has no external production dependencies.

## References

- DSH exposes memory through optional third-party MCP configurations. Its MCP client lists and calls the configured server's tools, and the server owns persistence and search. Neo adopts explicit opt-in and literal search for simple notes. [Memory configuration](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/apps/cli/config/examples/mcp-memory/mcp-reference-memory.cordis.yml) · [DSH tool bridge](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/packages/mcp/mcp-client/src/tools.ts)
- Pi loads project context files with their paths and handles overlapping worktree paths. Its custom state entries are session records. Neo adopts explicit workspace identity and source metadata for independently stored notes. [Context loader](https://github.com/earendil-works/pi/blob/06a466935536f8c9bcacb2d5efc0fc021be1bdff/packages/coding-agent/src/core/resource-loader.ts) · [Session entries](https://github.com/earendil-works/pi/blob/06a466935536f8c9bcacb2d5efc0fc021be1bdff/packages/coding-agent/src/core/session-manager.ts)
- OpenCode's flagged home-memory plugin uses project-keyed storage, exposes a local reference, and runs periodic transcript maintenance. Neo keeps project-keyed storage and explicit retrieval. [Home-memory implementation](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/plugin/home-memory.ts)

## Standalone verification

Run `pnpm --filter @ih-neo/workspace-memory test` and `pnpm --filter @ih-neo/workspace-memory build` with workspace development tooling installed. The source entry is ESM TypeScript. The build emits ESM JavaScript and declarations under `dist`.

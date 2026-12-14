# @ih-neo/workspace-watch

Observe an explicitly opened workspace file or an explicitly requested directory listing. The package uses Node 24 built-ins and ships with ESM declarations.

## Setup

Run `npm pack` in this directory. From a separate project, install the tarball with `npm install --offline /absolute/path/to/ih-neo-workspace-watch-0.1.0-dev.0.tgz`. Run the package tests with Node 24 using `node --test`. Set `WORKSPACE_WATCH_TEST_TMP` to an existing scratch directory to control where the tests create their workspaces.

## Example

The host supplies an authorized absolute workspace path, a relative file path, and the viewer's abort signal. Attach the lease before the initial read so a notification during that read can still be consumed. The host's refresh function reads through its authorized source reader and publishes the independently versioned result only while this selection is current.

```js
import { createWorkspaceWatch } from "@ih-neo/workspace-watch";

export async function followFile(root, relativePath, signal, refreshSource, markWatchUnavailable) {
  const watcher = await createWorkspaceWatch(root);
  try {
    const lease = await watcher.subscribe({ kind: "file", path: relativePath }, { signal });
    let cursor = lease.cursor;
    await refreshSource(relativePath, signal);
    while (!signal.aborted) {
      const event = await lease.next(cursor);
      if (!event || signal.aborted) break;
      cursor = event.cursor;
      if (event.type === "rescan-required" && event.terminal) {
        markWatchUnavailable(event.reason);
        break;
      }
      await refreshSource(relativePath, signal);
    }
  } finally {
    watcher.close();
  }
}
```

Share a watcher per workspace binding in a host with several viewers. Close the individual lease on viewer teardown or pass its abort signal. Close the watcher on workspace teardown. To observe a directory listing, use `{ kind: "directory", path: "src" }`. Use `"."` for the workspace root. Listing hints cover immediate entries and can include writes as well as additions and removals.

## API

- `createWorkspaceWatch(root, { historyLimit = 64 }?)` validates and binds a local workspace. `historyLimit` is the retained event count per lease, from 1 through 1024. Native handles are opened by subscriptions.
- `watcher.subscribe({ kind, path }, { signal }?)` resolves to an independent lease. A file must initially be a regular file. It can disappear and reappear while its watched parent is intact. A directory must initially exist. Startup rejects on invalid paths, cancellation, or a watch that cannot be installed.
- `lease.cursor` is the starting position. `lease.next(after)` waits for the next event, replays the earliest retained event after that cursor, or resolves to `null` on close or after delivery of a terminal event. Pass one cursor to one pending call at a time. Cursors are opaque serializable strings scoped to the same lease.
- A `change` event has a workspace-scoped `revision` (`bigint`) and a `cursor`. Each published event advances the workspace revision. Serialize revisions as decimal strings across a JSON transport. Replaying an event preserves its original revision.
- A `rescan-required` event adds `reason` and `terminal`. For `history-gap`, reread the subscribed source and continue from the returned current cursor. Missing, undecodable, or otherwise ambiguous native events produce `ambiguous-event` and require a reread of the same source. If validation is lost, the terminal event supersedes unread history. It closes the lease's native observation. Revalidate before reopening, and create a fresh workspace binding if the root changed.
- `lease.close()` and `watcher.close()` are idempotent and settle pending reads. Closing a lease or aborting its signal releases its own observation. A shared native handle closes when the last lease using that directory releases it.

## Limits

- Paths use on-disk spelling. Windows accepts slash and backslash separators and rejects drive-relative paths, streams, reserved device names, and trailing component dots or spaces. POSIX uses slash separators and allows interior backslashes as ordinary characters. Use a local path with identifiable directories and real ancestry. Case aliases, Windows short names, normalization aliases, network shares, and virtual filesystems have platform-specific behavior.
- The watcher checks path components with `lstat` and rejects observed links and junctions in the workspace ancestry and watch target. Directory identities are validated at startup and after relevant native hints. Portable Node path-based watch and metadata calls leave a check/use window during concurrent filesystem mutation. Keep workspace authorization and safe rereads in the host's existing file access layer.
- Directory handles are nonrecursive. The package watches the directory that owns a file entry, the explicitly subscribed listing directory, and ancestry needed to detect replacement. Ancestry watches filter unrelated names and events never expose child names or file contents. Native directory handles can affect directory renames on Windows. Resource limits or permissions can prevent setup.
- Native events can arrive late, merge, or be lost. Observable backend overflow, errors, and unexpected closure invalidate affected leases. Operating-system drops that Node does not surface have no detectable cursor gap. The package has no polling fallback. Treat every notification as a hint to reread or revalidate original source through the host. Watch revisions order notifications. The source reader owns content versions, and immutable Git evidence keeps the commit and bytes it was originally bound to. [Node fs.watch caveats](https://nodejs.org/download/release/v24.22.3/docs/api/fs.html#caveats)

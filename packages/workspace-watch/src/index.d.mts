export type WatchTarget =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "directory"; readonly path: string };

/** Opaque, lease-local position in retained history. */
export type WatchCursor = string;

export type TerminalReason =
  | "root-changed"
  | "directory-changed"
  | "target-changed"
  | "validation-error"
  | "watcher-error"
  | "watcher-closed"
  | "overflow";

export type WatchEvent = {
  readonly revision: bigint;
  readonly cursor: WatchCursor;
} & (
  | { readonly type: "change" }
  | { readonly type: "rescan-required"; readonly reason: "ambiguous-event" | "history-gap"; readonly terminal: false }
  | { readonly type: "rescan-required"; readonly reason: TerminalReason; readonly terminal: true }
);

export interface WatchLease {
  /** Starting position. Read the source after subscribing, then pass this to next(). */
  readonly cursor: WatchCursor;
  /** Wait for or replay the next hint after a cursor. One pending call per lease. */
  next(after: WatchCursor): Promise<WatchEvent | null>;
  close(): void;
}

export interface WorkspaceWatch {
  subscribe(target: WatchTarget, options?: { readonly signal?: AbortSignal }): Promise<WatchLease>;
  close(): void;
}

export function createWorkspaceWatch(
  root: string,
  options?: { readonly historyLimit?: number },
): Promise<WorkspaceWatch>;

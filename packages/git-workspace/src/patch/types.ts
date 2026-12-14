/** Serializable patch syntax and text-application results; paths remain unresolved. */

/** One contiguous update. */
export interface PatchHunk {
  /** One-based input line containing the marker or first implicit hunk line. */
  lineNumber: number
  /** Text following `@@ `, used as a search anchor by the text matcher. */
  context?: string
  /** Preserve each instruction so unchanged context keeps its own byte-level line ending. */
  lines: { kind: 'keep' | 'add' | 'remove'; text: string }[]
  /** Whether `*** End of File` follows this hunk. */
  isEndOfFile: boolean
}

/** Ordered file operation; a move is an update with a destination path. */
export type PatchOperation =
  | {
      kind: 'add'
      path: string
      lineNumber: number
      /** Added lines joined with LF, including a final LF for every added line. */
      content: string
    }
  | {
      kind: 'delete'
      path: string
      lineNumber: number
    }
  | {
      kind: 'update'
      path: string
      lineNumber: number
      moveTo?: string
      hunks: PatchHunk[]
    }

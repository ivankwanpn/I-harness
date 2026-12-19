export type LocalModelProtocol = 'chat' | 'responses' | 'messages' | 'gemini' | 'bedrock'

export interface LocalModelToolResult {
  id: string
  content: string
}

export interface LocalModelToolRequest {
  protocol: LocalModelProtocol
  offered: string[]
  result: LocalModelToolResult | undefined
  body: unknown
  bytes: number
  wireSha256: string
  path: string
  awsSigned: boolean
}

export type LocalModelToolAction =
  | { tool: string; args: unknown; id: string }
  | { text: string }

export interface LocalModelOptions {
  port?: number
  catalog?: (url: string) => unknown
  readFile?: string
  handleTool?: (request: LocalModelToolRequest) => LocalModelToolAction | Promise<LocalModelToolAction>
  usage?: (protocol: LocalModelProtocol) => Record<string, unknown> | undefined
  bedrock?: boolean
  onError?: (error: Error) => void
}

export interface LocalModelServer {
  readonly baseUrl: string
  readonly bedrockUrl?: string
  readonly calls: LocalModelProtocol[]
  readonly toolExchanges: Array<{ protocol: LocalModelProtocol; callId: string; bytes: number }>
  readonly settings: { truncateMessages: boolean; omitExtraTerminal: boolean }
  holdNextEnd(timeout?: number): { release(): void; expired(): boolean }
  close(): Promise<void>
}

/** Start a loopback-only synthetic peer for the shipped model adapters. */
export function startLocalModels(options?: LocalModelOptions): Promise<LocalModelServer>

export interface ReferenceFixture {
  files: Record<string, string>
  revision: string
  git: (...args: string[]) => string
  query: { path: string; offset: number }
}

/** Create a committed TypeScript project with references, re-exports, and shadowed names. */
export function seedReferences(workspace: string): Promise<ReferenceFixture>

export interface ProjectReferenceFixtureOptions {
  extraScopes?: number
  extraCandidates?: number
}

export interface ProjectReferenceFixture {
  files: Record<string, string>
  git: (...args: string[]) => string
  revision: string
  path: string
  consumer: string
  offset: number
  column: number
}

/** Create a committed TypeScript composite-project fixture for reference queries. */
export function seedProjectReferences(
  workspace: string,
  options?: ProjectReferenceFixtureOptions,
): Promise<ProjectReferenceFixture>

export declare const patch: string

export interface AtomicPatchFixture {
  repo: string
  git: (...args: string[]) => string
  head: string
  localState(): Promise<{ head: string; index: string; work: string; diff: string; staged: string }>
}

/** Create a committed repository with staged and unstaged changes plus an atomic patch sample. */
export function fixture(root: string): Promise<AtomicPatchFixture>

/** Deterministic synthetic image samples, base64 encoded without a data URL prefix. */
export declare const PNG: string
export declare const GIF: string
export declare const JPEG: string
export declare const WEBP: string

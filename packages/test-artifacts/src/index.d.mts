import type { Buffer } from 'node:buffer'

export interface TestSourceSink {
  done(): boolean
  begin(path: string, gitOid: string, size: number): void
  data(chunk: Buffer): void
  end(): void
}

export interface TestSourceMetadata {
  readonly oid: string
  readonly size: number
  readonly mode: '100644' | '100755'
}

export interface TestSource {
  readonly revision: string
  readonly files: ReadonlySet<string>
  readonly unsupported: ReadonlySet<string>
  readonly skippedNames?: number
  metadata?(path: string): TestSourceMetadata | undefined
  visit(paths: string[], sink: TestSourceSink, signal: AbortSignal): Promise<void>
}

export interface TestArtifact {
  file: string
  sha256: string
  bytes: number
  entries: number
}

export interface TestDependencyInput {
  readonly path: string
  readonly oid: string
}

export interface TestPlatformRequirement {
  name: string
  os?: string[]
  cpu?: string[]
  libc?: string[]
  native?: {
    format: 'elf' | 'pe' | 'mach-o' | 'unknown'
    machine?: number
  }
}

export interface TestPlatformEvidence {
  schema: 1
  requirements: TestPlatformRequirement[]
  unresolved: number
}

export interface TestDependenciesArtifact extends TestArtifact {
  entry: string
  vitestVersion: string
  packageDir: string
  platformEvidence?: TestPlatformEvidence
}

export function exportTestSource(options: {
  source: TestSource
  directory: string
  maxBytes?: number
  signal?: AbortSignal
}): Promise<TestArtifact>

export interface TestDependencyImportOptions {
  installRoot: string
  packageDir: string
  inputs: readonly TestDependencyInput[]
  collectPlatformEvidence?: boolean
  acceptRunner?: (runner: Readonly<Pick<TestDependenciesArtifact, "entry" | "vitestVersion" | "packageDir">>) => void | Promise<void>
  directory: string
  maxBytes?: number
  signal?: AbortSignal
}

export function importTestDependencies(
  options: TestDependencyImportOptions & { collectPlatformEvidence: true },
): Promise<TestDependenciesArtifact & { platformEvidence: TestPlatformEvidence }>
export function importTestDependencies(options: TestDependencyImportOptions): Promise<TestDependenciesArtifact>

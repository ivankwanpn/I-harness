export type NodeArch = 'x64' | 'arm64'
export type NodeArchive = 'tar.xz' | 'tar.gz'
export type NodeSource = { readonly kind: 'official' } | { readonly kind: 'local'; readonly file: string }

export interface NodeInstallRequest {
  readonly version: string
  readonly arch: NodeArch
  readonly format?: NodeArchive
  readonly source: NodeSource
  readonly directory: string
}

export interface NodeRelease {
  /** Numeric version, as in process.versions.node. */
  readonly version: string
  readonly arch: NodeArch
  readonly npmVersion: string
  readonly format: NodeArchive
  readonly root: string
  readonly archiveName: string
  readonly url: string
  readonly sha256: string
}

/** Structurally compatible with the public workspace-runtime inspector. */
export interface InspectedNode {
  readonly file: string
  readonly sha256: string
  readonly platform: 'linux'
  readonly arch: string | null
  readonly machine: number
}

export interface NodeInstallation {
  readonly directory: string
  readonly release: NodeRelease
  readonly node: InspectedNode & { readonly arch: NodeArch }
  readonly npm: {
    readonly cli: string
    readonly treeSha256: string
  }
}

export interface NodeInstallPlan {
  readonly directory: string
  readonly source: NodeSource
  readonly release: NodeRelease
  install(confirmedVersion: string, signal: AbortSignal): Promise<NodeInstallation>
}

export interface NodeInstallHost {
  /** Supply fetch, or an authenticated cache keyed by the exact URL. */
  fetchOfficial(url: string, options: { redirect: 'error'; signal: AbortSignal }): Promise<Response>
  /** Extract only bin/node and lib/node_modules/npm to bin/node and npm under directory. */
  unpack(
    input: { readonly archive: Uint8Array; readonly release: NodeRelease; readonly directory: string },
    signal: AbortSignal,
  ): Promise<void>
  inspect(file: string, signal: AbortSignal, expectedSha256?: string): Promise<InspectedNode>
  /** Only called on a confirmed new install. Run both checks in host-controlled isolation. */
  probe?(
    candidate: NodeInstallation,
    signal: AbortSignal,
  ): Promise<{
    readonly runtimeSha256: string
    readonly version: string
    readonly platform: string
    readonly arch: string
    readonly npmVersion: string
  }>
}

export interface NodeInstaller {
  prepare(request: NodeInstallRequest, signal: AbortSignal): Promise<NodeInstallPlan>
  reopen(saved: NodeInstallation, signal: AbortSignal): Promise<NodeInstallation>
}

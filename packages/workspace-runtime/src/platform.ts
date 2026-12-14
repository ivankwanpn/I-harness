/** Only evidence collected from the selected package and the resolved test runner belongs here. */
export interface DependencyEvidence {
  readonly schema: 1
  readonly unresolved: number
  readonly requirements: readonly {
    readonly name: string
    readonly os?: readonly string[]
    readonly cpu?: readonly string[]
    readonly libc?: readonly string[]
    readonly native?: { readonly format: 'pe' | 'mach-o' | 'elf' | 'unknown'; readonly machine?: number }
  }[]
}

export interface LinuxTarget {
  readonly platform: 'linux'
  readonly machine?: number
  readonly arch?: string | null
  readonly libc?: 'glibc' | 'musl' | 'unknown'
}

export interface RuntimeProfile extends LinuxTarget {
  readonly runtimeSha256: string
  readonly arch: string
  readonly version: string
  readonly modules: string
  readonly libc: 'glibc' | 'musl' | 'unknown'
}

export type PlatformConflict = { name: string; field: 'os' | 'cpu' | 'libc' | 'binary' }
export interface PlatformAssessment {
  readonly state: 'incompatible' | 'unverified' | 'no-known-conflict'
  readonly conflicts: readonly PlatformConflict[]
  /** Intersection across required dependencies, to check against the actual guest. */
  readonly allowedLibc?: readonly ('glibc' | 'musl')[]
}

function permits(value: string, choices: readonly string[]) {
  if (choices.length === 1 && choices[0] === 'any') return true
  return (
    !choices.includes('!' + value) && (choices.includes(value) || choices.every((c) => c.startsWith('!')))
  )
}
const platforms = {
  os: new Set('aix android darwin freebsd haiku linux netbsd openbsd os400 sunos win32 cygwin'.split(' ')),
  cpu: new Set('arm arm64 ia32 loong64 mips mipsel ppc ppc64 riscv64 s390 s390x x64 wasm32'.split(' ')),
  libc: new Set(['glibc', 'musl']),
}
const libraries = ['glibc', 'musl'] as const

/** No result from this function implies that tests were run, installed, or passed. */
export function assessRuntime(
  evidence: DependencyEvidence | undefined,
  target: LinuxTarget,
): PlatformAssessment {
  const unseen: PlatformAssessment = { state: 'unverified', conflicts: [] }
  if (
    target?.platform !== 'linux' ||
    evidence?.schema !== 1 ||
    !Array.isArray(evidence.requirements) ||
    !Number.isSafeInteger(evidence.unresolved) ||
    evidence.unresolved < 0
  )
    return unseen
  let pending = evidence.unresolved > 0 || !target.arch
  const conflicts: PlatformConflict[] = []
  let allowed: ('glibc' | 'musl')[] | undefined
  const knownLibc = target.libc === 'glibc' || target.libc === 'musl'
  for (const item of evidence.requirements) {
    const name = item?.name
    if (
      typeof name !== 'string' ||
      name.length > 214 ||
      !/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i.test(name)
    ) {
      pending = true
      continue
    }
    for (const field of ['os', 'cpu', 'libc'] as const) {
      const list = item[field] as readonly string[] | undefined
      if (list === undefined) continue
      if (
        !Array.isArray(list) ||
        !list.length ||
        !list.every((s) => typeof s === 'string' && platforms[field].has(s.replace(/^!/, '')))
      ) {
        pending = true
        continue
      }
      if (field === 'libc') {
        const selected = (allowed ?? libraries).filter((lib: 'glibc' | 'musl') => permits(lib, list))
        if (!selected.length && !knownLibc) conflicts.push({ name, field })
        allowed = selected
      }
      const value =
        field === 'os' ? 'linux' : field === 'cpu' ? target.arch : knownLibc ? target.libc : undefined
      if (!value || !platforms[field].has(value)) pending = true
      else if (!permits(value, list)) conflicts.push({ name, field })
    }
    if (item.native !== undefined) {
      const format = item.native?.format
      if (format === 'pe' || format === 'mach-o') conflicts.push({ name, field: 'binary' })
      else if (
        format === 'elf' &&
        Number.isSafeInteger(item.native.machine) &&
        item.native.machine > 0 &&
        item.native.machine <= 0xffff &&
        target.machine &&
        Number.isSafeInteger(target.machine)
      ) {
        if (item.native.machine !== target.machine) conflicts.push({ name, field: 'binary' })
        else pending = true // architecture alone cannot establish the Node addon ABI
      } else pending = true
    }
  }
  return {
    state: conflicts.length ? 'incompatible' : pending ? 'unverified' : 'no-known-conflict',
    conflicts,
    ...(allowed !== undefined && allowed.length !== libraries.length && { allowedLibc: allowed }),
  }
}

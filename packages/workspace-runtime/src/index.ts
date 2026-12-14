import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export { assessRuntime } from './platform.ts'
export type {
  DependencyEvidence,
  LinuxTarget,
  PlatformAssessment,
  PlatformConflict,
  RuntimeProfile,
} from './platform.ts'

export interface LinuxExecutable {
  readonly file: string
  readonly sha256: string
  readonly platform: 'linux'
  readonly arch: string | null
  readonly machine: number
}

function problem(code: string, message: string) {
  return Object.assign(new Error(message), { code, publicMessage: message })
}

function architecture(machine: number, width: number, little: boolean): string | null {
  switch (machine) {
    case 3:
      return width === 1 && little ? 'ia32' : null
    case 62:
      return width === 2 && little ? 'x64' : null
    case 40:
      return width === 1 && little ? 'arm' : null
    case 183:
      return width === 2 && little ? 'arm64' : null
    case 21:
      return width === 2 ? 'ppc64' : null
    case 22:
      return width === 2 && !little ? 's390x' : null
    case 243:
      return width === 2 && little ? 'riscv64' : null
    case 258:
      return width === 2 && little ? 'loong64' : null
    default:
      return null
  }
}

function compatibleFile(a: BigIntStats, b: BigIntStats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.birthtimeNs === b.birthtimeNs
  )
}

/**
 * A workspace-scoped inspector. Only a single completed measurement is retained in memory.
 * The verifier still checks the digest of the actual bytes it stages before executing them.
 */
export function createRuntimeInspector(workspace: string) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace))
    throw problem('VERIFY_WORKSPACE_INVALID', '請選擇工作區的絕對路徑。')
  let recent: { stats: BigIntStats; info: LinuxExecutable } | undefined
  async function inspect(
    file: string,
    signal: AbortSignal,
    expectedSha256?: string,
  ): Promise<LinuxExecutable> {
    signal.throwIfAborted()
    if (typeof file !== 'string' || !path.isAbsolute(file))
      throw problem('VERIFY_RUNTIME_REQUIRED', '請選擇工作區外的 Linux Node 執行檔。')
    function checkPin(info: LinuxExecutable) {
      if (expectedSha256 !== undefined && expectedSha256 !== info.sha256)
        throw problem('VERIFY_RUNTIME_CHANGED', '選定的執行檔內容已變更。請重新選擇並核對 Linux Node。')
      return info
    }
    try {
      const base = await realpath(workspace)
      const absolute = await realpath(file)
      const relative = path.relative(base, absolute)
      if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
        throw problem('VERIFY_RUNTIME_IN_WORKSPACE', '測試執行檔需要位於專案外。')
      const current = await stat(absolute, { bigint: true })
      signal.throwIfAborted()
      if (!current.isFile()) throw problem('VERIFY_RUNTIME_FORMAT', '請選擇 Linux Node 的一般執行檔。')
      if (recent && recent.info.file === absolute && compatibleFile(current, recent.stats))
        return checkPin(recent.info)
      const binary = await open(
        absolute,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      )
      try {
        const before = await binary.stat({ bigint: true })
        if (!before.isFile() || !compatibleFile(before, current))
          throw problem('VERIFY_RUNTIME_CHANGED', '開啟執行檔時內容已變更。')
        const head = Buffer.alloc(20)
        const size = (await binary.read(head, 0, 20, 0)).bytesRead
        const le = head[5] === 1
        const type = le ? head.readUInt16LE(16) : head.readUInt16BE(16)
        if (
          size !== 20 ||
          head.readUInt32BE(0) !== 0x7f454c46 ||
          ![1, 2].includes(head[4]!) ||
          ![1, 2].includes(head[5]!) ||
          head[6] !== 1 ||
          ![2, 3].includes(type)
        )
          throw problem('VERIFY_RUNTIME_FORMAT', '請選擇 Linux 的 Node ELF 執行檔。')
        const machine = le ? head.readUInt16LE(18) : head.readUInt16BE(18)
        const h = createHash('sha256')
        for await (const part of binary.createReadStream({ start: 0, autoClose: false, signal }))
          h.update(part)
        if (
          !compatibleFile(before, await binary.stat({ bigint: true })) ||
          !compatibleFile(before, await stat(absolute, { bigint: true })) ||
          path.relative(absolute, await realpath(file)) !== ''
        )
          throw problem('VERIFY_RUNTIME_CHANGED', '核對執行檔期間內容或位置已變更。')
        signal.throwIfAborted()
        const info = Object.freeze({
          file: absolute,
          sha256: h.digest('hex'),
          platform: 'linux' as const,
          arch: architecture(machine, head[4]!, le),
          machine,
        })
        recent = { stats: before, info }
        return checkPin(info)
      } finally {
        await binary.close()
      }
    } catch (e) {
      signal.throwIfAborted()
      if ((e as { publicMessage?: string })?.publicMessage) throw e
      throw problem('VERIFY_RUNTIME_UNAVAILABLE', '無法讀取所選的 Linux Node 執行檔。')
    }
  }
  return { inspect }
}

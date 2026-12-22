import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'

export const deliveryError = (code: string, message: string) =>
  Object.assign(new Error(message), { code, publicMessage: message })
export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
export type FileImage = { sha256: string; bytes: number; mode: string }
export type DiskFile = {
  content: Buffer | null
  image: FileImage | null
  identity: string
  parents: Pick<BigIntStats, 'dev' | 'ino'>[]
  info?: BigIntStats
}
const changed = () => deliveryError('DELIVERY_TARGET_CHANGED', '工作檔或所在資料夾已變更，請重新預覽。')
const blocked = () =>
  deliveryError('DELIVERY_PATH_UNSUPPORTED', '這個位置需要一般檔案及工作區內的實體資料夾。')
const equivalent = (s: string) => s.normalize('NFC').toLowerCase()
const identity = (s: BigIntStats) => [s.dev, s.ino].join(':')
const version = (s: BigIntStats) => [identity(s), s.mode, s.nlink, s.size, s.ctimeNs, s.mtimeNs].join(':')
async function inspect(name: string) {
  try {
    return await lstat(name, { bigint: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
}
export function textFile(bytes: Buffer) {
  if (bytes.includes(0)) throw deliveryError('DELIVERY_NOT_TEXT', '這個檔案含有非文字資料。')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw deliveryError('DELIVERY_NOT_TEXT', '這個檔案的內容不是有效的 UTF-8 文字。')
  }
}
export function imageOf(content: Buffer, mode: string): FileImage {
  return { sha256: sha256(content), bytes: content.length, mode }
}
export function sameImage(a: FileImage | null, b: FileImage | null) {
  return a === null || b === null
    ? a === b
    : a.sha256 === b.sha256 && a.mode === b.mode && a.bytes === b.bytes
}

// Git replaces files using normal checkout permissions. Do not discard metadata that a Git patch cannot represent.
const winMetadata = [
  "$ErrorActionPreference='Stop'",
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
  // Windows PowerShell 5.1 emits a JSON array as one pipeline item. Enumerate its paths before indexing.
  '$names=@((ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())))',
  '$owner=[Security.Principal.WindowsIdentity]::GetCurrent().Owner.Value',
  '$bad=@(for($i=0; $i -lt $names.Count; $i++){',
  '$f=Get-Item -LiteralPath $names[$i] -Force',
  '$acl=Get-Acl -LiteralPath $f.FullName',
  "$streams=@(Get-Item -LiteralPath $f.FullName -Stream '*' | Where-Object { $_.Stream -ne ':$DATA' })",
  'if(($f.Attributes.value__ -band (-bnot 160)) -ne 0 -or $streams.Count -or $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner -or @($acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])).Count){$i}',
  '})',
  'ConvertTo-Json -Compress -InputObject $bad',
].join('\n')
const posixMetadata = [
  'import json,os,stat,sys',
  'mask=os.umask(0);os.umask(mask)',
  'bad=[]',
  'for i,p in enumerate(json.loads(sys.stdin.buffer.read().decode("utf-8"))):',
  ' s=os.lstat(p); parent=os.stat(os.path.dirname(p))',
  ' expected=(0o777 if s.st_mode & 0o111 else 0o666) & ~mask',
  ' group=parent.st_gid if parent.st_mode & stat.S_ISGID or sys.platform=="darwin" else os.getegid()',
  ' if not hasattr(os,"listxattr") or s.st_uid!=os.geteuid() or s.st_gid!=group or stat.S_IMODE(s.st_mode)!=expected or getattr(s,"st_flags",0) or os.listxattr(p,follow_symlinks=False): bad.append(i)',
  'print(json.dumps(bad))',
].join('\n')
export async function replacementMetadata(
  root: string,
  files: string[],
  signal?: AbortSignal,
): Promise<Set<string>> {
  if (!files.length) return new Set()
  const win = process.platform === 'win32'
  const binary = win
    ? path.join(
        process.env.SystemRoot ?? 'C:/Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
    : '/usr/bin/python3'
  const args = win
    ? [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(winMetadata, 'utf16le').toString('base64'),
      ]
    : ['-I', '-S', '-c', posixMetadata]
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(systemroot|windir|systemdrive|programfiles|temp|tmp|tmpdir|lang)$/i.test(k),
    ),
  )
  const program = await realpath(binary).catch(() => {
    throw deliveryError('DELIVERY_METADATA_UNAVAILABLE', '找不到系統的工作檔中繼資料讀取器。')
  })
  const relative = path.relative(root, program)
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
    throw deliveryError('DELIVERY_METADATA_UNAVAILABLE', '讀取器必須來自工作區以外的系統安裝。')
  const result = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      program,
      args,
      {
        signal,
        env,
        cwd: path.dirname(program),
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: Math.max(65536, files.length * 16),
      },
      (error, stdout) => {
        if (error)
          reject(
            signal?.aborted
              ? signal.reason
              : deliveryError('DELIVERY_METADATA_UNAVAILABLE', '無法核對工作檔的存取權或額外檔案資料。'),
          )
        else resolve(stdout)
      },
    )
    child.stdin?.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EPIPE') reject(err)
    })
    child.stdin?.end(JSON.stringify(files.map((f) => path.join(root, f))))
  })
  const indexes: unknown = JSON.parse(result.replace(/^\uFEFF/, ''))
  if (!Array.isArray(indexes) || !indexes.every((i) => Number.isSafeInteger(i) && i >= 0 && i < files.length))
    throw deliveryError('DELIVERY_METADATA_UNAVAILABLE', '無法核對工作檔的中繼資料回覆。')
  return new Set(indexes.map((i) => files[i]!))
}

/** The caller supplies a path from the verified Git delta. Inspect each physical component before opening a file. */
export async function diskFile(
  root: string,
  file: string,
  maximum: number,
  signal?: AbortSignal,
): Promise<DiskFile> {
  const parts = file.split('/'),
    parents: Pick<BigIntStats, 'dev' | 'ino'>[] = [],
    checked: { name: string; id: string }[] = []
  let name = root
  for (const [i, segment] of parts.entries()) {
    signal?.throwIfAborted()
    const parent = await inspect(name)
    if (!parent?.isDirectory() || parent.isSymbolicLink() || path.relative(name, await realpath(name)))
      throw blocked()
    const id = identity(parent)
    parents.push({ dev: parent.dev, ino: parent.ino })
    checked.push({ name, id })
    if (i && (await inspect(path.join(name, '.git'))))
      throw deliveryError('DELIVERY_NESTED_REPOSITORY', '這個路徑位於另一個 Git 工作區。')
    const aliases = (await readdir(name)).filter((s) => equivalent(s) === equivalent(segment))
    if (aliases.some((s) => s !== segment))
      throw deliveryError('DELIVERY_PATH_COLLISION', '工作區已有大小寫或 Unicode 拼法相同的另一個名稱。')
    name = path.join(name, segment)
    const entry = await inspect(name)
    if (!entry) return { content: null, image: null, parents, identity: checked.map((p) => p.id).join('/') + '/absent:' + i }
    if (entry.isSymbolicLink() || path.relative(name, await realpath(name))) throw blocked()
    if (i !== parts.length - 1) {
      if (!entry.isDirectory()) throw blocked()
      continue
    }
    if (!entry.isFile() || entry.nlink !== 1n) throw blocked()
    if (entry.size > BigInt(maximum))
      throw deliveryError('DELIVERY_FILE_TOO_LARGE', '工作檔超過提案文字檔大小預算。')
    const handle = await open(
      name,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    try {
      const opened = await handle.stat({ bigint: true })
      if (version(opened) !== version(entry)) throw changed()
      const data = Buffer.alloc(Number(opened.size) + 1)
      let read = 0
      while (read < data.length) {
        signal?.throwIfAborted()
        const n = (await handle.read(data, read, data.length - read, read)).bytesRead
        if (!n) break
        read += n
      }
      const current = await inspect(name)
      if (
        read !== Number(opened.size) ||
        !current ||
        version(current) !== version(opened) ||
        version(await handle.stat({ bigint: true })) !== version(opened)
      )
        throw changed()
      for (const dir of checked) {
        const actual = await inspect(dir.name)
        if (!actual?.isDirectory() || identity(actual) !== dir.id) throw changed()
      }
      const content = data.subarray(0, read)
      const mode = process.platform !== 'win32' && Number(entry.mode) & 0o111 ? '100755' : '100644'
      return {
        content, image: imageOf(content, mode), parents, info: entry,
        identity: checked.map((p) => p.id).join('/') + '/' + version(entry),
      }
    } finally {
      await handle.close()
    }
  }
  throw blocked()
}

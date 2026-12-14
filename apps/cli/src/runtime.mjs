import { parseArgs } from 'node:util'
import { realpath, stat, lstat, readFile, open, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createNodeInstaller, unpackNodeTarGzip } from '@ih-neo/runtime-install'
import { createRuntimeInspector } from '@ih-neo/workspace-runtime'
import { localFailure } from '@ih-neo/local-session'

export const runtimeHelp = `ih-neo runtime preview --version X.Y.Z --arch x64|arm64 --directory ABS_PATH [--file ABS_ARCHIVE] [--workspace DIR]
ih-neo runtime install (same options) --confirm DIGEST
ih-neo runtime verify --directory ABS_PATH [--workspace DIR]
Select a new folder outside the workspace. Both sources consult official Node release metadata.
Only an explicitly confirmed install writes Node and npm. Verification is local and does not execute code.`

const invalid = () => localFailure('INVALID_ARGUMENT', runtimeHelp)
const destination = () => localFailure('INVALID_DESTINATION', '請選擇工作區外既有資料夾下的獨立新目錄。')
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const within = (root, value) => {
  const relative = path.relative(root, value)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}
// Resolve the first existing ancestor before creating a receipt directory.
async function physical(value) {
  try {
    return await realpath(value)
  } catch (err) {
    const parent = path.dirname(value)
    if (err.code !== 'ENOENT' || value === parent) throw err
    return path.join(await physical(parent), path.basename(value))
  }
}
async function lookup(file) {
  try {
    return await lstat(file)
  } catch (err) {
    if (err.code === 'ENOENT') return
    throw err
  }
}
export async function manageRuntime(
  [action, ...args],
  { fetchOfficial = globalThis.fetch, signal = new AbortController().signal } = {},
) {
  const string = { type: 'string' }
  let v
  try {
    v = parseArgs({
      args,
      options: {
        workspace: string,
        version: string,
        arch: string,
        file: string,
        directory: string,
        confirm: string,
        json: { type: 'boolean' },
      },
    }).values
  } catch {
    throw invalid()
  }
  const verify = action === 'verify'
  if (
    !['preview', 'install', 'verify'].includes(action) ||
    !v.directory ||
    !path.isAbsolute(v.directory) ||
    v.directory.split(/[\\/]/).includes('..') ||
    Object.values(v).some((x) => typeof x === 'string' && !x.trim()) ||
    (action === 'install') !== (v.confirm !== undefined) ||
    (verify ? v.version || v.arch || v.file : !v.version || !v.arch)
  )
    throw invalid()
  signal.throwIfAborted()
  const workspace = await realpath(path.resolve(v.workspace ?? process.cwd()))
  if (!(await stat(workspace)).isDirectory()) throw invalid()
  const dir = path.resolve(v.directory)
  const target = await physical(dir)
  const home = path.resolve(process.env.IH_NEO_HOME || path.join(homedir(), '.ih-neo'))
  const root = path.join(home, 'runtime-receipts')
  const receiptDir = await physical(root)
  if (
    path.relative(dir, target) !== '' ||
    within(workspace, target) ||
    within(target, workspace) ||
    within(workspace, receiptDir) ||
    within(target, receiptDir) ||
    within(receiptDir, target) ||
    path.relative(receiptDir, path.join(await physical(home), 'runtime-receipts')) !== ''
  )
    throw destination()
  const pin = path.join(receiptDir, digest(process.platform === 'win32' ? dir.toLowerCase() : dir) + '.json')
  const prior = await lookup(pin)
  const installer = createNodeInstaller({
    fetchOfficial,
    unpack: unpackNodeTarGzip,
    inspect: createRuntimeInspector(workspace).inspect,
  })
  if (verify) {
    if (!prior?.isFile() || prior.isSymbolicLink() || prior.size > 65536)
      throw localFailure('RUNTIME_RECEIPT_REQUIRED', '無法找到原始的安置收據。')
    const saved = JSON.parse(await readFile(pin, 'utf8'))
    if (
      saved?.schema !== 1 ||
      typeof saved.installation?.directory !== 'string' ||
      path.relative(saved.installation.directory, dir) !== ''
    )
      throw destination()
    const installation = await installer.reopen(saved.installation, signal)
    return { installation, checked: 'files', executed: false }
  }
  if (prior) throw localFailure('DESTINATION_EXISTS', '安置收據已存在，請使用 verify 核對。')
  const source = v.file ? { kind: 'local', file: v.file } : { kind: 'official' }
  const plan = await installer.prepare(
    { version: v.version, arch: v.arch, format: 'tar.gz', directory: dir, source },
    signal,
  )
  const preview = { directory: plan.directory, source: plan.source, release: plan.release }
  const stamp = digest(['node-install/v1', workspace, pin, preview])
  if (action === 'preview') return { ...preview, digest: stamp }
  if (stamp !== v.confirm)
    throw localFailure('RUNTIME_PLAN_CHANGED', '版本、來源或位置已變更。請重新預覽並確認。')
  signal.throwIfAborted()
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (path.relative(await realpath(root), receiptDir) !== '') throw destination()
  const installation = await plan.install(plan.release.version, signal)
  // From this publication point on, save the result even if the window closes.
  try {
    if (path.relative(await realpath(root), receiptDir) !== '') throw destination()
    const file = await open(pin, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify({ schema: 1, installation }) + '\n')
      await file.sync()
    } finally {
      await file.close()
    }
  } catch {
    throw localFailure(
      'RUNTIME_RECEIPT_UNAVAILABLE',
      '程式檔已安置，但未能保存核對收據。保留現有目錄，請勿重複安裝。',
    )
  }
  return { installation, checked: 'files', executed: false }
}
export async function runRuntime(args) {
  if (args.includes('--help')) return console.log(runtimeHelp)
  const stop = new AbortController(),
    cancel = () => stop.abort()
  process.once('SIGINT', cancel)
  try {
    console.log(JSON.stringify(await manageRuntime(args, { signal: stop.signal })))
  } finally {
    process.off('SIGINT', cancel)
  }
}

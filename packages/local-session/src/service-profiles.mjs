import path from 'node:path'
import { createHash } from 'node:crypto'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

const invalid = () => localFailure('SERVICE_PROFILE_INVALID', '請核對服務名稱、連線方式與參數。')
const routeKey = (value) => createHash('sha256').update(value).digest('hex')
export function connectionEndpoint(profile, access) {
  if (profile.transport !== 'http') {
    if (access !== undefined) throw invalid()
    return
  }
  const selected = access?.endpoint ?? profile.endpoint
  if (
    typeof selected !== 'string' ||
    !URL.canParse(selected) ||
    new URL(selected).origin !== new URL(profile.endpoint).origin ||
    (profile.routeDigest
      ? routeKey(new URL(selected).href) !== profile.routeDigest
      : selected !== profile.endpoint)
  )
    throw localFailure('SERVICE_ACCESS_INVALID', '這個端點與儲存的設定不符，請重新確認完整網址。')
  return new URL(selected).href
}
function normalize(raw, stored = false) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !['mcp', 'lsp'].includes(raw.kind) ||
    typeof raw.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,96}$/.test(raw.id) ||
    typeof raw.label !== 'string' ||
    !raw.label.trim()
  )
    throw invalid()
  if (raw.transport === 'http') {
    if (
      raw.kind !== 'mcp' ||
      !['modern', 'legacy'].includes(raw.mode ?? 'modern') ||
      Object.keys(raw).some(
        (k) =>
          !['id', 'kind', 'label', 'mode', 'transport', 'endpoint'].includes(k) &&
          !(stored && k === 'routeDigest'),
      ) ||
      typeof raw.endpoint !== 'string' ||
      !/^https:\/\/[^/?#@]+(?:\/[^?#]*)?$/i.test(raw.endpoint) ||
      /[\s\\\x00-\x1f\x7f]/.test(raw.endpoint) ||
      !URL.canParse(raw.endpoint)
    )
      throw invalid()
    const u = new URL(raw.endpoint)
    if (u.username || u.password || u.pathname !== (raw.endpoint.slice(8).replace(/^[^/]+/, '') || '/'))
      throw invalid()
    // Custom paths may carry credentials. Only a binding and the origin survive the connection.
    const custom = !['/', '/mcp', '/mcp/'].includes(u.pathname)
    if (
      raw.routeDigest !== undefined &&
      (!stored || !/^[a-f0-9]{64}$/.test(raw.routeDigest) || u.pathname !== '/')
    )
      throw invalid()
    const routeDigest = custom ? routeKey(u.href) : raw.routeDigest
    return {
      id: raw.id,
      kind: 'mcp',
      label: raw.label.trim(),
      mode: raw.mode ?? 'modern',
      transport: 'http',
      endpoint: custom ? u.origin + '/' : u.href,
      ...(routeDigest && { routeDigest }),
    }
  }
  if (
    typeof raw.executable !== 'string' ||
    !path.isAbsolute(raw.executable) ||
    /^[/\\]{2}/.test(raw.executable) ||
    raw.executable.includes('\0') ||
    !Array.isArray(raw.args) ||
    raw.args.some((a) => typeof a !== 'string' || a.includes('\0')) ||
    Object.keys(raw).some(
      (k) =>
        ![
          'id',
          'label',
          'kind',
          'executable',
          'args',
          'mode',
          'languageId',
          'initializationOptions',
        ].includes(k),
    )
  )
    throw invalid()
  const common = {
    id: raw.id,
    kind: raw.kind,
    label: raw.label.trim(),
    executable: raw.executable,
    args: [...raw.args],
  }
  if (raw.kind === 'mcp') {
    if (
      !['modern', 'legacy'].includes(raw.mode ?? 'modern') ||
      raw.languageId !== undefined ||
      raw.initializationOptions !== undefined
    )
      throw invalid()
    return { ...common, mode: raw.mode ?? 'modern' }
  }
  if (raw.mode !== undefined || typeof raw.languageId !== 'string' || !raw.languageId.trim()) throw invalid()
  if (
    raw.initializationOptions !== undefined &&
    (!raw.initializationOptions ||
      Array.isArray(raw.initializationOptions) ||
      typeof raw.initializationOptions !== 'object')
  )
    throw invalid()
  return {
    ...common,
    languageId: raw.languageId.trim(),
    ...(raw.initializationOptions !== undefined && {
      initializationOptions: JSON.parse(JSON.stringify(raw.initializationOptions)),
    }),
  }
}

export function serviceProfiles(storage, root, workspaceId, assertWorkspace) {
  const log = featureJournal(storage, root, workspaceId, {
    kind: 'ih-neo/service-profiles',
    schema: 1,
    workspaceId,
  })
  async function read() {
    await assertWorkspace()
    return log.read((rows, decode) => ({
      revision: rows.length,
      profiles: rows.length ? decode(rows.at(-1)).map((raw) => normalize(raw, true)) : [],
    }))
  }
  async function edit(input) {
    const before = await read()
    if (!Number.isSafeInteger(input?.revision) || input.revision !== before.revision)
      throw localFailure('SERVICE_PROFILES_CHANGED', '服務設定已變更，請重新整理。')
    const profile = input.remove === true ? null : normalize(input.profile)
    const id = profile?.id ?? input.id
    if (!profile && !before.profiles.some((v) => v.id === id)) throw invalid()
    const profiles = before.profiles.filter((v) => v.id !== id)
    if (profile) profiles.push(profile)
    if (!(await log.append(before.revision, profiles, assertWorkspace)))
      throw localFailure('SERVICE_PROFILES_CHANGED', '服務設定已由其他視窗更新。')
    return { revision: before.revision + 1, profiles }
  }
  return { read, edit }
}

import { createRuntimeInspector } from '@ih-neo/workspace-runtime'
import { probeVitestRuntime } from '@ih-neo/proposal-verifier'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
export function projectTestRuntime(storage, root, workspace, scope, assertWorkspace) {
  const log = featureJournal(storage, root, scope, {
    kind: 'ih-neo/test-runtime',
    schema: 1,
    workspace: scope,
  })
  function read() {
    return log.read((rows, decode) => ({
      revision: rows.length,
      selected: rows.length ? decode(rows.at(-1)) : null,
    }))
  }
  const inspector = createRuntimeInspector(workspace)
  let lastCheck
  function changed() {
    return localFailure('TEST_RUNTIME_REVISION_CHANGED', '測試執行環境已更新，請重新讀取。')
  }
  async function set(file, revision, signal) {
    await assertWorkspace()
    signal.throwIfAborted()
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw localFailure('TEST_RUNTIME_REVISION_REQUIRED', '請重新讀取測試執行環境設定。')
    const info = file === null ? null : await inspector.inspect(file, signal)
    const entry = info ? { file: info.file, sha256: info.sha256 } : { cleared: true }
    if (
      !(await log.append(revision, entry, async () => {
        await assertWorkspace()
        signal.throwIfAborted()
      }))
    )
      throw changed()
    lastCheck = undefined
    return status()
  }
  /** @param {string} [override] */
  async function status(override) {
    const r = await read(),
      selected = r.selected?.cleared ? null : r.selected
    return {
      revision: r.revision,
      configured: typeof override === 'string' || !!selected,
      source: override ? 'launch' : selected ? 'workspace' : null,
      file: override ?? selected?.file ?? null,
      sha256: override ? null : (selected?.sha256 ?? null),
    }
  }
  function resolve(selection, signal) {
    if (!selection.file) throw localFailure('VERIFY_RUNTIME_REQUIRED', '請先在專案測試中選擇 Linux Node。')
    return inspector.inspect(selection.file, signal, selection.sha256 ?? undefined)
  }
  /** @returns {import('@ih-neo/workspace-runtime').RuntimeProfile | undefined} */
  function observed(selection, sha256, distribution) {
    return lastCheck?.revision === selection.revision &&
      lastCheck.distribution === distribution &&
      lastCheck.profile.runtimeSha256 === sha256
      ? lastCheck.profile
      : undefined
  }
  /** Explicit operator action. Listing scripts or selecting a binary never starts a guest. */
  /** @param {AbortSignal} signal @param {{node?:string,distribution?:string,revision:number}} options
   * @returns {Promise<import('@ih-neo/workspace-runtime').RuntimeProfile>} */
  async function check(signal, { node, distribution = 'Ubuntu', revision }) {
    await assertWorkspace()
    const selection = await status(node)
    if (selection.revision !== revision) throw changed()
    const info = await resolve(selection, signal)
    lastCheck = undefined
    const profile = await probeVitestRuntime(
      {
        node: info.file,
        expectedRuntimeSha256: info.sha256,
        workspace,
        distribution,
      },
      signal,
    )
    await assertWorkspace()
    if ((await status(node)).revision !== revision) throw changed()
    await inspector.inspect(selection.file, signal, info.sha256)
    signal.throwIfAborted()
    lastCheck = { revision, distribution, profile: Object.freeze(profile) }
    return profile
  }
  return { set, status, resolve, observed, check }
}

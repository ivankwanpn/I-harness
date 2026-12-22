import { readFile } from 'node:fs/promises'
import { COMMIT_LOG_GENERATION, decodeCommit, generationPath } from '@ih-neo/session-commit-log'
import { featureJournal } from './feature-journal.mjs'
import { ensureStateRoot, readStateRoot } from './state-root.mjs'
import { localFailure, withResource } from './resource.mjs'
import { isDeepStrictEqual } from 'node:util'

export const STATE_ROOT_BINDING_KIND = 'ih-neo/state-root-binding'
const relocation = () => localFailure('RELOCATION_REQUIRED', '日誌與狀態根身分不符；請先離線搬移。')

async function rawHeader(root, id) {
  let text
  try {
    text = await readFile(generationPath(root, id, COMMIT_LOG_GENERATION), 'utf8')
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw cause
  }
  if (!text.endsWith('\n')) throw localFailure('FEATURE_JOURNAL_INVALID', '無法核對功能紀錄與原始會話。')
  try {
    const [line] = text.slice(0, -1).split('\n')
    const record = decodeCommit(line)
    return record.ops?.[0]?.kind === 'header' ? record.ops[0].value : null
  } catch {
    throw localFailure('FEATURE_JOURNAL_INVALID', '無法核對功能紀錄與原始會話。')
  }
}

/** Check the header from the same generation a passive projection decoded. */
export async function inspectBoundHeader(existing, base, id, stateRoot) {
  const binding = existing.stateBinding
  const rest = { ...existing }
  delete rest.stateBinding
  if (!isDeepStrictEqual(rest, base))
    throw localFailure('FEATURE_JOURNAL_INVALID', '無法核對功能紀錄與原始會話。')
  if (binding === undefined) return { kind: 'legacy', header: base }
  if (
    !binding ||
    typeof binding !== 'object' ||
    binding.kind !== STATE_ROOT_BINDING_KIND ||
    binding.schema !== 1 ||
    binding.journalId !== id ||
    typeof binding.stateId !== 'string'
  )
    throw localFailure('FEATURE_JOURNAL_INVALID', '無法核對功能紀錄與原始會話。')
  const manifest = await readStateRoot(stateRoot)
  if (!manifest || manifest.stateId !== binding.stateId) throw relocation()
  return { kind: 'bound', header: existing }
}

/**
 * Feature journal with optional state-root identity binding carried in the
 * digest-covered commit header for new writes. Legacy unbound journals remain
 * readable/writable in place, without silent adoption; explicit migration is a
 * separate offline operation (not implemented in this slice).
 */
export function boundFeatureJournal(storage, root, id, header, options) {
  if (!options || typeof options.stateRoot !== 'string' || !options.stateRoot) {
    throw new TypeError('boundFeatureJournal requires {stateRoot}.')
  }
  const base = Object.freeze({ ...header })
  const stateRoot = options.stateRoot
  const bindingFor = (stateId) => Object.freeze({ kind: STATE_ROOT_BINDING_KIND, schema: 1, stateId, journalId: id })
  const inspect = async () => {
    const existing = await rawHeader(root, id)
    if (existing === null) return { kind: 'missing' }
    return inspectBoundHeader(existing, base, id, stateRoot)
  }
  // Acquire the reader before deciding which binding is present. The first
  // reservation can create a bound journal while a passive read is opening.
  // Keep the strict tail check and compare against the reader's own header.
  const { read } = featureJournal(storage, root, id, base, {
    readHeader: async () => (await inspect()).header,
  })
  async function writerJournal() {
    const state = await inspect()
    if (state.kind !== 'missing') return { journal: featureJournal(storage, root, id, state.header), state }
    const manifest = await ensureStateRoot(stateRoot)
    const headerWithBinding = { ...base, stateBinding: bindingFor(manifest.stateId) }
    return { journal: featureJournal(storage, root, id, headerWithBinding), state: { kind: 'bound', header: headerWithBinding } }
  }
  async function change(build, authorize) {
    await authorize?.()
    const { journal } = await writerJournal()
    // Re-check binding before each write iff the journal already existed; new
    // creation used the freshly ensured manifest above.
    const state = await inspect()
    if (state.kind === 'bound') {
      const manifest = await readStateRoot(stateRoot)
      if (!manifest || manifest.stateId !== state.header.stateBinding.stateId) throw relocation()
    }
    return journal.change(build, authorize)
  }
  function append(revision, value, authorize) {
    return change((rows) => (rows.length === revision ? value : undefined), authorize)
  }
  return { read, change, append }
}

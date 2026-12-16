import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { featureJournal } from './feature-journal.mjs'
import { operatorJobId } from './jobs.mjs'
import { localFailure } from './resource.mjs'

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const automaticSummaryOperationId = (id, birth, end) => 'auto-summary-' + hash([id, birth, end])
const count = (n) => Number.isSafeInteger(n) && n >= 0
const positive = (n) => count(n) && n > 0
const publicId = (s) =>
  typeof s === 'string' && s.length <= 256 && s.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(s)
const digest = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const summaryKey = (s) => typeof s === 'string' && /^history-summary\/v1\/[a-f0-9]{64}$/.test(s)
const fields = (value, required, optional = []) =>
  value !== null &&
  typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Reflect.ownKeys(value).every((key) => required.includes(key) || optional.includes(key))

function invalid() {
  throw localFailure('AUTO_SUMMARY_CONTROL_INVALID', '無法核對自動摘要控制的選擇或證據。')
}

function route(value) {
  if (
    !fields(value, ['profile', 'model', 'fingerprint', 'protocol'], ['reasoningEffort']) ||
    !(value.profile === null || publicId(value.profile)) ||
    !publicId(value.model) ||
    !digest(value.fingerprint) ||
    !publicId(value.protocol) ||
    !(value.reasoningEffort == null || publicId(value.reasoningEffort))
  )
    invalid()
  const { profile, model, fingerprint, protocol, reasoningEffort = null } = value
  return { profile, model, fingerprint, protocol, reasoningEffort }
}

function reservation(value, sessionId, birth, policyVersion) {
  if (
    !fields(
      value,
      ['sessionBirth', 'selection', 'manualSelectionVersion', 'priorSummaryKey', 'through', 'evidence'],
      ['budget', 'pressure'],
    )
  )
    invalid()
  const { sessionBirth, manualSelectionVersion, priorSummaryKey, through, evidence, budget, pressure } = value
  if (
    sessionBirth !== birth ||
    !count(manualSelectionVersion) ||
    manualSelectionVersion >= Number.MAX_SAFE_INTEGER ||
    !(priorSummaryKey === null || (manualSelectionVersion > 0 && summaryKey(priorSummaryKey))) ||
    !fields(through, ['sourceSessionId', 'inputId', 'end'], ['messageIndex']) ||
    !publicId(through.sourceSessionId) ||
    !publicId(through.inputId) ||
    !positive(through.end) ||
    (through.messageIndex !== undefined && !count(through.messageIndex)) ||
    !fields(evidence, ['turn', 'input', 'output', 'source'])
  )
    invalid()

  const { turn, input, output, source } = evidence
  if (
    !fields(turn, ['inputId', 'admitted', 'start', 'end'], ['digest']) ||
    (turn.digest !== undefined && !digest(turn.digest)) ||
    !publicId(turn.inputId) ||
    !positive(turn.admitted) ||
    !positive(turn.start) ||
    !positive(turn.end) ||
    (through.sourceSessionId === sessionId &&
      (through.end > turn.end || (through.end === turn.end && through.messageIndex === undefined))) ||
    !fields(input, ['step', 'tokens', 'ceiling']) ||
    !positive(input.step) ||
    input.step < turn.start ||
    !(input.tokens === null || count(input.tokens)) ||
    !(input.ceiling === null || positive(input.ceiling)) ||
    !fields(output, ['step', 'tokens']) ||
    !positive(output.step) ||
    output.step < input.step ||
    output.step >= turn.end ||
    !(output.tokens === null || count(output.tokens)) ||
    !fields(source, ['sha256', 'turnCount', 'messageCount']) ||
    !digest(source.sha256) ||
    !positive(source.turnCount) ||
    !positive(source.messageCount) ||
    source.turnCount > source.messageCount
  )
    invalid()

  let plannedBudget
  if (budget !== undefined) {
    if (!fields(budget, ['historyBytes', 'outputBytes'], ['maxRequestBytes', 'maxOutputTokens'])) invalid()
    const { historyBytes, outputBytes, maxRequestBytes, maxOutputTokens } = budget
    if (
      !count(historyBytes) ||
      !count(outputBytes) ||
      (maxRequestBytes !== undefined && !positive(maxRequestBytes)) ||
      (maxOutputTokens !== undefined && !positive(maxOutputTokens))
    )
      invalid()
    plannedBudget = {
      historyBytes,
      outputBytes,
      ...(maxRequestBytes !== undefined && { maxRequestBytes }),
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    }
  }

  let pressureEvidence
  if (pressure !== undefined) {
    if (!fields(pressure, ['provider', 'localHistory'])) invalid()
    const { provider, localHistory } = pressure
    if (typeof provider !== 'boolean' || typeof localHistory !== 'boolean' || !(provider || localHistory))
      invalid()
    pressureEvidence = { provider, localHistory }
  }

  // A local completed turn is consumed even when the policy changes.
  const operationId = automaticSummaryOperationId(sessionId, birth, turn.end)
  return {
    policyVersion,
    operationId,
    jobId: operatorJobId(sessionId, birth, operationId),
    sessionBirth,
    selection: route(value.selection),
    manualSelectionVersion,
    priorSummaryKey,
    through: {
      sourceSessionId: through.sourceSessionId,
      inputId: through.inputId,
      end: through.end,
      ...(through.messageIndex !== undefined && { messageIndex: through.messageIndex }),
    },
    evidence: {
      turn: {
        inputId: turn.inputId,
        admitted: turn.admitted,
        start: turn.start,
        end: turn.end,
        ...(turn.digest && { digest: turn.digest }),
      },
      input: { step: input.step, tokens: input.tokens, ceiling: input.ceiling },
      output: { step: output.step, tokens: output.tokens },
      source: { sha256: source.sha256, turnCount: source.turnCount, messageCount: source.messageCount },
    },
    ...(plannedBudget && { budget: plannedBudget }),
    ...(pressureEvidence && { pressure: pressureEvidence }),
    dispatchClaimed: false,
  }
}

function settlement(intent, result) {
  if (!fields(result, ['status'], ['receipt'])) invalid()
  const { status, receipt } = result
  if (status === 'applied') {
    if (
      !intent.dispatchClaimed ||
      !fields(receipt, ['jobId', 'selectionVersion', 'summaryKey']) ||
      receipt.jobId !== intent.jobId ||
      receipt.selectionVersion !== intent.manualSelectionVersion + 1 ||
      !summaryKey(receipt.summaryKey) ||
      receipt.summaryKey === intent.priorSummaryKey
    )
      invalid()
    return {
      intent,
      status,
      receipt: {
        jobId: receipt.jobId,
        selectionVersion: receipt.selectionVersion,
        summaryKey: receipt.summaryKey,
      },
    }
  }
  if (status === 'superseded' && receipt != null) {
    if (
      !intent.dispatchClaimed ||
      !fields(receipt, [
        'kind',
        'jobId',
        'summaryKey',
        'expectedVersion',
        'successorVersion',
        'successorKey',
        'successorDigest',
        'observedVersion',
      ]) ||
      receipt.kind !== 'selection-conflict' ||
      receipt.jobId !== intent.jobId ||
      !summaryKey(receipt.summaryKey) ||
      receipt.expectedVersion !== intent.manualSelectionVersion ||
      receipt.successorVersion !== receipt.expectedVersion + 1 ||
      !count(receipt.observedVersion) ||
      receipt.observedVersion < receipt.successorVersion ||
      !digest(receipt.successorDigest) ||
      (receipt.successorKey !== null && !summaryKey(receipt.successorKey))
    )
      invalid()
    return { intent, status, receipt: { ...receipt } }
  }
  if (!['unconfirmed', 'failed', 'skipped', 'superseded', 'disabled'].includes(status) || receipt != null)
    invalid()
  return { intent, status, receipt: null }
}

/**
 * Local control for one session birth. Inputs use public identities, coordinates, digests,
 * counts and flags. The caller verifies completed history, pressure and actual model/job evidence.
 * Mutations return booleans. Read the journal after a storage error to resolve uncertain writes.
 */
export function autoSummaryControl(storage, root, sessionId, birth, authorize) {
  if (!publicId(sessionId) || !digest(birth)) invalid()
  const journal = featureJournal(storage, root, hash([sessionId, birth]), {
    kind: 'ih-neo/auto-summary-control',
    schema: 1,
    sessionId,
    birth,
  })
  const stateOf = (rows, decode) =>
    rows.length
      ? decode(rows.at(-1))
      : {
          policyVersion: 0,
          enabled: false,
          selection: null,
          pending: null,
          lastSettled: null,
          recovery: null,
        }
  const change = (build) =>
    journal.change((rows, decode) => build(stateOf(rows, decode), rows, decode), authorize)
  const current = (state, intentId) => {
    const { pending } = state
    if (
      state.enabled &&
      pending &&
      pending.operationId === intentId &&
      pending.policyVersion === state.policyVersion &&
      isDeepStrictEqual(pending.selection, state.selection)
    )
      return pending
  }
  const finish = (state, intent, result) => ({
    ...state,
    pending: null,
    lastSettled: settlement(intent, result),
  })

  async function configure(expectedPolicyVersion, selectionOrNull) {
    const selection = selectionOrNull === null ? null : route(selectionOrNull)
    let unchanged = false
    const saved = await change((state) => {
      if (state.policyVersion !== expectedPolicyVersion) return
      if (isDeepStrictEqual(state.selection, selection)) {
        unchanged = true
        return
      }
      if (!positive(state.policyVersion + 1)) invalid()
      const previous = state.pending
        ? finish(state, state.pending, { status: selection ? 'superseded' : 'disabled' })
        : state
      return { ...previous, policyVersion: state.policyVersion + 1, enabled: selection !== null, selection }
    })
    return saved || unchanged
  }

  async function reserve(expectedPolicyVersion, intent) {
    if (!count(expectedPolicyVersion)) invalid()
    const pending = reservation(intent, sessionId, birth, expectedPolicyVersion)
    return change((state, rows, decode) => {
      if (
        !state.enabled ||
        state.policyVersion !== expectedPolicyVersion ||
        state.pending ||
        !isDeepStrictEqual(state.selection, pending.selection) ||
        pending.evidence.turn.end <= (state.lastSettled?.intent.evidence.turn.end ?? 0)
      )
        return
      // A fresh trigger must not retry a previously claimed source cut, even after a route change.
      const alreadyClaimed = rows.some((row) => {
        const previous = decode(row).pending
        return (
          previous?.dispatchClaimed &&
          (isDeepStrictEqual(previous.through, pending.through) ||
            previous.evidence.source.sha256 === pending.evidence.source.sha256)
        )
      })
      if (!alreadyClaimed) return { ...state, pending }
    })
  }

  /** A preflight can finish after another host claims the job. Check under the same writer as the claim. */
  function supersedeUnclaimed(intentId) {
    return change((state) => {
      const intent = current(state, intentId)
      if (intent?.dispatchClaimed !== false) return
      return finish(state, intent, { status: 'superseded' })
    })
  }

  /** Pass null for an unidentified route. Await the one job handoff in fn and settle outside it. */
  async function withPolicyIfCurrent(intentId, actualSelection, fn) {
    const selected = actualSelection === null ? null : route(actualSelection)
    let claimed = false
    await change((state) => {
      const intent = current(state, intentId)
      if (!intent || intent.dispatchClaimed) return
      if (!isDeepStrictEqual(intent.selection, selected))
        return finish(state, intent, { status: 'superseded' })
      claimed = true
      return { ...state, pending: { ...intent, dispatchClaimed: true } }
    })
    if (!claimed) return false

    let invoked = false
    await change(async (state) => {
      const intent = current(state, intentId)
      if (!intent?.dispatchClaimed) return
      await authorize?.()
      await fn(structuredClone(intent))
      invoked = true
    })
    return invoked
  }

  /**
   * Spend the control authorization once, then write the original job's dispatch receipt under
   * the control writer. Resolve the callback only after the native receipt is confirmed, or
   * return false if the job refuses dispatch. Send the model request after this method returns true.
   */
  async function authorizeModelDispatch(intentId, actualSelection, writeDispatchReceipt) {
    const selected = actualSelection === null ? null : route(actualSelection)
    let claimed
    await change((state) => {
      const intent = current(state, intentId)
      if (
        !intent?.dispatchClaimed ||
        intent.modelDispatchAuthorizationUsed ||
        !isDeepStrictEqual(intent.selection, selected)
      )
        return
      // Persist the fence before crossing into another ledger. Only the job receipt proves dispatch.
      claimed = { ...intent, modelDispatchAuthorizationUsed: true }
      return { ...state, pending: claimed }
    })
    if (!claimed) return false

    let confirmed = false
    await change(async (state) => {
      const intent = current(state, intentId)
      if (!isDeepStrictEqual(intent, claimed)) return
      await authorize?.()
      confirmed = (await writeDispatchReceipt(structuredClone(intent))) !== false
    })
    return confirmed
  }

  /**
   * The callback runs under the control writer. Look up the original job and verify its binding
   * and source. For applied, require dispatchClaimed and CAS manualSelectionVersion and
   * priorSummaryKey, or recognize the same job's exact summary at manualSelectionVersion + 1.
   * All other selection states fail closed.
   * A thrown callback leaves the intent pending for reconciliation. Never dispatch from here.
   */
  async function settle(intentId, fn) {
    return change(async (state) => {
      const intent = current(state, intentId)
      if (!intent) return
      await authorize?.()
      const next = finish(state, intent, await fn(structuredClone(intent)))
      if (next.lastSettled.status === 'applied') {
        // One manual restore point. Use selection CAS at this exact applied version and key.
        next.recovery = {
          operationId: intent.operationId,
          manualSelectionVersion: intent.manualSelectionVersion,
          priorSummaryKey: intent.priorSummaryKey,
          ...next.lastSettled.receipt,
        }
      }
      return next
    })
  }

  return {
    read: () => journal.read(stateOf),
    configure,
    reserve,
    supersedeUnclaimed,
    withPolicyIfCurrent,
    authorizeModelDispatch,
    settle,
  }
}

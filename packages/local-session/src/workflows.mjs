import path from 'node:path'
import { createHash } from 'node:crypto'
import { acknowledgeInterruptedTurn, cancelQueuedInput } from '@ih-neo/core'
import { selectModel, restoreInputModel } from './model.mjs'
import { commitLogJournal, openTextEventHistory } from '@ih-neo/commit-log-journal'
import { replayWorkflow, transitionWorkflow } from '@ih-neo/workflow'
import { featureJournal } from './feature-journal.mjs'
import { withResource, localFailure } from './resource.mjs'

const changed = () => localFailure('WORKFLOW_CHANGED', '請先核對目前的工作流程及版本。')
const invalid = () => localFailure('INVALID_WORKFLOW', '請核對步驟定義和操作。')
const tag = (scope) => createHash('sha256').update(JSON.stringify(scope)).digest('hex')
function description(state, receipt) {
  const { ref, phase, completed, definition, latest } = state
  return {
    version: tag(ref),
    phase,
    completed,
    total: definition?.steps.length ?? 0,
    runId: ref.runId,
    name: definition?.name,
    ...(latest && {
      step: {
        name: latest.name,
        number: latest.stepIndex + 1,
        attempt: latest.attempt,
        inputId: latest.inputId,
        status: receipt?.status ?? latest.status,
      },
    }),
    ...(phase === 'ready' && { next: definition.steps[completed] }),
  }
}

// The host owns the model binding. A workflow definition is data and cannot
// select a destination. Changing the environment cannot redirect a reservation.
async function clientFor(load, selection, saved, preset, signal) {
  signal.throwIfAborted()
  if (saved) return restoreInputModel(load, saved, signal)
  const model = selection ?? preset
  return selectModel(load, {
    profile: model?.profile ?? undefined,
    model: model?.model,
    reasoningEffort: model?.reasoningEffort,
  })
}

async function executeStep({ location, log, input, client, queued, signal }) {
  signal.throwIfAborted()
  const run = await location.execute(log, client, { offerProposalTools: false, queueSignal: signal })
  return withResource(run, async ({ session, submit }) => {
    const stop = () => {
      void session.cancel(input.inputId).catch(() => {})
    }
    if (!queued) {
      signal.throwIfAborted()
      await submit(input.inputId, input.text, client, false)
    }
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    try {
      return await session.settled(input.inputId)
    } finally {
      signal.removeEventListener('abort', stop)
    }
  })
}

// One writer owns reservation, acknowledgement and dispatch. Recovery of a
// committed start never submits the message again. Only a queued or unadmitted
// step may reach the original model after explicit recovery.
export function workflows({ location, root, storage, load, assertWorkspace }) {
  return async function run(sessionId, runId, command = { action: 'status' }, dispatch) {
    if (typeof runId !== 'string' || !/^[-\w]{1,120}$/.test(runId)) throw invalid()
    await assertWorkspace()
    const loc = location(sessionId)
    const { action, definition, version, selection, signal = load.signal } = command
    const passive = action === 'status'
    return withResource(passive ? await loc.read() : await loc.writer(true), async (log) => {
      const birth = log.records()[0].digest
      const scope = { sessionId, birth, runId }
      const journal = featureJournal(storage, path.join(root, birth), tag(scope), {
        kind: 'ih-neo/workflow',
        schema: 1,
        ...scope,
      })
      let saved
      let state = await journal.read((rows, decode) =>
        replayWorkflow(
          scope,
          rows.map((row) => {
            const value = decode(row)
            if (!Object.hasOwn(value, 'event')) return value
            if (!value.binding || !['start', 'continue', 'retry'].includes(value.event?.command?.type))
              throw changed()
            saved = value.binding
            return value.event
          }),
        ),
      )
      if (!passive && (action === 'start' ? state.phase !== 'idle' : version !== tag(state.ref)))
        throw changed()
      const advancing = ['start', 'continue', 'retry'].includes(action)
      const planned = advancing
        ? transitionWorkflow(state, {
            type: action,
            expected: state.ref,
            ...(action === 'start' && { definition }),
          })
        : undefined
      if (advancing && (planned.kind !== 'applied' || !planned.input)) throw invalid()
      let receipt,
        otherPending = false
      for (const row of openTextEventHistory(log).inputs) {
        if (row.inputId === planned?.input?.inputId) throw changed()
        if (row.inputId === state.latest?.inputId) receipt = row
        else if (row.status === 'queued' || row.status === 'started') otherPending = true
      }
      if (
        receipt &&
        (receipt.text !== state.latest.text ||
          receipt.images?.length ||
          (saved && receipt.binding?.fingerprint !== saved.fingerprint))
      )
        throw changed()
      if (passive) return description(state, receipt)
      const append = async (next, binding) => {
        if (next.kind !== 'applied') throw invalid()
        const value = binding ? { event: next.event, binding } : next.event
        if (!(await journal.append(state.ref.revision, value, assertWorkspace))) throw changed()
        state = next.state
      }
      const record = (command) => append(transitionWorkflow(state, { ...command, expected: state.ref }))
      const settle = async (row) => {
        const { inputId, text, status } = row
        if (inputId !== state.latest.inputId || text !== state.latest.text || row.images?.length)
          throw changed()
        if (status === 'queued' || status === 'started') throw changed()
        await record({ type: 'receipt', inputId, text, status })
        return description(state, row)
      }
      if (action === 'recover' && state.phase !== 'waiting') throw invalid()
      if (state.phase === 'waiting' && receipt && ['recover', 'cancel'].includes(action)) {
        if (receipt.status === 'started') {
          receipt = await acknowledgeInterruptedTurn(commitLogJournal(log), receipt.inputId, receipt.start)
        } else if (receipt.status === 'queued' && action === 'cancel') {
          receipt = await cancelQueuedInput(commitLogJournal(log), receipt.inputId)
        }
        if (receipt.status !== 'queued') {
          const result = await settle(receipt)
          if (action === 'recover' || state.phase === 'completed') return result
        }
      }
      if (action === 'cancel') {
        await record({ type: 'cancel' })
        return description(state)
      }
      if (!advancing && action !== 'recover') throw invalid()
      if (otherPending) throw localFailure('SESSION_BUSY', '請先處理正在執行或排隊的訊息。')
      const recovering = action === 'recover'
      if (recovering && selection) throw invalid()
      const original = recovering
        ? (saved ?? receipt?.binding)
        : selection
          ? undefined
          : (saved ?? receipt?.binding)
      if (recovering && !original) throw changed()
      const client = await clientFor(load, selection, original, log.header().preset?.model, signal)
      try {
        signal.throwIfAborted()
        if (!recovering) await append(planned, client.binding)
        const input = state.latest
        await assertWorkspace()
        const data = {
          input,
          log,
          location: loc,
          client,
          queued: recovering && receipt?.status === 'queued',
          signal,
        }
        if (!dispatch) return settle(await executeStep(data))
        // External hosts can supply their own execution, but cannot invent receipts.
        await dispatch(data)
        const actual = openTextEventHistory(log).inputs.find((i) => i.inputId === input.inputId)
        if (!actual || actual.binding?.fingerprint !== client.binding.fingerprint) throw changed()
        return settle(actual)
      } finally {
        await client.dispose?.()
      }
    })
  }
}

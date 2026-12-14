import { deliveryPredicate } from './delivery-control.ts'
import type { AdmittedInput, ContractInput, PendingInput } from '../inbox.ts'
import { canClaimInputAtStep, SYSTEM_INPUT_PLUGIN } from '../inbox.ts'
import { currentInputTurn } from '../input-lifecycle.ts'
import { readInbox } from '../inbox-view.ts'
import { copyConversationData } from '../conversation/render.ts'
import type { SessionView } from './types.ts'
import type { InputFacts, ProducerFactOutcome } from './ports.ts'
import { committedFactSeqs } from './outcome.ts'

/** Managed mailbox mutates only through its injected input owner. Synchronous
 * Inbox remains the separate, explicitly nondurable memory API. */
export class AsyncInbox {
  constructor(private readonly session: SessionView,
    private readonly inputFacts: (signal?: AbortSignal) => InputFacts<ProducerFactOutcome>, private readonly fromSeq = 0) {}
  pending(): PendingInput[] {
    const pending = readInbox(this.session, this.fromSeq).pending()
    if (!pending.length) return []
    const eligible = deliveryPredicate(this.session)
    return copyConversationData(pending.filter(input => eligible(input.inputId)))
  }
  isPending(inputId: string): boolean { return readInbox(this.session, this.fromSeq).isPending(inputId) && deliveryPredicate(this.session)(inputId) }
  async admit(input: AdmittedInput | ContractInput, signal?: AbortSignal): Promise<number> {
    const [seq] = committedFactSeqs(await this.inputFacts(signal).admit('requestedRoute' in input
      ? { type: 'agent/input/admitted', version: 2, ...input }
      : { type: 'agent/input/admitted', version: 1, ...input }))
    return seq!
  }
  async cancel(inputId: string, reason?: string): Promise<boolean> {
    if (!readInbox(this.session,this.fromSeq).isPending(inputId)) return false
    const outcome = await this.inputFacts().cancel({ type: 'agent/input/cancelled', version: 1, inputId, ...(reason !== undefined ? { reason } : {}) })
    if (outcome.kind === 'not-issued' && outcome.code === 'FACT_INVALID_GROUP' && !readInbox(this.session,this.fromSeq).isPending(inputId)) return false
    committedFactSeqs(outcome)
    return true
  }
  async claimAtStepBoundary(facts?: InputFacts<ProducerFactOutcome>, prepare?: (input: PendingInput) => Promise<import('../events/input-preparation.ts').PreparedInputResult | undefined>, claim?: InputFacts<ProducerFactOutcome>['claim']): Promise<void> {
    const turn = currentInputTurn(this.session)
    for (const input of this.pending().filter(candidate => canClaimInputAtStep(candidate, turn))) {
      const preparation = await prepare?.(input)
      committedFactSeqs(await (claim ?? (facts ?? this.inputFacts()).claim)({ type: 'agent/input/promoted', version: 1, inputId: input.inputId }, {
        type: 'user/message', text: input.text, ...(input.provenance ? { provenance: input.provenance } : {}),
        input: { inputId: input.inputId, intent: input.intent, ...(input.provenance ? { provenance: input.provenance } : {}), ...(input.synthetic ? { synthetic: input.synthetic } : {}) },
        ...(input.images?.length ? { imageInputId: input.inputId } : {}),
        ...(input.intent === 'system' ? { source: { kind: 'plugin', plugin: SYSTEM_INPUT_PLUGIN } as const } : {}),
      }, preparation))
    }
  }
}

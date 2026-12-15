import type { TimelineItem } from "./activity-groups.ts"
import type { GenerationReading, TimelineRow } from "./project.ts"
export interface WorkStage { kind: "work-stage"; id: string; count: number; expanded: boolean; generation?: GenerationReading }
export type WorkItem = TimelineItem | WorkStage

type Turn = NonNullable<TimelineRow["turn"]>

interface StagePlan {
  id: string
  count: number
  finalId: string | undefined
  generation: GenerationReading | undefined
  work(row: TimelineItem): boolean
}

/**
 * One stage per completed Turn, as the reference clients fold a finished
 * turn's process into a single work disclosure (DSH's turn process, ZCode's
 * 已工作 group). A row outside the group — a queued input, another Turn's
 * row, a notice without a Turn — keeps its place and no longer splits the
 * Turn's work into several groups.
 */
function stagePlans(items: readonly TimelineItem[]): Map<string, StagePlan> {
  const turns = new Map<string, { turn: Turn; rows: TimelineItem[] }>()
  for (const item of items) {
    const turn = item.turn
    if (!turn?.complete) continue
    let entry = turns.get(turn.id)
    if (!entry) turns.set(turn.id, (entry = { turn, rows: [] }))
    entry.rows.push(item)
  }
  const plans = new Map<string, StagePlan>()
  for (const [turnId, { turn, rows }] of turns) {
    // Only an ended turn's last substantive assistant message is treated as
    // final. A prior commentary followed by a tool is still intermediate work.
    const last = rows.findLast((row) => row.kind === "message" || row.kind === "tool" || row.kind === "activity-group" || (row.kind === "other" && row.label === "reasoning"))
    const finalId = !turn.endsBeyondPage && last?.kind === "message" && last.role === "assistant" && !last.transient ? last.id : undefined
    // Thinking, commentary, tools and background inputs share the same ordered
    // work disclosure. The first thought remains a collapsed hint inside it.
    const work = (row: TimelineItem) => row.id !== finalId && row.kind !== "outcome" && row.kind !== "failure"
      && !(row.kind === "message" && row.role === "user")
    plans.set(turnId, {
      id: `work:${turnId}`,
      count: rows.filter(work).length,
      finalId,
      generation: finalId === undefined ? turn.generation : undefined,
      work,
    })
  }
  return plans
}

/** A stage hides intermediate work only. Headers/children stay flat so the
 * existing virtualizer, rather than a giant nested DOM, still bounds rendering. */
export function workStages(items: readonly TimelineItem[], open: ReadonlyMap<string, boolean>): WorkItem[] {
  const plans = stagePlans(items)
  const result: WorkItem[] = []
  const opened = new Set<string>()
  for (const row of items) {
    const plan = row.turn?.complete ? plans.get(row.turn.id) : undefined
    if (!plan) { result.push(row); continue }
    if (plan.finalId !== undefined && row.id === plan.finalId && row.kind === "message" && !row.interrupted && row.turn?.generation) {
      result.push({ ...row, generation: row.turn.generation })
      continue
    }
    if (!plan.work(row)) { result.push(row); continue }
    if (!opened.has(plan.id)) {
      opened.add(plan.id)
      if (plan.count) result.push({ kind: "work-stage", id: plan.id, count: plan.count, expanded: open.get(plan.id) === true, generation: plan.generation })
    }
    if (open.get(plan.id) === true) result.push(row)
  }
  return result
}

/**
 * Resolve the stage that folds `rowId`, using the same identities as
 * workStages. Callers can reveal the exact stage a search hit lives in. Rows
 * a stage leaves visible, such as a final reply or an approval, resolve to
 * undefined.
 */
export function workStageIdOf(items: readonly TimelineItem[], rowId: string): string | undefined {
  const holds = (item: TimelineItem) =>
    item.kind === "activity-group" ? item.rows.some((tool) => tool.id === rowId) : item.id === rowId
  const item = items.find(holds)
  if (!item?.turn?.complete) return undefined
  const plan = stagePlans(items).get(item.turn.id)
  return plan && plan.count && plan.work(item) ? plan.id : undefined
}

import { scheduler } from 'node:timers/promises'

/** Neutral message costs, including the array separator for each message. */
export interface CompletedTurnPrice {
  readonly full: number
  readonly dialogue: number
}

interface RetainedTurn {
  readonly index: number
  readonly mode: 'full' | 'dialogue'
  readonly bytes: number
}

function pick(prices: readonly CompletedTurnPrice[], index: number, room: number): RetainedTurn | undefined {
  const price = prices[index]!
  if (price.full <= room) return { index, mode: 'full', bytes: price.full }
  if (price.dialogue <= room) return { index, mode: 'dialogue', bytes: price.dialogue }
}

function reserveAt(prices: readonly CompletedTurnPrice[], index: number, capacity: number) {
  let preceding = 0
  for (let i = Math.max(0, index - 4); i < index; i++) preceding += prices[i]!.full
  return Math.min(Math.floor(capacity / 4), Math.max(Math.floor(capacity / 16), preceding))
}

/**
 * Replay pressure boundaries in dialogue order. At a checkpoint we trim the end
 * of the leading block first, keeping the consecutive fresh tail. On a refresh
 * the fresh block becomes the new leading block, with the predecessor protected.
 */
export async function planStablePrefix(
  prices: readonly CompletedTurnPrice[],
  capacity: number,
  signal: AbortSignal,
) {
  let opening: RetainedTurn | undefined
  let leading: RetainedTurn[] = []
  let recent: RetainedTurn[] = []
  let leadingBytes = 0
  let recentBytes = 0
  let checkpoint = -1
  let freshTraffic = 0
  const refillCeiling = Math.floor((capacity * 7) / 8)
  const checkpointCeiling = Math.floor((capacity * 3) / 4)
  const firstPrice = prices[0]!
  const openingFloor = pick(prices, 0, Math.min(firstPrice.full, firstPrice.dialogue))!

  for (const [index, price] of prices.entries()) {
    if ((index & 255) === 0) {
      await scheduler.yield()
      signal.throwIfAborted()
    }
    const openingBytes = opening?.bytes ?? 0
    const previous = recent.at(-1) ?? leading.at(-1) ?? opening
    const adjacent = index === 0 || previous?.index === index - 1
    const appendCeiling = checkpoint < 0 ? capacity : refillCeiling
    const latestFloor = Math.min(price.full, price.dialogue)
    // Keep the original task with the latest handoff whenever both fit. The
    // opening also serves as the predecessor when this is the second turn.
    const keepOpening =
      index > 0 && openingFloor.bytes + (latestFloor <= capacity ? latestFloor : 0) <= capacity
    const restoreOpening = keepOpening && !opening
    if (
      !restoreOpening &&
      adjacent &&
      openingBytes + leadingBytes + recentBytes + price.full <= appendCeiling
    ) {
      const whole = { index, mode: 'full' as const, bytes: price.full }
      if (index === 0) opening = whole
      else {
        recent.push(whole)
        recentBytes += whole.bytes
      }
      freshTraffic += price.full
      continue
    }

    const target = Math.min(checkpointCeiling, refillCeiling - reserveAt(prices, index, capacity))
    const predecessor = index > 1 ? prices[index - 1] : undefined
    const predecessorFloor = predecessor ? Math.min(predecessor.full, predecessor.dialogue) : 0
    const openingReserve = keepOpening ? openingFloor.bytes : 0
    const keepPair = predecessor !== undefined && openingReserve + predecessorFloor + latestFloor <= capacity
    const pairReserve = keepPair ? predecessorFloor : 0
    const latest = pick(prices, index, capacity - pairReserve - openingReserve)
    const refresh =
      checkpoint >= 0 &&
      (!adjacent ||
        freshTraffic >= capacity / 2 ||
        recentBytes + (latest?.bytes ?? 0) + openingReserve > capacity)
    if (checkpoint < 0 || refresh) {
      leading = recent
      leadingBytes = recentBytes
      recent = []
      recentBytes = 0
      if (leading.at(-1)?.index === index - 1) leadingBytes -= leading.pop()!.bytes
      if (index > 1 && (keepPair || !latest)) {
        const handoff = pick(prices, index - 1, capacity - (latest?.bytes ?? 0) - openingReserve)
        if (handoff) {
          recent.push(handoff)
          recentBytes = handoff.bytes
        }
      }
      // Carry only the opening floor across rotation. The old leading block
      // goes away independently of whether the original task still fits.
      if (refresh) opening = keepOpening ? openingFloor : undefined
      freshTraffic = 0
    }
    if (keepOpening && !opening) opening = openingFloor
    if (latest) {
      if (index === 0) opening = latest
      else {
        recent.push(latest)
        recentBytes += latest.bytes
      }
    }

    if (opening && index > 0 && opening.bytes + recentBytes > target) {
      opening = recentBytes + openingFloor.bytes <= capacity ? openingFloor : undefined
    }
    while (leading.length && (opening?.bytes ?? 0) + leadingBytes + recentBytes > target)
      leadingBytes -= leading.pop()!.bytes
    checkpoint = index
    freshTraffic += price.full
  }

  signal.throwIfAborted()
  const lead = opening && checkpoint !== 0 ? [opening, ...leading] : leading
  const tail = opening && checkpoint === 0 ? [opening, ...recent] : recent
  return {
    lead,
    tail,
    checkpoint,
    leadingBytes: leadingBytes + (checkpoint !== 0 ? (opening?.bytes ?? 0) : 0),
    recentBytes: recentBytes + (checkpoint === 0 ? (opening?.bytes ?? 0) : 0),
  }
}

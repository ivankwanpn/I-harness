import { Buffer } from 'node:buffer'
import type { InputImage, Message, ToolCall } from '@ih-neo/contracts'

import type { ActiveTurnEntry, ActiveTurnInput, ActiveTurnOriginalResult } from '@ih-neo/contracts'
export type { ActiveTurnEntry, ActiveTurnInput, ActiveTurnOriginalResult } from '@ih-neo/contracts'

export interface ActiveTurnEvidenceRecord {
  readonly batch: number
  readonly request: number
  readonly resultRevision: number
  readonly callId: string
  readonly tool: string
  readonly isError: boolean
  readonly errorCode?: string
}

type Assistant = Extract<Message, { role: 'assistant' }>
type Result = Extract<Message, { role: 'tool' }>
type User = Extract<Message, { role: 'user' }>

export interface EvidenceCall {
  record: ActiveTurnEvidenceRecord
  argumentsJson: string
  content: string
  message: Result
  messageBytes: number
}

export interface EvidenceBatch {
  number: number
  request: number
  assistant: Assistant
  calls: Map<string, EvidenceCall>
  fromIndex: number
  toIndex: number
  throughRevision: number
  throughCalls: number
  throughErrors: number
  throughBytes: number
}

export interface ActiveTurnSnapshot {
  step: number
  messages: Message[]
  batches: EvidenceBatch[]
  byRequest: Map<number, EvidenceBatch>
  records: ActiveTurnEvidenceRecord[]
  originalBytes: number
  maxCoveredBatches: number
}

export const integer = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min

export const messageBytes = (message: Message) => Buffer.byteLength(JSON.stringify(message)) + 1

const nonblank = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
const errorCode = (value: unknown) =>
  value === undefined || (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(value))

function copyImage(image: InputImage): InputImage | undefined {
  if (
    !image ||
    typeof image.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(image.sha256) ||
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mediaType) ||
    !integer(image.bytes, 1) ||
    !integer(image.width, 1) ||
    !integer(image.height, 1) ||
    (image.name !== undefined && typeof image.name !== 'string')
  )
    return
  const { sha256, mediaType, bytes, width, height, name } = image
  return Object.freeze({ sha256, mediaType, bytes, width, height, ...(name !== undefined && { name }) })
}

function copyUser(message: User): User | undefined {
  const { content, images, imageInputId, imageDelivery, source } = message
  if (
    (source !== undefined && source !== 'workspace') ||
    (imageInputId !== undefined && !nonblank(imageInputId)) ||
    (imageDelivery !== undefined && imageDelivery !== 'reference') ||
    (images !== undefined && !Array.isArray(images))
  )
    return
  const copies: InputImage[] = []
  for (const image of images ?? []) {
    const copy = copyImage(image)
    if (!copy) return
    copies.push(copy)
  }
  return Object.freeze({
    role: 'user',
    content,
    ...(source !== undefined && { source }),
    ...(images !== undefined && { images: Object.freeze(copies) }),
    ...(imageInputId !== undefined && { imageInputId }),
    ...(imageDelivery !== undefined && { imageDelivery }),
  })
}

function copyCalls(calls: readonly ToolCall[]) {
  if (!Array.isArray(calls) || !calls.length) return
  const copies: ToolCall[] = []
  const seen = new Set<string>()
  let wholeRead = false
  let evidenceRead = false
  for (const call of calls) {
    if (
      !call ||
      !nonblank(call.id) ||
      seen.has(call.id) ||
      typeof call.name !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(call.name) ||
      typeof call.argumentsJson !== 'string'
    )
      return
    let args: unknown
    try {
      args = JSON.parse(call.argumentsJson)
    } catch {
      return
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return
    if (call.name === 'read_tool_result' && 'whole' in args && args.whole === true) wholeRead = true
    if (call.name === 'read_turn_evidence') evidenceRead = true
    seen.add(call.id)
    copies.push(Object.freeze({ id: call.id, name: call.name, argumentsJson: call.argumentsJson }))
  }
  return { calls: Object.freeze(copies), wholeRead, evidenceRead }
}

function copyResult(message: Result, callId: string): Result | undefined {
  if (
    message.callId !== callId ||
    (message.isError !== undefined && message.isError !== true) ||
    !errorCode(message.errorCode)
  )
    return
  return Object.freeze({
    role: 'tool',
    callId,
    content: message.content,
    ...(message.isError === true && { isError: true as const }),
    ...(message.errorCode !== undefined && { errorCode: message.errorCode }),
  })
}

/** Validate dialogue order and the separate revision order of committed assistant/tool events. */
export function captureActiveTurn(input: ActiveTurnInput, start: number): ActiveTurnSnapshot | undefined {
  const { step, entries, sampledThrough } = input
  if (!integer(step, start) || !Array.isArray(entries) || entries[0]?.message?.role !== 'user') return
  if (sampledThrough !== undefined && (!integer(sampledThrough, start) || sampledThrough > step)) return
  const messages: Message[] = []
  const batches: EvidenceBatch[] = []
  const byRequest = new Map<number, EvidenceBatch>()
  const records: ActiveTurnEvidenceRecord[] = []
  const seen = new Set<number>()
  let bytes = 1
  let batchBytes = 0
  let batchStartBytes = 0
  let errors = 0
  let latestEffect = start
  let latestWholeRead = Infinity
  let latestEvidenceRead = Infinity
  let firstUnreadRead = Infinity
  let pending: EvidenceBatch | undefined
  let pendingRead = false

  for (const [index, entry] of entries.entries()) {
    if (!entry) return
    const { revision, message, originalResult } = entry
    if (
      !integer(revision, 1) ||
      revision > step ||
      seen.has(revision) ||
      (index === 0 ? revision >= start : revision <= start) ||
      !message ||
      typeof message.content !== 'string' ||
      (message.role !== 'user' && revision <= latestEffect) ||
      (message.role !== 'tool' && originalResult !== undefined)
    )
      return
    seen.add(revision)
    if (message.role !== 'user') latestEffect = revision

    let copy: Message | undefined
    if (message.role === 'tool') {
      const batch = pending
      const call = batch?.assistant.toolCalls?.[batch.calls.size]
      if (!batch || !call) return
      copy = copyResult(message, call.id)
      if (!copy) return
      if (
        originalResult !== undefined &&
        (!originalResult ||
          originalResult.request !== batch.request ||
          originalResult.callId !== call.id ||
          typeof originalResult.content !== 'string' ||
          originalResult.errorCode !== copy.errorCode)
      )
        return
      const record = Object.freeze({
        batch: batches.length + 1,
        request: batch.request,
        resultRevision: revision,
        callId: call.id,
        tool: call.name,
        isError: copy.isError === true || copy.errorCode !== undefined,
        ...(copy.errorCode !== undefined && { errorCode: copy.errorCode }),
      })
      records.push(record)
      if (record.isError) errors++
      const resultBytes = messageBytes(copy)
      batch.calls.set(call.id, {
        record,
        argumentsJson: call.argumentsJson,
        content: originalResult?.content ?? copy.content,
        message: copy,
        messageBytes: resultBytes,
      })
      bytes += resultBytes
      if (batch.calls.size === batch.assistant.toolCalls!.length) {
        if (pendingRead && sampledThrough !== undefined && revision > sampledThrough)
          firstUnreadRead = Math.min(firstUnreadRead, batches.length)
        batch.toIndex = index + 1
        batch.throughRevision = revision
        batch.throughCalls = records.length
        batch.throughErrors = errors
        batchBytes += bytes - batchStartBytes
        batch.throughBytes = batchBytes
        batches.push(batch)
        byRequest.set(batch.request, batch)
        pending = undefined
      }
    } else {
      if (pending) return
      if (message.role === 'user') copy = copyUser(message)
      if (message.role === 'assistant') {
        if (message.toolCalls === undefined) {
          copy = Object.freeze({ role: 'assistant', content: message.content })
        } else {
          const parsed = copyCalls(message.toolCalls)
          if (!parsed) return
          if (sampledThrough === undefined) {
            if (parsed.wholeRead) latestWholeRead = batches.length
            if (parsed.evidenceRead) latestEvidenceRead = batches.length
          }
          pendingRead = parsed.wholeRead || parsed.evidenceRead
          copy = Object.freeze({ role: 'assistant', content: message.content, toolCalls: parsed.calls })
          batchStartBytes = bytes
          pending = {
            number: batches.length + 1,
            request: revision,
            assistant: copy,
            calls: new Map(),
            fromIndex: index,
            toIndex: 0,
            throughRevision: 0,
            throughCalls: 0,
            throughErrors: 0,
            throughBytes: 0,
          }
        }
      }
    }
    if (!copy) return
    messages.push(copy)
    if (copy.role !== 'tool') bytes += messageBytes(copy)
  }
  if (pending || !batches.length) return
  return {
    step,
    messages,
    batches,
    byRequest,
    records,
    originalBytes: bytes,
    maxCoveredBatches: Math.min(batches.length, firstUnreadRead, latestWholeRead, latestEvidenceRead),
  }
}

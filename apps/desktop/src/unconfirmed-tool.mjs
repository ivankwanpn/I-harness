import { isUnconfirmedToolCode } from '@ih-neo/core'
export { isUnconfirmedToolCode }

/** Only a verified, still-open turn can supply the detail for the operator's recovery card. */
export function unconfirmedTool(input, head, at) {
  if (!at || !input || !Number.isSafeInteger(input.start)) return
  for (let revision = head; revision > input.start; revision--) {
    const result = at(revision),
      fact = result?.record?.fact
    if (!fact || fact.inputId !== input.inputId || fact.start !== input.start) continue
    if (fact.type === 'tool/request') return
    if (fact.type !== 'tool/result') continue
    if (!fact.outcomeUnknown && !isUnconfirmedToolCode(fact.errorCode)) return
    const admission = at(fact.request),
      request = admission?.record?.fact
    if (
      request?.type !== 'tool/request' ||
      request.inputId !== input.inputId ||
      request.start !== input.start
    )
      return
    const call = request.calls.find((c) => c.id === fact.callId)
    if (!call) return
    let args
    try {
      if (call.argumentsJson.length <= 65536) args = JSON.parse(call.argumentsJson)
    } catch {
      /* The verified receipt is still available. */
    }
    const shown = (keys) =>
      keys
        .map((k) => args?.[k])
        .find(
          (v) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\u0000-\u001f\u007f]/.test(v),
        )
    const target = shown(['path', 'file', 'relativePath']),
      version = shown(['baseRevision', 'expectedRevision', 'sourceVersion', 'version', 'revision', 'blob'])
    const command = call.name === 'run_command' ? shown(['command']) : undefined
    return {
      name: call.name,
      callId: fact.callId,
      request: fact.request,
      revision,
      code: fact.errorCode,
      ...(target && { target }),
      ...(version && { version }),
      ...(command && { command }),
      resultAnchor: result.anchor,
      requestAnchor: admission.anchor,
    }
  }
}

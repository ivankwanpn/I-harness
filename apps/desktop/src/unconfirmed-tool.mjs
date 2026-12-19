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
    if (!isUnconfirmedToolCode(fact.errorCode)) return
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

/** Recovery guidance for a command tool whose descendants may outlive the turn. */
export function unconfirmedToolGuidance(tool) {
  if (tool?.name !== 'run_command') return null
  return [
    '指令可能已執行，或仍有衍生的子程序在背景執行。',
    '請先檢查系統程序、工作區檔案及已保存的輸出，核對實際結果。',
    '確認只會結束本回合，不會重送指令、終止仍在執行的程序或啟動佇列中的工作。',
  ]
}

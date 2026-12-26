// Only apply this predicate to an authenticated human direction. A status
// question or a restriction on file edits is not an instruction to stop.
export function explicitStopRequested(text) {
  if (typeof text !== 'string') return false
  const message = text.trim().replace(/^(?:請|请|麻煩|麻烦|please\s+)\s*/iu, '')
    .replace(/^(?:暫時|暂时)?先?\s*/u, '')
  return /^(?:不要|別|别|勿)(?:再)?(?:繼續|继续|動手|动手|執行|执行|派工|啟動|启动)/iu.test(message) ||
    /^(?:do not|don['’]t)\s+(?:continue|proceed|resume|start)\b/iu.test(message) ||
    /^(?:(?:暫停|暂停|停下|停止|等等|等一下)(?:一下|工作|目標|目标|任務|任务)?|(?:stop|pause|wait|hold (?:off|on))(?: for (?:now|me))?)(?:\s*[,，。.!！]|$)/iu.test(message)
}

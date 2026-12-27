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

// A model can refresh a goal to answer questions. That read cannot confer
// permission to revive an old user instruction. Only an explicit, standalone
// continuation has this shorthand. More complex edits use the Goal control.
const explicitContinuation = /^(?:繼續|继续|接著|接着|恢復|恢复)(?:執行|执行|處理|处理|完成|推進|推进|做|跑)?(?:(?:原來的|原来的|原|這個|这个|目前的|當前|当前)?(?:任務|任务|工作|目標|目标|計劃|計畫|计划|goal))?吧?$/iu
const followPlan = /^(?:繼續|继续|接著|接着)(?:按(?:照)?|照)(?:原來的|原来的|原|目前的|既定)?(?:計劃|計畫|计划)(?:執行|执行|推進|推进|做(?:下去)?)?吧?$/u
const resumeWork = /^(?:continue|resume|proceed)(?: (?:as planned|(?:with |according to )?(?:the |this |our |my |previous )?(?:goal|task|work|plan)))?$/iu
const directive = text => text.trim().replace(/^(?:請|请|麻煩|麻烦|please\s+)\s*/iu, '')

export function continuationRequested(text) {
  if (typeof text !== 'string') return false
  const message = directive(text).replace(/[.。!！]+$/u, '').trim()
  return explicitContinuation.test(message) || followPlan.test(message) || resumeWork.test(message)
}

const noEditing = /^(?:(?:不要|別|别|勿)(?:再)?(?:動|动|改|改動|改动|修改|更改|編輯|编辑)(?:任何)?(?:代碼|代码|程式碼|程式|檔案|文件|code)|(?:do not|don['’]t)\s+(?:touch|change|edit|modify) (?:the |any )?(?:code|files?)\b)/iu
const instruction = text => directive(text).replace(/^(?:暫時|暂时)?先?\s*/u, '')

// A no-edit constraint followed by an explicit analysis task still permits
// reading. Keep a standalone hold and requests for progress on the stop path.
export function readOnlyAssignment(text) {
  if (typeof text !== 'string') return false
  const message = instruction(text)
  const prefix = noEditing.exec(message)
  if (!prefix) return false
  const task = directive(message.slice(prefix[0].length).replace(/^[\s,，。.;；:：]+/u, ''))
  return /^(?:只|僅|仅)?(?:唯讀|唯读|只讀|只读|讀取|读取|分析|審查|审查|研究|核對|核对|比較|比较)|^(?:分|用)[^，。,.;；\n]{1,24}(?:唯讀|唯读|只讀|只读)|^(?:read|analy[sz]e|review|inspect|compare|research)\b/iu.test(task)
}

// A status-only question cannot activate a goal. Do not classify requests
// such as "wait for the tests and publish" or "stop the process" as status.
export function holdRequested(text) {
  if (typeof text !== 'string') return false
  const message = instruction(text)
  if (noEditing.test(message)) return !readOnlyAssignment(text)
  if (explicitStopRequested(text)) return true
  const question = message.replace(/[？?。.！!]+$/u, '').trim()
  return /^(?:問|问)?(?:只|僅|仅)?(?:告訴我|告诉我|報告|报告|回報|汇报|彙報|查詢|查询|查看|顯示|显示|看看)?(?:目前|當前|現在|当前|现在|最新|工作|任務|任务|目標|目标|你的|的)*(?:[进進][度展]|狀態|状态)(?:(?:如何|怎(?:麼|么)?[樣样]|點樣|到哪(?:裡|里)?)了?|呢|嗎|吗)?$/u.test(question) ||
    /^(?:just )?(?:(?:what|how)(?:['’]s| is) |(?:show|give|tell) me )?(?:(?:the|your|our|a) )?(?:(?:current|latest) )?(?:progress|status)(?: (?:report|update|only|going))?$/iu.test(question)
}

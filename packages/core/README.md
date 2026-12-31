# @ih-neo/core

事件驅動的會話引擎。呼叫端提供 `TurnJournal` 和 `TextModel`。輸入、工具請求、工具結果及回答由同一份追加式日誌連起來。

主機可透過 `openTextSession(journal, model, { queueSignal })` 指定停止領取新回合的訊號。關閉主機時先中止此訊號，再等正在處理的取消與寫入請求完成，最後呼叫 `session.close()`。訊號不會中止現有回合，也不會取消尚未開始的排隊訊息。若訊號在 `turn/start` 寫入期間抵達，而寫入者仍可確認沒有派送，會補記 `turn/stopped`。已開始且沒有可信終態的歷史不會自動重播。

啟用 `yieldToSteering.sampling` 後，模型的 `signal` 屬於當次取樣，`turnSignal` 在同一回合維持不變。轉接器應使用前者取消目前的傳輸，後者識別續接資料和專案指示。轉接器取得完整回應、即將更新續接資料時通知 `onResponseComplete`。主機可在 `cancel(inputId, source)` 傳入停止原因。未帶 `stopSource` 的舊收據只證明已停止。

主機可用 `closingReply` 指定當前回合已提交的終態結果。它只可用既有資料回答指定的無參數唯讀查詢或說明操作未派送。新工具不會藉此執行，發送最後回答前仍要重新核實 `authorizeEffect`。

桌面透過 `authorizeEffect` 在派送前核對執行權。它可以撤銷尚未派送的操作，不能取代原有核准。`effectRecovery` 可登記待核對的效果，讓原回合讀取既有紀錄，先暫緩相依操作。未提供此介面的主機仍會在結果未知時保留原回合，等待主機處理。`yieldToSteering` 只允許已經登記的唯讀等候提前返回，新的使用者指示不會因此終止背景程序。

以 `deferRestoredQueue` 開啟執行端可保留舊佇列。另送的新問題須有人類來源。同一目標由使用者明確接續時，也可在核實先前輪次及較新版次後優先進行。被動重播不能擁有派工權。詳見[前景工具恢復](../../docs/foreground-tool-deadlines.md)。

撤回指定排隊訊息時，使用 `session.cancelQueuedInput(inputId, admitted)`，其中 `admitted` 是原始 `input/admitted` 紀錄的版次。只有仍在排隊的同一筆訊息會寫入 `input/cancelled`。若已開始、已結束或身分不符，呼叫會以 `QUEUE_CHANGED` 拒絕，正在執行的回合不受影響。持有離線寫入權的主機可呼叫 `cancelQueuedInput(journal, inputId, admitted)`。停止已開始的回合仍使用 `session.cancel`。

```js
import { openTextSession } from '@ih-neo/core'

const session = await openTextSession(journal, model)
try {
  await session.submit('question-1', '整理目前的變更')
  const result = await session.settled('question-1')
  console.log(result.status)
} finally {
  await session.close()
}
```

`journal` 的 writer 由建立它的呼叫端釋放。模型和工具的共用型別在 `@ih-neo/contracts`。

## 訊息引用

主機可用 `session.submit(id, text, { references })` 附上使用者選取的引用。工作區檔案和資料夾以 `kind`（`file` 或 `folder`）和相對路徑 `name` 表示。外部文字附件另外提供 `id`、`content` 和可選的 `truncated: true`。對話引用使用 `kind: 'conversation'`、`name`、`id` 和精確的 `target`，可加上來源標籤 `location`。上限見 `referenceLimits`。

核心只向模型顯示路徑或名稱與引用 ID。外部附件內文和對話定位資訊保存在本機日誌，主機可透過 `toolsForInput` 提供本次訊息專用的讀取工具。重試同一輸入 ID 時，引用的內容與順序必須相同。

## 圖片引導

在回合執行期間，主機可用 `session.steer(steerId, text, options)` 插話。`SteerOptions.images?: readonly InputImage[]` 與一般輸入共用 `inputImages`、`imageLimits` 的校驗規則。附圖時必須由主機確認 `origin: { kind: 'human' }`，且日誌須支援引導、圖片（`supportsToolFacts: true`）與來源（`supportsTurnOrigin: true`，Neo schema 4）。舊的純文字引導不需要補欄位。

```js
// image 是主機已保存的 InputImage 參照。純圖用空字串；圖文則傳入原文。
const receipt = await session.steer('correction-1', '', {
  origin: { kind: 'human' },
  images: [image],
})
```

`steer/admitted` 與 `SteeringState.images` 只保存經複製、凍結的參照，不接受空清單、原始圖檔或 base64 欄位。主機負責保存與載入圖檔。`steerId` 用於重送核對，不是目標回合；同 ID、原文、來源與有序參照只會取得原收據，換圖或換順序會得到 `STEER_ID_CONFLICT`。核心在呼叫時捕捉執行中的回合，不會改送下一輪。

只有 `steer/applied` 會把引導加入模型上下文。對應的 `user` 訊息保留原文和 `images`，`imageInputId` 指向原回合的 `inputId`。完成後的歷史與回放沿用這組參照及引導受理時的修訂號。`cancelSteer(steerId)` 撤回的引導，以及回合停止、失敗或中斷時仍未套用的引導，只在收據保留圖片，不會進入後續模型訊息。

## 僅供當前回合使用的通知

主機可以透過 `completedContext.inputText(source)` 同步辨認暫時通知。回合完成時，核心依每筆訊息的原始修訂號，將輸入或已套用的引導交給這個函式。回傳非空文字會替換後續回合看見的內容，回傳 `undefined` 則保留原文。請用主機分配的輸入或引導 ID 辨認通知，避免比對使用者撰寫的文字。函式應保持純粹，同一份日誌重開時要得到相同的結果。

當前回合、輸入收據、原始事件與 `replayTextHistory` 仍保留原文。需要同樣視圖的摘要與分支，可在 `completedTextTurns(records, completedContext)` 傳入同一組規則。選用的 `completedContext.omitToolBatch(calls, afterNotice)` 在回傳真值時會一併略去該批工具參數與結果，保留一般回答及其來源修訂號。已繼承的回合使用分支建立時的視圖。

## 回合執行中切換核准模式

只有領取本回合且仍在執行的 `TextSession` 能從 `approvalState()` 取得目前的核准模式。初始 `revision` 等於 `turn/start` 的修訂號，`policy` 為入列時的 `approval`，省略時為 `scoped`。主機應保留使用者看到的版本，切換時連同回合身分一起提交。

```js
const current = session.approvalState()
if (current) {
  const { inputId, start, revision } = current
  const updated = await session.setApproval(inputId, start, revision, 'ask-changes')
  // 下次切換使用 updated.revision
}
```

切換需要 `supportsToolFacts`。同版本重選目前模式會回傳現狀。遇到 `APPROVAL_REVISION_CONFLICT` 請重讀狀態，讓使用者核對新模式。沒有本地執行者、停止中或已結束時，`approvalState()` 回傳 `undefined`。對已失效的回合呼叫 `setApproval` 會收到 `APPROVAL_TARGET_CLOSED`。

唯讀工具回合的執行者也可以切換。`allowLiveTools: false`、工具探索範圍與本次模型請求的能力限制持續有效。曾受 `scoped` 限制的 `confirmEachCall` 工具在該回合仍不可執行。

切換從下一個尚未派送的工具生效，包括同批後續呼叫。模型和已啟動的工具繼續執行。主機的 `requestApproval(call, ctx, effect, info, approvalSignal)` 會收到 `{ policy, revision, confirmEachCall, reevaluated }`。等候核准、準備預覽及顯示卡片時要監聽 `approvalSignal`。當政策變更或回合停止，這個訊號會中止。切換時會重評尚未決定的呼叫。`reevaluated` 為真時主機必須重新取得人工決定，即使新模式原可免問。

直接使用核心的四參數核准端仍可在等候時監聽 `ctx.signal`，工具派送時才取得原回合訊號。新接入的主機應在 `SessionOptions` 設定 `separateApprovalSignal: true` 並使用第五個參數取消詢問。這樣從核准到執行都能保留原回合訊號及 `ctx` 身分。Neo 的 `local-session` 採用此設定，將詢問訊號放在本機回呼最後一個參數。

`turn/approval-policy` 記錄 `inputId`、`start`、`previousRevision` 和 `policy`，該筆提交的修訂號就是新版本。必要時 `call: { request, callId, phase }` 標示被撤銷的待決詢問（`pending`）或切換前已免問派送的呼叫（`dispatched`）。標記只適用到該次結果。

切換後的 `tool/approval` 記錄實際 `policy` 與 `source`。`responder` 表示主機回答，`policy` 表示核心按模式免問放行。未切換的回合沿用舊格式。這些控制紀錄不改寫入列內容、模型步驟或完成回合的訊息。

啟用 `openActiveTurnWindow` 時，核心可為已結算的工具批次準備較短的模型輸入。[單一回合的工具上下文](../../docs/active-turn-context.md)說明預算、恢復及原始證據。

## 工具結果圖片

可信工具可在 `ToolOutput.images` 回傳驗證過的 `InputImage` 參照；`content` 字串保持不變。核心在工具回傳邊界驗證參照的數量、大小、格式與尺寸並複製所有資料。只有確認成功的工具結果能附帶圖片：拒絕、提供者錯誤、核准撤銷與 `outcomeUnknown` 結果即使帶有 `images` 也不會進入日誌。`tool/result` 日誌事實新增選填的 `images`；舊日誌沒有此欄位仍可重讀，工具事實仍使用既有 schema 2/3，不需要版本遷移。重播、completed turn、分頁視圖、active-turn `originalResult` 與模型請求訊息都保留同一組已驗證參照；偽造的 `images`、空清單或與 `errorCode` 同時出現的歷史事實會被拒絕。

## 主機組裝的工具入口

主機可同時提供 `nestedToolCalls: true` 和 `toolEntry(bindings)`。每次模型請求按目前角色、回合及核准模式產生可見工具，工廠會收到已複製的定義、操作種類與固定並行限制。組裝必須沒有副作用，因為預估請求大小時也可能呼叫工廠。只有實際選定的入口可以直接執行。入口內的 `ctx.invokeNestedTool` 仍須逐次通過原工具的授權檢查。

可選的 `completedContext.toolResultText(call, fact)` 只決定此回合與歷史回放中提供給模型的文字。完整工具結果保留在原日誌。

主機可提供同步的 `handledHostInput(input)`，在即將執行一則主機通知前查核原回合是否已收到相同內容，或通知是否只需保留供使用者閱讀。只有日誌明確標為 `host` 的排隊輸入才會經過這條路徑。回傳 `true` 會記錄取消排隊並接著處理下一筆，既有的收件紀錄仍然存在。空閒時，提交主機通知的呼叫端能收到這次排程的判斷，無須等候模型回答。一般使用者輸入和缺少來源的歷史輸入不受影響。

## 同一串旁問

主回合執行期間，`session.aside(id, text, modelOverride?)` 使用獨立、沒有工具的模型請求。省略第三個參數時沿用當前模型。指定模型只作用於這一筆旁問。以 `asideReplyId(firstId, requestId)` 建立同一串追問的識別碼。兩個參數各為 1 到 96 個英數字、連字號或底線字元。每筆新問題用新的 requestId，重試用原本的識別碼。`asideThreadId(id)` 取得首筆旁問的識別碼。

追問必須指向同一會話中既有的旁問，且同一串不能同時執行兩筆。除了主回合的進度快照，模型會收到該串最近六組已完成的問答，每段最多 2,048 個 UTF-16 碼元。沒有追問的請求保留原本的格式。紀錄仍使用既有的 asideId 欄位。

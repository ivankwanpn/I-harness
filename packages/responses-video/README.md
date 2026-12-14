# @ih-neo/responses-video

Node 24 ESM 套件，處理 OpenAI Responses 的用戶端 `video_read`。每次只消化一個已完成的 Response。套件沒有執行期依賴，不開檔、不解碼、不呼叫網路，也不讀取帳戶或憑證。主機選擇可用模型和路由、確認使用權限、綁定已授權的影片、注入 reader、送出請求並限制輪數。模型名稱或訂閱狀態本身無法證明路由提供影片工具。

## 從公開入口接入

```ts
import {
  advanceVideoResponse, createVideoRequest, inspectVideoResponse,
  type VideoCall, type VideoReadResult, type VideoRequest,
} from '@ih-neo/responses-video'

declare const send: (request: VideoRequest, signal: AbortSignal) => Promise<unknown>
// 主機把本輪呼叫交給工具審核流程，僅解碼獲准項目，按 callId 保留結果。
declare const requestTools: (
  calls: VideoCall[], signal: AbortSignal,
) => Promise<ReadonlyMap<string, VideoReadResult>>
declare const signal: AbortSignal

const request = createVideoRequest({ videoId: 'lamp', prompt: '燈在幾秒時亮起？' })
const response = await send(request, signal)
const inspection = inspectVideoResponse(request, response)

if (inspection.kind === 'calls') {
  const results = await requestTools(inspection.calls, signal)
  // 下一個步驟取用本輪結果，拒讀項目回傳 null。
  const step = await advanceVideoResponse(request, response, {
    signal, read: (call) => results.get(call.callId) ?? null,
  })
  if (step.kind === 'continue') {
    // 主機核准下一輪後才送出 step.request，保留它來配對下一個 Response。
  }
} else {
  // inspection.kind 為 'final' 或 'refusal'，文字在 inspection.text。
}
```

- `createVideoRequest({ videoId, prompt, model? })` 產生可直接序列化的 `VideoRequest`。預設模型為 `gpt-6.3-astra`。每次對話只綁定一個由主機選定的代號，長度為 1 至 64 個 UTF-8 位元組，避開空白、控制字元、路徑分隔符與冒號。請勿提供真實檔名或路徑。初始輸入含 `input_text` 和 `input_video_reference`，引用及工具都設為 `execution: 'client'`。
- `inspectVideoResponse(request, response, limits?)` 同步回傳 `VideoInspection`。會重驗舊收據及用量、比對原始影片代號、檢查整批 `call_id` 和參數，不存取媒體。結果為依模型順序排列的 `{ kind: 'calls', calls: VideoCall[] }`，或含文字的 `final`、`refusal`。主機可以將原始呼叫交給 TextSession 的 `tool/request`，自行限制取樣及核准範圍。檢查結果不授予讀取權限。
- `advanceVideoResponse(request, response, { read, signal?, limits? })` 回傳 `Promise<VideoStep>`。兩步應使用相同且未修改的 request、完整 Response JSON 與限制。主機須將核准和讀取結果綁定至相同會話、來源版本和本批參數。套件重新校驗後依序呼叫 reader，再把所有輸出項目和收據附到舊輸入。讀取呼叫省略 `execution` 時會補為 `client`。原始 `compression`、推理的 `encrypted_content` 與輸出順序均保留。
- 這條流程採無狀態 HTTP，從第一輪起固定 `store: false`、`include: ['reasoning.encrypted_content']`、`parallel_tool_calls: false`。可在受保護的主機儲存中保存完整的 `step.request`，重開時驗證來源、會話和檔案版本並重新授權，傳回 JSON 還原的 request。套件會重驗呼叫和收據配對、順序及媒體用量。歷史包含已送出的影格與音訊，請勿寫入一般日誌。不要加上 `previous_response_id` 或混用其他工具的歷史。

## 解析主機收到的 HTTP 回應

主機拿到尚未讀取的 fetch `Response` 後，可從公開入口使用 `decodeVideoResponse(response: Response, signal?: AbortSignal)`。例如在上方的 `send` 內回傳 `await decodeVideoResponse(httpResponse, signal)`，再把結果原樣交給 `advanceVideoResponse`。解析器只消費這一份回應，不發送請求或執行影片工具。

`Content-Type` 為 `text/event-stream` 時按 [SSE 規範](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream) 合併多行 `data`，只採用 [`response.completed`](https://developers.openai.com/api/reference/resources/responses/streaming-events#response-completed) 的 `response`，收到即釋放串流。其他回應按完整 JSON 解析。兩者都要求 HTTP 成功、`status: 'completed'` 和 `output` 陣列，保留原始項目、拒答及 `usage`。單一事件的欄位內容或整份 JSON 最多 8 MiB，不限制累計事件數或等待時間。可透過 `signal` 取消讀取。

失敗時拋出 `VideoResponseError`（繼承 `VideoError`）。`code` 為 `INCOMPLETE_RESPONSE`（未完成、僅收到 `[DONE]` 或缺少終態）、`INVALID_RESPONSE`（服務失敗、讀取或格式錯誤）、`LIMIT_EXCEEDED` 或 `CANCELLED`。主機可讀取以下欄位。

- `httpStatus` 取自 HTTP 回應。`providerCode` 只保留已知錯誤碼或未完成原因，例如 HTTP 400 的 `context_length_exceeded`、`audio_too_large` 或 `max_output_tokens`。錯誤不含回應原文、上游訊息或取消原因。
- `usage` 取自 HTTP 失敗回應或 JSON／SSE 失敗、未完成終態的原生 `usage` 物件。只保留非負安全整數，包括 `input_tokens`、`output_tokens`、`total_tokens`、`input_tokens_details` 下的 `cached_tokens`、`cache_write_tokens` 與 `cache_write_tokens_details` 的 `ttl_30m_tokens`、`ttl_12h_tokens`，以及 `output_tokens_details.reasoning_tokens`。明確的 0 會保留，缺欄不推算。未回報、`null` 或只含未知欄位時，`usage` 為 `undefined`。
- 終態用量或明細的型別錯誤，或已知計數不是非負安全整數時，解析器會移除無效值，在錯誤本身加上唯讀的 `invalidUsage: true`。若沒有可保留的計數，`error.usage` 仍為 `{}`，讓主機能記錄這次無效回報。保留下來的計數是否互相矛盾，由 `videoUsage` 核對。
- `usageSeen` 表示曾解析到用量物件，包含串流進度中的物件。終態提供的 `usage` 只要不是 `null`，即使型別錯誤也會記為已見。`usageSeen: false` 不能證明未計費。

主機應按每次實際請求記錄一次用量。搭配 `@ih-neo/model-usage` 時，成功用 `videoUsage(response)`，失敗時若 `error.usage` 有值，請將整個 `VideoResponseError` 傳給 `videoUsage(error)`，以保留無效標記。解析器只採用第一個終態，不累加進度事件。重播舊回應、檢查呼叫及續送舊收據時，請勿再次結算同一份用量。

## Reader 的責任

`VideoReader(call, signal, remaining)` 可同步或非同步回傳 `VideoReadResult`。每筆 `VideoCall` 都含 `videoId`、`callId`。主機須逐筆確認授權，只能從已綁定來源取資料。讀取可能累計涵蓋整部影片。由主機限制解碼器的記憶體、像素、時間與權限，處理取消並釋放資源。

- `kind: 'metadata'` 回傳 `{ durationSeconds, width, height, sourceFps, hasAudio }`，採原影片的顯示尺寸及幀率。若 WebM 等來源無法確定幀率或音軌狀態，該欄請明確給 `null`。依 [Responses 輸入規格](https://developers.openai.com/api/reference/resources/responses/methods/create/)，client metadata 要求來源幀率及布林音軌狀態。兩者已知時回傳結構化資料，任一未知時以固定診斷字串 `Incomplete video metadata (null means unknown). ` 加上已驗證的五欄 JSON 報告已知事實。重開只接受套件產生的標準格式，保留片長、裁切邊界及已知音軌狀態。不可拿取樣 fps 代替來源幀率。
- `kind: 'read'` 含 `startSeconds`、`endSeconds`、`modalities`、可選的 `frames: { fps, crop?, size? }` 與 `compression`。時間以來源起點為零，含起點、不含終點。已知片長時會裁短終點。尚無 metadata 時由 reader 限制在片長內。先按左上角座標 `crop: { x, y, width, height }` 裁切，再縮放至 `size: { width, height }`。按 fps 採樣，保留實際來源時間。不要用 compression 改變幀率或 JPEG 品質。
- 將要求的內容合併在一個 `VideoMedia` 物件。若要求影格，`frames: [{ timestampSeconds, imageUrl }]` 至少一張，時間嚴格遞增。純音訊讀取可省略 frames 或回空陣列。音訊為 `audio: { startSeconds, audioUrl, durationSeconds }`，起點須相同且至少 12.5 毫秒。已確認無聲的影片同時要求影音時可回影格及 `audio: null`，若已回報無聲 metadata 也可省略 audio。單獨要求無聲片源的音訊時回 `{ audio: null }`。`hasAudio: null` 代表仍待確認，此時不得將無法解碼視為無聲。
- 使用標準 base64 data URL。圖像接受 `image/jpeg`、`image/png`，音訊接受 `audio/wav`、M4A 的 `audio/mp4`。套件檢查 URL、編碼、時間、種類及預算。實際容器、媒體內容、尺寸與時長由受信任的 reader 驗證。

拒讀可回 `null`。無法取得媒體、格式錯誤、超額或 reader 擲錯時，會產生具原 `call_id` 的固定診斷字串。片段收據為 `video_read_call_output` 且 `status: 'completed'`，metadata 收據為 `video_metadata_call_output`。不透傳 reader 的錯誤、額外欄位或路徑。若要終止整輪，取消 `signal`。即使 reader 延遲返回，也只會拒絕並給出 `VideoError.code === 'CANCELLED'`，不產生續送請求。協定錯誤、重複 ID、歷史損壞及既有媒體已超限也會以 `VideoError` 終止。

## 預算與依據

可透過 `limits: VideoLimits` 降低下表的非負整數上限。reader 的第三個參數 `remaining` 含相同五個欄位。最後兩項會扣除舊收據和本輪先前成功的讀取，失敗不扣款。

| 欄位 | 預設上限 | 計算方式 |
| --- | ---: | --- |
| `maxFrames` | 16,384 | 每次讀取，另受區間和 fps 限制 |
| `maxImageBytes` | 50 MiB | 每張影格的 base64 編碼前大小 |
| `maxAudioUrlBytes` | 50 MiB | 單一完整音訊 URL |
| `maxInlineBytes` | 512 MiB 減 1 byte | 每份請求全部影音 URL，含前綴 |
| `maxDecodedAudioBytes` | 64 MiB | 每份請求的音訊預留額度 |

為能只靠請求 JSON 重算音訊預算，reader 應按官方範例採單聲道 24 kHz PCM16 的解碼規格。每段取完整區間的 PCM 大小與 base64 還原後的檔案大小兩者較大值。這是本地預算估算，實際用量與限制由服務端判定。若服務回報 `audio_too_large`，主機可用摘要和較短區間另建請求，避免帶回舊音訊。

依據 [OpenAI 影片指南](https://developers.openai.com/api/docs/guides/tools-video-understanding)、[音訊指南](https://developers.openai.com/api/docs/guides/audio-understanding)、[官方 Python SDK 的 client 流程](https://github.com/openai/openai-python/blob/main/examples/responses/client_side_video_understanding/__init__.py) 和 [reader 範例](https://github.com/openai/openai-python/blob/main/examples/responses/client_side_video_understanding/media.py)。

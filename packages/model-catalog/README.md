# @ih-neo/model-catalog

Node 24 ESM 純資料套件，無執行期依賴。工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 和 `dist/index.d.ts`。消費者從套件根目錄匯入。

```ts
import {
  catalogTargets, parseCatalogPage, nextCatalogUrl, mergeCatalog, codexCatalogVersion,
  type CatalogProtocol, type CatalogTarget, type CatalogPage, type CatalogModel,
} from '@ih-neo/model-catalog'

const source: CatalogTarget = { protocol: 'gemini' }
const [url] = catalogTargets(source)
if (!url) throw new Error('Invalid catalog endpoint')

// 由主機提供同一次整理的成功回應，這裡用兩頁離線資料示範。
const first = parseCatalogPage(source.protocol, {
  models: [{ name: 'models/a', inputTokenLimit: 64000 }], nextPageToken: 'p2',
})
const next = nextCatalogUrl(source.protocol, url, first.next)
if (!next) throw new Error('Expected a second page')
const second = parseCatalogPage(source.protocol, { models: [{ name: 'models/b' }] })

const local = [{ id: 'a', name: '常用', options: { enabled: true } }]
const draft = mergeCatalog(local, [...first.models, ...second.models])
// a 保留名稱和 options，補入 contextWindow 64000。b 加到最後。
```

## 入口與主機邊界

- `catalogTargets({ protocol, baseURL?, modelsURL?, region? })` 回傳依嘗試順序排列的 GET 網址 `string[]`。省略 `baseURL` 時使用下表的預設端點。只接受 HTTP(S)，拒絕網址內的使用者資訊及片段。非空 `modelsURL` 必須是同源完整網址或以單一 `/` 開頭的路徑，指定後只使用該網址及其查詢參數。無效或跨來源的覆寫回傳 `[]`。主機應只傳公開網址及非敏感參數。
- `parseCatalogPage(protocol, json: unknown)` 接受已解碼的 JSON，回傳 `CatalogPage`，形狀為 `{ models, next?: string }`。無法辨識的頁面或有錯誤標記的回應回傳 `{ models: [] }`。個別無效列略過。空清單也可能有下一頁，請以 `next` 判斷。模型只含 `id`、`name` 和可選的 `contextWindow`、`maximumContextWindow`、`inputModalities`、`reasoningEfforts`。視窗為正安全整數，後兩欄是字串陣列，輸入類型統一為小寫。
- `nextCatalogUrl(protocol, url, next?)` 將游標當成單一查詢值，保留目前來源、路徑及其他參數。無支援、無效網址、空游標或與當前游標相同時回傳 `undefined`。主機傳入本次候選或上次產生的網址，並負責限制總頁數及偵測跨多頁循環。
- `mergeCatalog(existing, incoming)` 只合併同一供應商的資料。既有設定為可複製的純資料陣列，每筆至少含 `id`。先保留既有順序，再按首次出現順序新增 ID，區分大小寫。保留手填值、空能力陣列和模型額外設定。建議把所有成功頁合併成一份 `incoming`，同 ID 的遠端資料採首個有效名稱與預設視窗，合併去重能力清單。既有與傳入資料中，同 ID 的 `maximumContextWindow` 取最小值。若該值低於任一筆 `contextWindow`，則省略上限。缺少名稱時使用 ID。傳回獨立草稿，取消時直接捨棄，重開時從已保存的設定重新整理。

主機負責連線授權、請求、重新導向與回應狀態檢查、選擇相容候選、取消及保存。失敗或被拒絕的整理應保留原設定。此套件不讀取帳戶、憑證、環境變數或檔案，不發送請求，也不保留跨呼叫狀態。主機須按實際協議支援及權限決定可提供的選項。

## 協議依據

| `CatalogProtocol` | 預設端點及解析規則 |
| --- | --- |
| `openai-completions`、`openai-responses` | [OpenAI Models](https://developers.openai.com/api/reference/resources/models/methods/list) 使用 `api.openai.com/v1/models` 的 `data[].id`。相容端點也可用 `models[].slug` 或 `id`。 |
| `anthropic-messages` | [Anthropic Models](https://platform.claude.com/docs/en/api/models/list) 使用 `api.anthropic.com/v1/models`。解析 `display_name`、`max_input_tokens` 和能力。僅在 `has_more` 為真時將 `last_id` 傳給下一頁的 `after_id`。 |
| `gemini` | [Gemini ListModels](https://aistudio.google.com/api-reference/models/list-models) 使用一般 API `generativelanguage.googleapis.com/v1beta/models?pageSize=1000`。移除 `models/` 前綴，支援裸名稱和 `inputTokenLimit`。用 `nextPageToken` 設定 `pageToken`。略過明示不支援內容生成的模型。 |
| `bedrock` | [ListFoundationModels](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_ListFoundationModels.html) 使用 [控制平面](https://docs.aws.amazon.com/general/latest/gr/bedrock.html) `bedrock.<region>.amazonaws.com/foundation-models`，預設 `us-east-1`。讀取 `modelSummaries` 中的 `modelId`、`modelName` 和 `inputModalities`。自訂網址須指向控制平面。 |
| `openai-codex` | `chatgpt.com/backend-api/codex/models?client_version=0.177.4`，匯出 `codexCatalogVersion = '0.177.4'`。只收 `visibility: "list"`、符合最低版本且未明示停用或限特定執行器的項目。保留伺服器回報的輸入種類及推理等級。 |

Codex 0.177.4 的 `codex-rs/models-manager/src/model_info.rs` 將預設視窗和覆寫上限分開處理。`contextWindow` 仍優先取 `context_window`，只有 `max_context_window` 時沿用它作為預設值。只有 `openai-codex` 明示的 `max_context_window` 是正安全整數且不小於預設值時，才另回傳 `maximumContextWindow`。缺少上限時不從預設值或模型 ID 推算。

CC Switch `8f0a0e4d067040fb55416babf117e2ee35e5d48c` 的 `src-tauri/src/services/model_fetch.rs` 提供版本段、最長相容後綴、百煉路徑及明示非對話主端點的判斷依據。`codex_oauth_models.rs` 提供 Codex 目錄位置與版本參數。Codex `50c90d2e9294930c2a5ee77eb106498f1e2a096e` 的 `codex-rs/models-manager/models.json` 用於核對 `gpt-6.3-astra` 等列的欄位。測試使用合成資料，套件執行時不依賴參考專案。

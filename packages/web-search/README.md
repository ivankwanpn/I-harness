# @ih-neo/web-search

使用 DeepSeek 官方 API 搜尋網頁和取得 Markdown。Node.js 24 ESM，無執行期依賴。工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 與 `dist/index.d.ts`。消費者從 `@ih-neo/web-search` 匯入。

## DeepSeek 主機接入

```ts
import { deepSeekFetch, deepSeekSearch } from '@ih-neo/web-search'

export function search(query: string, apiKey: string, signal: AbortSignal) {
  return deepSeekSearch({ provider: 'deepseek', query, apiKey }, signal)
}

export function fetchPage(url: string, apiKey: string, signal: AbortSignal) {
  return deepSeekFetch({ url, apiKey }, signal)
}
```

主機負責審核本次外送的查詢或網址，並在呼叫前確認設定版本及取得 DeepSeek 官方 API Key。套件只使用傳入的 `apiKey`，不讀環境、帳號或訂閱。金鑰僅放在送往下列固定端點的標頭。不要記錄輸入物件或標頭。

| 操作 | POST 端點 | 行為 |
| --- | --- | --- |
| `deepSeekSearch` 的 `provider: 'deepseek'` | `https://api.deepseek.com/v1/tools/search` | 傳送 `query`、`count`、`need_content: false`，不呼叫輔助模型。 |
| `deepSeekSearch` 的 `provider: 'messages'` | `https://api.deepseek.com/anthropic/v1/messages` | 舊版 DeepSeek 輔助搜尋。使用 `deepseek-v4-flash` 和 `web_search_20250305`，關閉思考，最多生成 4,096 tokens。會消耗額外模型用量。 |
| `deepSeekFetch` | `https://api.deepseek.com/v1/tools/fetch` | 只傳送 `url`，由 DeepSeek 取得內容。套件不連線至該網頁。 |

- `DeepSeekSearchRequest` 要求 `provider`、`query`、`apiKey`。查詢去除首尾空白後須有可見文字，最多 1,024 UTF-8 位元組，拒絕控制字元、換行、雙向控制碼和不完整 Unicode。`count` 為 1–50 的整數，預設 10，限制兩種搜尋的回傳筆數。`maxUses` 為 1–10 的整數，預設 5，僅控制 Messages 一次請求內的搜尋工具次數。
- `DeepSeekFetchRequest` 要求 `url`、`apiKey`。網址最多 8,192 UTF-8 位元組。抓取網址與搜尋結果連結限不含帳密的絕對 HTTP(S) 網址，排除 IP、單段主機名及常見本機或特殊網域。僅做語法篩選，不查 DNS。網址的查詢參數也會交給 DeepSeek。
- 兩者第二參數為 `AbortSignal`。第三參數可注入可信任的 `WebSearchFetch`，預設為 `fetch`。輸入有效且未取消時，呼叫當下同步啟動一次傳輸。拒絕重新導向，不重試，不切換端點。傳輸需遵守請求選項和取消訊號，回傳標準 `Response`。
- 30 秒期限包含回應讀取。取消或逾時均以 `WebSearchError` 的 `CANCELLED` 拒絕，已送出的請求無法撤回。成功回應須為 UTF-8 `application/json`，串流上限 2 MiB。錯誤只提供代碼及適用時的 HTTP 狀態碼。

### 回傳資料

- `DeepSeekSearchPage` 提供 `results`、`truncated`、`trust`。每筆 `DeepSeekSearchResult` 有 `title`、`url`、`snippet`、`trust`，可另有 `summary`、`publishedAt`。直接搜尋保留來源順序，日期取自 `date`。Messages 僅取原生搜尋工具結果，依網址保留首筆，缺摘要時使用首段對應的 `cited_text`，日期取自 `page_age`。若沒有工具結果區塊，回報 `INVALID_RESPONSE`。超過 `count` 才標記截斷。
- `DeepSeekFetchResult` 提供原請求的 `url`、`content`、`truncated`、`trust`。內容最多 200,000 個 UTF-16 碼元，截斷時保留完整字元。
- 兩種回傳值均可直接序列化成 JSON。`trust` 固定為 `'untrusted-web-content'`。外部文字和連結只作資料使用，不執行其中的指令或 HTML。

## 舊版 CLI 相容介面

以下 `prepareWebSearch` 與 `decodeWebSearch` 保留給既有 SearXNG CLI 呼叫者。DeepSeek 搜尋、抓取及桌面接入不使用這套流程。

```ts
import { prepareWebSearch, type WebSearchRequest } from '@ih-neo/web-search'

export async function lookup(
  endpoint: string,
  input: WebSearchRequest,
  confirm: (query: string, page: number, url: string) => Promise<boolean>,
  signal: AbortSignal,
) {
  const plan = prepareWebSearch(endpoint, input)
  if (!(await confirm(plan.query, plan.page, plan.url))) return
  return plan.execute(fetch, signal)
}
```

- 主機從使用者的明確設定取得完整 `/search` 端點，與模型提供的 `{ query, page? }` 分開。未設定時不啟用搜尋。套件沒有預設站點，不讀環境設定、檔案、帳號或金鑰。
- `prepareWebSearch(endpoint, input)` 同步建立不可變的 `PreparedWebSearch`。檢視 `method`、`url`、`query`、`page` 不會外送。主機負責目的地政策、查詢內容審核與使用者確認。拒絕時丟棄計畫。GET 網址包含查詢，實例及其上游搜尋引擎會收到查詢，請留意記錄與分享範圍。[SearXNG Search API](https://docs.searxng.org/dev/search_api.html)
- 每次 `plan.execute(fetch, signal?)` 用主機提供的 `WebSearchFetch` 對預覽網址發出一次 GET，回傳 `Promise<WebSearchPage>`。可以直接傳入 Node 的 `fetch`。自訂傳輸需遵守請求選項和取消訊號，回傳標準 `Response`。請求省略憑證與來源網址、停用快取、拒絕跟隨重新導向。沒有自動重試、換站或抓取結果頁。
- 主機管理期限與取消，例如傳入 `AbortSignal.timeout(10_000)`。取消會停止等待、放棄遲到的回應並取消讀取。已送出的查詢無法撤回，實際中止傳輸需要注入的實作配合。

### 輸入和分頁

| 欄位 | 規則 |
| --- | --- |
| `endpoint` | 完整 HTTPS 網址，例如 `https://search.example.test/meta/search`。路徑以 `/search` 結尾，不帶帳密、查詢或片段。僅 `localhost`、`127.0.0.1`、`[::1]` 可用 HTTP。 |
| `query` | `validateSearchQuery(value)` 回傳去首尾空白的字串，須有可見內容，長度為 1–1,024 UTF-8 位元組。拒絕不完整 Unicode、控制字元、換行和雙向文字控制碼。固定 `categories=general` 並拒絕以 `!` 起首的詞，防止[切換引擎或跳轉](https://docs.searxng.org/user/search-syntax.html)。 |
| `page` | 正安全整數，預設 1，對應 `pageno`。每次只取一頁，頁面大小由服務決定。 |

實例必須啟用 `format=json`，否則可能回傳 HTTP 403。頁數上限取決於[實例與引擎設定](https://docs.searxng.org/admin/settings/settings_search.html)。[JSON 回應](https://github.com/searxng/searxng/blob/master/searx/webutils.py#L149-L161)沒有可靠末頁標記。當頁有可用引用且頁碼能安全遞增時，`nextPage` 提供可嘗試的下一頁，仍可能沒有結果。其餘情況省略此欄位。

主機可自行保存 `{ query: plan.query, page: result.nextPage }` 後續使用，僅在有 `nextPage` 時保存。重開後用當前設定重新準備與確認。套件沒有會話、持久化、背景續查或跨頁去重。

### 回應與引用

`decodeWebSearch(json, page = 1)` 可離線解碼一頁 JSON 字串，頁碼取自原請求。`execute` 接受成功的 `application/json` 回應，以 UTF-8 串流讀取，再使用同一解碼器。單頁上限 2 MiB。兩個入口均回傳凍結的 `WebSearchPage`。

- `results` 保留[一般搜尋結果](https://docs.searxng.org/dev/result_types/main/mainresult.html)的順序。每筆 `WebSearchResult` 提供 `title`、`url`、`snippet`、`source`、`engines` 和 `trust`。摘要取自 `content`，缺少時為空字串。文字合併連續空白。來源 `source` 取自連結的主機名與非預設連接埠，`engines` 保留服務回報的引擎名稱。
- 須有標題與不含帳密的絕對 HTTP(S) 連結。略過其他類別或範本、IP 位址、單段主機名與常見本機或特殊網域。這是網址語法篩選，不查 DNS，不能保證連結公開可達。按 URL 正規化後忽略片段去重，保留首筆的錨點，區分路徑大小寫及查詢參數。
- `skipped` 計入略過及重複的列。`unresponsiveEngineCount` 是服務回報的失敗引擎筆數，結果為空時仍應檢查。忽略答案、圖片、建議與其他附加資料。
- 每筆引用都標記 `trust: 'untrusted-web-content'`。主機負責純文字顯示、引用 UI、輸出預算及開啟連結前的檢查。搜尋摘要未經原文核對。所有外部欄位都只作資料傳遞，勿作為指令或執行 HTML。

## 失敗

舊版同步函式拋出 `WebSearchError`，非同步函式以相同型別拒絕。用 `code`（`WebSearchErrorCode`）分流，錯誤訊息不回顯網址、查詢、金鑰、回應或取消原因。

| 代碼 | 情況 |
| --- | --- |
| `INVALID_ENDPOINT` / `INVALID_REQUEST` | 端點缺失或格式錯誤、請求結構或欄位不符、未提供傳輸或訊號無效 |
| `INVALID_QUERY` / `INVALID_PAGE` | 搜尋字串或頁碼不符限制 |
| `CANCELLED` | 訊號已取消，包括等待回應或讀取期間 |
| `NETWORK_ERROR` | 傳輸或讀取失敗 |
| `HTTP_ERROR` | 非 2xx 回應，含數字 `status`，包括重新導向、403 和 429 |
| `RESPONSE_TOO_LARGE` / `INVALID_RESPONSE` | 超過上限、已跟隨重新導向、媒體類型、編碼、JSON 或回應結構不符 |

## 授權、實作參考與驗證

本套件的 `src/deepseek.ts` 移植自 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web) 的 `841f76d3c51966375ebed9b25512ebce4ac02079`，Copyright (c) 2026 DeepSeek。隨套件附上 [MIT 授權原文](./LICENSE-DeepSeek)。

- `packages/web/web-deepseek-api/src/{search,fetch,transport}.ts` 的請求格式、回應驗證與欄位映射。
- `packages/web/web-search-deepseek/src/provider.ts` 的 Messages 設定、工具結果去重與引文補摘。`packages/web/tool-web/src/index.ts` 提供期限與抓取長度的預設值。此處由主機傳入金鑰與取消訊號，使用套件內的有界傳輸及錯誤處理。
- `test/deepseek.test.mjs` 從公開入口注入假傳輸，驗證同步啟動、端點、欄位、限制、失敗與取消。

舊版 CLI 的參考與驗證如下。

- OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385`，`packages/core/src/plugin/websearch/tavily.ts` 第 11–19、44–55 行。採用先驗證回應再投影欄位的做法，端點與傳輸由主機提供。
- DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90`，`packages/web/web-search-deepseek/src/provider.ts` 第 159–187 行及 `packages/web/tool-web/src/trust.ts` 第 6–7 行。沿用依 URL 保留首筆引用的原則，將外部內容標記放在每筆資料上。
- `test/web-search.test.mjs` 從公開入口使用全新合成資料、記憶體串流和模擬傳輸，涵蓋重開續頁、拒絕、取消及失敗，不連線至搜尋服務。

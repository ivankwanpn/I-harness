# @ih-neo/web-search

用使用者指定的 SearXNG 實例查詢一般公開網頁，取回可引用的文字與連結。Node.js 24 ESM，無執行期依賴。工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 與 `dist/index.d.ts`。消費者從 `@ih-neo/web-search` 匯入。

## 主機接入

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

## 輸入和分頁

| 欄位 | 規則 |
| --- | --- |
| `endpoint` | 完整 HTTPS 網址，例如 `https://search.example.test/meta/search`。路徑以 `/search` 結尾，不帶帳密、查詢或片段。僅 `localhost`、`127.0.0.1`、`[::1]` 可用 HTTP。 |
| `query` | `validateSearchQuery(value)` 回傳去首尾空白的字串，須有可見內容，長度為 1–1,024 UTF-8 位元組。拒絕不完整 Unicode、控制字元、換行和雙向文字控制碼。固定 `categories=general` 並拒絕以 `!` 起首的詞，防止[切換引擎或跳轉](https://docs.searxng.org/user/search-syntax.html)。 |
| `page` | 正安全整數，預設 1，對應 `pageno`。每次只取一頁，頁面大小由服務決定。 |

實例必須啟用 `format=json`，否則可能回傳 HTTP 403。頁數上限取決於[實例與引擎設定](https://docs.searxng.org/admin/settings/settings_search.html)。[JSON 回應](https://github.com/searxng/searxng/blob/master/searx/webutils.py#L149-L161)沒有可靠末頁標記。當頁有可用引用且頁碼能安全遞增時，`nextPage` 提供可嘗試的下一頁，仍可能沒有結果。其餘情況省略此欄位。

主機可自行保存 `{ query: plan.query, page: result.nextPage }` 後續使用，僅在有 `nextPage` 時保存。重開後用當前設定重新準備與確認。套件沒有會話、持久化、背景續查或跨頁去重。

## 回應與引用

`decodeWebSearch(json, page = 1)` 可離線解碼一頁 JSON 字串，頁碼取自原請求。`execute` 接受成功的 `application/json` 回應，以 UTF-8 串流讀取，再使用同一解碼器。單頁上限 2 MiB。兩個入口均回傳凍結的 `WebSearchPage`。

- `results` 保留[一般搜尋結果](https://docs.searxng.org/dev/result_types/main/mainresult.html)的順序。每筆 `WebSearchResult` 提供 `title`、`url`、`snippet`、`source`、`engines` 和 `trust`。摘要取自 `content`，缺少時為空字串。文字合併連續空白。來源 `source` 取自連結的主機名與非預設連接埠，`engines` 保留服務回報的引擎名稱。
- 須有標題與不含帳密的絕對 HTTP(S) 連結。略過其他類別或範本、IP 位址、單段主機名與常見本機或特殊網域。這是網址語法篩選，不查 DNS，不能保證連結公開可達。按 URL 正規化後忽略片段去重，保留首筆的錨點，區分路徑大小寫及查詢參數。
- `skipped` 計入略過及重複的列。`unresponsiveEngineCount` 是服務回報的失敗引擎筆數，結果為空時仍應檢查。忽略答案、圖片、建議與其他附加資料。
- 每筆引用都標記 `trust: 'untrusted-web-content'`。主機負責純文字顯示、引用 UI、輸出預算及開啟連結前的檢查。搜尋摘要未經原文核對。所有外部欄位都只作資料傳遞，勿作為指令或執行 HTML。

## 失敗

驗證、準備及解碼同步拋出 `WebSearchError`，執行失敗時 Promise 以相同型別拒絕。用 `code`（`WebSearchErrorCode`）分流，錯誤訊息不回顯網址、查詢、回應或取消原因。

| 代碼 | 情況 |
| --- | --- |
| `INVALID_ENDPOINT` / `INVALID_REQUEST` | 端點缺失或格式錯誤、請求結構或欄位不符、未提供傳輸或訊號無效 |
| `INVALID_QUERY` / `INVALID_PAGE` | 搜尋字串或頁碼不符限制 |
| `CANCELLED` | 訊號已取消，包括等待回應或讀取期間 |
| `NETWORK_ERROR` | 傳輸或讀取失敗 |
| `HTTP_ERROR` | 非 2xx 回應，含數字 `status`，包括重新導向、403 和 429 |
| `RESPONSE_TOO_LARGE` / `INVALID_RESPONSE` | 超過上限、已跟隨重新導向、媒體類型、編碼、JSON 或回應結構不符 |

## 實作參考與驗證

- OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385`，`packages/core/src/plugin/websearch/tavily.ts` 第 11–19、44–55 行。採用先驗證回應再投影欄位的做法，端點與傳輸由主機提供。
- DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90`，`packages/web/web-search-deepseek/src/provider.ts` 第 159–187 行及 `packages/web/tool-web/src/trust.ts` 第 6–7 行。沿用依 URL 保留首筆引用的原則，將外部內容標記放在每筆資料上。
- `test/web-search.test.mjs` 從公開入口使用全新合成資料、記憶體串流和模擬傳輸，涵蓋重開續頁、拒絕、取消及失敗，不連線至搜尋服務。

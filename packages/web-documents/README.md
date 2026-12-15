# @ih-neo/web-documents

在 Node.js 24 以上，用 `readWebDocument` 同步讀取主機已授權、抓取及解除傳輸壓縮的回應。這個函式只處理傳入的位元組，不存取網路、憑證或檔案，不執行頁面、載入資源或跟隨連結。唯一的執行期依賴是 `parse5`。

另提供獨立的 `await fetchPublicPage(url, signal)`。主機應先讓使用者確認網址。函式匿名連線到公開 HTTPS 網域，最多跟隨三次同源轉址。連線與讀取共用 15 秒期限，原文不超過 2 MiB。回傳的 `content`、`url`、`sha256` 和 `truncated` 可用於引用，頁面文字始終屬於外部資料。

網址和轉址規則改編自 DeepSeek Harness 的 `packages/web/web-fetch-http`（`841f76d3`）。原始聲明見 [MIT 授權](LICENSE-DeepSeek)。

```ts
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readWebDocument } from '@ih-neo/web-documents'

// 範例使用合成資料。接入時由主機提供最終網址、Content-Type 和回應本文。
const bytes = Buffer.from('<title>教學</title><article><p>讀取 🐳 &amp; 範例</p></article>')
const doc = readWebDocument({
  url: 'https://docs.example.test/guide',
  mediaType: 'text/html; charset=utf-8',
  bytes,
  truncated: false,
}, { maxTextBytes: 4096 })

const quote = doc.excerpts.find(item => item.kind === 'paragraph')
if (quote && createHash('sha256').update(bytes).digest('hex') === quote.sourceSha256) {
  const { startByte, endByte } = quote.textRange
  const text = Buffer.from(doc.text).subarray(startByte, endByte).toString('utf8')
  console.log({ url: doc.source.url, trust: quote.trust, text, range: quote.sourceRange })
}
```

## 來源與引文

- `source.url` 只採用主機提供的最終 HTTPS URL。主機負責授權、重新導向、回應狀態、移除敏感資料及保存原始回應。頁面內的連結、`base` 和 canonical 都不能指定來源。
- `source.sha256` 與每段 `sourceSha256` 是同一次複製的原始 `Uint8Array` 視圖的 SHA-256 小寫十六進位摘要。`source.byteLength` 包含 UTF-8 BOM。摘要可核對回應版本，網站身分仍由主機確認。
- `sourceRange` 和 `textRange` 都是 UTF-8 位元組的零起點半開區間 `[startByte, endByte)`。`textRange` 從 `doc.text` 精確取回該段 `text`。HTML 的 `sourceRange` 涵蓋原始區塊的首末文字節點，即使摘錄已截短，該範圍也可能含有標籤、實體與中途略過的隱藏文字。核對原始區塊時請重讀相同回應，避免直接展示原始 HTML。純文字與 Markdown 的來源範圍對應實際輸出的文字。
- 文件與每段摘錄均標記 `trust: 'untrusted-web-content'`。標題、正文和程式碼皆來自網頁。主機應保留這個標記，以資料欄位傳送或純文字顯示，不把內容拼進系統指令或當作可執行 HTML。

## 擷取和限制

接受 `text/html`、`text/plain`、`text/markdown`，缺省字元集為 UTF-8。只接受 UTF-8 位元組，允許 BOM。純文字和 Markdown 按原文讀取，不解析其中的標記。

HTML 依序選用有內容的 `main` 或 `role="main"`、`article`、`body`。保留標題、段落、換行和 `pre` 的縮排。沒有頁面標題時採用讀到的首個 H1，兩者皆無就省略 `title`。導覽、側欄、頁尾、腳本、樣式、範本、嵌入內容、帶 `hidden` 或 `aria-hidden="true"` 的子樹及常見行內隱藏樣式會略過。收合的 `details` 只讀第一個 `summary`。這是靜態擷取，不計算樣式表、版面或腳本產生的可見性。

輸入最多 2 MiB，超過時拒絕整筆。可用 `maxTextBytes` 指定非負安全整數，預設 64 KiB。上限計入標題與段間兩個 LF，保留完整字素，可能有剩餘空間。`textBytes` 是實際文字長度。空白 HTML 或沒有可見內容時，摘錄為空陣列。

| 欄位 | 代表的情況 |
| --- | --- |
| `source.truncated` | 主機傳入 `truncated: true`，摘要僅涵蓋收到的前段 |
| `textTruncated` | 讀取時因文字上限略過內容 |
| `truncated` | 上述任一情況發生 |
| `excerpts[i].truncated` | 這段摘錄本身只保留了開頭 |

錯誤以 `WebDocumentError.code` 區分。無效或帶帳密的 URL 回報 `invalid-url`。不支援的類型與字元編碼分別回報 `unsupported-media-type`、`invalid-encoding`。不合格式或含 NUL 的回應回報 `invalid-response`。來源過大與不合法的輸出上限分別回報 `response-too-large`、`invalid-limit`。

## 驗證

在 Neo 工作區完成依賴接入後，執行 `pnpm --filter @ih-neo/web-documents test --maxWorkers=1 --no-cache`。測試只使用記憶體內的合成回應，從套件公開入口驗證。

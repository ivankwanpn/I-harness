# @ih-neo/workspace-tools

對指定工作區內的 UTF-8 檔案做版本化讀取、檔名搜尋及內容搜尋。可以單獨使用檔案讀取器，也可以將工具掛入 coding agent。

```js
import { workspaceFileReader } from '@ih-neo/workspace-tools'

const read = await workspaceFileReader(workspace)
const page = await read({ path: 'README.md' }, new AbortController().signal)
console.log(page.content)
```

下一頁可帶回 `nextOffset` 與 `version` 核對同一份來源。搜尋使用套件宣告的 RE2JS。

## 來源文字座標

`indexSourceText(text)` 在記憶體中為一份原始 UTF-8 文字建立索引。呼叫端保留該份文字對應的版本，並可重複使用索引查詢該版本的座標與預覽。解碼時須保留前置 BOM，例如用 `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`。

```js
import { indexSourceText } from '@ih-neo/workspace-tools'

const source = indexSourceText('\uFEFFA😀\r\nB')
source.positionAtByte(4) // { line: 1, column: 3 }
source.offsetAt(2, 1) // 10
source.range({ line: 1, column: 3, endLine: 1, endColumn: 5 }, 4)
// {
//   line: 1, column: 3, endLine: 1, endColumn: 5,
//   offset: 4, lineOffset: 0, matchBytes: 4, previewOffset: 4, preview: '😀'
// }
```

- 行與欄從 1 起算，欄以 UTF-16 code unit 計算。CRLF、LF、CR 各算一次換行。行尾座標在換行符號前，尾端換行後保留空白行。BOM 佔一欄及三個 UTF-8 位元組。
- `range` 的結束座標為半開區間的右端點，可跨行或等於起點。`offset`、`lineOffset` 與 `previewOffset` 分別是區間起點、起始行行首及預覽起點在原文中的絕對位元組偏移，從 0 起算。`matchBytes` 是整段區間的位元組數。
- `previewBytes` 預設為 384，可指定 0 至 8192 的整數。`preview` 是原文中連續的 UTF-8 內容，優先保留完整的起始行。預覽涵蓋起點，並在預算足夠時納入從起點開始的第一個完整 Unicode scalar。起點位於換行符號時，預覽可包含該符號。若 scalar 超出預算，起點可恰好落在預覽尾端。預覽大小與 `matchBytes` 各自獨立。
- 非字串來源或非物件的區間參數會丟出 `TypeError`。未配對的 surrogate、非整數或越界數值、切開 scalar 或 CRLF 的座標，以及反向區間會丟出 `RangeError`。驗證依序檢查起點、終點、區間順序及預覽預算。

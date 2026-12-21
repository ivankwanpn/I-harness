# @ih-neo/image-validation

Neo 自有的圖片位元組驗證套件。輸入只有 media type 與 base64 位元組；套件先檢查容器結構，再到用完即丟的子程序裡以 `sharp` 0.35.5 完整解碼，回傳寬度、高度與影格數。它不接觸檔案路徑、網路、附件儲存或影片解碼，也不依賴舊 `@i-harness/image-validation` 或 IH gateway runtime。

工作區入口是 `src/index.ts`（Node 24 直接執行 TypeScript），發行入口是 `dist/index.js` 與 `dist/index.d.ts`。`worker.mjs` 是純 ESM，`build` 會將它複製到 `dist/worker.mjs`，因此 `new URL('./worker.mjs', import.meta.url)` 在原始碼與打包發行版都能找到解碼子程序。執行期唯一直接依賴是 `sharp` 0.35.5（含其平台原生套件）。

Windows 桌面版和內附 CLI 會從 `resources/app/node_modules/@ih-neo/image-validation` 載入這個套件。將入口直接併入應用程式的共用程式碼會讓子程序誤用桌面端的同名 `worker.mjs`。打包時會從原始碼編譯到獨立目錄，保留解碼程序、`sharp` 和 `@img/sharp-win32-x64`，並用成品內的 Node 實際解碼四種格式。桌面驗收指令 `node audit/check-workbench-ui.mjs <驗收目錄> <測試執行環境路徑> <免安裝目錄> --only=images` 可核對貼上、拖放、檔案選取、錯誤復原及送出的圖片原文。

## 獨立使用

```ts
import { InvalidImageError, validateImage } from '@ih-neo/image-validation'

const controller = new AbortController()
try {
  const info = await validateImage(
    { mediaType: 'image/png', dataBase64: pngBytes.toString('base64') },
    { signal: controller.signal },
  )
  console.log(info.width, info.height, info.frames)
} catch (error) {
  if (error instanceof InvalidImageError) {
    // 輸入內容損壞或不符合政策：可視為附件無效。
    console.log(error.message)
  } else {
    // 逾時、取消、解碼器不可用或忙碌：基礎設施問題，可重試或回報。
    throw error
  }
}
```

從 tarball 安裝的獨立消費者只需安裝本套件；`sharp` 與其平台原生套件由 manifest 宣告。程式結束前無需呼叫關閉函式：每次解碼的子程序在結果送出後即被終止並等待退出，套件不保留常駐子程序或計時器。

## 公開 API

- `validateImage(image, options?) => Promise<ImageInfo>`：驗證一張圖片。`image` 的型別是 `unknown`，執行期檢查形狀；`options.signal` 可選，為 `AbortSignal`。
- `InvalidImageError`：輸入損壞或違反限制時拋出。`name` 為 `'InvalidImageError'`，訊息固定以 `Invalid image: ` 開頭。它不是基礎設施錯誤的父類別。
- 型別：`ImageInfo`（`{ width: number; height: number; frames: number }`）、`ImageInput`（`{ mediaType: ImageMediaType; dataBase64: string }`）、`ImageMediaType`（`'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'`）、`ValidateImageOptions`（`{ signal?: AbortSignal }`）。

輸入形狀：

| 欄位 | 規則 |
| --- | --- |
| `mediaType` | 必須是 `image/png`、`image/jpeg`、`image/gif` 或 `image/webp` 字串。 |
| `dataBase64` | 標準 base64 字串，必須是正規形式：長度為 4 的倍數、只含 `A-Z a-z 0-9 + /` 與結尾最多兩個 `=`、未使用的尾位為零，且重新編碼後與原字串完全相同。空白、換行、URL-safe 字元與非字串都拒絕。 |

## 限制

| 項目 | 上限 |
| --- | --- |
| 宣告格式 | PNG、JPEG、GIF、WebP（含動態 GIF；其他格式拒絕） |
| 原始位元組 | 10 MiB（10,485,760 bytes），以解碼後的位元組長度計；過長 base64 會先被拒絕 |
| 寬度、高度 | 各自不得超過 8192 |
| 像素數 | `width * height <= 16,777,216`（16 MiB 像素） |
| 影格數 | 最多 100；動態 GIF 的實際頁數也必須與容器影格數一致 |
| 動態像素數 | `width * height * frames <= 33,554,432` |
| sharp 解碼上限 | `limitInputPixels: 32 * 1024 * 1024`、`failOn: 'warning'`、`animated: true`、`sharp.cache(false)`、`sharp.concurrency(1)` |
| 同時解碼 | 最多 2 個子程序 |
| 等候佇列 | 最多 32 個；第 33 個等候者立即收到忙碌錯誤 |
| 解碼期限 | 5 秒 |
| 結果快取 | 最多 256 筆（媒體類型 + 位元組 SHA-256） |

## 檢查順序與完整性

1. 先檢查 `options.signal` 是否已取消；已取消時以 `signal.reason` 拒絕（沒有 reason 時為 `AbortError`），不進行驗證也不快取。
2. 檢查輸入形狀、media type、base64 長度與正規性，還原位元組並確認重新編碼完全一致。
3. 依檔頭魔數辨認實際格式，必須與宣告的 `mediaType` 一致：PNG 簽章、JPEG `FF D8 FF`、GIF87a／GIF89a、RIFF…WEBP。
4. **PNG**：逐區塊核對 CRC32；第一個區塊必須是 13 bytes 的 `IHDR`；必須有 `IDAT`；`IEND` 必須長度為零且緊接檔案結尾（不接受尾隨位元組）。
5. **GIF**：解析邏輯螢幕描述器與全域／區域色彩表大小，逐個區塊走訪擴充功能、影像描述器與子區塊，要求資料結束符與最終 `0x3B` trailer，且 trailer 後不得有位元組；至少一個影格，影格數超過 100 即在結構階段拒絕。
6. **WebP**：RIFF 區塊宣告的長度加 8 必須等於實際位元組長度。
7. 結構通過後，才把位元組交給子程序。子程序以 `sharp` 讀取 metadata，確認格式、寬高、影格數與尺寸／動態像素上限，再執行 `raw().toBuffer()` 完整解碼；任何解碼錯誤、警告或尺寸超限都回報同一個穩定的拒絕原因。

這個套件只驗證原始位元組，不讀寫檔案、不解析 URL、不保存附件；附件儲存、批次合計與媒體類型配對由呼叫端（例如 `@ih-neo/local-session` 的 `inspectInputImages`）負責。

## 用完即丟的解碼子程序

- 每次未命中快取且取得槽位的驗證，都以 `child_process.fork` 啟動新的 `worker.mjs`，使用 advanced serialization 傳送 `{ bytes, mime, frames }`，不寫入暫存檔。
- 子程序只收到以 bytes 為主的訊息，環境變數只保留 Windows 需要的 `SystemRoot`、`TEMP`，以及在 Electron 或父程序已設定 `ELECTRON_RUN_AS_NODE=1` 時加入 `ELECTRON_RUN_AS_NODE=1`，讓 Electron 執行檔以 Node 模式啟動；不繼承其他環境變數、憑證或使用者設定。`execArgv` 清空、`windowsHide: true`、stdout／stderr 不保留。
- 子程序在自己的 try/catch 內吞掉解碼器診斷，只回傳固定字串 `image cannot be fully decoded or exceeds dimension/frame limits`；原生函式庫的訊息可能含攻擊者控制的影像中繼資料，因此不會傳回父程序或成為錯誤訊息。若原生解碼器根本無法載入，回報 `unavailable: 'native decoder could not load'`，父程序將其視為基礎設施錯誤。
- 父程序只接受格式正確的整數 `info`，或固定結構的 `invalid`／`unavailable` 回覆；其他回覆視為解碼器不可用。

## 逾時、取消、並行與快取

- **期限**：每次解碼有 5 秒計時器，屆時以 `Image validation timed out after 5 seconds` 拒絕。
- **取消**：`signal` 在排隊前、排隊中或解碼中都可取消。排隊中的等待者會立即移出佇列並以 `signal.reason` 拒絕，不佔槽位；解碼中則呼叫 `child.kill()`（預設 SIGTERM），且**等到子程序實際退出後**才以 `signal.reason` 拒絕並釋放槽位，避免原生解碼仍在執行卻已被視為完成。
- **有界終止**：送出 SIGTERM 後若子程序 1 秒內未退出，會升級為 `child.kill('SIGKILL')`；再過 1 秒仍未收到退出事件時，父程序不再無限等待，改以基礎設施錯誤 `Image validator decoder did not exit after termination` 拒絕（一般 `Error`，不是 `InvalidImageError`）並在 `finally` 釋放槽位。若子程序在期限內退出（包含收到 SIGKILL 後才退出），仍以原本的取消原因、逾時錯誤或解碼結果結算，正常子程序的行為與訊息不變。無論是確認退出或是最終有界拒絕，槽位都只釋放一次。
- **並行**：最多 2 個解碼子程序。達到上限時，新請求排入最多 32 個的等候佇列；佇列已滿時立即以固定訊息 `Image validator is busy; retry after pending images finish` 拒絕。忙碌是基礎設施錯誤（一般 `Error`，不是 `InvalidImageError`）。槽位釋放時依佇列順序喚醒下一個等待者。
- **快取**：只快取成功結果與解碼器回報的 `InvalidImageError`（含結構階段後的解碼拒絕），鍵為 `${mediaType}:${sha256(bytes)}`。成功結果回傳淺層複本，避免呼叫端改動快取。取消、逾時、忙碌、解碼器不可用等基礎設施錯誤不快取；同樣的位元組在基礎設施恢復後可重新驗證。快取採最近使用保留，超過 256 筆時丟棄最舊項目。
- 取消或逾時的子程序若在回覆前退出，監聽器只結算一次；`error`、`exit`、`message`、`send` 回呼與計時器都可能競態，`settled` 旗標確保先到者決定結果。

## 錯誤分類

| 類別 | 例子 | 型別 | 呼叫端建議 |
| --- | --- | --- | --- |
| 輸入損壞／政策拒絕 | 非物件、不支援的 media type、空白或非正規 base64、超過 10 MiB、格式與宣告不符、PNG CRC／IEND 錯誤、GIF 區塊／trailer／影格數錯誤、WebP 長度不符、解碼失敗或尺寸／影格超限 | `InvalidImageError`（`Invalid image: <固定原因>`） | 視為無效圖片；不要重試 |
| 基礎設施 | 忙碌、5 秒逾時、解碼器無法載入或回應無效、通訊失敗、子程序提前退出、子程序忽略終止訊號而未在有界期限內退出 | 一般 `Error` | 可稍後重試或回報服務不可用 |
| 呼叫端取消 | 排隊前、排隊中或解碼中 abort | `signal.reason`（預設 `AbortError`；可為任意值） | 依呼叫端取消語意處理，不是圖片無效 |

`@ih-neo/local-session` 的 `inspectInputImages` 先將 `InvalidImageError` 轉為 `INVALID_IMAGE_ATTACHMENT`；其他錯誤在再次檢查 signal 後轉為 `IMAGE_VALIDATION_UNAVAILABLE`，因此取消不會被誤報為解碼器故障。

## 建置與測試

```sh
# 以 Node 24 執行
pnpm --filter @ih-neo/image-validation build
pnpm --filter @ih-neo/image-validation test
```

`build`（也是 `prepack`）執行 `tsc -p tsconfig.build.json`，再由 `scripts/copy-worker.mjs` 將 `src/worker.mjs` 複製到 `dist/worker.mjs`；發行檔只有 `dist/index.js`、`dist/index.d.ts`、`dist/worker.mjs`。`publishConfig` 將公開入口指向 `dist`，工作區則直接匯出 `src/index.ts`。

測試自行產生資料，不搬用舊套件測試：

- 純結構測試：輸入形狀、各種非正規 base64、超過 10 MiB、MIME 魔數不符、PNG 截斷／CRC／IEND／IHDR／IDAT、GIF 截斷／區塊／trailer／101 影格、WebP 長度、取消預檢。
- 真實解碼測試：由 `sharp` 產生 PNG、JPEG、GIF、WebP，及自行編碼的 1、2、100 影格動態 GIF；損壞的 zlib 乘載、截斷 JPEG／WebP、8193 尺寸與 5000×5000 像素炸彈；確認穩定錯誤訊息不洩露解碼器診斷。
- 執行期測試：成功與拒絕的快取（以 `child_process.fork` 間諜確認未重新啟動子程序）、回傳複本、排隊中取消、解碼中取消、假計時器觸發 5 秒逾時、確認 `child.kill()` 被呼叫且子程序退出後才結算、2 個執行中加 32 個等候的邊界與第 35 個的忙碌錯誤、逾時／取消／忙碌不快取且槽位可再使用。
- 終止升級測試：以間諜覆寫子程序的 `kill` 模擬忽略 SIGTERM，確認 1 秒後送出 SIGKILL，且真正退出後仍回報原逾時錯誤或取消原因；再模擬 SIGTERM 與 SIGKILL 都被忽略、子程序尚未退出，確認在第二個 1 秒期限以固定基礎設施錯誤結算，兩個槽位皆釋放且後續兩個新驗證可立即完成。

獨立消費者範例由 `audit/standalone-consumer.mjs` 的 `image-validation` 案例提供；`pnpm check:packages` 會把本套件打包成 tarball，安裝到乾淨的 npm 專案，再從公開入口驗證好圖、結構拒絕與原生解碼拒絕。

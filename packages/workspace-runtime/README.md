# @ih-neo/workspace-runtime

在 Node.js 24 以上檢查工作區外的 Linux 執行檔，依據已匯入的依賴聲明判斷可觀察的衝突。套件只讀檔案，沒有執行期依賴，不啟動程式、不安裝套件，也不接觸會話。

```ts
import { createRuntimeInspector, assessRuntime } from '@ih-neo/workspace-runtime'

const inspector = createRuntimeInspector('/work/project')
const signal = new AbortController().signal
const selected = await inspector.inspect('/opt/node/bin/node', signal)
const pinned = await inspector.inspect(selected.file, signal, selected.sha256)
const match = assessRuntime({
  schema: 1, unresolved: 0,
  requirements: [{ name: 'example', os: ['linux'], cpu: ['x64'], libc: ['glibc'] }],
}, pinned)
```

每個 inspector 限一個工作區。只在記憶體保留最近一次成功讀取的檔案身分及 SHA-256。路徑、檔案識別、大小或時間戳改變時重新量測。使用已保存的摘要檢查時，內容不符回報 `VERIFY_RUNTIME_CHANGED`。ELF 標頭只能說明檔案格式和處理器，無法證明檔案是 Node，或能在目標環境執行。啟動端仍需驗證實際載入的位元組，並在隔離環境中觀察 Node 版本、模組 ABI 和 libc。

`assessRuntime` 接收指定映像的直接必要依賴證據與 Linux 目標。舊映像缺少證據、平台名稱不明、無法判定原生模組 ABI 時回傳 `unverified`。有明確衝突時回傳 `incompatible` 和相關套件欄位，其他情況為 `no-known-conflict`。主機可以把 `allowedLibc` 交給隔離執行器，在測試啟動前以當次觀察值再次核對。所有靜態結果均不代表測試已通過。

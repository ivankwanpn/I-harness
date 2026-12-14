# @ih-neo/output-retention

供背景工作和工具結果共用的本機原文保存套件。Node.js 24 以上，ESM，附 TypeScript 宣告，執行時只使用 Node 內建模組。每次開啟都有自己的寫入者和生命週期。

## 最小範例

下例只使用新建的範例目錄，結束時回收。實際主機應保留可信目錄，將收據和獲授權的工作或工具呼叫一起記錄，等到確定不再需要才逐筆移除。

```js
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openOutputStore } from '@ih-neo/output-retention'

const root = await mkdtemp(join(await realpath(tmpdir()), 'example-output-'))
try {
  const store = await openOutputStore({
    root, workspaceId: 'example', sessionId: 'demo.generation1', spillBytes: 4,
  })
  try {
    const receipt = await store.save('工作完成 🚀')
    let offset = 0
    do {
      const page = await store.read(receipt.ref, { offset, limitBytes: 8 })
      process.stdout.write(page.text)
      offset = page.nextOffset
    } while (offset !== undefined)
    await store.remove(receipt.ref)
  } finally {
    await store.close()
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
```

## 串流輸入

```js
async function keepStream(store, source, signal) {
  const writer = store.begin({ signal })
  try {
    for await (const chunk of source) await writer.write(chunk)
    return await writer.finish()
  } finally {
    await writer.abort()
  }
}
```

- `save(data, { signal })` 和 `write(chunk)` 接受字串或 `Uint8Array`，包含 Node Buffer。字串以 UTF-8 編碼，可跨相鄰字串接合代理對。未配對的代理碼會拒絕保存。程序原始輸出宜直接送位元組。
- 等待每次寫入完成，再寫下一塊或完成。記憶體保留上限 `spillBytes` 預設 32 KiB，可設 0 到 1 MiB，另需一個輸入區塊的空間。累計超過上限時連同前綴寫入專用檔，之後逐塊寫入。小輸出和空輸出也會在完成時落盤。
- 成功同步及關檔後才發出凍結的 `{ ref, bytes, sha256 }`。每份原文有獨立引用。長度和小寫十六進位 SHA-256 均按原始位元組計算，與工具日誌的 JSON 字串雜湊不同。
- `abort()` 等待未完成的寫入並清理該筆暫存，已完成時無作用。信號取消也會啟動清理。來源及其停止由呼叫者管理。`close()` 拒絕新操作、取消本實例未完成的寫入、等候讀取和清理，保留已發出的收據。

## 分頁及隔離

- `read(ref, { offset, limitBytes, signal })` 回傳 `{ text, offset, bytes, totalBytes, nextOffset? }`。選項可省略。`offset` 預設 0，單位為原始位元組。超出原文或切在 UTF-8 字元內會收到 `RangeError`。頁面預設 16 KiB，允許 4 至 65536 bytes。為判斷邊界，頁首前最多讀 3 bytes，頁尾後最多讀 1 byte。原文若包含無效 UTF-8，文字顯示替代字元。續讀請用 `nextOffset`，到末尾省略該欄。
- `root` 必須是呼叫者已建立、控制且不容許不可信程序改動的專用絕對目錄。避免連結、共用暫存根和可由工作修改的來源目錄。Windows 使用本機磁碟路徑並由主機限制 ACL。POSIX 目錄須為目前使用者所有，群組和其他人不得寫入。
- 主機核對授權後提供 `workspaceId` 及包含會話世代的 `sessionId`。兩者須為非空識別字串，不含斜線、反斜線或控制字元，不可為 `.` 或 `..`。不得從模型提供的路徑或引用推導授權。相同根目錄和識別可重新開啟。引用綁定本機檔案身分與版本，搬移或複製檔案後不保證有效。分頁核對檔案身分及中繼資料，不會每頁重新雜湊全文。
- `remove(ref)` 只刪除對應原文，成功回傳 `true`，本範圍無此檔案回傳 `false`。無效引用、不可信檔案和儲存錯誤回報 `OUTPUT_UNAVAILABLE`。套件不掃描目錄，不清理其他程序或異常退出遺留的檔案。主機須保管收據並安排清理。

## 驗證

在套件目錄執行 `pnpm test --maxWorkers=1 --no-cache`。測試經公開入口建立各自的臨時目錄，結束時清除。

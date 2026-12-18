# @ih-neo/fs-lock

提供跨程序的會話寫入租約，以及檔案名稱的耐久發佈原語。Windows 租約使用 `CreateFileW` + `LockFileEx`，Linux 使用 `flock(2)`；兩者都以非阻塞方式取得，再於 JavaScript 以指數退避重試，直到期限屆滿回報衝突。持有程序的作業系統句柄關閉或程序結束時，鎖會自動釋放，不依賴可能殘留的 PID 檔。

只有 Windows 與 Linux 提供原生繫結。其他平台、或 koffi／系統函式庫無法載入時，套件會拋出 `SessionLockUnsupportedError`，不會退回較弱的鎖檔加 PID 方案。

## 安裝與入口

工作區直接從 `src/index.ts` 載入，TypeScript 原始碼可由 Node 24 的型別剝除執行。打包時 `prepack` 執行 `tsc -p tsconfig.build.json`，發布入口改為 `dist/index.js` 與 `dist/index.d.ts`，`files` 只包含 `dist`。

執行時依賴宣告為 `koffi` `3.1.6`。koffi 以各平台選擇性依賴（例如 Windows x64 的 `@koromix/koffi-win32-x64`）提供原生二進位；一般安裝不需要執行 postinstall，本倉庫以 `pnpm install --ignore-scripts` 安裝後已核對可載入並實際取得 Windows 鎖。

```powershell
pnpm --filter @ih-neo/fs-lock build
pnpm --filter @ih-neo/fs-lock test
```

## 公開介面

```ts
import {
  acquireSessionLock,
  durablePublish,
  DurablePublishUnsupportedError,
  lockPathFor,
  LeaseRetirement,
  SessionLockConflictError,
  SessionLockUnsupportedError,
  type AcquireOptions,
  type DurablePublishOptions,
  type SessionLock,
} from '@ih-neo/fs-lock'
```

`AcquireOptions`：

- `lockPath`：鎖檔路徑，父目錄會以 recursive 方式建立。
- `mode`：`"exclusive"`（預設）或 `"shared"`。共享持有者可並存；獨佔與任何其他持有者衝突。無效模式拋出 `TypeError`。
- `retryMs`：首次重試等待，預設 20 毫秒。
- `retryMaxMs`：退避上限，預設 200 毫秒。
- `deadlineMs`：衝突等待總預算，預設 2000 毫秒；期限屆滿後拋出 `SessionLockConflictError`。

`acquireSessionLock(options)` 回傳 `Promise<SessionLock>`。租約的 `held` 是唯讀 getter；`release()` 可重複呼叫，已釋放後為 no-op。Windows 與 Linux 的實際持有、衝突、跨程序交付、程序正常結束或被終止後自動釋放都由原生鎖仲裁。

`lockPathFor(storeRoot, sessionId)` 產生與舊 IH runtime 相容的確定性路徑：

```text
<storeRoot>/.i-harness-locks/<sha256(sessionId).slice(0, 24)>.lock
```

這讓新舊呼叫者可以對同一個鎖檔互斥，不需要搬移或轉換既有鎖。鎖檔內容不承載狀態，狀態由作業系統的開啟句柄與位元組範圍鎖決定。

## 耐久發佈

`durablePublish(existing, next, { replace })` 把呼叫者已同步完成的來源檔發佈到目標名稱，並在平台的耐久屏障完成後才回傳。`replace` 必須明確為 boolean，沒有預設值。

- **Windows**：以 koffi 呼叫 `MoveFileExW`，傳入 UTF-16 命名空間路徑及 `MOVEFILE_WRITE_THROUGH`；只有 `replace: true` 才加上 `MOVEFILE_REPLACE_EXISTING`。因此 `replace: false` 遇到既有目標必定失敗，不會覆寫。無替換時 `ERROR_ALREADY_EXISTS`／`ERROR_FILE_EXISTS` 對應 `EEXIST`；`ERROR_ACCESS_DENIED` 對應 `EPERM`；`ERROR_SHARING_VIOLATION`／`ERROR_LOCK_VIOLATION` 對應 `EBUSY`；其餘錯誤對應 Node errno 詞彙，未知代碼為 `EIO`。錯誤帶有 `.code`、`.errno`（Win32 代碼）、`.syscall`（`MoveFileExW`）、`.path`、`.dest` 與 `.win32Code`，呼叫者可以保留自己的重試政策。
- **POSIX**：`replace: false` 使用 `link(2)` 建立不覆寫的新名稱，目標已存在時保留 `EEXIST`；`replace: true` 使用 `rename(2)` 原子替換。成功後對目標父目錄的已開啟句柄執行 `fsync`；跨目錄替換也會同步來源父目錄。開啟或目錄同步失敗會直接拋出，不會被忽略，也不會退回一般 `rename`／`link` 後宣稱耐久。若 `link`／`rename` 已生效但後續目錄 `fsync` 失敗，呼叫仍會失敗，代表名稱可能已可見但耐久性未獲確認。
- 其他平台或無法載入 Windows 原生繫結時直接失敗（`DurablePublishUnsupportedError`／載入錯誤），不提供較弱的靜默退路。兩條路徑都不改寫來源檔內容；`replace: true` 成功後來源名稱消失，`replace: false` 成功後來源名稱保留並與目標共用內容。

## LeaseRetirement

`LeaseRetirement` 是公開的租約退役契約，包裝任意 `SessionLock`（包含實作 `held` 與 `release()` 的資源物件）：

- `held`：尚未退役且原租約仍持有時為 `true`。
- `failed`、`error`：最近一次失敗的 release 狀態與原因。
- `assertSettled()`：原租約尚未確認退役時拋出錯誤。
- `release()`／`close()`：等待原資源釋放，並在原 `held` 仍為 `true` 時視為失敗。

若 release 失敗且原租約仍持有，之後可重試；若失敗後原租約已不持有，狀態視為不確定，不重試第二次關閉，避免關閉已重複使用的句柄或檔案描述符。已退役後再次呼叫為 no-op。

## 驗證

- [`test/fs-lock.test.mjs`](test/fs-lock.test.mjs)：鎖路徑、參數與平台拒絕、Windows/Linux 真實獨佔與共享鎖、同程序衝突、跨程序雙向交付、子程序正常結束與強制終止後自動釋放，以及建置後 `dist` 入口的實際取得／衝突／釋放。
- [`test/durable-publish.test.mjs`](test/durable-publish.test.mjs)：參數與不支援平台拒絕、真實不覆寫發佈與 `EEXIST` 保留目標、原子替換後重開讀取，以及 Windows 被獨佔鎖定的目標／來源分別對應 `EPERM`／`EBUSY` 並保留新舊兩檔。
- [`test/lease-retirement.test.mjs`](test/lease-retirement.test.mjs)：以假租約驗證持有、失敗、錯誤保留、重試、不確定狀態與 `assertSettled()`。
- [`test/original-held-state.test.mjs`](test/original-held-state.test.mjs)：驗證原始 `held` getter 的內部關聯與竄改拒絕。

Windows 目前以內附 Node 24 實跑所有原生案例；Linux 使用同一公開契約的 `flock` 分支，於 Linux 主機執行同一組原生測試。非 Windows/Linux 平台只驗證 fail-closed 行為與型別建置。

## 邊界與歸屬

本套件擁有跨程序檔案租約、鎖路徑、退役狀態與單一檔案名稱的耐久發佈原語，不負責會話提交日誌格式、private files、檔案內容寫入或 provider/session 語意。`local-session` 的 provider 設定、Coding Plan 目錄同步與團隊執行鎖直接靜態匯入本套件；Neo `@ih-neo/session-commit-log` 的 writer 與 snapshot 租約及世代發佈也使用本套件，Neo production 程式已不再經舊 runtime 載入舊 `session-commit-log` 的鎖。

Windows 綁定形狀沿用舊 IH `fs-lock` 對 OpenAI codex `thread-store` writer lock 與 `huoyaoyuan/windows-acl-restrict-poc` LockFileEx 模式的歸屬（MIT）；完整第三方聲明保留在倉庫 `THIRD_PARTY_NOTICES` 與 `baseline/THIRD_PARTY_NOTICES`。

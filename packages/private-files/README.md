# @ih-neo/private-files

提供金鑰與憑證檔案需要的低階私有檔案操作：同目錄原子寫入、受限的暫存檔、Windows 目前使用者專用 DACL，以及 POSIX 權限輔助函式。本套件不擁有憑證名稱、設定格式、租約或任何 provider 語意。

## 安裝與入口

工作區直接從 `src/index.ts` 載入，TypeScript 原始碼可由 Node 24 的型別剝除直接執行，未使用 enum、namespace 或參數屬性。`prepack` 執行 `tsc -p tsconfig.build.json`，發布入口為 `dist/index.js` 與 `dist/index.d.ts`，`files` 只包含 `dist`。

執行時依賴只有 `koffi` `3.1.6`，且在 Windows 分支才動態載入 `kernel32.dll`／`advapi32.dll`；POSIX 主機執行原子寫入或匯入本套件時不會載入 koffi。

```powershell
pnpm --filter @ih-neo/private-files build
pnpm --filter @ih-neo/private-files test
```

## 公開介面

```ts
import {
  ensurePrivateDirectory,
  protectWindowsPath,
  restrictPrivateDirectory,
  restrictPrivateFile,
  writeFileAtomic,
  type WriteFileAtomicOptions,
} from '@ih-neo/private-files'

await writeFileAtomic('C:/Users/me/.i-harness/credentials.json', '{"refs":{}}', {
  mode: 0o600,
  // Windows：在寫入任何祕密位元組前，先套用暫存檔的目前使用者專用 DACL。
  prepareTemp: process.platform === 'win32' ? protectWindowsPath : undefined,
})
```

### `writeFileAtomic(path, content, options?)`

- `content`：字串依 `encoding`（預設 `utf8`）轉為位元組；`Uint8Array` 一律原樣寫入。
- `options`：可為數字權限位元（等於 `{ mode }`），或 `WriteFileAtomicOptions`：
  - `mode`：POSIX 權限位（`0000`–`7777`）；未指定時保留既有目的檔的模式位，新檔預設 `0600`。暫存檔先以 `0600` 專屬建立，再於寫入內容前套用有效模式。
  - `encoding`：字串內容的編碼。
  - `prepareTemp(tempPath)`：在暫存檔已獨占建立、已設定有效模式，但尚未寫入任何內容前呼叫；例如 `protectWindowsPath`。此函式拒絕時會關閉並刪除空的暫存檔，不發布目的檔。
- 父目錄以 recursive 建立，新建層級要求 `0700`；既有父目錄的模式不被改動，需要時另外呼叫 `ensurePrivateDirectory`。
- 暫存檔位於目的檔同一目錄，名稱含 12 位元組隨機值並以 `wx` 獨占建立。完整內容寫入後先 `fsync` 檔案，再以單次 `rename` 原子替換。POSIX 成功後另盡力同步目錄。
- Windows 的 `rename` 若暫時回報 `EPERM`／`EBUSY`，以 10–80 毫秒退避重試，總預算 500 毫秒；耗盡或其他平台錯誤立即回報。任何失敗都會關閉控制代碼並刪除暫存檔。
- 目的路徑先以 `lstat` 檢查：拒絕符號連結（`PRIVATE_FILES_SYMLINK`）與非一般檔案（`PRIVATE_FILES_NOT_REGULAR`）。原子替換只更新目錄項目，不會沿連結或舊 inode 寫入；目的檔為一般檔案硬連結時，其他連結仍保留舊內容。父目錄中的符號連結仍依平台路徑解析；若需防範惡意的上層目錄，呼叫者應先建立並限制自己擁有的私有目錄。
- `mode` 僅 POSIX 有效；Windows 的 Node 模式位不構成存取控制，請使用 `prepareTemp` 或 `protectWindowsPath`。

### `protectWindowsPath(path)`

僅 Windows；非 win32 明確拋出錯誤。透過 koffi 呼叫 `OpenProcessToken`、`GetTokenInformation`、`ConvertSidToStringSidW`、`ConvertStringSecurityDescriptorToSecurityDescriptorW` 與 `SetFileSecurityW`，套用受保護 DACL：

```text
D:P(A;OICI;FA;;;目前使用者的 SID)
```

受保護 DACL 只有目前使用者一筆完全控制 ACE；目錄上的 `OICI` 讓新建子項目繼承。原生配置的 SID 字串與安全描述元以 `LocalFree` 釋放，token 控制代碼以 `CloseHandle` 釋放。找不到路徑、koffi／函式庫載入失敗或任何 Win32 API 失敗都會拋出錯誤，不會假裝成功。此函式本身 fail-closed；是否要像舊憑證儲存一樣降級成警告後保存，由呼叫端決定。

### `ensurePrivateDirectory(path)`、`restrictPrivateDirectory(path)`、`restrictPrivateFile(path)`

- `ensurePrivateDirectory`：建立目錄樹（新層級要求 `0700`），再限制最末層目錄；不改動既有祖先目錄。
- POSIX：`restrictPrivateDirectory` 設為 `0700`，`restrictPrivateFile` 設為 `0600`，失敗即拒絕。
- Windows：兩者都套用 `protectWindowsPath` 的目前使用者專用受保護 DACL，失敗即拒絕。
- 三者都先以 `lstat` 檢查，拒絕符號連結及錯誤類型；缺失路徑直接拒絕。

## 安全邊界與殘餘風險

- 原子寫入保證同一路徑的最終內容來自單一完整寫入，不會混合並行寫入者的位元組；不提供跨程序鎖或版本比較。需要互斥的寫入者仍應使用 `@ih-neo/fs-lock` 或自己的交易協定。
- `prepareTemp` 在寫入明文前失敗時不會留下含內容的暫存檔。POSIX 以權限位阻止其他使用者讀取；Windows 若沒有先套用 DACL，繼承自父目錄的 ACL 可能較寬鬆，所以憑證類呼叫者應把 `protectWindowsPath` 當作 `prepareTemp` 傳入。
- 未在單一 `rename` 之外防禦具目錄寫入權限的攻擊者替換上層目錄；也不防止同一使用者的其他程序讀取檔案。Windows 的擁有者／管理員權限與備份語意依系統 ACL 規則。
- koffi 以動態 `import('koffi')` 載入，只在 `protectWindowsPath` 的 win32 分支執行。

## 驗證

- [`test/atomic.test.mjs`](test/atomic.test.mjs)：真實暫存檔系統上的新建、完整替換、二進位與編碼、模式保留／覆寫、並行寫入者、硬連結與符號連結、拒絕目錄目的、父目錄建立、`prepareTemp` 空白暫存檢查、私有目錄輔助函式，以及純 Node 24 原始 TypeScript 與建置後 `dist` 入口。
- [`test/failures.test.mjs`](test/failures.test.mjs)：以故障注入驗證 `chmod`、寫入、`fsync`、關閉、`prepareTemp`、暫存建立、`rename` 失敗時的暫存清除與舊檔保留；Windows `EPERM`／`EBUSY` 重試成功與有界失敗；POSIX 不重試 `EPERM`。
- [`test/windows-protection.test.mjs`](test/windows-protection.test.mjs)：Windows 實際 DACL（以 .NET `GetAccessControl().GetSecurityDescriptorSddlForm("Access")` 讀回）、檔與目錄的保護、`OICI` 繼承、`prepareTemp` 後 DACL 隨 `rename` 保留、缺失路徑拒絕；非 Windows 明確拒絕。

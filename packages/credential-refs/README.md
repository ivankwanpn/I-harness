# @ih-neo/credential-refs

保存與解析具名憑證參照（credential refs）。一份獨立的 JSON 文件 `{ "refs": { "<REF>": "<value>" } }` 位於使用者設定目錄，例如 `~/.i-harness/credentials.json`，不放在 `settings.json`。本套件只擁有 refs 文件契約與唯讀投影，不擁有 OAuth 帳號、UI、provider 目錄或設定檔其他欄位。

**P4a 接線狀態：** `@ih-neo/local-session` 的 `catalog-transport.mjs`、`provider-settings.mjs`（移除專用金鑰）、`video-model.mjs` 與 `web-credentials.mjs` 已直接靜態匯入本套件，`credentials` 舊 gateway 入口不再由 production caller 請求，也不再列於 legacy runtime debt（P4b 第二部分後 debt 5；P5 第一 production 接線後 debt 4；P5 Messages 接線後 debt 3、P5 Responses production 接線後 debt 0：所有 legacy protocol adapters 已退役）。檔案路徑仍為 `path.dirname(settingsPath)/credentials.json`，env 優先於檔案的解析維持不變；靜態匯入不讀取磁碟，store 方法呼叫時才讀寫。P4b 第一部分起 `@ih-neo/provider-config` 已接線到 local-session 的 settings 路徑與 `llm` 寫入；P4b 第二部分起 `@ih-neo/model-runtime` 的 `createFileModelRuntime` 以本套件作為 production API-key store，`provider-runtime/file` 已退出 registry（debt 0：所有 legacy protocol adapters 已退役），`runtimeEntries` 為空，gateway transitive 閉包亦不再含舊 `credentials`；舊 gateway 檔案未刪除但無 production caller，僅 dormant P6 清理。

## 安裝與入口

工作區直接從 `src/index.ts` 載入，可由 Node 24 型別剝除執行。`prepack` 執行 `tsc -p tsconfig.build.json`，發布入口為 `dist/index.js` 與 `dist/index.d.ts`，`files` 只包含 `dist`。

唯一執行時依賴是工作區套件 `@ih-neo/private-files`（發佈時由 pnpm 改寫為版本範圍），用於原子私有寫入與 Windows DACL。不依賴舊 `@i-harness/*` 或診斷套件。

```powershell
pnpm --filter @ih-neo/credential-refs build
pnpm --filter @ih-neo/credential-refs test
```

## 公開介面

```ts
import {
  CredentialRefError,
  CredentialShadowedError,
  createCredentialStore,
  createProviderAuthResolver,
  type CredentialDocument,
  type CredentialInfo,
  type CredentialSource,
  type CredentialStore,
  type CredentialStoreOptions,
  type ProviderAuthRef,
  type ProviderAuthResolver,
  type ProviderAuthResolverContext,
  type ResolvedProviderAuth,
} from '@ih-neo/credential-refs'

const store = createCredentialStore(`${configHome}/credentials.json`, {
  env: process.env,
  warn: (message) => console.warn(message),
})
await store.set('OPENAI_API_KEY', 'sk-example')
store.describe(['OPENAI_API_KEY']) // { OPENAI_API_KEY: { configured: true, source: 'file', writable: true } }
store.resolve('OPENAI_API_KEY')    // 內部 builder 用；不可傳給 UI
await store.unset('OPENAI_API_KEY')
```

### `createCredentialStore(documentPath, options?)`

`options` 可注入 `env`（預設 `process.env`）、`warn: (message: string) => void`（預設 `console.warn`）與 Windows 保護掛鉤 `protectWindowsPath`（預設 `@ih-neo/private-files` 的實作），方便嵌入與測試。

- `describe(refs)`：同步回傳每個 ref 的 `{ configured, source, writable }`，永不包含值。非空 env 優先：`{ configured: true, source: "env", writable: false }`；否則檔案有非空字串值時 `{ configured: true, source: "file", writable: true }`；未設定時 `{ configured: false, source: "file", writable: true }`。
- `resolve(ref)`：內部讀取鏈，回傳原始秘密字串或 `undefined`。非空環境變數優先於檔案，回傳 env 原值；否則回傳檔案中該 ref 的非空字串。不可把結果交給面向 UI 的讀取端。
- `set(ref, value)`：非同步，要求 ref 符合 `^[A-Za-z_][A-Za-z0-9_]*$`（與環境變數名稱相同語法），值必須是去除空白後非空的字串。空值／全空白視為未設定。成功後以 pretty-2 JSON 寫入 `{ "refs": { ... } }`，沒有尾端換行。
- `unset(ref)`：非同步。ref 不存在時是 no-op，不建立也不改寫檔案；存在時移除並持久化。
- 環境變數的名稱就是 ref 名稱。只有非空（去除空白後非空）的 env 值會遮蔽檔案；空字串或全空白 env 不遮蔽，仍可寫入檔案。被 env 遮蔽時 `set`／`unset` 拋出 `CredentialShadowedError`（`name: "CredentialShadowedError"`、`code: "credential-rejected"`），避免使用者誤以為寫入生效。
- 無效 ref 或值拋出 `CredentialRefError`（`name: "CredentialRefError"`、`code: "credential-invalid-ref"`）；錯誤訊息不回顯值。

### 檔案格式、警告與相容性

- 遺失檔案是正常的首次啟動：靜默視為空 refs。
- 損壞 JSON、根不是物件、`refs` 不是物件、非一般檔案、符號連結或無法讀取：降級為空並呼叫一次 `warn`；警告只含路徑與固定原因。缺少 `refs` 的空物件 `{}` 是空 refs，不警告。
- 檔案中值為空／全空白或非字串的項目會被丟棄並逐一警告；警告只含該 ref 的鍵名，不含值、巢狀物件或原始 JSON。`describe` 的輸出也不含值。
- 檔案中的有效既有 refs 會保留；寫入格式固定為單一 `refs` 欄位，未知頂層欄位會在下次成功寫入時被丟棄（沿用舊憑證文件的寫入契約，不重新格式化其他設定檔）。
- 保留名稱如 `__proto__`、`constructor`、`toString` 可作為一般 ref 名稱，不會污染原型或誤判環境變數。
- 讀寫都先以 `lstat` 拒絕符號連結文件：讀取降級空並警告，`set` 拒絕（`PRIVATE_FILES_SYMLINK`），`unset` 對不存在的 ref 是 no-op，均不改動連結或目標；此檢查針對文件路徑，上層目錄符號連結仍依平台解析。Windows 建立檔案符號連結可能需要額外權限，因此該平台的符號連結測試在無權限時略過；POSIX 會實際執行。
- 指向同一文件的路徑以佇列序列化「讀取 → 修改 → 寫入」整個交易，跨多個 store 實例共享；佇列鍵取現有父目錄的 realpath 加上檔名，Windows 再大小寫摺疊，因此大小寫別名、父目錄 symlink／junction／短檔名會共用同一佇列。已存在的文件會以 realpath 的正規長檔名持久化，避免經 Windows 8.3／大小寫別名 rename 時把原檔名改成短名；並行 `set` 不會互相覆蓋，單次失敗不會卡住後續交易。此佇列只涵蓋同一程序；不同路徑指向同一硬連結 inode 時，原子替換只改寫各自目錄項目，跨程序互斥仍由呼叫端的鎖負責。

### 私有持久化

POSIX 以 `@ih-neo/private-files.writeFileAtomic` 的 `mode 0600` 獨占同目錄暫存檔、`fsync` 後原子 rename，新父目錄要求 `0700`；不改動既有父目錄的模式。Windows 在暫存檔上先以 `protectWindowsPath` 套用目前使用者專用受保護 DACL，再寫入秘密位元組，rename 後 DACL 保留在目的檔。若 DACL 保護失敗，暫存檔已關閉且未含秘密即被刪除；儲存呼叫 `warn` 回報「could not be ACL-protected」與原因（路徑／原因，不含秘密），再依舊版 best-effort 契約在無額外 DACL 的情況下保存檔案，因此該降級情況仍可能受父目錄繼承 ACL 影響。

### `createProviderAuthResolver(store)`

唯讀投影 provider auth ref：

- `{ kind: "ambient" }`：`describe` 回 `{ configured: true, source: "ambient", writable: false }`；`resolve` 回 `{ kind: "ambient" }`。
- `{ kind: "oauth-account-ref", accountId }`：`describe` 回 `{ configured: false, source: "oauth", writable: false }`；`resolve` 回 `undefined`。OAuth token 屬帳戶訂閱套件，不在本文件。
- `{ kind: "api-key-ref", ref }`：轉交 store 的 `describe`／`resolve`；解析成功回 `{ kind: "api-key", value }`，未設定回 `undefined`。`ProviderAuthResolverContext` 帶 `providerId`、`purpose: "discovery" | "inference"` 與可選 `signal`；目前 API-key 解析同步讀取 store，不使用 signal。

## 驗證

- [`test/store.test.mjs`](test/store.test.mjs)：env／檔案／未設定投影、遮蔽拒寫、空值、損壞與丟棄警告不洩值、原型鍵、唯讀 provider auth、並行寫入、POSIX 0600／0700、Windows 真實 DACL 與保護失敗警告降級，以及純 Node 24 原始 TypeScript 與建置後 `dist` 入口。
- [`test/queue.test.mjs`](test/queue.test.mjs)：故障注入確認 `set`／`unset` 失敗後佇列仍繼續，後續鍵與舊值不遺失；Windows 大小寫別名與 POSIX symlink 父目錄的並行寫入保留全部鍵。

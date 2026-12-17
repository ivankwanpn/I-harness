# @ih-neo/codex-subscription

Neo 自有的 OpenAI Codex 訂閱帳戶服務。它只負責單一 Codex 帳號的安全狀態、裝置登入生命週期、access token 更新、安全用量資訊、登出，以及供模型／目錄傳輸使用的短效 `authorize()` 能力。

**P4a 接線狀態：** `@ih-neo/local-session` 的 `coding-subscriptions.mjs` 已直接靜態匯入本套件的 `createCodexManagement`（`createCodexSubscription` 的過渡別名），使用相同的 `coding-plans/openai-codex/management.json` 目錄；舊 gateway `coding-plans` 入口不再由 production caller 請求，也不再列於 legacy runtime debt（P5 Responses production 接線後 debt 0，所有 legacy protocol adapters 已退役）。`coding-subscriptions` 只向 UI 投影安全 allowlist 狀態，模型清單來自連結的 provider route 與 `codexCatalog`（透過 `authorize()`／`token()` 取得短效憑證），舊 profile 的 `models` 快取不輸出，reset-card 兌換與舊 `models()` 目錄變更仍不移植。P4b 第一部分起 settings 路徑與 `llm` 寫入已切到 Neo `@ih-neo/provider-config`；P4b 第二部分起 `@ih-neo/model-runtime` 的 `createFileModelRuntime` 承接 provider CRUD／模型路由，local-session host 以每個 host／目錄共用的本套件 adapter 注入並在 host 關閉時釋放（coding-subscriptions 仍使用自己的 manager 流程）。`provider-runtime/file`、`llm-openai`、`llm-openai-compatible`、`llm-anthropic`、`llm-gemini`、`llm-bedrock` 已退出 legacy registry 並列入 retiredEntryIds；registry `entries` 為空、`debtCeiling` 0、`runtimeEntries`／`protocolAdapters` 為空，debt 0（所有 legacy protocol adapters 已退役；舊 gateway 檔案未刪除但無 production caller，僅 dormant P6 清理）。

## 安裝與入口

工作區直接從 `src/index.ts` 載入；Node 24 可原樣執行 TypeScript（未使用 enum、namespace 或參數屬性）。`prepack` 執行 `tsc -p tsconfig.build.json`，發布入口為 `dist/index.js` 與 `dist/index.d.ts`，`files` 只包含 `dist`。

執行時依賴：`@ih-neo/private-files`、`@ih-neo/fs-lock`、`@ih-neo/http-transport`，以及固定版本 `jose` `6.2.10`（JWKS/JWT 驗證）。沒有任何 `@i-harness/*` 依賴。

```powershell
pnpm --filter @ih-neo/codex-subscription build
pnpm --filter @ih-neo/codex-subscription test
```

## 公開介面

```ts
import {
  createCodexSubscription,
  createCodexManagement, // P4 過渡別名，形狀相同
  CodexSubscriptionError,
  type CodexSubscriptionOptions,
  type CodexSubscription,
  type CodexSubscriptionState,
  type CodexAuthorizeResult,
} from '@ih-neo/codex-subscription'

const service = createCodexSubscription({
  // 舊位置：<IH_CONFIG_DIR 或 ~/.i-harness>/coding-plans/openai-codex
  directory: 'C:/Users/me/.i-harness/coding-plans/openai-codex',
  // 受信任的程序注入，供離線測試或主機自有 transport；不可來自 renderer 或 settings。
  // 也支援同層的 fetch / now / pollIntervalMs / attemptTimeoutMs。
  trustedTestDependencies: { now: Date.now, pollIntervalMs: 5000, attemptTimeoutMs: 900_000 },
})

service.hasActiveLogin()
await service.state()
await service.start()
await service.cancel()
await service.refresh()
const lease = await service.authorize(accountId, signal)
await service.signOut(expectedAccountId)
await service.close()
```

### `createCodexSubscription(options)`

- `directory`：必要。存放 `management.json` 與 `management.lock` 的目錄；不自動搬家、不重新格式化未知欄位。
- 注入選項：`fetch?: typeof fetch`、`now?: () => number`、`pollIntervalMs?: number`、`attemptTimeoutMs?: number`，可放在 `trustedTestDependencies`（舊形狀）或選項頂層；兩者都有時巢狀值優先。
- 未注入 `fetch` 時建立 Neo `createSystemFetch()`，由 `close()` 關閉。注入的 `fetch` 永遠不會被本套件關閉。
- 回傳 `CodexSubscription`（別名 `CodexManagement`、`CodexManagementOptions`、`OpenAiManagementState`）：
  - `hasActiveLogin(): boolean`：本程序是否有 pending 登入或仍在收尾的 poll。
  - `state(): Promise<CodexSubscriptionState>`：只有安全 allowlist 投影。
  - `start(): Promise<void>`：開始裝置登入；已有 pending 或已關閉時拒絕。
  - `cancel()`：明確的取消操作。中止本程序持有的 pending 登入並清除計時器；在鎖內清除磁碟上任何未到期的 `attempt`（包括前一個程序崩潰留下的孤兒，或已被其他 attempt 取代者），因此重啟後仍可取消殘留的 `pending` 再重新登入。若另一存活程序的 poll 仍在執行，它會因 attempt id 消失而乾淨停止。完成後等待本程序 poll 收尾。
  - `refresh(): Promise<void>`：必要時更新 access token，讀取用量與 reset-card 詳情端點，保存安全 view。
  - `authorize(accountId, signal?)`／`token` 別名：在帳戶鎖內核對帳戶、必要時更新 token，回傳短效 `{ accessToken, accountId: workspaceId, authEpoch? }`。`authEpoch` 以 `sessionId`／`subject`／`workspaceId` 為界，同一登入工作階段穩定、重新登入即更換。
  - `signOut(expectedAccountId?)`：先比對期望帳戶（不符時固定錯誤 `Codex account changed`），中止 pending 登入，嘗試 OAuth 撤銷 refresh token；無論遠端結果如何都在 `finally` 清除本機 profile 與 attempt。
  - `close()`：冪等；中止並加入尚未完成的 poll，刪除本程序擁有的 attempt，關閉自有 transport。

### 安全狀態 allowlist

`state()` 只會回傳以下欄位；不以磁碟或上游原始物件 spread 或 IPC 傳遞：

- `status`：`disconnected | pending | connected | reauth-required`
- `accountId`（由 issuer/client/subject/workspace 衍生的 SHA-256）、`email`、`plan`
- `login`：僅在伺服器已發出 usercode 且本程序仍 pending 時為 `{ userCode, verificationUrl }`；`verificationUrl` 固定為 `https://auth.openai.com/codex/device`
- 用量：`availableCount`、`creditBalance`（`balance`／`unlimited`／`hasCredits`）、`usageUpdatedAt`、`windows`（`name`／`usedPercent`／`resetsAt`／`limitSeconds`／`scopeName`）、`credits`（`id`／`status`／`resetType`／`title`／`expiresAt`）、安全 `message`

任何階段都不會出現在 state：`accessToken`、`refreshToken`、`idToken`、token 的 `expiresAt`、`subject`、`workspaceId`、`sessionId`、`view.outcome`、舊 `models` 快取、HTTP headers 或上游回應本文。

`authorize()` 回傳的 bearer 與 `authEpoch` 是**內部模型傳輸能力**，只供受信任的傳輸程式使用；不得傳入 renderer、UI、設定或日誌。`token()` 是同一函式的別名。

## 持久化與安全

路徑固定為 `<directory>/management.json` 與 `<directory>/management.lock`。

- **v1 相容**：可讀寫舊格式 `{ "version": 1, "redemptions": [], "profile"?, "attempt"? }`。讀取驗證 `version === 1`、`redemptions` 必為陣列且每項具 `accountId`／`requestId`／`creditId`；profile 必須有合法 `status`（`connected`／`reauth-required`）、`accountId`、`subject`、`workspaceId`、`sessionId` 與物件 `view`；attempt 必須有 `id` 與數字 `expiresAt`。檔案不存在視為空文件 `{ version: 1, redemptions: [] }`。
- **未知欄位**：保留未知頂層欄位、現有 profile 的未知欄位（refresh／authorize／usage 更新／重新驗證／同帳號重新登入）、view 內非 allowlist 欄位（含舊 `outcome`）及未被取代的 attempt 未知欄位。`redemptions` 陣列原樣保留、不修改。新登入以新的已知欄位重建 profile，只保留舊 profile 的未知欄位。`view` 以新鮮的 allowlist 觀察取代舊已知用量，不把舊資料當新結果。
- **私有目錄**：初始化先以 `@ih-neo/private-files` 的 `ensurePrivateDirectory` 建立／限制目錄；拒絕 symlink／junction 與非目錄。POSIX 要求 `0700`；Windows 安裝目前使用者專用、受保護且可繼承的 DACL。
- **私有檔案**：讀取前以 `restrictPrivateFile` 限制既有檔案（POSIX `0600`／Windows 受保護目前使用者 DACL），並以 `lstat` 拒絕 symlink 與非一般檔案。寫入以 `writeFileAtomic(path, JSON.stringify(doc), { mode: 0o600, prepareTemp: protectWindowsPath })`：同目錄獨占暫存檔、Windows 在寫入任何 token 位元組前先套用 DACL、`fsync` 後原子 rename。JSON 為緊湊格式。
- **固定安全錯誤**：讀取、目錄初始化、JSON／結構驗證或 symlink／非一般檔案失敗一律 `OpenAI management credential store could not be read`；寫入失敗 `OpenAI management credential store could not be saved`。錯誤、狀態與訊息不包含 token、上游本文或檔案路徑；鎖取得、競爭逾時或釋放失敗也轉成同一個固定、無路徑的忙碌錯誤。
- **跨程序鎖**：所有讀改寫操作先完成目錄保護，再以 `@ih-neo/fs-lock` 的 `acquireSessionLock({ lockPath, deadlineMs: 90_000 })` 取得獨占 OS 租約（Windows LockFileEx／Linux flock），`finally` 必定釋放。pending poll 的每次 attempt 核對與最終寫入、usage 更新、authorize 更新、登出都在鎖內；`cancel`／`signOut`／`close` 於釋放鎖後加入 poll 收尾，避免死鎖。

## OAuth 與網路契約（與舊 `codex-management.ts` 相同）

- Issuer `https://auth.openai.com`；client `app_EMoamEEZ73f0CkXaXp7hrann`。不新增 provider、scope、issuer 或認證方式。
- 裝置登入：`POST https://auth.openai.com/api/accounts/deviceauth/usercode`（JSON `{ client_id }`）→ 輪詢 `POST .../deviceauth/token`（JSON `{ device_auth_id, user_code }`，403／404 以可取消延遲重試；`pollIntervalMs` 可注入，否則 legacy `max(1000, interval*1000)` 或 5000）→ 取得 `authorization_code`／`code_verifier` → `POST https://auth.openai.com/oauth/token`（表單 `grant_type=authorization_code`、`client_id`、`code`、`code_verifier`、`redirect_uri=https://auth.openai.com/deviceauth/callback`）。
- 登入要求 access、refresh、id token 齊全。`token_type` 可省略，出現時必須是 `Bearer`；`expires_in` 可省略（預設 3600 秒），出現時必須為正有限數字；access token 必須是可放入 HTTP header 的可列印 ASCII 憑證。`start` 先保存 attempt 再連網；失敗會清理 attempt，計時器 `unref()`。
- ID token：先讀 `https://auth.openai.com/.well-known/openid-configuration`，`issuer` 必須精確等於 issuer；`jwks_uri` 必須為相同 origin 的 HTTPS、無 userinfo／hash（查詢字串沿用 legacy 允許）；以 `jose` `createLocalJWKSet` + `jwtVerify` 驗證 issuer、audience、`RS256`／`ES256`、必要 `sub`／`exp` 與注入時鐘。`https://api.openai.com/auth.chatgpt_account_id` 必須是 header 憑證；`azp` 可省略，出現時必須等於 client。`accountId = sha256(ISSUER + "\0" + CLIENT_ID + "\0" + subject + "\0" + workspaceId)`。已有不同帳號時拒絕新登入。
- Token refresh：access token 的 `expiresAt > now + 60s` 時直接使用；否則以 `grant_type=refresh_token`、`client_id`、`refresh_token` 換新。新 refresh token 先寫入磁碟，再進行次要身分 I/O；新 id token 的 subject／workspace 必須與既有 profile 相同才安裝新 access token。`invalid_client`（4xx）回固定設定錯誤且保留 refresh；401、其他指定 terminal refresh 錯誤（`invalid_grant`、`invalid_refresh_token`、`token_expired`、`refresh_token_expired`、`refresh_token_invalidated`、`refresh_token_reused`）或身分驗證失敗會持久清除 access／refresh／id token 並標為 `reauth-required`，之後回固定登入錯誤；5xx／網路等暫時錯誤保留已存 refresh，回固定暫時錯誤。外部 `signal` 取消會傳遞 Abort 且不安裝新 access token。
- 所有請求：`User-Agent: I-harness-codex-management`、`redirect: "error"`、15 秒逾時與外部 signal 合併；headers 建構位於 redaction 邊界內；JSON 解析失敗不顯示上游本文。
- 用量：`refresh()` 先確認 access token（必要時 refresh），`GET https://chatgpt.com/backend-api/wham/usage`，再 `GET .../rate-limit-reset-credits`（`Authorization: Bearer …`、`ChatGPT-Account-Id: <workspaceId>`）。`account_id` 不符時回固定 `OpenAI management account did not match`；401 清除 token；reset-card 詳情端點失敗時保留可用次數並標示固定訊息；用量端點失敗時以固定訊息取代舊觀察。永不保存未經驗證的新 access token。
- 登出：`metadata().revocation_endpoint`（必須同 issuer origin HTTPS），`POST` 表單 `token=<refresh_token>`、`token_type_hint=refresh_token`、`client_id`。只有 HTTP 200 視為已撤銷；其他結果、例外或無 refresh token 都完成本機刪除，未確認時 state 顯示 `Signed out locally. Remote revocation was not confirmed.`。

## 明確不移植的舊 management 功能

以下舊 `codex-management.ts` 能力**不在**本套件範圍（Neo 沒有對應 caller）：

- Reset-card 兌換：`redeem()`、`POST .../rate-limit-reset-credits/consume`、`pendingRedemption`、`outcome` 狀態、交易佇列與兌換結果。`redemptions` 欄位仍被驗證並原樣保留在磁碟。`credits` 與 `availableCount` 仍由唯讀 `GET .../rate-limit-reset-credits` 取得安全用量顯示。
- 模型目錄變更：舊 `models(accountId)`、`GET https://chatgpt.com/backend-api/codex/models?client_version=…`、profile 內 `models` 快取更新。Neo 目錄由 `@ih-neo/model-catalog` 搭配 `authorize()` 自行讀取；磁碟上既有 `models` 欄位在一般 refresh／catalog sync 中原位保留但不暴露於 state，也不被更新；遇到 terminal refresh 失敗／登出般的 `clearTokens()`（轉 `reauth-required`）或同帳號重新登入重建 profile 時，已知的舊 `models` 快取會清為 `[]`。
- Provider CRUD／模型路由、settings／credentials 檔、UI、用量版面、舊 redemption IPC、其他 provider（含 Google 訂閱）與帳號搬家。credentials refs 已由 `@ih-neo/credential-refs` 接線，settings 與 provider CRUD／模型路由仍待後續 P4 `model-runtime`。

## 測試範圍

`test/` 以本機 `jose` 產生測試金鑰（RS256／ES256）與注入 fake fetch／時鐘，不連網、不使用真實帳號：

- `login.test.mjs`：pending／usercode 揭露時機、403／404 重試、失敗清理、不同帳號阻擋、新程序取消前一個程序留下的未到期 attempt 後可重新 start、到期計時、close 冪等與加入 poll、注入 fetch 不被關閉。
- `identity.test.mjs`：ID token issuer／audience／azp／sub／exp／授權 claim／演算法／簽章拒絕、metadata 與 JWKS URL 限制、token 欄位驗證。
- `refresh.test.mjs`：authorize/token 能力與 epoch、refresh 輪替先持久化、次身分不符清除、terminal／transient／invalid_client、abort、用量安全投影、明細失敗、401、帳戶不符。
- `signout.test.mjs`：撤銷成功／失敗／非 200／metadata 錯誤、帳戶不符、pending 加入與本機清理。
- `persistence.test.mjs`：舊格式載入、未知欄位保留、緊湊 JSON、POSIX 權限／Windows 實際 DACL、corrupt／symlink／非一般檔案拒絕、並行 authorize／signOut 序列化與鎖釋放。
- `entrypoints.test.mjs`：plain Node 24 原始 TS 與 dist 入口。

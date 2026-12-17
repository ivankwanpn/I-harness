# @ih-neo/http-transport

Neo 自有的系統 HTTP(S) 傳輸套件：在每次請求時選擇程序設定的代理，支援 Windows 系統代理設定、可注入的自動代理解析器、請求中止，以及由 host 明確關閉的資源生命週期。工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 和 `dist/index.d.ts`。執行期唯一直接依賴是 `undici` 7.30.3。

```ts
import { createSystemFetch, systemFetch, closeSystemFetch } from '@ih-neo/http-transport'

// host 持有自己的實例並在關閉時釋放它。
const transport = createSystemFetch()
try {
  const response = await transport.fetch('https://api.example/v1/models', { signal })
} finally {
  await transport.close()
}

// 程序層共用相容入口：第一次使用時延遲建立，由 host 安排關閉。
const response = await systemFetch('https://api.example/v1/responses', { method: 'POST', signal })
await closeSystemFetch()
```

## 公開 API

- `createSystemFetch(options?) => { fetch(input, init?, beforeTransport?), close() }`：建立獨立實例。每次 `fetch` 只做一次請求分派，不設定全域 dispatcher、不覆寫 TLS、不改寫系統代理設定、不下載 PAC，也不在代理失敗後改走直連。`input` 與 `init` 沿用 Fetch API 形狀（字串、`URL` 或 `Request`）。規範允許的協議只有 `http:` 和 `https:`，其餘在分派前拒絕。
- `systemFetch(input, init?, beforeTransport?)`：延遲建立的程序共用單例，內部使用 `createSystemFetch()`。相容既有直接呼叫者；每次請求都讀取當下的 `globalThis.fetch`，因此受信任的測試替身與一般 API-key 呼叫者可沿用原本的攔截位置。套件本身不保存金鑰、帳號或 provider 設定。
- `closeSystemFetch()`：關閉並清除程序共用單例；可重複呼叫。之後再呼叫 `systemFetch` 會建立新的單例。
- `parseWindowsProxySettings(output, connections?)`：只解析指定名稱的 `ProxyEnable`、`ProxyServer`、`ProxyOverride`、`AutoConfigURL`、`AutoDetect` 與 `DefaultConnectionSettings`，不保留或記錄 `reg query` 的其他輸出。

型別：`SystemFetch`、`SystemFetchFunction`、`SystemFetchOptions`、`GenerationTransportGuard`、`WindowsProxySettings`。

### 注入選項

`SystemFetchOptions` 的依賴只能來自受信任的行程層；不得用 renderer IPC 填入。

| 選項 | 預設 | 用途 |
| --- | --- | --- |
| `env` | `() => process.env` | 讀取 `http_proxy`、`https_proxy`、`all_proxy`（及其大寫）和 `no_proxy`／`NO_PROXY`。小寫優先於大寫。 |
| `platform` | `process.platform` | 只有 `win32` 才讀取 Windows 系統代理設定。 |
| `readWindowsProxySettings` | 查詢目前使用者 Internet Settings 登錄值 | 注入登錄讀取器，回傳 `WindowsProxySettings`。 |
| `resolveProxy` | 無 | Electron `session.resolveProxy` 相容解析器：`DIRECT`、`PROXY host:port`、`HTTP host:port` 或 `HTTPS host:port`。只採用第一條路由。 |
| `now` | `Date.now` | Windows 登錄設定快取的時鐘。 |
| `proxyCacheTtlMs` | `30000` | 登錄設定快取毫秒數，限制在 `0..300000`。`0` 表示每次重新讀取。 |

## 代理選擇順序與邊界

1. 目標是 loopback（`localhost`、`*.localhost`、`127.0.0.0/8`、`::1`、mapped IPv4 loopback）或符合 `no_proxy`／`NO_PROXY` 時直接連線。此判斷先於任何代理設定，因此 loopback 不會因無效代理設定而失敗。`no_proxy` 支援逗號、分號與空白分隔、`*`、`<local>`、`http://`／`https://` 前綴、主機連接埠、網域後綴與萬用字元。
2. 否則若環境有協定對應的 `http_proxy`／`https_proxy`，或退回 `all_proxy`，必須是有效的 HTTP 或 HTTPS 代理網址（不可帶路徑、查詢或片段）。無效設定直接回報 `The configured proxy is invalid or unsupported. Use an HTTP or HTTPS proxy.`，不直接重試。
3. 有注入 `resolveProxy` 時，呼叫它解析目前網址；失敗訊息固定為 `System automatic proxy resolution failed.`，不洩漏解析器細節；無路由或無效路由一律拒絕，不回退直連。
4. 非 Windows 平台在此直接連線。
5. Windows 上讀取目前使用者 Internet Settings。若仍有啟用的 PAC URL（`AutoConfigURL`，除非 `DefaultConnectionSettings` 明確標示停用）或自動偵測（`AutoDetect`／WinINet flag），在沒有受信任的 `resolveProxy` 時 fail-closed，訊息為 `Windows PAC/WPAD proxy configuration requires a trusted system proxy resolver; direct fallback is disabled.`；不自行下載 PAC 或探測 WPAD。讀取失敗固定回報 `Windows system proxy settings could not be read.`，不快取原始登錄輸出；成功與失敗結果都依 TTL 快取，到期後重新讀取。
6. 通過 PAC 檢查後先套用 Windows `ProxyOverride`（系統模式：不做無萬用字元的網域後綴比對），再使用手動代理。`ProxyServer` 可以是單一代理或 `http=host:port;https=host:port` 映射；只支援 HTTP(S)，含 `socks=` 而缺對應協定時 fail-closed。

代理分派使用 per-instance 的 `undici` `ProxyAgent`（`proxyTunnel: true`），同一代理網址重用同一個 agent；每個實例最多保留 8 個 agent，超出時關閉最久未使用的 agent。代理連線或代理請求失敗固定回報 `The selected proxy request failed. Check the proxy connection and configuration.`，不洩漏代理網址，也不改走直連。直接請求的錯誤原樣傳出。

## 中止、世代守衛與關閉

- **請求中止**：合併實例關閉訊號與 `init.signal`，或 `Request` 自帶的 signal（`init` 顯式含 `signal` 時以 `init` 為準）。已中止、解析代理期間中止、守衛期間中止或請求中途中止都會以 `AbortError` 拒絕（代理請求的中止不會被代理錯誤遮蔽）。
- **`beforeTransport` 世代守衛**：在代理與 dispatcher 解析完成後、實際分派前呼叫。守衛可拋錯，錯誤原樣傳出且不屬於代理錯誤遮罩；守衛完成後若請求已中止，不執行回傳的 cleanup 也不分派。回傳的同步 cleanup 緊接在分派前呼叫，其拋錯同樣原樣傳出且不觸發請求。守衛不得用來繞過代理選擇；它只確認這次世代仍可送出。
- **`close()`**：可重複或並行呼叫，回傳同一次清理的完成結果。第一次呼叫會同步標記關閉、以關閉訊號中止所有進行中的請求，清除登錄快取，並對所有已建立或正在淘汰的 proxy agent 呼叫 `destroy()`；清理錯誤被吞掉，不洩漏代理設定。關閉後的新請求以 `System HTTP transport is closed.` 拒絕。關閉不影響其他實例或全域 dispatcher。

## 生命週期與主機責任

`createSystemFetch` 的實例由建立者持有並關閉；`systemFetch`／`closeSystemFetch` 是給既有直接呼叫者的程序單例相容入口。Neo 的 host（Desktop worker shutdown、CLI 指令結束）負責關閉直接呼叫者使用的單例；過渡期舊 gateway protocol adapter 自有另一個舊 `@i-harness/http-transport` 單例，主機透過 `@ih-neo/local-session` 的過渡清理 hook 一併關閉，直到 P5 移除舊 adapter。兩者不共享實例，也不互相取代所有權。

這個套件只擁有系統傳輸：不處理 redirect 政策、重試、認證、代理認證提示、TLS 憑證覆寫或 PAC 執行。Windows 登錄讀取使用 `%SystemRoot%\System32\reg.exe`（2 秒逾時、128 KiB 上限、隱藏視窗）；若系統目錄不是絕對路徑或自動代理設定讀取失敗，寧可拒絕也不降級直連。

## 測試

`pnpm --filter @ih-neo/http-transport test` 使用本機 loopback HTTP 伺服器、loopback CONNECT 代理、注入的 `globalThis.fetch`、`resolveProxy` 與登錄讀取器，以及 `undici` `ProxyAgent` 間諜；不連外網、不讀真實登錄。測試涵蓋直連、協議限制、`no_proxy`／loopback、環境與解析器代理、Windows 設定解析與 TTL 快取、PAC fail-closed、請求與關閉中止、世代守衛、agent 重用／淘汰／銷毀、代理失敗不直連重試及單例關閉。

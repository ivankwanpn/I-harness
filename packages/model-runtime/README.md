# @ih-neo/model-runtime

Neo 自有的 provider 設定、模型目錄、解析與 binding runtime。它承接 old `provider-runtime` 中 Neo 實際使用的 `llm` 設定 CRUD、安全目錄投影、`resolveModel` 綁定、context／budget evidence、模型清單探索快取，以及 host 注入的 protocol registry 介面。它不擁有五個 wire protocol 實作、網路 probe 細節、UI、`settings.json` 的 `llm` 以外區段或任何舊 runtime 套件。

**交付與接線狀態（2026-12-17，P4b 第二部分＋P5 Chat／Responses／Messages／Gemini／Bedrock 接線；legacy debt 0）：** `packages/model-runtime` 可獨立建置、測試、打包及從 `dist` 載入，執行時只依賴 Neo 套件 `@ih-neo/provider-config`、`@ih-neo/credential-refs`、`@ih-neo/codex-subscription`、`@ih-neo/fs-lock`（皆為 workspace 套件，無舊 `@i-harness/*` 依賴）。**production caller 已接線**：`local-session` 的 `model-runtime-host.mjs` 以 `createFileModelRuntime` 建立 runtime，`model.mjs` 的 `profileRuntime` 不再呼叫 `load('provider-runtime/file')`；provider-settings 的 CRUD／模型編輯／移除／預設／探索、coding-subscriptions、modelDirectory 與 selectModel 皆使用此 Neo runtime。host 以空的 template registry 與 `legacy-model-bridge.mjs` 的 builder 注入 Neo protocol factories；Responses 已由 Neo `@ih-neo/model-openai-responses` 承接，Chat、Messages、Gemini 與 Bedrock 亦分別由 Neo `@ih-neo/model-openai-compatible`／`@ih-neo/model-anthropic`／`@ih-neo/model-gemini`／`@ih-neo/model-bedrock` 承接，並由 Neo 端 bridge 提供等價的 modelWait／重試 wrapper。`packages/local-session/src/legacy-runtime-debt.json` 已將 `provider-runtime/file`、`llm-openai`、`llm-openai-compatible`、`llm-anthropic`、`llm-gemini`、`llm-bedrock` 移入 `retiredEntryIds`；P5 Responses production 接線後 `entries` 為空、debtCeiling 為 **0**、`runtimeEntries`／`protocolAdapters` 為空，production 不載入任何 legacy protocol adapter。依 baseline 重算的歷史閉包仍列舊 `llm-openai`／`llm-seam`／`core-session`／`http-transport`／`image-validation`／`token-meter` 共 6 個 legacy 元件，但只是 archived 原始碼／舊 gateway fixture，未刪除、無 production caller，待 dormant P6 清理。舊 `.tmp/gateway` 安裝範例即使仍留有舊模組，新的 `runtime.load('provider-runtime/file')`／`runtime.load('llm-anthropic')`／`runtime.load('llm-gemini')`／`runtime.load('llm-bedrock')` 也會以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕。**Host-owned lifecycle：** binding 對可 dispose 的注入 client（production 的 Bedrock）追蹤 active／retired generation 與 in-flight stream：live wait／retry limit 改變重建時 rejected candidate 立即 dispose，舊 generation 只在沒有 active stream 時安全 dispose，已發出的舊 prepared handle 若於重建後才 stream 會透明的在當前 generation 重新 prepare；binding 自身暴露不可變冪等 `dispose()`（非 disposable client 相容地不新增屬性），不 destroy caller 注入 runtime 的資源。`createFallbackPrepared` 已從公開入口匯出，供 host bridge 為 stream-only client 建立等價 neutral prepared descriptor；有 `prepare` 的 adapter 原樣通過（Chat、Messages 與 Gemini 已由 Neo adapter 承接）。binding client 在首次與重建 active client 後都在快照前呼叫並轉送 `validateBeforeSnapshot`，讓 native producer witness 的 descriptor／prototype 檢查不被快照抹平。

## 安裝、建置與入口

工作區從 `src/index.ts` 載入，可由 Node 24 型別剝除模式直接執行。`prepack` 執行 `tsc -p tsconfig.build.json`；發佈入口是 `dist/index.js` 與 `dist/index.d.ts`，`files` 只含 `dist`。版本慣例為 `private: true`、`0.1.0-dev.0`、ESM、`engines.node >= 24`。

```powershell
pnpm --filter @ih-neo/model-runtime build
pnpm --filter @ih-neo/model-runtime test
```

## 邊界與注入契約

```ts
import {
  createModelRuntime,
  createFileModelRuntime,
  type BuildModelClient,
  type ModelClient,
  type ModelConfigStore,
  type ProtocolRegistry,
  type ProviderProfile,
  type CodexSubscriptionAdapter,
} from '@ih-neo/model-runtime'
```

### `createModelRuntime(options)`：純注入引擎

必要選項：

- `configStore: ModelConfigStore`：`@ih-neo/provider-config` 的 `ProviderConfigStore` 直接滿足：
  `readObserved(): Promise<ProviderConfigObservation>`、`setLlm(input, { expectedRevision?, expectedStamp? })`、可選 `dropLegacyTuiProvider(id, { expectedRevision?, expectedStamp? })`。引擎只以嚴格觀測讀取當下文件；缺失視為空，corrupt／不可讀保留 `ProviderConfigReadError`，不會默默覆寫。所有變更在引擎內排隊，再以讀到的 revision＋stamp 作 CAS 守衛呼叫 `setLlm`／`dropLegacyTuiProvider`；外部編輯搶先時拋 `ProviderConfigConflictError`，不重試、不覆蓋。舊同步 `SettingsStore` 不在介面中。
- `credentials: CredentialStore`：Neo `credential-refs` store。API key 的 env > file、唯讀 `describe`、遮蔽寫入拒絕（`CredentialShadowedError.code === "credential-rejected"`）、無效 ref／空值拒絕都是 Neo 語意。`credentials.json` 位置由 host 提供；引擎不回傳 key 值，目錄投影只含 `configured/source/writable`。
- `registry: ProtocolRegistry`：host 注入的 protocol registry，至少 `list(): readonly ProviderProfile[]` 與 `get(name): ProviderProfile | undefined` 描述 template／預設 provider；可選 `probeModels(route, request)` 供探索、可選 `buildClient(profile, model)` 作 client factory。舊 `@i-harness/provider` 的 `defaultProviderRegistry()` 與 `buildModelClient` 結構上可作為 P4 過渡注入，但本套件不 import 它們，也不內建任何舊 adapter 或 provider 清單；沒有注入的 registry 就是空模板表。
- `buildClient?: BuildModelClient`：`(profile, model) => ModelClient`；未提供時使用 `registry.buildClient`。兩者皆缺在建立 runtime 時即以 `TypeError` 拒絕，不提供假 client。

可選：

- `auth?: ProviderAuthResolver`：自訂 auth 解析；OAuth account ref 仍由 `codex` adapter 處理（與舊 runtime 相同）。
- `codex?: CodexSubscriptionAdapter`：結構上接受 Neo `CodexSubscription`（`state()`、`token(accountId, signal)`、可選 `authorize()`）。只讀安全 `status`／`accountId` 來投影 auth；resolve 需要 token 時才呼叫 `token()`，回傳短效 bearer 只進入 client builder 的 profile／execution identity，不出現在目錄、binding metadata、錯誤訊息或目錄投影。若 adapter 另有舊 `models()` 才支援訂閱探索；Neo `codex-subscription` 沒有 `models()`，因此該路徑回傳明確錯誤，模型清單由 `coding-subscriptions`／`catalog-transport` 刷新後寫入 route，不新增 endpoint 或 auth 廣度。
- `readModelWait?(): Promise<ModelWaitSettings>`、`readModelRetryLimit?(): Promise<number>`：每次 binding `prepare` 重新讀取 live 執行設定；未注入時使用 `modelWait`／`modelRetryLimit`（預設 300/300 秒、5 次重試），並以與舊 settings 相同的規則正規化（wait 只接受 `0` 或 30–3600 整數秒；retry 接受 0–100 整數，其他回預設）。

引擎在建立及操作時不讀 `process.env`、不讀寫檔案、不發網路請求；全部 I/O 經注入的 store／credentials／registry／codex。

### `createFileModelRuntime(options)`：檔案 host adapter

```ts
const runtime = createFileModelRuntime({
  settingsPath,        // 既有 ~/.i-harness/settings.json（或 IH_CONFIG_DIR）
  credentialsPath,     // 同目錄 credentials.json
  registry,
  buildClient,         // 或 registry.buildClient
  // auth?, codex?, codexOptions?, credentialOptions?
})
```

它直接建立並持有：

- `createProviderConfig({ path: settingsPath })`：嚴格 observation、CAS、`setLlm`、`dropLegacyTuiProvider`、註解與未知欄位保留全部沿用 Neo `provider-config`。
- `createCredentialStore(credentialsPath, credentialOptions)`：env > file、私有原子寫入；`credentialOptions` 可注入 `env`、`warn`、Windows 保護掛鉤。
- 未注入 `codex` 時以 `createCodexSubscription({ directory: <credentials 目錄>/coding-plans/openai-codex, ...codexOptions })` 建立 Neo Codex 帳戶服務；`codexOptions` 可注入 `trustedTestDependencies.fetch/now` 等。`runtime.close()` 只關閉自己建立的 codex 服務（可重複呼叫）；外部注入的 `codex` 由呼叫端擁有，不代為關閉。

序列化與鎖：每個 method（除 `describeModelBindingMetadata` 與 `probeModels` 的網路等待段）經同 runtime 的 tail 排隊，依正規化絕對路徑排序取得 `settingsPath + ".provider.lock"` 與 `credentialsPath + ".provider.lock"` 的 `@ih-neo/fs-lock` 獨佔 lease（Windows 路徑小寫、去重、排序；deadline 10 秒），完成後反序釋放。`probeModels` 只在鎖內讀取一致快照，釋放全部檔案 lease 後才呼叫 registry 的網路 probe，並沿用該快照的 route／auth。模型 client 的 `prepare`／`stream` 在 runtime 呼叫返回後執行，不持有檔案 lease；live `modelWait`／`modelRetryLimit` 讀取每次直接讀 settings 文件（容忍 `provider-config` 相同的整行註解／區塊註解與空行），因此不會被舊 lease 卡住。

相對於舊 `provider-runtime/file` 的刻意修正（皆為 Neo 失敗語意，不是弱化）：

1. settings 文件 corrupt／不可讀由 `ProviderConfigStore.readObserved()` 拋 `ProviderConfigReadError`（舊 adapter 的通用 `"Invalid provider configuration document"` 不再是設定讀取管道）；mutation 遇到 corrupt 也不覆寫。
2. `credentials.json` 損壞由 Neo `credential-refs` 降級成空 refs 並發出不含值的警告；下一次 `setApiKey` 會以原子寫入修復文件。舊 file runtime 在每個 method 前先用 `JSON.parse` 拒絕損壞的 credentials 檔。
3. live `modelWait`／`modelRetryLimit` 原始讀取容忍與 `provider-config` 相同的整行註解（舊版 raw `JSON.parse` 會在保留註解的 settings 上失敗）。讀取失敗仍使用舊固定訊息 `"Cannot read provider configuration document"`／`"Invalid provider configuration document"`。
4. `removeProvider` 先以 `dropLegacyTuiProvider` 移除 legacy pin，再以 CAS 移除 canonical provider／清理預設；若第二步被外部編輯衝突，provider 仍保留而不會被舊 pin 復活。每次實際變更各推進一次 `_revision.llm`。

### Protocol registry／profile 與 client 契約

`ProviderProfile` 與舊 `@i-harness/provider` profile 同名同形（`name`、`displayName`、wire `protocol`、`baseUrl`、`apiKey`、`apiKeyEnv`、`codexSubscription`、`resolveCodexAuth`、`models`、`defaultModel`、`inputModalities`、`maxTokensField`、`usageInStream`、`promptCache`、`headers`、`contextWindow`、`maxContextWindow`、`modelContexts`、`retryPolicy`、`modelWait`、`executionIdentity` 等）。`runtimeProfile` 將設定詞彙 `openai-completions` 轉成 adapter 詞彙 `openai-compatible`（`binding.protocol` 與 metadata.protocol 使用 adapter 詞彙；目錄 row 的 `protocol` 使用設定詞彙）。`Profile` 可帶模板未知欄位：它會傳給 builder，但會令 `identityCoverage: "partial"` 而不被哈希進 fingerprint。

`ModelClient` 是結構介面：`stream(request)` 必須存在；`prepare?(request)` 可選，回傳 prepared request（`measurement`／`validation`／`withOutputCap`／`stream`）；`dispose?(): Promise<void> | void` 可選，釋放 adapter 自有資源。`createBindingClient` 的 binding client：

- 每次 `prepare` 先對 caller 的原始 request 呼叫目前注入 client 的純 `validateBeforeSnapshot?(request)`（若提供；尚未快照／正規化，讓 native producer witness 的 descriptor／prototype 邊界成立），再深度快照 request（保留 `AbortSignal`、函式與不透明 generation control 的 identity；Date／Uint8Array 複製；`requestScope` 保留參考），在讀 live wait／limit 前後檢查取消。wait／limit 改變重建 client 後，同一原始 request 會再經新 client 的 hook 檢查。binding client 自己以不可列舉、唯讀、不可重設的 `validateBeforeSnapshot` 轉送目前 client 的 hook（沒有 hook 的舊 client 為 no-op），因此 model-wire waiting／retry wrapper 或上層 host 都能在快照前轉送；`prepareModelRequestCompat` 仍把已快照的 request 交給 client 的 `prepare`（client 自己再驗證純資料是冪等的）。
- 初次 build 與每次 wait／limit 改變時以 `{...profile, modelWait, retryPolicy}` 重建注入 client。`modelWait` 以毫秒傳給 builder（`firstResponseSeconds * 1000`、`progressSeconds * 1000`）；`retryPolicy` 在模板有宣告時永遠採用模板（不看 live retry limit），否則 `{ mode: "normal", maxRetries: limit }`。模板與預設 builder 的 waiting／retry 實作仍由注入的 client 負責（P4 過渡由舊 `buildModelClient`，P5 由 Neo protocol adapter）。若 client 有可選 `dispose`，binding 追蹤 active `stream`／prepare reservation 數與 retired generation：top-level prepare 與 reacquire 都在 await 注入 prepare 前同步 `active++`，因此 dispose／rebuild 必須等待該 reservation；prepare 完成後若 generation 已 retired／disposed 或 binding 已關閉，會先 release 舊 generation、絕不 yield 或回傳舊 generation 的 prepared stream，再於目前有效 generation 重試（binding 已關閉則拒絕 `MODEL_CLIENT_DISPOSED`）。rebuild 前先驗證 candidate 的 ingress hook，失敗即 dispose candidate 並保留舊 generation；舊 generation 有 active stream/reservation 時只標記 retired，於全部釋放後 dispose，絕不中途 destroy；暴露不可變非列舉冪等 `dispose()`，於關閉後拒絕新 prepare／stream。已發出的 prepared wrapper 記錄原 generation，若已 retired／disposed 而 binding 仍開啟，會在目前 active generation 重新 prepare（`withOutputCap(undefined)` 也會明確重新套用 cap），所以已 prepared 的 stream 不會碰到已 disposed SDK。沒有 `dispose` 的舊 client 保持原本 prepared 原物件回傳與行為，且不累積退役 generation 狀態。`routeIdentity` 是 binding 的非列舉穩定目的地指紋（含 region／profile／runtimeOptions／ambient template 固定的 executionIdentity；排除 API-key 每次 resolve 隨機產生的 bindingLifetimeId／authEpoch），供 facade 在 partial metadata identity 下仍能保守驗證重取；若完整 metadata fingerprint 存在，兩者都必須一致。
- 若注入 client 有 `prepare`，不重算、不削弱 measurement／validation／evidence（非 disposable client 回傳原物件；可 dispose client 回傳保留所有 own properties／measurement／validation 的 lifecycle wrapper，僅包住 `stream`／`withOutputCap`）；Neo `ih-text-model` 可照舊消費。舊 llm-seam 的私有 passive-observation 關聯 hook 不在新契約內（Neo 用量由 `ih-text-model`／`model-usage` 計算），不假造 legacy 內部關聯。
- 若注入 client 只有 `stream`（沒有 `prepare`），binding 仍提供 `prepare`：回傳誠實的 neutral-only prepared descriptor（`measurement.input.coverage: "neutral-only"`、`protocol: "custom"`、`validation.route: "custom"`、`status: "partial"`、`gaps: ["custom-client"]`、cap support `unknown`）；`withOutputCap(n)` 會把 cap 傳給實際 `stream`；request 或 control 任一帶 generation control 都以 `GENERATION_UNSUPPORTED` 拒絕。request 與 control 的 `validateBeforeTransport`、`onTransportIssue`、`confirmExecution` 依序合成：liveness observer 各自隔離錯誤，validation 失敗可阻止送出；validate／raw observer 不洩漏給注入 client，只把合成後的 confirmation capability 與 control 優先的 activity／terminal callback 交出。`packet.inlineBinaryBytes` 計算 neutral messages 的 image payload bytes；`cacheMetadataBytes`／`signatureBytes` 為 0，因為 neutral envelope 不投影 protocol metadata。不可 JSON 序列化的 opaque envelope 共用一個保守 fingerprint，不承諾識別唯一性；這些限制都在 neutral-only／uncertainty 宣告內，不是完整 prepared 驗證。

### Binding 與 evidence

`resolveModel` 維持舊鏈：明確 `override`（`provider:model`）> `sessionSelection` > canonical＋legacy fallback 的 `llm.defaultModel`。選擇鏈：selection protocol > model row protocol > route protocol；同一 route 的 profile `protocol` 由 `openai-completions` 轉為 `openai-compatible`。解析結果：

- `unconfigured`：無預設模型、provider 無 credential 來源或 credential 不存在。
- `invalid`：未知 provider、空 selection／無效 override、無效 reasoning effort（只接受 `off|low|medium|high|xhigh|max`；預設值的舊 `"none"` 由 `provider-config` 正規化為 `"off"`）、OAuth route 不符合 Codex 限制、Codex 模型不在帳戶目前清單、auth resolver 失敗、無 protocol、build client 失敗、環境 ambient 用於非 Bedrock provider。
- `ready` binding：`client`、`providerId`、`modelId`、`label`（`displayName · modelId`，未命名為 `providerId:modelId`）、`protocol`（adapter 詞彙）、`reasoningEffort?`、`reasoningEfforts`（依 effective protocol 的完整六級清單）、`contextWindow?`、`maxOutputTokens?`、`imageInput?: true`（只有明確 model／route 宣告 `image`）、`contextMetadata`、`budgetBinding`。

**模型不存在於 provider 清單仍可解析**（舊行為：供應商改名時不拒絕未列出模型；只有 OAuth 訂閱要求模型在帳戶目前清單）。這是刻意保留，不是漏檢查。

Metadata／budget evidence 直接移植自舊 `selection/metadata`＋`provider/catalog`＋`llm-seam` 契約：

- `contextMetadata`：`version: 1`、`providerId`、`modelId`、`protocol`（Codex 訂閱為 `openai-responses-subscription`）、`contextWindow`、`maxOutputTokens`、`reasoningEffort`、`identityCoverage`，完整時含 `bindingConfigFingerprint`（canonical JSON + SHA-256）。
- 指紋內容 schema 與舊實作對齊：`provider/model/protocol/endpoint/catalog/contextWindow/maxOutputTokens/reasoningEffort/inputModalities/maxTokensField/usageInStream/promptCache/limits/generation/capability`。有 route headers、任何 OAuth account route、endpoint 帶 userinfo／query／hash、或 profile 有未知欄位時只標 `partial` 且不提供 fingerprint（不把秘密或不透明設定納入等式證據）。同一設定、同一 selection 的 fingerprint 跨 runtime／跨重啟穩定；api-key 的隨機 `executionIdentity` 不影響 fingerprint。
- `budgetBinding`：`version: 1`、`metadata`、`limits`（sourced numeric evidence：user row > profile modelContexts > profile > ported catalog card）、`generation`（configured outputCap；無則 anthropic adapter fallback 128000；Codex provider-managed；其他 unspecified）、`capability`（`describeRouteBudgetCapability`：`adapter-budget-v1:<route>`、outputParameter、packetKind；Codex 訂閱 route 為 `openai-responses-subscription`／`unsupported`／`http-json-body`，是 `model.mjs` 的 subscription billingKind 分類來源）、`capacityDomain: { kind: "unknown", reason: "coupling-unverified" }`、`reasoningEffort?`。
- Ported card catalog：`deepseek`、`gemini`、`bedrock` 三個 family，數值、aliases（`deepseek-v4-flash` 等）與 provenance（`generatedAt: "2026-09-19"`）沿用舊 `model-catalog.json`，因此既有完整 binding fingerprint 可比較。
- `executionIdentity`：api-key 由 runtime UUID + 每次 resolve 新的 bindingLifetimeId／authEpoch 組成，scope `binding-credential`，`coldCompatible: false`；bearer 帶 `authEpoch`（Codex `token`／`authorize` 回傳）為 `managed-subscription`；ambient Bedrock 無 executionIdentity。它會傳給 builder profile 並附在 binding client，但不屬於 metadata。

## `ModelRuntime` 方法對照

| 方法 | 狀態 | 行為 |
| --- | --- | --- |
| `directory()` | 已移植 | `registry.list()` template 加上 canonical＋legacy `tui.providers` effective providers（template 在前、其餘照 effective 順序）；投影 id、displayName、oauth account/provider、baseURL、modelsURL、apiKeyEnv、protocol、configured、安全 auth、models（route inputModalities 套用到未宣告模型、Codex provider models 強制 `openai-responses`）、template defaultModel、canonical `selectedDefaultModel`／reasoningEffort、videoAudioModel、discovery（bedrock manual-only）、cardFamily/catalog、promptCache。不回傳 headers、金鑰、token、未知欄位。 |
| `resolveModel(input)` | 已移植 | 上述選擇鏈、reasoning 正規化、profile／evidence／client 建立、Codex auth；不變更設定。 |
| `describeModelBindingMetadata(input)` | 已移植 | 唯讀解析 metadata（完整指紋或 partial），不做 auth／client／UI；無效／未設定回 `undefined`。與 `resolveModel` metadata 相同。 |
| `createProvider(id, fields)` | 已移植 | canonical 新增；拒絕重複 canonical id、`inputModalities` 欄位、無效 promptCache、無效 Codex route；保留未知欄位；CAS 寫入。 |
| `upsertProvider(id, config)` | 已移植 | 驗證 route/promptCache 後替換 canonical 已知欄位，`provider-config` 保留同 provider／model 未知欄位；CAS。 |
| `patchProvider(id, patch)` | 已移植 | 只允許 `baseURL/protocol/catalog/displayName/modelsURL/apiKeyEnv/promptCache` allowlist；`null` 清除、`undefined` 不動；`models` 等不在 allowlist 的鍵忽略，`inputModalities` 明確拒絕；驗證 Codex/promptCache；baseURL `/v1` 正規化由 store 執行；CAS。 |
| `removeProvider(id)` | 已移植（安全感修正） | 先 drop legacy TUI pin，再刪 canonical provider；預設指向它時清空 `{provider:"", model:""}`；未知 id 為 idempotent no-op；CAS。 |
| `setApiKey(id, value)` | 已移植（含 file parity check） | 拒絕 OAuth route、拒絕未知 route（`No provider route "<id>"`，舊 file runtime 行為提前到引擎）；以 `providerApiKeyRef` 產生 slot，先寫 Neo credential store，再重新觀測設定並 CAS 綁定 `apiKeyEnv`；環境遮蔽／空值抛 Neo 錯誤，不寫設定。若憑證已寫而後續設定 CAS 失敗，金鑰會留在 credentials（與舊「可能已更新但未確認」語意一致，呼叫端可重試綁定）。 |
| `clearApiKey(id)` | 已移植 | OAuth route 拒絕；unset 目前 `apiKeyEnv` ref（env 遮蔽拒絕）；只移除 canonical provider 的 `apiKeyEnv`，若 provider 再無其他已知欄位則刪除該 provider 條目；無 canonical binding 時不改設定；CAS。 |
| `addModels(id, rows)` | 已移植 | 要求 effective provider 存在；trim 空白 id、拒絕空 id／空清單；新列補上、既有列欄位優先（`mergeDiscoveredModels`）；OAuth route 驗證；CAS 並清 discovery memo。 |
| `setModel(id, modelId, fields)` | 已移植 | 只改 canonical 設定集中存在的模型列（template-only 模型先 `addModels`）；`null` 刪欄位、`undefined` 不動；OAuth route 驗證；CAS、清 memo。 |
| `removeModel(id, modelId)` | 已移植 | 只刪 canonical 模型列；不存在 provider／模型報錯；**不更動預設模型**（沿用舊註解：預設指向已移除列仍可解析）；CAS、清 memo。 |
| `replaceSubscriptionModels(id, accountId, rows)` | 已移植 | 僅當 canonical provider 的 `oauthProvider === "openai-codex"` 且 `oauthAccountId === accountId`；驗證 Codex route 與非空 id（保留 row 原樣、不 trim）；CAS、清 memo。 |
| `setDefaultModel(selection)` | 已移植 | 寫入 canonical `defaultModel`（provider/model/reasoningEffort；`none`→`off` 及未知欄位保留由 store 處理）；CAS。 |
| `setVideoAudioModel(selection \| null)` | 已移植 | 拒絕 OAuth、空白 provider/model、model >256、非 `openai-completions`／`openai-responses` route；寫入／清除 canonical `videoAudio`，保留其未知子欄位；CAS。 |
| `probeModels(id, options?)` | 已移植（registry 注入） | 唯讀：驗證 id、provider、Codex route／adapter、bedrock manual-only、credential、protocol（route 或 request override）；呼叫注入 `registry.probeModels`；不寫設定。無 registry probe 時明確報錯。Codex adapter 無 `models()` 時明確報錯。 |
| `discoverModels(id, options?)` | 已移植 | `probeModels`→合併進 canonical models（既有列優先）→memo；空結果合法：不快取寫入、回目前 models、仍填 memo；`force` 重探；多個 mutation 會清 memo。 |
| `analyzeVideoAudio` | **刻意省略** | 舊實作深度依賴 legacy `llm-seam` generation／passive-observation、`context-engine` capacity 與 `token-meter`；Neo 目前以 `local-session/src/video-model.mjs`＋`responses-video` 處理影片／音訊，無 caller 使用此方法。不是 stub：介面沒有提供此方法。 |
| `close()` | 僅檔案 adapter 提供 | 關閉自己建立的 Codex 服務；純注入 engine 的注入資源由 host 關閉。 |

`upsertProvider`／`patchProvider`／`createProvider` 等寫入的 validation 以舊 runtime 明確驗證的 route/ChatGPT／promptCache 規則為準；其他 schema 細節由 `provider-config` 正規化（例如無效已知值降級、未知欄位保留），與 Neo provider-config 文件一致。`setLlm` 每次成功提交都會遞增 `_revision.llm`；`mutateLlm` 的 no-op 不寫入不遞增（本套件使用 `setLlm` 全量 canonical 替換與 `dropLegacyTuiProvider`；兩者皆為 Neo provider-config 的 CAS／原子 store API）。

## 憑證 slot 與安全投影

`providerApiKeyRef(id)`（別名 `credentialSlot`）移植自舊 `providerApiKeyRef`：大寫、非 `[A-Z0-9_]` 轉 `_`、合併連續 `_`、去頭尾 `_`；空則 `PROVIDER`；數字開頭加 `PROVIDER_`；尾碼 `_API_KEY`。例：`alpha → ALPHA_API_KEY`、`7neo-alpha → PROVIDER_7NEO_ALPHA_API_KEY`、`neo.scope` 與 `neo-scope → NEO_SCOPE_API_KEY`。此與目前 `local-session/provider-settings.mjs` 的 `credentialSlot` 在合法 provider ID 上一致，host 以同一函式（或自身等價 helper）偵測共用 slot 衝突；目錄的 `auth` 以 Neo store `describe` 顯示 env/file 的 `configured/source/writable`，env 優先且不可寫入（`writable: false`）。目錄會包含 OAuth `oauthAccountId`（路由綁定的不透明帳戶識別，舊目錄契約需要）與 `apiKeyEnv` 參照名稱，但永不包含 API key、bearer access token、refresh token、headers 或未知 provider 欄位。

## 驗證

- [`test/directory-catalog.test.mjs`](test/directory-catalog.test.mjs)：template／canonical／legacy TUI merge、env／file／ambient／oauth auth flags、bedrock manual-only、unknown 欄位與秘密不進目錄、canonical 預設與 legacy `activeProviderId` fallback 差異、卡片目錄與 provenance、numeric evidence precedence、budget capability、promptCache validation、modelWait/retry 正規化、slot 命名。
- [`test/mutations.test.mjs`](test/mutations.test.mjs)：create/upsert/patch/add/set/remove model/default/provider、版本遞增、註解與未知欄位保留、key 設定／輪替／清除、env 遮蔽、共用 slot projection、OAuth route 限制、`replaceSubscriptionModels`／videoAudio 規則、CAS 衝突（`ProviderConfigConflictError`）與失敗不改檔。
- [`test/resolve.test.mjs`](test/resolve.test.mjs)：ready／unconfigured／invalid 全分支、metadata 完整 fingerprint 與 partial 規則、reasoning alias／protocol override／card alias／無 membership check、auth resolver 各分支、Codex state/token／managed-subscription identity／無 token 洩漏、modelWait／retryPolicy live 重建與取消、stream-only neutral fallback、probe/discover memo。
- [`test/binding-ingress.test.mjs`](test/binding-ingress.test.mjs)：binding client 以不可列舉、唯讀、不可重設的 `validateBeforeSnapshot` 轉送目前注入 client 的 hook；每次 `prepare` 在快照前對 caller 原始 request（保留 accessor descriptor）呼叫，wait／limit 改變重建 client 後再驗證同一原始 request；`stream` 同樣先驗證；沒有 hook 的注入 client 保持相容 no-op。
- [`test/file-runtime.test.mjs`](test/file-runtime.test.mjs)：Neo store／credential-refs／fs-lock 接線與並行、strict settings 錯誤、corrupt credentials 降級與修復、env 遮蔽、註解 settings 的 live wait 讀取與 corrupt-after-binding、probe 不在網路等待時持鎖、真實 Neo codex-subscription 在未登入時的安全行為、注入 codex 不由 runtime 關閉。
- [`test/lifecycle.test.mjs`](test/lifecycle.test.mjs)（10 例）：可 dispose client 的 binding 不可變冪等 dispose、rebuild 舊 generation 只 dispose 一次、舊 prepared handle 在新 generation 重新 prepare、in-flight retired stream 等待結束後才 dispose、rejected rebuild candidate 立即 dispose 並保留舊 generation、reacquire 期間 rebuild／dispose race 不 yield 已退休或已 disposed generation、`withOutputCap(undefined)` 明確清除 cap、慢速 top-level prepare 的 reservation 讓 dispose／rebuild 等待並安全重取、非 disposable client 不累積 generation 狀態。
- [`test/entrypoints.test.mjs`](test/entrypoints.test.mjs)：純 Node 24 直接載入 raw TypeScript 入口，以及建置後 `dist/index.js`＋`dist/index.d.ts` 行為。

所有測試使用暫存目錄、合成設定、注入假 registry／builder／codex；不連真實帳號或網路。

## P4b 接線與 P5 殘留

- `local-session` 的 `profileRuntime` 已改為 `createFileModelRuntime`（見 [model-runtime-host.mjs](../local-session/src/model-runtime-host.mjs)）；`runtime.load('provider-runtime/file')` 被 registry 拒絕，`legacy-runtime-debt.json` 為 **debt 0**、entries／`runtimeEntries`／`protocolAdapters` 為空，全部五個 protocol 由 Neo `@ih-neo/model-openai-compatible`／`@ih-neo/model-openai-responses`／`@ih-neo/model-anthropic`／`@ih-neo/model-gemini`／`@ih-neo/model-bedrock` 承接；舊 `llm-openai` 亦已列入 retiredEntryIds，舊 gateway 檔案僅 archived／dormant P6 清理。
- host 的 [legacy-model-bridge.mjs](../local-session/src/legacy-model-bridge.mjs) 維持空 template registry（舊 `defaultProviderRegistry()` 在 production 原本即為空）、不再載入任何 legacy adapter，並以 Neo 自有程式直接建構 Chat／Responses／Messages／Gemini／Bedrock adapter、把 `ProviderProfile` 映射為各自 factory config（Chat／Responses／Messages／Gemini 注入 host `systemFetch`；Responses 保留 `codexSubscription`／`resolveCodexAuth`／`promptCache`／`headers`／`executionIdentity`／`options`／`inputModalities`，無 `dispose`；Bedrock 只映射 `BedrockConfig` 欄位，真正 AWS SDK，不傳 host fetch），以 Neo 自有程式提供等價的 waiting guard（first-response／progress 逾時、activity、transport issue／terminal response hint、取消、安全 abort）與 retry client（policy 驗證、backoff、retry 事件、terminal codes、capacity／retryAfter 等待、輸出後不重試）；兩者都會轉送 `validateBeforeSnapshot` 與綁定不可變 `dispose`。它不匯入舊 `llm-seam` 或 `@i-harness/*` 靜態模組；舊 `prepare` 的 measurement／validation／withOutputCap／stream 形狀原樣保留。legacy `llm-seam` 分類 oracle 僅在明確 `IH_LEGACY_ORACLE=1` 時執行；舊 gateway 檔案／fixture 未刪除，僅待 dormant P6 清理。
- `model.mjs` 的 `selectModel` facade 為可 dispose 的 Bedrock client 提供 operation ownership：初始 owner 用於第一次操作，stream／prepared stream（含 `withOutputCap`、多次 stream、retry 最終結果）完成、error 或 abort 後自動 release 並 dispose；下一次操作或未串流 handle 被取代時建立新 owner，絕不重用 disposed SDK；冪等不可變 `dispose()` 會等待 active stream／prepare 完成後才 dispose，並供丟棄／僅 inspect／被 abandoned 未串流的選定 client 或下一次操作回收；model-work 背景 review／title／goal／permission（含 abort-before-launch、stage failure、no-runner duplicate）、workflows、automatic-summary configure／drive／resume（含 inspect error／abort）、foreground session close 與 CLI／桌面 route-proof／early-error callers 均明確 dispose。自訂 caller abort reason 經 bridge／binding 正規化為固定安全 `AbortError`（`code: ABORTED`），不洩漏原因；平台 `DOMException` `AbortError`（例如 host／session 取消）保留同一 identity 讓 core 以 `controller.signal.reason` 辨識為取消。`analyzeVideoAudio` 不在本介面；Neo waiting／retry wrapper 不重現 legacy `llm-seam` 私有 passive-observation 與 owned generation branding（Neo caller 不使用該 legacy generation control；一般 call／prepare／stream 行為已測試）。

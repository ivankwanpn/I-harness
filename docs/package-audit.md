# IH 介面與套件審核

**可保留工作台與個別套件。舊核心的行為需要拆分與重寫。** 在 Windows、Node 24.22.3 的現有 IH 工作區上，82 個套件全數跑完。68 包綠、14 包紅。共 2,081 個測試檔，17,371 例通過、454 例失敗、69 例略過。session-executor 另有 1 個未處理錯誤。以下專指這個受測組態。這 14 包的紅燈尚需個別處理，完整 agent 的組裝留待核心與接入套件通過對應驗收。[各包原生退出碼及原始 log 雜湊](evidence/package-runs-2026-12-02.json)

**目前狀態（2026-12-17，Computer Use 政策核心基礎整合；debt 0）：** Neo 原始碼樹現有 **82 個獨立套件**（桌面與 CLI 兩個應用另計，workspace 共 84 個 manifest；`check:boundaries` packages 84、violations 0、legacy runtime debt 0）。

**Computer Use 政策核心基礎整合（2026-12-17；實驗性，非完整自動化）：** 新增 `@ih-neo/computer-use`（套件 **81→82**、workspace manifests **83→84**），是從 DSH `v0.3.0-rc.2` computer-use 設計取回並由 Neo 維護的衍生政策核心；DSH 著作權與 MIT 全文保留在 `packages/computer-use/LICENSE-DSH`（與參考來源 LICENSE 的 SHA-256 一致：`EBB4F09972AEE8608BE255DEBAF78451A68E95C290F55C240DEC2ECFA16EA6BE`）。取回的原始目錄沒有另附獨立 `LICENSE`，本輪未新增其他授權宣告或變更授權。核心零執行期相依、零 `@i-harness`／DSH runtime 依賴；只包含單一提供者登錄、`ConsentStore` 同意簿記、能力與政策、quiet-interval 純決策、座標解析與 `createCua(host)` façade。`local-session` 在 manifest 宣告直接相依並靜態重新匯出公開核心符號，**只提供 host 契約邊界**；匯入不註冊 provider、不新增工具／REPL／核准卡／設定頁／截圖管線，既有 Desktop／CLI 行為不變。**沒有原生 Windows／macOS provider，也沒有使用者可見的電腦使用自動化；那是後續工作。**

**Computer Use 政策核心驗證與限制：** 取回的 54 個純邏輯案例（原以 `node:test` 撰寫）已轉為 Vitest import，因為根目錄 Vitest 無法收集 `node:test` suite；另新增 4 個 consent／façade 加固回歸與 2 個入口測試，共 **60 個套件測試、7 個測試檔**，全數通過。`local-session/test/computer-use-public.test.mjs` 另有 **2 個**公開邊界測試通過。CLI 新增 `ih-neo computer-use status [--json]`（`apps/cli/src/computer-use.mjs`，在 `cli.mjs` 註冊 help 與 dispatch）：只需要注入的 `local-session` 邊界，呼叫 `createComputerUseRegistry()` 檢查全新未註冊槽位並呼叫 `normalizeInputGap()` 取得預設決策，回報 `experimental:true`、`nativeProvider:false`、`toolsEnabled:false`、`replEnabled:false`、`uiEnabled:false`、`automationAvailable:false`、`registeredProvider:null`；不開工作區、不讀 Gateway／runtime 環境、不註冊 provider、不做 OS 呼叫。`apps/cli/test/computer-use.test.mjs` 有 **3 個測試通過**（乾淨環境 JSON 與空目錄、人類輸出與完整 help、未知動作／選項拒絕）。portable worker／CLI 的唯讀 esbuild probe（與 `portable.mjs` 相同 entryPoints／externals／splitting 設定，`write:false`）現在解析 9 個含 computer-use 的輸入，輸出的 CLI 產物包含 `createComputerUseRegistry`、`normalizeInputGap`、`automationAvailable`、`@ih-neo/computer-use` 與 `computer-use: experimental policy core (foundation only)` 字串，實際呼叫程式碼（`const registry = createComputerUseRegistry();`、`const inputGap = normalizeInputGap();`）不再被 tree-shake；`NativeError` 等未使用的核心符號仍會被 tree-shake。這只證明核心被實際打包並可由 CLI 狀態命令呼叫，**仍不是桌面自動化**。加固修正：未知的 `consent.authorize` 決定不再落入 `selectApp`（fail-closed `INVALID_ARGUMENT`）；allow／deny 回答的 `remember` 必須是布林值；`ConsentStore.saved()`／`snapshot()` 回傳防禦性複本；失敗的 `getCapabilities()` 清除快取以便重試。已確認但未變更的風險（文件明載）：`beforeInput`／`requestSystemInput` 選填且省略時預設放行；AX 快照只追蹤 app handle 層級的元素 ID；並行 `toggleMouse`／首次系統輸入有競態；`sessionLocked: null` 不拒絕；原生驅動、工具、REPL、權限 UI、截圖擷取與附件管線不存在；執行檔路徑比對在所有平台大小寫不敏感。其他驗證：`check:boundaries` packages **84**、violations **0**、legacy runtime debt **0**；root `tsc` 與套件／local-session build 通過；`@ih-neo/computer-use` 的 tarball 在獨立 npm consumer 以 Node 24 `--no-strip-types` 執行 `standalone-consumer` 的 `computer-use` 案例成功，公開型別示例以安裝後的 `dist` 宣告通過 strict `tsc`。全量 `check:packages` 本輪未完成，不能宣稱全庫獨立安裝稽核已通過。

**P5 Responses production 接線（2026-12-17；debt 1→0）：** `@ih-neo/model-openai-responses` 已接入 `local-session` production：`model.mjs` 的 direct `responses` 路由以 host `systemFetch` 建構 `createOpenAIClient`；`legacy-model-bridge.mjs` 的 profile builder 把 `openai-responses` 映射為 Neo config（`apiKey`／`baseUrl`／`model`／`providerId`／`executionIdentity`／`options`／`inputModalities`／`codexSubscription`／`resolveCodexAuth`／`promptCache`／`headers`／host-injected `fetch`），保留 runtime 建立的 Codex callback 在每個物理請求和重複 prepared stream 即時解析 token／authEpoch／account，waiting／retry wrapper 在 adapter 外，`validateBeforeSnapshot` 與 `executionIdentity` getter 保留，Responses adapter 無 `dispose`。舊 `llm-openai` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`，即使舊 gateway fixture 仍存有模組，`runtime.load('llm-openai')` 也以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕；registry `entries` 與 `protocolAdapters` 為空、`debtCeiling` 0。依 baseline 來源重算的歷史閉包仍為舊 `llm-openai` 加 `llm-seam`／`core-session`／`http-transport`／`image-validation`／`token-meter` 共 6 個 legacy 元件，但那些只是保留的 baseline／舊 gateway fixture 原始碼，不是 production runtime 依賴；舊檔案未被刪除，僅待 dormant P6 清理。P6 起始清理已移除 active `closeLegacyHttpTransport` 鉤子與所有 CLI／Desktop 呼叫點；關閉只呼叫 Neo `closeSystemFetch()`。`model-wire` 的 HTTP abort 邊界保留平台 `DOMException` AbortError identity 供 core 取消辨識，自訂 reason 仍遮罩。新增 `local-session/test/neo-responses-wiring.test.mjs`；fresh-like 空 gateway 驗證 `ih-text-model`、`test/integration/subscription-cache`、Desktop package lifetime 與 local-session retired／Responses 測試不再需要舊 `@i-harness/*`；legacy `llm-seam` 分類 oracle 僅在明確 `IH_LEGACY_ORACLE=1` 執行。新增的 `@ih-neo/private-files`（原子私有寫入、Windows 目前使用者受保護 DACL、私有目錄／檔案限制）、`@ih-neo/credential-refs`（憑證 refs 契約、env 優先於檔案、唯讀 describe、原子私有保存與 provider auth 投影）、`@ih-neo/provider-config`（`settings.json` 的 `llm` 切片、legacy 相容路徑與正規化、`_revision.llm` CAS、未知欄位與註解保留、legacy `tui.providers` 唯讀 fallback／單列 CAS 移除、原子寫入）與 `@ih-neo/codex-subscription`（安全 Codex 訂閱帳戶服務：`management.json` v1 未知欄位與未修改的 `redemptions`、裝置登入、refresh 輪替、ID token 以 `jose` JWKS 核對、安全用量投影、登出撤銷、短效 `authorize()`／`token` 能力；私有原子保存與 90 秒 `management.lock`；明確不移植 reset-card 兌換與舊 `models()` 目錄變更）已可獨立建置、測試及打包。`private-files` 只依賴 `koffi` 3.1.6；`credential-refs` 與 `provider-config` 只依賴 `private-files`；`codex-subscription` 依賴 `private-files`、`fs-lock`、`http-transport` 與固定 `jose` 6.2.10。P4a 已把 `@ih-neo/credential-refs` 接入 `local-session` 的 `catalog-transport.mjs`、`provider-settings.mjs`（僅移除專用金鑰）、`video-model.mjs` 與 `web-credentials.mjs`，並把 `@ih-neo/codex-subscription`（`createCodexManagement` 過渡別名）接入 `coding-subscriptions.mjs`；舊 gateway `credentials` 與 `coding-plans` 入口不再被 production caller 請求，兩者已從 legacy runtime debt registry 移除。P4b 第一部分再把 `@ih-neo/provider-config` 接入 `local-session`：`provider-settings.mjs` 以 `ProviderConfigStore` 直接讀取 `canonicalLlm`、觀測 stamp／revision、以 `mutateLlm` 提交模型編輯與供應商移除、以 `setLlm` 做移除失敗回復並以 `dropLegacyTuiProvider` 清理 legacy TUI fallback；`model.mjs`、`coding-subscriptions.mjs`、`video-model.mjs`、`web-credentials.mjs` 僅以靜態 `resolveSettingsPath` 解析路徑、不在匯入或解析時讀寫磁碟。舊 `settings` gateway 入口不再由 production caller 請求，已從 legacy runtime debt registry 移除，debt 由 7 降至 6（`provider-runtime/file` 與五個協議 adapter）。過渡期間 `provider-runtime/file` 仍自行依賴舊 `settings`（以及其 transitive 的舊 `credentials`／`coding-plans`）讀寫同一份 `settings.json`，因此 gateway 實際 transitive 閉包仍包含它們，直到後續 P4b 切換 provider-runtime；本次未更動 legacy provider-runtime／protocol adapters，也未宣稱移除該 transitive 依賴。**本輪 P4b 模型 runtime 核心（2026-12-17）：** 新增獨立 Neo 套件 `@ih-neo/model-runtime`（`createModelRuntime` 純注入引擎與 `createFileModelRuntime` 檔案 host adapter；CRUD 經 Neo provider-config CAS／原子 store，憑證與 Codex 帳號用 Neo credential-refs／codex-subscription，序列化用 Neo fs-lock；protocol registry／probe／client builder 由 host 注入，不 import 舊 runtime 或五個 legacy adapter；移植 metadata／budget evidence、模型探索 memo、videoAudio 設定；`analyzeVideoAudio` 刻意省略，沿用 Neo `video-model.mjs`），執行時只依賴 `provider-config`、`credential-refs`、`codex-subscription`、`fs-lock`，無舊 `@i-harness/*` 依賴，已可獨立建置、測試及打包。**P4b 第二部分已接線 production caller**：local-session 以 `createFileModelRuntime` 與延遲 legacy adapter bridge 使用 `@ih-neo/model-runtime`，`provider-runtime/file` 已退出 registry 並列入 retired id；五個 legacy adapter 仍待 P5，其 transitive 舊套件（`llm-seam`／`core-session`／`http-transport`／`image-validation`／`token-meter`）待 P5 退出。該 P4b 時點工作區為 **75 個獨立套件**、**77 個 manifest**；P5 第一 production 接線後為 **77 個獨立套件**、**79 個 manifest**；P5 Anthropic 獨立移植後為 **78 個獨立套件**、**80 個 manifest**；P5 Gemini production 接線後 `check:boundaries` 為 0 違規（packages 81）、legacy debt 2；P5 Bedrock production 接線後為 **80 個獨立套件**、**82 個 workspace manifests**、`check:boundaries` 0 違規（packages **82**）、legacy debt **1**（僅 Responses；見下）；**P5 Responses 獨立移植後為 81 個獨立套件、83 個 workspace manifests、`check:boundaries` 0 違規（packages 83）、當時 legacy debt 1（production 仍由 Responses legacy adapter 承接，Neo adapter 尚未接線；其後 Responses 接線完成，目前 debt 0，見下）**。下方目錄與首次接入矩陣保留歷史審核內容，不代表目前完整套件數。

**P5 第一垂直切片（2026-12-17，獨立交付；debt 5 不變）：** 新增 `@ih-neo/model-wire` 與 `@ih-neo/model-openai-compatible`，套件數 75→77，workspace manifests 77→79。`model-wire` 自有共用請求／串流契約、prepared validation／measurement、投影計數、注入 fetch 的 HTTP／SSE、失敗分類、route／message helper 與 waiting／retry wrapper，唯一依賴 Neo `image-validation`；`model-openai-compatible` 移植基準 15 檔行為，只依賴 `model-wire`，要求 host 注入 fetch，不回退 global fetch。兩者已可獨立建置、測試、打包並具 standalone consumer／type examples；**該獨立交付輪尚未接線 production caller、當時 legacy debt 仍為 5；隨後的 P5 第一 production 接線已把 Chat 換成 Neo adapter 並把 debt 降至 4（四個 legacy protocol adapters 待接線／後續移植）**。`check:packages` 仍受已知上游 tar prepare 工具問題阻塞；本輪定向獨立測試不能當成整庫套件稽核重跑成功。

**P5 第一 production 接線（2026-12-17；debt 5→4）：** `@ih-neo/model-openai-compatible` 已接入 `local-session` production：`model-runtime-host.mjs` 把 host 共用 Neo `@ih-neo/http-transport` `systemFetch` 注入 `legacy-model-bridge.mjs` 的 profile builder，`model.mjs` 的 direct Chat（預設 `IH_NEO_PROTOCOL=chat`）也以 `systemFetch` 建構 Neo adapter；adapter 要求顯式 fetch，不回退 global fetch，host 沿用原本 `closeSystemFetch()` 關閉點。`model.mjs` 的 production protocol 表由 Neo Chat 與其餘四個 legacy `protocolAdapters`（Responses／Messages／Gemini／Bedrock）組成；`configuration()` 的允許清單、預設 Chat、`hasDirectModelRoute`、`modelDirectory` 的 launch protocol、promptCache direct automatic scoped `prompt_cache_key`、圖片輸入與取消維持；`context-reference.mjs` 仍只使用 messages／gemini legacy encoder。`llm-openai-compatible` 已退出 registry 並列入 `retiredEntryIds`（即使舊 gateway fixture 仍含模組，`runtime.load` 也以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕），`runtimeEntries` 只剩 `llm-openai`／`llm-anthropic`／`llm-gemini`／`llm-bedrock` 四項，debt 4；gateway 實際 transitive 閉包為四個舊 adapter 加舊 `llm-seam`／`core-session`／`http-transport`／`image-validation`／`token-meter`（9 個舊元件），已不再含 `llm-openai-compatible`。`check:boundaries` 0 違規、packages 79；新增 `local-session/test/neo-chat-wiring.test.mjs` 與更新 `legacy-model-bridge.test.mjs` 以 loopback／注入 host fetch 驗證 profile 與 direct Chat streaming、promptCache、images、abort。

**P5 Anthropic 獨立移植（2026-12-17，獨立交付；debt 4 不變）：** 新增 `@ih-neo/model-anthropic`，套件數 **77→78**，workspace manifests **79→80**。`model-anthropic` 把舊 `llm-anthropic` 的 19 個來源檔行為移植到 `@ih-neo/model-wire`：Messages body／messages／system／tools／images、native thinking／工具續寫回放、prompt cache 標記與 cache evidence、capabilities／reasoning／headers／version／max_tokens、SSE 折疊與 usage、prepared validation／measurement／native witness 及安全錯誤邊界；只依賴 `model-wire`，要求 host 注入 fetch，永不回退 global fetch。`model-wire` 補上共用 `ANTHROPIC_MAX_TOKENS_FALLBACK`、`assertNativeProducerWitnesses`／`validNativeProducerWitness` 與 `AnthropicProducerWitnessV1`／`BedrockProducerWitnessV1` 公開型別，無舊 `@i-harness/*` 依賴。兩者具凍結 legacy oracle 向量、獨立 consumer／type examples、raw Node 24 與 dist 測試；未移植 passive observation／legacy owned generation branding（沿用 Neo model-wire 邊界），API-key 認證廣度不變。**本輪未接線 production caller，亦未修改 `local-session`／bridge／legacy debt registry：debt 維持 4，舊 `llm-anthropic` 仍在 runtimeEntries／bridge。** `check:boundaries` 為 0 違規、packages **80**；`check:packages` 仍受已知上游 tar prepare 工具問題阻塞，本輪定向獨立測試不能當成整庫套件稽核重跑成功。

**P5 Messages production 接線（2026-12-17；debt 4→3）：** `@ih-neo/model-anthropic` 已接入 `local-session` production：`model-runtime-host.mjs` 注入的 host 共用 Neo `systemFetch` 經 `legacy-model-bridge.mjs` 的 profile builder 傳給 `createAnthropicClient`，`model.mjs` 的 direct `messages` 路由（`IH_NEO_PROTOCOL=messages`）也以 `systemFetch` 建構 Neo adapter；`context-reference.mjs` 的 Messages 本機 encoder 同樣改用 Neo adapter（不經舊 gateway）。builder 只映射 `AnthropicConfig` 接受的 `executionIdentity`／`apiKey`／`baseUrl`／`model`／`providerId`／`options`／`inputModalities`／`promptCache`／`headers`／`fetch`，不傳 Chat 專用的 `maxTokensField`／`usageInStream`；waiting／retry wrapper 留在 Neo adapter 外，`model-runtime` binding 與 bridge wrapper 在快照前呼叫並以不可列舉唯讀屬性轉送 `validateBeforeSnapshot`，invalid accessor／inherited／non-enumerable native producer witness 在 host fetch 前以 `INVALID_ARGUMENT`／`native-replay` 拒絕，合法 plain-data witness 經 profile runtime 的 guarded／retrying wrapper 保留 native thinking replay。direct route 的 `configuration()` 允許清單與順序維持 `chat, responses, messages, gemini, bedrock`（預設 `chat`），`modelDirectory` launch protocol 與 `reasoning-protocols.json` 的 `anthropic-messages` 控制保留，direct Chat scoped prompt cache 僅作用於 `chat`。`llm-anthropic` 已自 registry 移除並列入 `retiredEntryIds`（舊 gateway fixture 仍存有模組時 `runtime.load('llm-anthropic')` 以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕）；`runtimeEntries`／`protocolAdapters` 只餘 `llm-openai`（Responses）、`llm-gemini`、`llm-bedrock`，debt **3**；依 baseline manifests 重算 gateway transitive closure 為這三個 adapter 加舊 `llm-seam`、`core-session`、`http-transport`、`image-validation`、`token-meter`，共 **8 個 legacy 元件**（已不含 `llm-anthropic`）。`check:boundaries` 0 違規、packages **80**；新增 `local-session/test/neo-messages-wiring.test.mjs` 以真實 loopback 驗證 direct／profile Messages streaming（thinking／tool_use／usage／cache）、headers／image／promptCache、native thinking continuation replay、caller abort 與 HTTP／SSE delivery failure redaction；`model-runtime/test/binding-ingress.test.mjs` 與 profile runtime regression 驗證 wrapper ingress fail-closed。`audit/probe-model-adapters.mjs` 與 `audit/probe-event-turn.mjs` 已改用 Neo Chat／Messages adapter 與注入的 `systemFetch`。

**P5 Gemini 獨立移植（2026-12-17，獨立交付；debt 3 不變）：** 新增 `@ih-neo/model-gemini`（套件 **78→79**、workspace manifests **80→81**），把舊 `llm-gemini` 的 22 檔（21 個 `src` 來源檔）一般 Developer API 行為移植到 `@ih-neo/model-wire`：URL／headers／body／ProtoJSON、messages／content／tools／functionDeclarations／systemInstruction、thinking 翻譯與官方 capabilities、images／vision 驗證與 text-only 負能力投影、native thought signature／`providerContinuation` 回放與 witness ingress、prompt cache off、final validation／textOutput／measurement／projection／payload hash／cap、SSE 折疊／usage／error／refusal／truncation、abort 與 reader 資源清理；只依賴 `model-wire`（唯一 runtime 直接依賴），要求主機注入 fetch、永不回退 global fetch。`model-wire` 既有共用 helper（`assertNativeProducerWitnesses`、`canReplayContinuation`／`replayBlockOrder`／`replayVisibleToolOrder`、`ProjectionCounter`、`encodeSdkCommandData`、`createPreparedHttpPayload` 等）已足夠，本輪未新增其原始碼 export。套件含 15 組凍結 legacy gateway oracle 向量（URL／method／headers／serialized+parsed body／stream events／validation／textOutput／measurement／projection／payload hashes／providerContinuation／cap，含錯誤、malformed、incomplete、refusal、truncation）、完整 request／validation／client／ingress／abort／redaction／compat／raw Node 24＋dist 測試、獨立 consumer 與公開型別示例。**本輪未接線 production caller，亦未修改 `local-session`／bridge／legacy debt registry：debt 維持 3，舊 `llm-gemini` 仍在 runtimeEntries／bridge，待獨立接線輪。** 僅移植一般 Gemini API-key 介面；沒有 Google 訂閱登入／憑證重用／Antigravity 配額或新 auth 模式。`check:boundaries` 0 違規、packages **79**；`check:packages` 仍受已知上游 tar prepare 工具問題阻塞，本輪定向獨立測試不能當成整庫套件稽核重跑成功。

**P5 Gemini production 接線（2026-12-17；debt 3→2）：** `@ih-neo/model-gemini` 已接入 `local-session` production：`model-runtime-host.mjs` 注入的 host 共用 Neo `systemFetch` 經 `legacy-model-bridge.mjs` 的 profile builder 傳給 `createGeminiClient`，`model.mjs` 的 direct `gemini` 路由（`IH_NEO_PROTOCOL=gemini`）也以 `systemFetch` 建構 Neo adapter；`context-reference.mjs` 的 Gemini 本機 encoder 同樣改用 Neo adapter（不經舊 gateway，只 prepare、從不送出）。builder 只映射 `GeminiConfig` 接受的 `executionIdentity`／`apiKey`／`baseUrl`／`model`／`providerId`／`options`／`inputModalities`／`promptCache`／`headers`／`fetch`，不傳 Chat 專用的 `maxTokensField`／`usageInStream`；`promptCache: { mode: 'off' }` 移除手動 `cachedContent`，`automatic` 不產生 cache key。waiting／retry wrapper 留在 Neo adapter 外，`model-runtime` binding 與 bridge wrapper 在快照前轉送 `validateBeforeSnapshot`，invalid accessor／inherited／non-enumerable／own-data producer witness 及 stateful getter 在 host fetch 前以 `INVALID_ARGUMENT`／`native-replay` 拒絕，合法 plain-data Gemini continuation 經 profile runtime 的 guarded／retrying wrapper 保留 native thinking replay。direct route 的 `configuration()` 允許清單與順序維持 `chat, responses, messages, gemini, bedrock`（預設 `chat`），`modelDirectory` launch protocol 與 `reasoning-protocols.json` 的 `gemini` 控制（off／low／medium／high／xhigh／max）保留；Gemini 一般 API 預設 `https://generativelanguage.googleapis.com` 及 `GEMINI_API_KEY` 沿用既有 API-key 行為，沒有新增 Google 訂閱登入／憑證重用／Antigravity 配額或 auth 模式。`llm-gemini` 已自 registry 移除並列入 `retiredEntryIds`（舊 gateway fixture 仍存有模組時 `runtime.load('llm-gemini')` 以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕）；`runtimeEntries`／`protocolAdapters` 只餘 `llm-openai`（Responses）、`llm-bedrock`，debt **2**；依 baseline manifests 重算 gateway transitive closure 為這兩個 adapter 加舊 `llm-seam`、`core-session`、`http-transport`、`image-validation`、`token-meter`，共 **7 個 legacy 元件**（已不含 `llm-gemini`）。`check:boundaries` 0 違規、packages **81**；新增 `local-session/test/neo-gemini-wiring.test.mjs` 以真實 loopback 驗證 direct／profile Gemini streaming（thinking／tool call／usage／cache）、headers／image／promptCache／reasoning／maxOutput、native continuation replay、invalid native witness／stateful getter fail-closed、caller abort 與 HTTP／SSE delivery failure redaction，並更新 `context-reference.test.mjs`、`legacy-model-bridge.test.mjs`、`measured-history.test.mjs`、`local-settings.test.mjs`、`neo-chat-wiring.test.mjs`、`neo-messages-wiring.test.mjs`、`test/check-boundaries.test.mjs` 與 `audit/probe-model-adapters.mjs`。`check:packages` 仍受已知上游 tar prepare 工具問題阻塞，本輪定向獨立測試不能當成整庫套件稽核重跑成功。

**P5 Bedrock 獨立移植（歷史階段，2026-12-17，當時獨立交付；debt 2 不變；其後 production 接線見上方）：** 新增 `@ih-neo/model-bedrock`（套件 **79→80**、workspace manifests **81→82**），把舊 `llm-bedrock` 的 19 個 `src` 來源檔（20 檔含 manifest）ConverseStream 行為移植到 `@ih-neo/model-wire`：Converse body／messages／system／tools／images、reasoning `additionalModelRequestFields` 與 generation cap、text-only 圖片投影、tool-result JSON／error annotation／tool images relocation、Bedrock native reasoning continuation 與 closed data-only producer witness、`assertNativeRequestIngress` raw descriptor gate、prepared validation／measurement／textOutput／cap、`sdk-command-estimate` payload、stream 折疊／usage／error／refusal／truncation、abort-aware iterator 關閉與安全錯誤遮罩。套件宣告真正依賴 `@aws-sdk/client-bedrock-runtime: 3.1123.0`（對齊本機 pnpm store 快取；以離線 frozen-lockfile 安裝成功，不依賴舊 gateway `node_modules`），同時接受注入 fake runtime 離線測試，無 global fetch fallback。真實 SDK 路徑支援 `runtimeOptions`（endpoint／credentials／requestHandler）、region 鏈、profile 憑證鏈、`maxAttempts:1`、`generationHandlerExtension` 在實際 HTTP issue 前 reserve／confirm（含執行身分），及 `nativeEndpoint` 官方 capability 判定；注入 runtime 路徑拒絕 generation（與舊 injected 路徑一致）。`model-wire` 既有 `createPreparedPayload`／validation／projection／witness gate 已足夠，本輪未修改 `model-wire` 原始碼；未移植舊 owned-terminal／passive-observation 私有 branding（依 Neo `model-wire` 邊界），舊 provider stream exception 原文改由共用安全分類器正規化，其餘 11 組凍結 legacy gateway oracle 向量（命令／body／events／validation／measurement／capped）完全相符。後續硬化：`model-wire` 的 `assertNativeRequestIngress` 以 raw descriptors 遞迴複製並驗證完整 continuation 資料圖（nested `reasoningBlocks`／`contentOrder`／entries 的 accessor、inherited、non-enumerable、symbol、稀疏與自訂 prototype 一律不呼叫 getter 直接拒絕；plain／frozen／cycles 安全保留）；Bedrock stream acquisition 與 fold 建立移入安全 try，getter／iterator factory 錯誤遮罩為固定安全 transport error event；`model-wire` `ModelClient` 增加可選 `dispose?(): Promise<void> | void`，Bedrock client 暴露不可變冪等 `dispose()` 僅 destroy adapter 自建真正 SDK client（注入 runtime 永不 destroy；no-op），`withPreparedRequests`／waiting／retry wrapper 以綁定不可變屬性轉送；stream iterator cleanup 以共享 promise 冪等 **await** `iterator.return()`（正常完成、early exit、error、abort 皆然）。主機必須呼叫 `dispose()`；production runtime／`local-session`／`model-runtime` forwarding 明確留待下一輪 wiring（本輪仍未修改）。套件具 80 個 request／validation／client／lifecycle／real-SDK（真正 AWS SDK 加 mock `requestHandler`，無網路真實憑證）／ingress／compat／raw Node 24＋dist 測試、獨立 consumer（fake runtime，含 dispose no-op 驗證）與公開型別示例。**本輪未接線 production caller，亦未修改 `local-session`／bridge／legacy debt registry：debt 維持 2，舊 `llm-bedrock` 仍在 runtimeEntries／bridge，待後續接線輪。** `check:boundaries` 0 違規、packages **80**、violations 0、legacy debt 2。

## 接入前的目錄盤點

2026-12-04 逐一讀取舊 IH 的 `packages/*/package.json`、公開入口和 `src/`。舊 IH 與盤點時的完整開發快照各有 **81** 個直接子目錄，每個都有 manifest 及原始碼。下方歷史測試矩陣的第 82 包是 `apps/cli`。首次盤點 Neo 自己的 `packages/` 有 8 個。後續新增 `contracts`、`package-host`、`model-usage`、`session-fork` 與 `project-instructions`，當時共 13 個。七個新套件接入後，可用版本共 20 個。再加入四個已獨立驗收的套件後，原始碼共有 **24** 個套件。MCP、LSP、唯讀委派子會話與歷史摘要均已接到主機，24 個套件都有產品入口。[委派與摘要的操作範圍](desktop.md#子會話與歷史摘要)CLI 和 Desktop 都放在 `apps/`。[舊套件目錄](https://github.com/ivankwanpn/I-harness/tree/v0.1.18/packages) · [Neo 套件目錄](../packages) · [應用入口](../apps)

| Neo 現有目錄 | 從原始碼可看到的責任 |
|---|---|
| [contracts](../packages/contracts/src/index.ts) | 協定中立的模型、圖片、工具與歷史資料格式 |
| [project-instructions](../packages/project-instructions/src/index.ts) | 目錄層級、候選名稱、分頁預算和來源狀態 |
| [session-fork](../packages/session-fork/src/index.ts) | 新寫的分支與承接契約，只經 storage port 操作 |
| [model-usage](../packages/model-usage/src/index.ts) | 按實際模型嘗試核對快取讀寫、分母與覆蓋率 |
| [package-host](../packages/package-host/src/index.ts) | 主機選擇服務、掛載依賴、取消與釋放每次掛載 |
| [core](../packages/core/src/index.ts) | 接受輸入、推進回合、工具調度、核準、引導、取消及重播 |
| [commit-log-journal](../packages/commit-log-journal/src/index.ts) | 用 commit-log 的公開讀寫介面保存與讀回 Neo 事件 |
| [history-context](../packages/history-context/src/index.ts) | 準備歷史視窗、找回舊訊息、分頁讀取工具結果 |
| [ih-text-model](../packages/ih-text-model/src/index.ts) | 將模型串流、圖片與請求大小接到核心介面 |
| [workspace-tools](../packages/workspace-tools/src/index.ts) | 工作區檔案讀取、檔名搜尋及內容搜尋 |
| [git-workspace](../packages/git-workspace/src/index.ts) | 提案、跨檔編輯、檢閱以及確認後交付至工作區 |
| [proposal-verifier](../packages/proposal-verifier/src/index.mjs) | 啟動隔離驗證程序，收集測試及退出收據 |
| [local-session](../packages/local-session/src/index.mjs) | 在本機組裝會話、模型、圖片、背景工作、搜尋及交付 |

主機目前沒有直接選取的舊套件入口：`runtimeEntries` 與 `protocolAdapters` 為空，registry `entries` 為空、debt 0、`existingReferences` 為空。Chat、Responses、Messages、Gemini 與 Bedrock 分別由 Neo `@ih-neo/model-openai-compatible`、`@ih-neo/model-openai-responses`、`@ih-neo/model-anthropic`、`@ih-neo/model-gemini` 與 `@ih-neo/model-bedrock` 承接；`llm-openai`、`llm-openai-compatible`、`llm-anthropic`、`llm-gemini`、`llm-bedrock`、`provider-runtime/file`、`provider`、`settings`、`credentials`、`coding-plans` 等皆已列入 `retiredEntryIds`。**P6 完成：** `openRuntime` 忽略可選舊參數且不 stat/realpath/require 任何目錄，`localWorkspace`／`openLocalSettings` 在 `IH_NEO_RUNTIME` 未設定或指向不存在路徑時仍可用；舊 `scripts/gateway/build.mjs` 與 `build:gateway` 已移除，portable 直接打包 Neo 套件且不建立 `resources/gateway`、receipt 的 `runtimeEntries`／`dependencies` 為空、`runtimeBytes` 0。baseline 與任何舊 gateway fixture 僅保留為封存歷史／選擇性 legacy oracle，不再是 production 或建置前置條件。功能接入可由 Neo CLI／Desktop 觸發並已用真 Neo runtime + 本機 loopback adapter 驗證。[實際入口清單](../packages/local-session/src/runtime-modules.mjs) · [模型選擇與組裝](../packages/local-session/src/model.mjs)

普通會話 fork、建立者證明、遺失回覆重連及掛載失敗已有新驗收。專案指引已由 Neo 的 `project-instructions` 接手。受委派子代理、MCP 與工作流還需核對各自的取消和關閉。舊 `core-agent`、`session-executor` 的回合職責由 Neo 核心實作。下方逐包表保留首次審查時的處置；交接時可從功能對照查看目前狀態。[舊 IH 與 Neo 的功能對照](ih-neo-capabilities.md) · [核心驗收條件](core-design.md#接入第一批套件的驗收)

**接入 Neo 時重新編寫測試。** 從套件的公開匯出與 Neo 的實際用途推導輸入、可觀測結果、取消及失敗案例。測試環境和資料由 Neo 自行建立。舊套件的退出碼只描述當時的舊 IH；每個能力的接入紀錄使用新測試的結果。[測試獨立性檢查](../test/test-independence.test.mjs)

## 每個套件的接入審查

每次新增套件前，從它的公開匯出追到真正做 I/O、取得 writer 或啟動程序的位置。審查記下跨包依賴、誰擁有資源、取消或初始化失敗後如何釋放，以及哪個 Neo 案例驗證這個邊界。只有匯入圖或舊測試結果時，該包仍是候選。私有依賴能收斂在一個相容 adapter 時，可以先沿用公開入口。需要把舊 executor、coordinator 或私有狀態帶進核心才能工作的能力，改在相同倉庫內撰寫新的獨立套件。

**P5 Bedrock production 接線（2026-12-17；debt 2→1）：** `@ih-neo/model-bedrock` 已接入 `local-session` production：`legacy-model-bridge.mjs` 只映射 `BedrockConfig` 接受欄位（`model`／`providerId`／`executionIdentity`／`options`／`inputModalities`／`region`／`profile`／`runtimeOptions`）並以 `createBedrockClient` 使用真正 `@aws-sdk/client-bedrock-runtime`，不注入 host `systemFetch` 亦不使用 global fetch；builder 同步轉送原生 `validateBeforeSnapshot` 並以不可變 `dispose` 轉送 SDK lifecycle，bridge 的 waiting／retry wrapper 同樣綁定轉送 `dispose`。`model.mjs` 的 direct `bedrock` 路由改由 Neo adapter 承接，允許清單與順序維持 `chat, responses, messages, gemini, bedrock`，`modelDirectory` 保留六級 reasoning controls；`context-reference` 對 Bedrock 仍回未支援（只支援 Messages／Gemini encoder）。`model-runtime` binding 追蹤 active／retired client、in-flight prepared stream 與 rebuild：新 generation 只於舊串流安全結束後 dispose，候選 rebuild 失敗立即 dispose candidate，舊 prepared handle 於重建後 transparently 在新 generation 重新 prepare；binding 暴露不可變冪等 `dispose()`，僅 `destroy` adapter 自有的真正 SDK，注入 caller runtime 永不 destroy。`model.mjs` 的 `selectModel` facade 主機擁有最初 owner；每次 stream／prepared stream 完成、error、abort 或重試最終結束時自動 finalize，active stream／prepare 進行中的 `dispose()` 等待完成才 destroy，同一 prepared 多次 stream 或後續選定操作建立新 owner 而不重用已 disposed SDK，準備後未串流的 inspection／被 abandoned 的 handle 由下一次操作 evict 或冪等 `dispose()` 回收；partial metadata identity 下以穩定 `routeIdentity`（排除 API-key 每次 resolve 隨機 identity）保守驗證 region／profile／runtimeOptions／固定宣告身分，變更時先 dispose fresh SDK 再拒絕。model-work 的背景 review／title／goal／permission job（含 abort-before-launch、stage failure、jobs.start no-runner／duplicate）、workflow step、automatic-summary configure／drive／resume（含 inspect error／abort）、foreground execute／submit／close、CLI／桌面 route-proof 與 early-error callers 皆明確 dispose。`llm-bedrock` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`（舊 gateway fixture 仍存有模組時 `runtime.load('llm-bedrock')` 以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕）；registry `debtCeiling` 為 **1**，`runtimeEntries` 只餘 `llm-openai`（Responses），gateway transitive closure 為 `llm-openai` 加舊 `llm-seam`、`core-session`、`http-transport`、`image-validation`、`token-meter`，共 **6 個 legacy 元件**，已不含 `llm-bedrock`。新增／擴充 `local-session/test/neo-bedrock-wiring.test.mjs`（18 例）以真正 AWS SDK＋mock `requestHandler` 及 direct loopback HTTP/2 驗證 profile／bridge／direct mapping、prepared `sdk-command-estimate`、stream events／usage、raw native witness stateful getter gate、safe SDK error／abort、normal／error／abort／abandon／withOutputCap／retry／rebuild disposal 各一次、注入 caller runtime 不 destroy、partial metadata identity 下變更 region 先 dispose fresh SDK 再拒絕、API-key Bedrock 連續操作以固定 routeIdentity 重取 fresh SDK、profile／direct active stream 的 dispose 等待、model-work background review／abort-before-launch／stage failure／jobs.start no-runner／workflow step owner 清理；`model-runtime/test/lifecycle.test.mjs` 10 例覆蓋 binding dispose／rebuild／in-flight 安全／rejected candidate／reacquire 與慢速 top-level prepare 的 rebuild／dispose race、`withOutputCap(undefined)` 重取與非 disposable client 相容；`local-session/test/model-ownership-auto-summary.test.mjs` 3 例覆蓋 auto-summary configure abort／inspect failure、execute 外部 client 早期失敗與 submit pre-admission 拒絕的外洩；`apps/desktop/test/model-ownership.test.mjs` 2 例驗證 route-proof client dispose；`check:boundaries` 0 違規、packages **82**、legacy debt **1**。

**P5 OpenAI Responses 獨立移植（歷史階段，2026-12-17；其後 production 接線與 debt 1→0 見上方）：** 新增 `@ih-neo/model-openai-responses`（套件 **80→81**、workspace manifests **82→83**），把舊 `llm-openai` 的 17 個 src 來源檔（18 檔含 manifest）行為移植到 `@ih-neo/model-wire`：official OpenAI／DeepSeek／xAI／custom endpoint、headers collision／auth／redirect 政策、body／instructions／input／tools／reasoning／thinking effort／max_output_tokens／prompt cache／affinity／encrypted reasoning continuation／tool images、projection／context measurement、content/native/final/tool-order validation、SSE decode/fold/text/reasoning/function calls/usage/cache accounting/errors/refusal/truncation、prepared evidence／cap 與 raw descriptor continuation ingress；只依賴 `model-wire`，要求 host 注入 fetch、不回退 global fetch。`codexSubscription:true` 僅允許官方 `https://chatgpt.com/backend-api/codex`，拒絕 configurable headers（含後續 config 突變）；`resolveCodexAuth` 在每個 physical request（retry／重用 prepared stream／continuation）前呼叫，要求非空 accessToken／accountId，authEpoch 進 confirmation executionIdentity，tokens 不出現在 errors／evidence／client state；per-client bounded affinity 隔離 account／turn／subagent，cache off 不送 session-id／prompt_cache_key，first valid turn token 捕獲、並行與 account 切換安全。Provider SSE `response.failed`／bare `error` 文字改以共用 classifier 正規化（刻意安全差異），其餘 24 組 legacy oracle 向量與 13 步 affinity sequence 均凍結對等；HTTP／transport／SSE／reader／provider error、resolver reject 與 abort 一律遞迴遮罩 canary 並回固定安全錯誤，abort 取消 pending reader。具 raw Node 24＋dist 入口、strict runtime／ih-text-model 型別相容、獨立 consumer 與公開型別示例。**本輪未接線 production caller，亦未修改 `local-session`／bridge／legacy debt registry：production 仍由 legacy `llm-openai` 承接 Responses，legacy debt 維持 1，gateway transitive closure 仍為 6 個舊元件；`model-wire` 無原始碼變更。** `check:boundaries` 0 違規、packages **83**、violations **0**、legacy debt **1**；`check:packages` 仍受已知上游 tar prepare 工具問題阻塞，本輪定向獨立測試與直接 standalone consumer 案例不能當成整庫套件稽核重跑成功。下方目錄與首次接入矩陣保留歷史審核內容，不代表目前完整套件數。

| 本輪審查的接入點 | 原始碼發現及處置 |
|---|---|
| `instructions` | 原套件的公開 observed service 需要檔案觀察 owner 與寫入週期，直接掛在 Git 提案會跨越提案與工作樹的來源邊界。Neo 新套件從 host 注入唯讀來源，實際工具結果驅動後續更新。[舊公開入口](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/instructions/src/host.ts) · [Neo 接入及參考專案](project-instructions.md) |
| `session-commit-log` | 出生紀錄於發布前組好，writer 與讀取租約各自釋放。套件內部的歷史頁和 lease retirement 會使用其他舊包的私有入口。Neo 以公開的 create/open 接入，新的 fork 規則留在 Neo 邊界。[原生 store](../baseline/packages/session-commit-log/src/store.ts) · [租約](../baseline/packages/session-commit-log/src/lease.ts) |
| `settings`、`provider-runtime/file` | 已由 Neo `@ih-neo/provider-config` 與 `@ih-neo/model-runtime` 接手：provider-settings 與 modelDirectory／selectModel 走 `createFileModelRuntime`（Neo 儲存、憑證、Codex 帳號與 fs-lock）；舊 `provider-runtime/file` 已列入 retiredEntryIds，`runtime.load` 會回 `RUNTIME_ENTRY_UNQUALIFIED`。Chat、Responses、Messages、Gemini 與 Bedrock 的最終 client 全部由 Neo adapters 建立；[legacy-model-bridge.mjs](../packages/local-session/src/legacy-model-bridge.mjs) 只保留 profile 映射與 waiting／retry wrapper，不載入 legacy adapter，舊 `llm-openai`、`llm-openai-compatible`、`llm-anthropic`、`llm-gemini`、`llm-bedrock` 已列入 retired。[Neo model runtime host](../packages/local-session/src/model-runtime-host.mjs) · [Neo 載入邊界](../packages/local-session/src/runtime-modules.mjs) |
| `image-validation` | 原始位元組由驗證入口及解碼 worker 核對，Neo 的 UI 和模型層使用各自需要的 metadata 或已授權圖片。執行面沿用公開驗證器，樣本與重送案例由 Neo 編寫。[驗證器](../baseline/packages/image-validation/src/index.ts) · [Neo 圖片案例](../apps/desktop/test/image-input.test.mjs) |
| `usage-stats`、`llm-seam` | 舊用量查詢可分別統計未知與零命中。同一嘗試的累計讀取倒退時，原版 Desktop 查詢會接受最後一筆並標為完整。Neo 的獨立計量包將這筆列為異常。供應商專屬欄位仍由各協議轉接。[發布版與 rc5 對照](prompt-cache.md#舊-ih-的實際結果) · [Neo 用量驗收](../packages/model-usage/test/usage.test.mjs) |
| `http-transport` | `closeSystemFetch()` 會中止該程序共用的 transport。獨立 host 曾在關閉自己時中斷另一位使用者的回應。關閉責任已交給原 worker，測試保留另一段正在讀取中的回應直到 EOF。[共用實作](../baseline/packages/http-transport/src/system-fetch.ts) · [真實回應與卸載](../apps/desktop/test/package-lifetime.test.mjs) |
| Chat、Responses、Messages、Gemini、Bedrock | 五者已全部改由 Neo `@ih-neo/model-openai-compatible` 的 `createOpenAICompatibleClient`、`@ih-neo/model-openai-responses` 的 `createOpenAIClient`、`@ih-neo/model-anthropic` 的 `createAnthropicClient`、`@ih-neo/model-gemini` 的 `createGeminiClient` 與 `@ih-neo/model-bedrock` 的 `createBedrockClient` 承接（profile builder／direct 路由；Chat／Responses／Messages／Gemini 注入 host fetch、不回退 global fetch，Bedrock 使用真正 AWS SDK 且絕不使用 host／global fetch；Responses 無 `dispose`）。Neo 透過公開模型介面取得結果，production protocol 表列出五個 Neo protocol；舊 `llm-openai` 已退役，legacy debt 0。[Neo Chat](../packages/model-openai-compatible/src/client.ts) · [Neo Messages](../packages/model-anthropic/src/client.ts) · [Neo Gemini](../packages/model-gemini/src/client.ts) · [舊 Chat 對照](../baseline/packages/llm-openai-compatible/src/client.ts) · [Responses](../baseline/packages/llm-openai/src/client.ts) · [舊 Messages 對照](../baseline/packages/llm-anthropic/src/client.ts) · [舊 Gemini 對照](../baseline/packages/llm-gemini/src/client.ts) |
| Bedrock | Neo `@ih-neo/model-bedrock` 以真正 AWS SDK 建立 ConverseStream（`sdk-command-estimate`、request-local generation handler、原生 reasoning continuation／raw witness gate、安全錯誤遮罩）；host 透過 bridge／binding／facade 擁有並自動 dispose 真正 SDK，注入 caller runtime 永不 destroy。舊 `llm-bedrock` 已退役；所有 legacy protocol adapters 已退役，debt 0。[Neo Bedrock adapter](../packages/model-bedrock/README.md) · [連線與 lifecycle 驗收](../packages/local-session/test/neo-bedrock-wiring.test.mjs) · [五協定換線驗收](../apps/cli/test/protocol-interchange.test.mjs) |

## 工作台哪些可以保留

| 操作與介面 | 查到的證據 | Neo 的處理 |
|---|---|---|
| 工作台、專案選擇、視窗控制 | 工作台 27/27、輸入框專案選擇 10/10、worktree 選擇 1/1。現有桌面主題、排版和第三方授權都在快照內 | 保留元件、外觀、鍵盤與滑鼠操作。沿用現有的展示元件邊界 |
| 對話時間線、增量與完成 | 同一份 96 回合副本用 Dev 和本機包各完成第 97 回合，原歷史前綴一致。在受控串流中，GitHub 的 v0.1.16 打包 Gateway 和新版實際安裝的 Gateway 都在提供端送出結尾前交付首段文字 | 保留時間線與串流畫面。新增操作的驗收需分別測 RPC 到達與實際繪製時間 |
| 原文、待確認、未送出清單 | 輸入生命週期元件 15/15。安裝版實際清除原對話 6 筆取消顯示，冷啟動後仍清空，94 回合檔案的 SHA-256 相同。Dev 副本清除 7 筆後又完成第 99 回合 | 保留原文和歷史清除選擇。畫面只顯示狀態及使用者可用動作，資格交由核心重新核實 |
| fork 與持有人 | 兩個舊版本、兩個後端的實際子會話可續聊。無憑證所有權操作被拒後檔案雜湊相同。新 fork 有 ready 前的實體持有人觀測。相關 Gateway 定向驗收 33/33 | 保留使用與持有的區別，沿用失敗碼和資料保存驗收 |
| Gateway 接入、設定頁、錯誤提示 | Renderer 有 5 處執行時匯入 Gateway `src`，涵蓋 compaction 診斷、擴充、資源及伺服器設定。原生橋接的回傳型別為 `Promise<unknown>`。Desktop 全包 9 檔／13 例紅 | 將共用欄位及診斷資料放到可驗證的公開協定；在進入元件前解碼。各頁面分別測空值、斷線和拒絕 |
| 開機與 workspace 連線 | 查核目前程式，main 建立共用 desktop host，各 workspace 各有 channel。早期文件描述的「每個 workspace 一個 gateway 子程序」已過時 | 保留 host／workspace 的隔離邊界並量測冷啟動。程序數從當前程式與執行紀錄取得 |

[工作台](../baseline/packages/desktop/src/renderer/shell/Workbench.tsx) · [時間線](../baseline/packages/desktop/src/renderer/session/Timeline.tsx) · [輸入清單](../baseline/packages/desktop/src/renderer/session/InputQueue.tsx) · [preload 橋接](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/desktop/src/preload/index.ts) · [共用 host](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/desktop/src/main/shared-desktop-host.ts)

## 耦合集中在哪裡

掃描 1,687 個受版控的套件 `src` 模組，共找到 1,423 處跨工作區套件的執行時匯入。176 處使用跨包相對路徑，9 處直接使用其他包的 `src` 子路徑，合計 185 處，分布於 15 個套件。另有 211 處具名 `internal` 子路徑，應檢查各自的支援契約。七個套件直接匯入了 manifest 的 dependencies、optionalDependencies 或 peerDependencies 沒列出的工作區包。這份靜態圖沒有執行時強連通環；實體 writer、注入物件、事件與跨程序等待仍可能互相牽制。[可重跑的掃描程式](../scripts/audit-imports.mjs)

- **Gateway** 直接引用 50 個工作區套件，有 69 處跨包相對匯入。**executor** 直接引用 48 個，有 38 處。這兩處最適合先拆出 host 的組裝工作，讓核心測試可以只提供實際需要的介面。
- **Desktop** 全包有 18 處跨包相對或 `src` 執行時匯入，其中 renderer 的 5 處全指向 Gateway。最先處理這些位置，能保留畫面並降低移植風險。[Renderer 入口](../baseline/packages/desktop/src/renderer/app.tsx) · [資源設定](../baseline/packages/desktop/src/renderer/settings/ResourceSettings.tsx)
- **SDK** 170/170，**context-output** 708/708。SDK 已把 client 入口與 SessionService-backed server 分開；後者需要接到新核心。context-output 仍有 14 處跨包相對匯入。兩者都有可用資產，也都需要驗證接入方式。[SDK 入口](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/sdk/src/index.ts)
- 19 個套件的正式 `src` 沒有對其他工作區包的執行時匯入，其中 18 個全包通過。例子包括 `text-diff`、`image-validation`、`fs-lock` 與 `http-transport`。ACP 仰賴外部注入的 service，仍要驗協定。core-session 雖然也沒有向外的靜態執行時邊，仍有 5 例紅。挑包要同時看匯入圖、實際輸入輸出與失敗狀態。

## 紅燈的抽查

**模型套件的互換已實測。** 測試透過 Neo 公開 exports 載入 `@ih-neo/model-openai-compatible` 和 `@ih-neo/model-anthropic`（host 注入 `systemFetch`），以相同的 `stream(request)` 消費程式及 prompt 讀取回答。兩個 adapter 均產出相同文字及一次結束事件。受控 Anthropic 端提前結束時，該請求保留缺少 `message_stop` 的原因；在同一程序切回 Chat adapter 後，下一筆成功。這個結果來自兩份各自完整的實作。更多工具呼叫、權限和會話恢復語意仍各需驗收。[可重跑的套件互換驗收](../audit/probe-model-adapters.mjs)

| 套件 | 原時限單檔複驗 | 本輪能確認的事 |
|---|---|---|
| exec | `job-output-observation` 14/14 | 全包的 1 例是 5 秒逾時，在隔離重跑通過 |
| fs-search | `bounded` 仍有 2/11 例失敗 | 已預先取消的 grep 和 glob 都拋出 AbortError，原案例期待有界的結果資料 |
| provider-runtime | `runtime` 仍有 1/67 例失敗 | 路由 prompt cache 案例在 5 秒逾時。延長到 60 秒後回報 `Anthropic stream ended without message_stop`。該案例的 fetch fixture 回傳空本文，實際 adapter 會要求終止事件。[原案例](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/provider-runtime/test/runtime.test.ts#L84) |
| session-query | `filebacked-journal` 仍有 6/36 例失敗 | 已看到期待格式 14、實際為 15，以及 fork fixture 行為差異，需逐條核實相容語意 |
| terminal | `adapter-cleanup` 仍有 1/5 例失敗 | 延遲完成的 PTY 遇到取消清理失敗時，實際保留的狀態與案例預期不同 |

Gateway 的 137 例失敗中，相較之前 A 線有 128 個新列出的失敗身分。其中 85 例的直接錯誤為 `missing-proof`，14 例為 `legacy-no-proof`。尚未逐一證明是過期 fixture 還是真實呼叫者缺證。executor 的 80 例失敗與 1 個未處理錯誤也留在全包結果。這些數字不能直接換算成 454 個產品缺陷。

## 逐包結果

「直接依賴」是跨工作區套件的不同執行時目標數。「穿透來源」是跨包相對路徑或 `/src/` 的執行時匯入位置數。案例欄依序為通過、失敗及略過。處置是首次接入時的工程判斷；表列綠燈只涵蓋現有測試與目前平台。

### 核心規則

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [core-agent](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/core-agent/package.json) | 9 | 7 | 77 | 664／**9**／0 | 重寫回合推進 |
| [core-session](../baseline/packages/core-session/package.json) | 0 | 0 | 96 | 1071／**5**／0 | 分開資料格式與狀態規則 |

### 拆開組裝與執行

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [session-executor](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/session-executor/package.json) | 48 | 38 | 237 | 1369／**80**／0 | 拆回合規則與功能組裝 |

### 介面與協定

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [acp](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/acp/package.json) | 0 | 0 | 1 | 17／0／0 | 保留協定，測注入的 service |
| [cli](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/apps/cli/package.json) | 29 | 1 | 46 | 397／**6**／4 | 保留 CLI；首筆排程須驗 |
| [desktop](../baseline/packages/desktop/package.json) | 6 | 18 | 225 | 1856／**13**／7 | 保留工作台；拆 Gateway 匯入 |
| [desktop-gateway](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/desktop-gateway/package.json) | 50 | 69 | 321 | 1367／**137**／0 | 拆 host 組裝、RPC 與狀態觀察 |
| [sdk](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/sdk/package.json) | 6 | 5 | 27 | 170／0／0 | 保留 client／wire；server 獨立接入 |

### 會話儲存與查詢

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [rewind](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/rewind/package.json) | 2 | 0 | 7 | 72／0／0 | 依公開介面接入 |
| [session-commit-log](../baseline/packages/session-commit-log/package.json) | 2 | 0 | 15 | 74／0／0 | 保留 store，跑跨版本契約 |
| [session-persistence](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/session-persistence/package.json) | 5 | 5 | 151 | 1254／**79**／0 | 分離 storage 介面與協調器 |
| [session-persistence-jsonl](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/session-persistence-jsonl/package.json) | 3 | 8 | 116 | 964／**111**／17 | 保留 store，複核 prefix／writer |
| [session-query](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/session-query/package.json) | 1 | 0 | 7 | 81／**6**／0 | 核對格式與 fork 資料 |
| [session-title](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/session-title/package.json) | 3 | 0 | 2 | 16／0／0 | 依公開介面接入 |

### 模型、認證與傳輸

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [coding-plans](../baseline/packages/coding-plans/package.json) | 3 | 0 | 1 | 31／0／0 | 依公開介面接入 |
| [credentials](../baseline/packages/credentials/package.json) | 2 | 0 | 2 | 23／0／1 | 依公開介面接入 |
| [http-transport](../baseline/packages/http-transport/package.json) | 0 | 0 | 2 | 14／0／0 | 優先獨立接入 |
| [llm-anthropic](../baseline/packages/llm-anthropic/package.json) | 2 | 0 | 17 | 191／0／0 | 依公開介面接入 |
| [llm-bedrock](../baseline/packages/llm-bedrock/package.json) | 2 | 0 | 12 | 144／0／0 | 依公開介面接入 |
| [llm-gemini](../baseline/packages/llm-gemini/package.json) | 2 | 0 | 14 | 226／0／0 | 依公開介面接入 |
| [llm-mock](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/llm-mock/package.json) | 1 | 0 | 2 | 8／0／0 | 依公開介面接入 |
| [llm-openai](../baseline/packages/llm-openai/package.json) | 2 | 0 | 19 | 327／0／0 | 依公開介面接入 |
| [llm-openai-compatible](../baseline/packages/llm-openai-compatible/package.json) | 2 | 0 | 11 | 218／0／0 | 依公開介面接入 |
| [llm-seam](../baseline/packages/llm-seam/package.json) | 4 | 0 | 22 | 199／0／0 | 抽取核心需要的模型介面 |
| [provider](../baseline/packages/provider/package.json) | 6 | 0 | 17 | 235／0／0 | 依公開介面接入 |
| [provider-runtime](../baseline/packages/provider-runtime/package.json) | 7 | 0 | 7 | 93／**1**／0 | 核對路由及逾時 |
| [token-meter](../baseline/packages/token-meter/package.json) | 1 | 0 | 8 | 65／0／0 | 依公開介面接入 |

### 工具與檔案

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [attachment](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/attachment/package.json) | 2 | 0 | 2 | 12／0／0 | 依公開介面接入 |
| [code-mode](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/code-mode/package.json) | 6 | 4 | 31 | 391／0／0 | 保留，先整理跨包引用 |
| [code-retrieval](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/code-retrieval/package.json) | 0 | 0 | 4 | 55／0／0 | 優先獨立接入 |
| [core-tools](../baseline/packages/core-tools/package.json) | 3 | 1 | 25 | 196／0／0 | 保留，先整理跨包引用 |
| [exec](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/exec/package.json) | 3 | 0 | 30 | 368／**1**／0 | 核對原生工作輸出等待 |
| [fs](../baseline/packages/fs/package.json) | 3 | 0 | 16 | 119／0／0 | 依公開介面接入 |
| [fs-lock](../baseline/packages/fs-lock/package.json) | 0 | 0 | 10 | 145／0／6 | 優先獨立接入 |
| [fs-search](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/fs-search/package.json) | 1 | 0 | 5 | 49／**2**／0 | 核對已取消查詢 |
| [fs-watch](../baseline/packages/fs-watch/package.json) | 0 | 0 | 5 | 70／0／0 | 優先獨立接入 |
| [image-validation](../baseline/packages/image-validation/package.json) | 0 | 0 | 1 | 19／0／0 | 優先獨立接入 |
| [lsp](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/lsp/package.json) | 0 | 0 | 6 | 95／0／0 | 優先獨立接入 |
| [mcp-client](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/mcp-client/package.json) | 3 | 0 | 20 | 130／0／0 | 依公開介面接入 |
| [media](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/media/package.json) | 3 | 0 | 3 | 15／0／0 | 依公開介面接入 |
| [shell](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/shell/package.json) | 4 | 0 | 11 | 93／0／0 | 依公開介面接入 |
| [terminal](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/terminal/package.json) | 2 | 0 | 8 | 60／**1**／1 | 核對 PTY 清理所有權 |
| [text-diff](../baseline/packages/text-diff/package.json) | 0 | 0 | 1 | 16／0／0 | 優先獨立接入 |
| [tool-search](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/tool-search/package.json) | 0 | 0 | 2 | 19／0／0 | 優先獨立接入 |
| [web](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/web/package.json) | 2 | 0 | 2 | 16／0／0 | 依公開介面接入 |

### 權限與隔離

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [guard-approval](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/guard-approval/package.json) | 7 | 1 | 11 | 107／0／0 | 保留，先整理跨包引用 |
| [guard-repeat-tool](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/guard-repeat-tool/package.json) | 1 | 0 | 2 | 10／0／0 | 依公開介面接入 |
| [guard-retry](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/guard-retry/package.json) | 2 | 0 | 2 | 20／0／0 | 依公開介面接入 |
| [guard-timeout](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/guard-timeout/package.json) | 2 | 0 | 1 | 7／0／0 | 依公開介面接入 |
| [sandbox](../baseline/packages/sandbox/package.json) | 0 | 0 | 9 | 142／0／0 | 優先獨立接入 |
| [sandbox-local](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/sandbox-local/package.json) | 5 | 0 | 6 | 22／0／6 | 依公開介面接入 |
| [sandbox-policy](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/sandbox-policy/package.json) | 1 | 0 | 3 | 67／0／0 | 依公開介面接入 |
| [sandbox-windows-acl](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/sandbox-windows-acl/package.json) | 1 | 0 | 45 | 383／0／5 | 依公開介面接入 |
| [sandbox-windows-psec](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/sandbox-windows-psec/package.json) | 1 | 0 | 11 | 120／0／1 | 依公開介面接入 |
| [sandbox-wsl](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/sandbox-wsl/package.json) | 1 | 0 | 12 | 66／0／20 | 依公開介面接入 |

### 上下文與擴充

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [compaction](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/compaction/package.json) | 5 | 0 | 34 | 258／0／0 | 依公開介面接入 |
| [context-engine](../baseline/packages/context-engine/package.json) | 3 | 0 | 11 | 119／0／0 | 依公開介面接入 |
| [context-output](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/context-output/package.json) | 4 | 14 | 64 | 708／0／0 | 全包通過，拆內部來源引用 |
| [core-plugin](../baseline/packages/core-plugin/package.json) | 1 | 0 | 6 | 58／0／0 | 核對 extension hook 生命週期 |
| [hooks](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/hooks/package.json) | 6 | 0 | 19 | 168／0／1 | 依公開介面接入 |
| [instructions](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/instructions/package.json) | 0 | 0 | 14 | 145／0／0 | 優先獨立接入 |
| [memory](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/memory/package.json) | 1 | 0 | 3 | 4／0／0 | 依公開介面接入 |
| [output-retention](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/output-retention/package.json) | 2 | 1 | 5 | 45／0／0 | 保留，先整理跨包引用 |
| [plugin-registry](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/plugin-registry/package.json) | 3 | 0 | 12 | 246／0／0 | 依公開介面接入 |
| [runtime-context](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/runtime-context/package.json) | 1 | 0 | 4 | 23／0／0 | 依公開介面接入 |
| [skills](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/skills/package.json) | 3 | 0 | 8 | 61／0／0 | 依公開介面接入 |

### 任務與協作

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [goal](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/goal/package.json) | 1 | 0 | 1 | 16／0／0 | 依公開介面接入 |
| [interaction](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/interaction/package.json) | 0 | 0 | 5 | 29／0／0 | 優先獨立接入 |
| [jobs](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/jobs/package.json) | 0 | 0 | 1 | 5／0／0 | 優先獨立接入 |
| [plan-mode](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/plan-mode/package.json) | 1 | 0 | 1 | 5／0／0 | 依公開介面接入 |
| [schedule](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/schedule/package.json) | 2 | 0 | 6 | 100／0／0 | 依公開介面接入 |
| [subagent](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/subagent/package.json) | 8 | 10 | 88 | 877／**3**／0 | 隔離子會話和清理失敗 |
| [todo](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/todo/package.json) | 1 | 0 | 1 | 14／0／0 | 依公開介面接入 |
| [workflow](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/workflow/package.json) | 6 | 3 | 6 | 66／0／0 | 保留，先整理跨包引用 |

### 工作區與診斷

| 套件 | 直接依賴 | 穿透來源 | 測試檔 | 通過／失敗／略過 | 首次接入處置 |
|---|---:|---:|---:|---:|---|
| [diagnostics](../baseline/packages/diagnostics/package.json) | 0 | 0 | 4 | 49／0／0 | 優先獨立接入 |
| [harness-home](../baseline/packages/harness-home/package.json) | 0 | 0 | 1 | 5／0／0 | 優先獨立接入 |
| [preset](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/preset/package.json) | 1 | 0 | 2 | 9／0／0 | 依公開介面接入 |
| [settings](../baseline/packages/settings/package.json) | 2 | 0 | 20 | 248／0／0 | 依公開介面接入 |
| [telemetry](../baseline/packages/telemetry/package.json) | 0 | 0 | 4 | 20／0／0 | 優先獨立接入 |
| [usage-stats](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/usage-stats/package.json) | 0 | 0 | 10 | 88／0／0 | 優先獨立接入 |
| [workspace](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/workspace/package.json) | 0 | 0 | 2 | 24／0／0 | 優先獨立接入 |
| [workspace-runtime](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/workspace-runtime/package.json) | 2 | 0 | 3 | 23／0／0 | 依公開介面接入 |

## 證據範圍

套件矩陣使用 Node 24.22.3，各套件從自己的工作目錄經 `scripts/test-env.mjs` 執行 Vitest。重型套件使用分片，記錄每片原生退出碼。總數採已完成的 12 個大套件與另外 70 個套件的完整執行；Desktop 取含清除功能的最後四片。Gateway 全包結算後另加入 v0.1.16 樣本，所以 33 個跨版本定向案例另計，不加進完整矩陣。各包的案例數與略過數皆來自 Vitest 結算行。Windows ACL、WSL、原生程式、真實供應商、不同平台和畫面繪製時間均有各自的適用範圍。

本機完整執行紀錄在 `%TEMP%/ih-proof-verified-252c620b/` 與 `%TEMP%/ih-neo-audit-1b9c86fe/`。v0.1.16 的 GitHub 標籤為 `000e266d`，另下載並核對正式 ZIP 的 SHA-256 `4fcf8db5d948085707dbe296daa89aa686ba9432b1ff829b4d0e5c300e3bf871`。實際 ZIP 的 Gateway 使用新建的隔離會話與 loopback 供應端，與本機安裝版做相同串流驗收。發布包測的是 Gateway 輸出；當時終端使用者看到第一幀的時間仍需另測。[發布標籤與原始下載](https://github.com/ivankwanpn/I-harness/releases/tag/v0.1.16) · [摘要與雜湊](evidence/package-runs-2026-12-02.json)

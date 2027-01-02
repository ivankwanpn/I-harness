# 從原始碼建置 I-Harness · Build from source

一般使用者可直接[下載安裝程式或免安裝版](https://github.com/ivankwanpn/I-harness/releases/latest)。在 Git 簽出的倉庫根目錄，以 Windows x64 PowerShell 執行以下指令。部分檢查需要 `.git`。

For the desktop download, use [Releases](https://github.com/ivankwanpn/I-harness/releases/latest). Use Windows x64 PowerShell at the root of a Git checkout. The independence and source metadata checks need the Git index.

## 開發環境 · Prerequisites

- Git、[Node.js 24.22.3](https://nodejs.org/dist/v24.22.3/) 和 [pnpm 10.34.5](https://pnpm.io/10.x/installation)。
- 組裝 ZIP 內容需要完整的 Windows x64 Node.js 套件，`node.exe` 旁須有 `LICENSE`。首次安裝會下載 Electron 和依賴。
- Use a Windows x64 Node.js distribution with its original `LICENSE` beside `node.exe`. The first install downloads Electron and the locked dependencies.

```powershell
pnpm install --frozen-lockfile
pnpm neo:desktop
```

桌面、CLI 與可攜版直接使用原始碼中的 Neo `@ih-neo/*` 套件，不需要建置或安裝舊 IH Gateway，也不需要設定 `IH_NEO_RUNTIME`。乾淨簽出的倉庫只需安裝鎖定的 workspace 依賴即可啟動。

The desktop, CLI and portable use the Neo `@ih-neo/*` packages in this checkout. No legacy IH Gateway build or installation is required, and `IH_NEO_RUNTIME` does not need to be set. A clean checkout only needs its locked workspace dependencies.

## CLI 與設定 · CLI and configuration

```powershell
pnpm neo help
pnpm neo history --workspace . --session review --json
```

第二行只適用於已有 `review` 會話的工作區。模型請求需要自己的連線。可在桌面「設定 → 供應商與模型」或「Coding Plan 訂閱」配置。會話目錄、桌面偏好和供應商設定可以分開指定。

The second command reads an existing session called `review`. To send requests, configure a connection in the desktop under **Providers and models** or **Coding Plans**. The three locations below can be configured independently.

| 環境變數 · Variable | 預設目錄 · Default | 用途 · Contents |
| --- | --- | --- |
| `IH_NEO_HOME` | `~/.ih-neo` | 會話、工作區狀態和全域指引 · Sessions, workspace state and user instructions |
| `IH_NEO_DESKTOP_HOME` | `~/.ih-neo/desktop` | 視窗資料、桌面偏好和視窗狀態 · Desktop preferences and window state |
| `IH_CONFIG_DIR` | `~/.i-harness` | 供應商和登入設定 · Provider connections and sign-in settings |

## 驗證 · Verification

```powershell
pnpm check:boundaries
pnpm typecheck
node scripts/test-env.mjs node node_modules/vitest/vitest.mjs run --no-cache --minWorkers=1 --maxWorkers=1 test/test-independence.test.mjs test/check-boundaries.test.mjs audit/check-prompt-shape.test.mjs apps/desktop/test/setup-language.test.mjs apps/desktop/test/home-host.test.mjs apps/desktop/test/project-navigation.test.mjs packages/local-session/test/local-settings.test.mjs apps/desktop/test/portable-runtime.test.mjs apps/desktop/test/settings-preferences-controls.test.jsx packages/ih-text-model/test/subscription-shape.test.mjs packages/local-session/test/adapters/subscription-replay.test.mjs packages/local-session/test/subscription-cold-replay.test.mjs apps/desktop/test/live-approval-policy.test.mjs
```

這組定向測試涵蓋套件邊界、舊測試獨立性、可攜版、設定、工具參數回放和核准切換，使用自己的暫存 home 與本機測試端點，不需要舊 Gateway。完整回歸另需 [WSL2、Linux Node.js 及指定專案相依項目](project-tests.md)。獨立消費者驗收請使用 `pnpm check:packages`，若使用 `IH_NEO_TEST_ROOT`，請選擇倉庫、舊封存 fixture 和發行程式外的本機暫存目錄。

These focused checks use local fixtures and temporary homes and need no legacy Gateway. They cover package boundaries, independent tests, portable packaging, settings, tool replay and approval changes. The full verification suite additionally needs [WSL2, a Linux Node.js binary and the selected project dependencies](project-tests.md). Use `pnpm check:packages` for separate npm consumer checks. If setting `IH_NEO_TEST_ROOT`, keep it outside the checkout, any archived legacy fixture and the packaged app.

## 組裝可攜版 · Assemble the desktop

```powershell
pnpm local:portable --out .tmp/I-Harness
node scripts/test-env.mjs node audit/check-portable-editor.mjs .tmp/I-Harness
$env:IH_NEO_PANE_PORTABLE = (Resolve-Path -LiteralPath .tmp/I-Harness).Path
node scripts/test-env.mjs node node_modules/vitest/vitest.mjs run --no-cache --minWorkers=1 --maxWorkers=1 apps/desktop/test/desktop-home.test.mjs
Remove-Item Env:IH_NEO_PANE_PORTABLE
```

輸出到全新目錄。檢查 `portable-receipt.json` 中的版本、來源提交、檔名與雜湊。開啟 `.tmp/I-Harness/I-Harness.exe` 即可測試。請區分檔案清單摘要與 ZIP 本身的雜湊。

Use a fresh output directory. Inspect `portable-receipt.json` for the version, source commit and per-file hashes. Run `.tmp/I-Harness/I-Harness.exe` to try the packaged app. The payload digest and the SHA-256 of the downloadable ZIP refer to different bytes.

## 安裝程式 · Windows Setup

如需額外的使用者安裝程式，請在 Windows x64 安裝 NSIS 3，並使用乾淨 Git 提交建置的可攜版。驗收使用 NSIS 3.12。以 `--nsis` 指定其他位置的 `makensis.exe`。

To also build Setup, install NSIS 3 on Windows x64 and use a portable build from a clean commit. The release was tested with NSIS 3.12. Pass `--nsis` to select another path to `makensis.exe`.

```powershell
pnpm local:installer --app-dir .tmp/I-Harness --out-dir .tmp/release
```

安裝程式版本取自 `apps/desktop/package.json`，接受 `x.y.z` 或含預先發佈後綴的 semver。檔名保留完整版本；Windows 數字版本資源只取 `x.y.z.0`。目前的 [Windows x64 正式版 v0.2.2](releases/v0.2.2.md) 使用 `0.2.2.0`。

安裝程式是**不受限制的原地 overlay 升級**：不依賴舊版收據或版本白名單，只要是安裝標記擁有者與位置符合的既有 I-Harness 目錄（任何 Version／Layout／Payload、官方版、重建版、修改過的檔案、降版或同版重裝），就接受升級。建置時只從最終可攜版收據推導目前版本要寫入的完整載荷；安裝時先檢查目前載荷路徑的型別與檔案鎖，再直接覆寫目前載荷的所有檔案並更新標記、解除安裝程式、捷徑與登錄項目，**不刪除任何舊版、obsolete、未知或個人檔案**。中斷的 `State=Updating` 標記可由同一安裝程式安全接續覆蓋。解除安裝只移除目前版本登記的載荷檔案；殘留舊檔或個人檔案時保留 `State=Preserved` 非授權標記。可攜版會把 `@ih-neo/computer-use-windows` 的 `worker.ps1` 複製到每個參照它的 bundled ESM chunk 旁（`resources/app/src/worker.ps1`）並列入收據；安裝程式要求這項檔案存在。完整發佈資產（免安裝 ZIP、安裝程式、`release-manifest.json`、`SHA256SUMS.txt`）可在可攜版建置完成後封裝；`--notes` 只填入既有的雜湊佔位符。

The installer reads its version from `apps/desktop/package.json` and accepts `x.y.z` or a semver prerelease. Artifact names keep the full version while the numeric Windows version resource uses `x.y.z.0`. The [Windows x64 stable release v0.2.2](releases/v0.2.2.md#english) uses `0.2.2.0`.

Setup is an **unrestricted in-place overlay upgrade**: it uses no old-version receipt or allowlist and accepts any existing I-Harness directory whose marker Owner and Location match (any Version/Layout/Payload, official or rebuilt build, modified files, downgrade or same-version reinstall). Build time derives only the current build's complete payload from the final portable receipt. Setup checks current-payload path types and locks, then overwrites every current-payload file and updates the marker, uninstaller, shortcut and registration; **it never deletes old, obsolete, unknown or personal files**. An interrupted `State=Updating` marker can be resumed safely with the same installer. Uninstall removes only the current build's registered payload files and leaves a non-authorizing `State=Preserved` marker when old or personal files remain. The portable copies the `@ih-neo/computer-use-windows` `worker.ps1` beside every bundled ESM chunk that references it (`resources/app/src/worker.ps1`) and records it in the receipt; Setup requires that file. After assembling a clean portable, package all release assets (portable ZIP, Setup, `release-manifest.json`, `SHA256SUMS.txt`) with the release script; `--notes` only fills existing checksum placeholders.

```powershell
node apps/desktop/scripts/release.mjs --portable .tmp/I-Harness --out .tmp/release-assets --notes docs/releases/v0.2.2.md
```

[安裝行為和隔離驗收 · Installation and verification](../apps/desktop/installer/README.md)

## 建置輸入 · Build inputs

舊的 Gateway 建置器已於 P6 移除，production 不再建置、複製或解析任何 Gateway 目錄。目前 **legacy runtime debt 為 0**、registry `entries` 為空、`debtCeiling` 為 0；`runtimeEntries`／`protocolAdapters` 為空，production 不註冊或載入任何 legacy 協議 adapter。`llm-openai` 已退役並列入 `retiredEntryIds`，與其餘直接入口（http-transport、image-validation、fs-lock、session-commit-log、credentials、coding-plans、settings、provider-runtime/file、llm-openai-compatible、llm-anthropic、llm-gemini、llm-bedrock）一樣不再由 production 載入。依 baseline 來源清單重算的歷史閉包仍列舊 `llm-openai` 加上舊 `llm-seam`、`core-session`、`http-transport`、`image-validation`、`token-meter` 共 **6 個 legacy 元件**，但那些只是保留的 baseline 原始碼／舊 gateway fixture，不是 production runtime 依賴；舊 gateway 檔案未刪除，僅保留為封存歷史或選擇性 legacy oracle，不再是 production 或建置前置條件。保留來源位於 `baseline/packages`，Neo 套件角色見[角色與依賴](neo-package-roles.md)。

P4 已完成 production provider runtime、provider CRUD／模型路由、憑證、Codex 訂閱、settings writer 與儲存層的 Neo 接線。P5 第一垂直切片新增獨立 `@ih-neo/model-wire` 與 `@ih-neo/model-openai-compatible`；Chat 的 profile runtime 與 direct route 已改用 Neo adapter，host 明確注入 `@ih-neo/http-transport` 的 `systemFetch`，adapter 不 fallback 到 global fetch。P5 第二個獨立協議移植新增 `@ih-neo/model-anthropic`（套件 **78**、workspace manifest **80**）：移植舊 `llm-anthropic` Messages 行為，只依賴 `model-wire` 並要求 host 注入 fetch；`model-wire` 補上共用 `ANTHROPIC_MAX_TOKENS_FALLBACK` 與 native producer witness helper／型別。P5 Messages production 接線已把 `@ih-neo/model-anthropic` 接入 `local-session` 的 profile builder 與 direct `messages` 路由（`model-runtime-host.mjs`／`model.mjs` 注入 host `systemFetch`，`context-reference.mjs` 的 Messages encoder 改用 Neo adapter）；舊 `llm-anthropic` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`，legacy debt 由 4 降至 **3**。P5 Gemini 獨立協議移植新增 `@ih-neo/model-gemini`（套件 **79**、workspace manifest **81**）：移植舊 `llm-gemini` 22 檔（21 個來源檔）的一般 API 行為，只依賴 `model-wire` 並要求 host 注入 fetch，具 15 組凍結 legacy oracle 向量與獨立 consumer／型別示例。**P5 Gemini production 接線已把 `@ih-neo/model-gemini` 接入 `local-session` 的 profile builder（`legacy-model-bridge.mjs` 只映射 `GeminiConfig` 欄位並注入 host `systemFetch`）與 direct `gemini` 路由（`model.mjs` 注入 `systemFetch`），`context-reference.mjs` 的 Gemini encoder 也改用 Neo adapter（只 prepare，不送出）；等待／重試 wrapper 留在 adapter 外。舊 `llm-gemini` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`，legacy debt 由 3 降至 **2**（Responses／Bedrock 待接線），舊 `llm-gemini` 不再由 production 載入。** `model-runtime` binding 與 `legacy-model-bridge` 的 waiting／retry wrapper 會在快照前轉送 `validateBeforeSnapshot`，native producer witness 仍 fail-closed。P5 Bedrock 獨立協議移植新增 `@ih-neo/model-bedrock`（套件 **80**、workspace manifest **82**）：移植舊 `llm-bedrock` 的 19 個 `src` 來源檔（20 檔含 manifest）ConverseStream 行為到 `model-wire`，使用真正 `@aws-sdk/client-bedrock-runtime` 3.1123.0（本機 pnpm store 快取、離線可安裝；測試可注入 fake runtime），無 global fetch fallback，具 11 組凍結 legacy oracle 向量與獨立 consumer／型別示例；**本輪未接線 production caller、未修改 `local-session`／bridge／legacy debt registry，debt 維持 2**（`llm-openai`、`llm-bedrock` 仍待接線）。舊 owned-terminal／passive-observation 私有 branding 依 `model-wire` 邊界省略，真實 SDK 路徑仍以 request-local extension 在實際 issue 前完成 generation reserve／confirm。Neo 自有 fs-lock／private-files 直接宣告 `koffi` 3.1.6，平台原生繫結由 optional packages 提供；codex-subscription 的純 JS `jose` 6.2.10 由 portable esbuild 打包，沒有新增 native external。**P5 Bedrock production 接線已完成：** `legacy-model-bridge.mjs` 只映射 Neo `BedrockConfig` 欄位（`model`／`providerId`／`executionIdentity`／`options`／`inputModalities`／`region`／`profile`／`runtimeOptions`）並以 `createBedrockClient` 使用真正 AWS SDK（絕不注入 host／global fetch）；direct `bedrock` 路由同樣由 Neo adapter 承接，`context-reference` 仍不提供 Bedrock reference encoder。`llm-bedrock` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`，registry／`debtCeiling` 為 **1**（僅 `llm-openai`），gateway transitive closure 為 **6 個舊元件**。`model-runtime` binding 追蹤 active／retired client 與 in-flight stream／rebuild，bounded dispose 只 destroy adapter 自有的真正 SDK（注入 caller runtime 永不 destroy）；`selectModel` facade 每次 stream／prepared stream 操作完成（normal／error／abort／重試完成）自動 finalize，active stream／prepare 的 `dispose()` 等待完成，後續操作以新 owner 重建而絕不重用已 disposed SDK；未串流 inspection／被 abandoned 的 handle 由下一次操作 evict 或冪等不可變 `dispose()` 回收；model-work（含 abort-before-launch／stage failure／no-runner）／workflows／automatic-summary／CLI／桌面 route-proof 與主要 session 路徑於背景工作完成、路由 proof 結束、取消或關閉時明確 dispose。舊 Responses adapter 與其 transitive 舊相依待後續移植，debt 必須下降，不能新增 registry 條目。**P5 Responses 獨立移植（尚未 production 接線；debt 1 不變）：** 新增 `@ih-neo/model-openai-responses`（套件 **80→81**、workspace manifest **82→83**），把舊 `llm-openai` 的 17 個 src 來源檔（18 檔含 manifest）行為移植到 `model-wire`：official OpenAI／DeepSeek／xAI／custom 路由、headers／body／messages／tools／image projection、reasoning／encrypted continuation、prompt cache／affinity、Codex subscription auth 每物理請求 resolver／authEpoch identity、SSE 折疊／usage／refusal／truncation／error、validation／measurement／cap 與安全 redaction／abort；只依賴 `model-wire`、要求 host 注入 fetch、不回退 global fetch。production 仍由 legacy `llm-openai` 承接 Responses，本輪未修改 `local-session`／bridge／registry；`check:boundaries` 0 違規、packages **83**、legacy debt **1**。`check:packages` 仍受已知上游 tar prepare 工具問題阻塞，定向獨立測試與 standalone consumer 案例不能替代整庫重跑成功。

The legacy gateway builder was removed in P6; production no longer builds, copies or resolves a Gateway directory. Current **legacy runtime debt is 0**, registry `entries` and `protocolAdapters` are empty, and `runtimeEntries` is empty: production loads no legacy protocol adapter. `llm-openai` is retired and listed in `retiredEntryIds`, as are all other former direct entries; old files in the gateway fixture or baseline are retained history, not production loads. Recomputing the historical baseline closure still lists the preserved old `llm-openai` plus legacy `llm-seam`, `core-session`, `http-transport`, `image-validation` and `token-meter` — **6 legacy source components** — solely as archived baseline/gateway-fixture history or optional legacy-oracle inputs; those files are not deleted and are not build prerequisites. See [package roles](neo-package-roles.md) for the full Neo ownership map.

The portable builder stages Electron, Node, the bundled Neo workers, `node-pty`, `koffi`, `@primno/dpapi`, `yaml`, `vscode-languageserver-protocol` and compiled `@ih-neo/typescript-check` directly. `portable-receipt.json` records empty `runtimeEntries` and `dependencies` with `runtimeBytes: 0`, and no `resources/gateway` is created. `openRuntime` keeps its optional legacy argument only for compatibility, ignores it, and never stats, realpaths or loads from a gateway directory.

以下 P5 段落保留為遷移歷史紀錄；目前建置與啟動以上方 P6 說明為準。 / The P5 migration paragraphs below are historical; the P6 build instructions above are current.

**P5 Responses production 接線（2026-12-17；debt 1→0）：** `@ih-neo/model-openai-responses` 已接入 `local-session`：`model.mjs` 的 direct `responses` 路由（`IH_NEO_PROTOCOL=responses`）以 host `systemFetch` 建構 `createOpenAIClient`，允許清單與順序維持 `chat, responses, messages, gemini, bedrock`（預設 `chat`）；`legacy-model-bridge.mjs` 的 profile builder 將 `openai-responses` 映射為 Neo config（`apiKey`／`baseUrl`／`model`／`providerId`／`executionIdentity`／`options`／`inputModalities`／`codexSubscription`／`resolveCodexAuth`／`promptCache`／`headers`／host-injected `fetch`），保留 runtime 建立的 Codex 訂閱 `resolveCodexAuth` callback 在每個物理請求與重複 prepared stream 即時解析 token／authEpoch／account，waiting／retry wrapper 維持在 adapter 外，`validateBeforeSnapshot` 與 `executionIdentity` getter 經 wrapper 保留；Responses adapter 沒有 `dispose`。`llm-openai` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`，即使舊 gateway fixture 仍存有模組，`runtime.load('llm-openai')` 也以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕。P6 起始清理已移除 active `closeLegacyHttpTransport` 路徑：`runtime-modules.mjs` 不再解析／載入 `@i-harness/http-transport`，CLI／Desktop 關閉只呼叫 Neo `closeSystemFetch()`；舊 `legacy-model-bridge.test.mjs` 的 legacy `llm-seam` 分類 oracle 改為僅在明確 `IH_LEGACY_ORACLE=1` 時執行。`model-wire` 的注入 HTTP abort 邊界保留平台 `DOMException` AbortError identity 供 core 取消辨識（自訂 reason 仍遮罩為固定安全錯誤）；舊 gateway 模組與 fixture 檔案保留但無 production caller，僅待 P6 清理。`check:boundaries` packages **83**、violations **0**、legacy debt **0**；新增 `local-session/test/neo-responses-wiring.test.mjs`，並以空目錄作為 fresh-like gateway 驗證 `ih-text-model`、`test/integration/subscription-cache`、Desktop package lifetime 與 local-session retired／Responses 測試不再需要舊 `@i-harness/*` 套件。

**P5 Responses production wiring (2026-12-17; debt 1→0):** `@ih-neo/model-openai-responses` now serves both direct `responses` (host `systemFetch`) and profile Responses through `legacy-model-bridge.mjs`, mapping the same config fields and retaining the runtime Codex `resolveCodexAuth` callback per physical attempt and repeated prepared stream, with waiting/retry wrappers outside the adapter and no Responses `dispose`. `llm-openai` is retired (`runtime.load` rejects it) and the registry debt ceiling is 0. The active `closeLegacyHttpTransport` path and old gateway transport loader were removed; CLI/Desktop shutdown only closes the Neo `systemFetch` singleton. Fresh-CI tests that previously imported old gateway packages now use Neo adapters with injected fetch/frozen vectors; the old `llm-seam` classification oracle runs only when `IH_LEGACY_ORACLE=1`. Old gateway/baseline files remain archived, not deleted, with no production caller (dormant P6 cleanup).

The first P5 vertical slice adds standalone `@ih-neo/model-wire` and `@ih-neo/model-openai-compatible`. Chat now uses the Neo adapter for both profile runtime and direct routes; the host explicitly injects Neo `http-transport` `systemFetch` and the adapter never falls back to global fetch. A second standalone protocol port adds `@ih-neo/model-anthropic` (packages **78**, workspace manifests **80**), porting the legacy Anthropic Messages behavior over `model-wire` with host-injected fetch only and shared fallback-budget and native-producer-witness helpers in `model-wire`. It is now wired into production for both the profile builder and direct `messages` route with host-injected `systemFetch`; `llm-anthropic` is retired from `runtimeEntries`/`protocolAdapters`. A standalone P5 Gemini port adds `@ih-neo/model-gemini` (packages **79**, workspace manifests **81**), porting the legacy 22-file ordinary Gemini API behavior over `model-wire` with host-injected fetch only (API-key Developer API scope, no Google subscription login/credential reuse/Antigravity quota routing). Gemini is now wired into production for the profile builder (mapping only `GeminiConfig` fields with host `systemFetch`), the direct `gemini` route and the context-reference Gemini encoder (prepare only, never sends); `llm-gemini` is retired from `runtimeEntries`/`protocolAdapters`, and debt is **2** (Responses and Bedrock remain legacy). A standalone P5 Bedrock port adds `@ih-neo/model-bedrock` (packages **80**, workspace manifests **82**), porting the legacy 19 source files (20 files including the manifest) of ConverseStream behavior over `model-wire` with the real `@aws-sdk/client-bedrock-runtime` 3.1123.0 dependency (offline-cached in the pnpm store, injectable fake runtime for tests) and no global fetch fallback. It freezes 11 legacy gateway oracle vectors and includes independent consumer and public type examples; **no production caller is wired in this round and `local-session`/bridge/legacy registry are unchanged, so debt remains 2** (`llm-openai` and `llm-bedrock` remain legacy). Legacy owned-terminal/passive-observation branding is deliberately omitted per the `model-wire` boundary; the real SDK path still reserves/confirms generation immediately before physical issue via a request-local extension. The `model-runtime` binding and bridge waiting/retry wrappers forward `validateBeforeSnapshot` before snapshotting so native producer-witness rejection survives every wrapper. Neo `fs-lock` and `private-files` declare `koffi` 3.1.6 with platform optional native packages; pure-JS `jose` 6.2.10 used by codex-subscription is bundled by portable esbuild, with no new native external. P5 Bedrock production wiring now maps only `BedrockConfig` fields in `legacy-model-bridge.mjs` and uses `@ih-neo/model-bedrock` for profiles and the direct `bedrock` route with the real AWS SDK (never host/global fetch). `llm-bedrock` is retired from `runtimeEntries`/`protocolAdapters`, `debtCeiling` is **1**, and the gateway transitive closure is **6 legacy components**. Binding tracks active/retired generations and in-flight streams, exposes immutable idempotent `dispose`, and waits for in-flight work before destroying owned SDKs; the selected facade auto-finalizes each stream/prepared stream and waits for active work before disposing, rebuilds a fresh owner instead of reusing a disposed client, and exposes idempotent `dispose()` for abandoned/inspected-only selections (also evicted by the next operation). Model-work (including abort-before-launch, stage failure and no-runner/duplicate paths), workflows, automatic summaries, CLI/desktop route-proof and early-error callers, and foreground sessions explicitly dispose route-proof/background/session owners. Only the Responses legacy adapter and its transitive dependencies remain for the next P5 migration. Debt may only decrease. **Standalone P5 Responses port (not yet wired to production; debt remains 1):** `@ih-neo/model-openai-responses` (packages **80→81**, workspace manifests **82→83**) ports the legacy 17-source-file (18 files including manifest) Responses behavior over `model-wire` for both API-key and account-bound Codex subscription requests, with mandatory host-injected fetch, per-physical-request `resolveCodexAuth` and authEpoch confirmation identity, per-client affinity, frozen legacy oracle vectors and hardened redaction/abort handling. Legacy `llm-openai` still serves production Responses; production wiring is a later round. A separate [lockfile](../scripts/gateway/pnpm-lock.yaml) pins the gateway's own dependencies and Chokidar patch. No earlier I-Harness installation is required.

公開樹只含上述所需的保留來源。過往開發文件裡的完整舊版盤點以當時的快照為準。舊版的測試和研究存檔保留在既有版本歷史。新測試使用自己建立的資料，另以[正規化模組摘要](../test/test-independence.test.mjs)檢查重複。

Some historical documents describe a larger development snapshot. The current source tree contains the selected components. The [test independence check](../test/test-independence.test.mjs) compares normalized digests without shipping the legacy tests.

[套件與公開入口](neo-package-roles.md) · [核准與隔離](sandbox-and-approval.md) · [Git 提案](git-proposals.md) · [第三方聲明](../THIRD_PARTY_NOTICES)

# 從原始碼建置 I-Harness · Build from source

一般使用者可直接[下載安裝程式或免安裝版](https://github.com/ivankwanpn/I-harness/releases/latest)。在 Git 簽出的倉庫根目錄，以 Windows x64 PowerShell 執行以下指令。部分檢查需要 `.git`。

For the desktop download, use [Releases](https://github.com/ivankwanpn/I-harness/releases/latest). Use Windows x64 PowerShell at the root of a Git checkout. The independence and source metadata checks need the Git index.

## 開發環境 · Prerequisites

- Git、[Node.js 24.22.3](https://nodejs.org/dist/v24.22.3/) 和 [pnpm 10.34.5](https://pnpm.io/10.x/installation)。
- 組裝 ZIP 內容需要完整的 Windows x64 Node.js 套件，`node.exe` 旁須有 `LICENSE`。首次安裝會下載 Electron 和依賴。
- Use a Windows x64 Node.js distribution with its original `LICENSE` beside `node.exe`. The first install downloads Electron and the locked dependencies.

```powershell
pnpm install --frozen-lockfile
pnpm build:gateway
$env:IH_NEO_RUNTIME = (Resolve-Path -LiteralPath .tmp/gateway).Path
pnpm neo:desktop
```

桌面和 CLI 都使用上面指定的 Gateway。開新終端機時需再設定環境變數。`pnpm build:gateway` 會建立 `.tmp/gateway`。如果該目錄已存在，可以直接重用。需要重建時，請給建置器一個尚不存在的目錄，例如 `pnpm build:gateway .tmp/next-gateway`，並更新環境變數。

The desktop and CLI use the same gateway. Set `IH_NEO_RUNTIME` again in a new terminal. Reuse the generated directory on subsequent launches. When rebuilding, supply an unused path, for example `pnpm build:gateway .tmp/next-gateway`, and point the variable at it. An existing directory is never replaced.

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
$env:IH_AUDIT_GATEWAY = $env:IH_NEO_RUNTIME
$env:IH_TEXT_MODEL_FIXTURE_GATEWAY = $env:IH_NEO_RUNTIME
node scripts/test-env.mjs node node_modules/vitest/vitest.mjs run --no-cache --minWorkers=1 --maxWorkers=1 test/test-independence.test.mjs test/check-boundaries.test.mjs audit/check-prompt-shape.test.mjs apps/desktop/test/setup-language.test.mjs apps/desktop/test/home-host.test.mjs apps/desktop/test/project-navigation.test.mjs packages/local-session/test/local-settings.test.mjs apps/desktop/test/portable-runtime.test.mjs apps/desktop/test/settings-preferences-controls.test.jsx packages/ih-text-model/test/subscription-shape.test.mjs packages/ih-text-model/test/subscription-replay.test.mjs packages/local-session/test/subscription-cold-replay.test.mjs apps/desktop/test/live-approval-policy.test.mjs
```

這組定向測試涵蓋套件邊界、舊測試獨立性、可攜版、設定、工具參數回放和核准切換。模型回應由本機測試端點提供。完整回歸另需 [WSL2、Linux Node.js 及指定專案相依項目](project-tests.md)。獨立消費者驗收請使用 `pnpm check:packages`，若使用 `IH_NEO_TEST_ROOT`，請選擇倉庫、Gateway 和發行程式外的本機暫存目錄。

These focused checks use local fixtures. They cover package boundaries, independent tests, portable packaging, settings, tool replay and approval changes. The full verification suite additionally needs [WSL2, a Linux Node.js binary and the selected project dependencies](project-tests.md). Use `pnpm check:packages` for separate npm consumer checks. If setting `IH_NEO_TEST_ROOT`, keep it outside the checkout, gateway and packaged app.

## 組裝可攜版 · Assemble the desktop

```powershell
pnpm local:portable --runtime "$env:IH_NEO_RUNTIME" --out .tmp/desktop
node scripts/test-env.mjs node audit/check-portable-editor.mjs .tmp/desktop
$env:IH_NEO_PANE_PORTABLE = (Resolve-Path -LiteralPath .tmp/desktop).Path
node scripts/test-env.mjs node node_modules/vitest/vitest.mjs run --no-cache --minWorkers=1 --maxWorkers=1 apps/desktop/test/desktop-home.test.mjs
Remove-Item Env:IH_NEO_PANE_PORTABLE
```

輸出到全新目錄。檢查 `portable-receipt.json` 中的版本、來源提交、檔名與雜湊。開啟 `.tmp/desktop/I-Harness.exe` 即可測試。請區分檔案清單摘要與 ZIP 本身的雜湊。

Use a fresh output directory. Inspect `portable-receipt.json` for the version, source commit and per-file hashes. Run `.tmp/desktop/I-Harness.exe` to try the packaged app. The payload digest and the SHA-256 of the downloadable ZIP refer to different bytes.

## 安裝程式 · Windows Setup

如需額外的使用者安裝程式，請在 Windows x64 安裝 NSIS 3，並使用乾淨 Git 提交建置的可攜版。驗收使用 NSIS 3.12。以 `--nsis` 指定其他位置的 `makensis.exe`。

To also build Setup, install NSIS 3 on Windows x64 and use a portable build from a clean commit. The release was tested with NSIS 3.12. Pass `--nsis` to select another path to `makensis.exe`.

```powershell
pnpm local:installer --app-dir .tmp/desktop --out-dir .tmp/release
```

[安裝行為和隔離驗收 · Installation and verification](../apps/desktop/installer/README.md)

## 建置輸入 · Build inputs

[Gateway 建置器](../scripts/gateway/build.mjs)從[主機列出的公開入口](../packages/local-session/src/runtime-modules.mjs)找出需要的元件。v0.2.0 使用 13 個直接入口（連同相依項目共 27 個 IH 元件），目前分支已由 Neo `@ih-neo/http-transport`、`@ih-neo/image-validation`、`@ih-neo/fs-lock` 與 `@ih-neo/session-commit-log` 取代直接 http-transport、image-validation、fs-lock 與 session-commit-log 呼叫，gateway 的 legacy debt 降至 5 項（舊協議 adapter 經舊 llm-seam 的 transitive 傳輸與解碼器仍待 P5 移除；`session-commit-log` 已由 local-session 靜態匯入，桌面主機、設定路由與 commit-log-journal caller 使用同一個 Neo 模組，舊入口已從註冊表移除；P4a 已移除舊 `credentials` 與 `coding-plans` 入口；P4b 第一部分已移除舊 `settings` 直接入口並把 settings 路徑與 llm 設定寫入切到 Neo `provider-config`；P4b 第二部分已移除舊 `provider-runtime/file` 直接入口，production provider／模型設定 runtime 改由 Neo `@ih-neo/model-runtime` 承接，五個舊協議 adapter 仍經 local-session host bridge 延遲載入。這些保留相依和桌面仍使用的呈現元件位於 `baseline/packages`。Neo `@ih-neo/fs-lock` 與 `@ih-neo/private-files` 都直接宣告 `koffi` 3.1.6，由各平台的選擇性原生套件提供原生繫結；`private-files` 只在 Windows 保護分支動態載入 koffi。P3 另外交付四個獨立的 Neo 套件：`@ih-neo/private-files`、`@ih-neo/credential-refs`（只依賴前者）、`@ih-neo/provider-config`（只依賴 `private-files`，自有 `settings.json` 的 `llm` 切片、CAS、未知欄位保留與 legacy tui fallback）與 `@ih-neo/codex-subscription`（依賴 `private-files`、`fs-lock`、`http-transport` 與固定 `jose` 6.2.10；保留 `management.json` v1 未知欄位與未修改的 `redemptions`，提供裝置登入、refresh 輪替、安全用量投影、登出撤銷與短效 `authorize()`，明確不移植 reset-card 兌換與舊 `models()` 目錄變更）。P4a 已把 `@ih-neo/credential-refs` 接線到 local-session 的 `catalog-transport.mjs`、`provider-settings.mjs`（移除專用金鑰）、`video-model.mjs` 與 `web-credentials.mjs`，並把 `@ih-neo/codex-subscription`（`createCodexManagement` 過渡別名）接線到 `coding-subscriptions.mjs`；舊 gateway `credentials` 與 `coding-plans` 入口不再由 production caller 請求或列入註冊表，debt 由 9 降至 7。P4b 第一部分再把 settings 路徑解析（`model.mjs`、`coding-subscriptions.mjs`、`video-model.mjs`、`web-credentials.mjs`）與 `provider-settings.mjs` 的 llm 讀寫（模型編輯、供應商移除及失敗回復）切到 Neo `provider-config`，舊 `settings` 直接入口退出 registry，debt 由 7 降至 6，再由 P4b 第二部分移除 `provider-runtime/file` 降至 5（餘下五個協議 adapter）；`@ih-neo/private-files` 已透過 provider-config、credential-refs 與 codex-subscription 參與 production 私有保存。gateway builder 從同一個 registry 展開；P4b 第二部分後 runtimeEntries 只剩五個舊協議 adapter。local-session 以 `model-runtime-host.mjs` 的 `createFileModelRuntime` 承接 provider CRUD／模型解析（共用 Neo Codex adapter，host 關閉時釋放），`legacy-model-bridge.mjs` 僅延遲載入五個已登記 adapter 並提供等價 waiting／retry wrapper；舊 `provider-runtime/file` 不再被 production 請求且 `load(**P4b 模型 runtime 核心（2026-12-17）：** 新增獨立套件 `@ih-neo/model-runtime`（packages 75、workspace manifest 77，含桌面與 CLI）；執行時只依賴 `@ih-neo/provider-config`、`@ih-neo/credential-refs`、`@ih-neo/codex-subscription`、`@ih-neo/fs-lock`，不含舊 `@i-harness/*` 依賴，protocol registry／probe／client builder 由 host 注入。已交付 `createModelRuntime`（純注入引擎）與 `createFileModelRuntime`（Neo settings／credentials／codex 帳號／檔案鎖 adapter）、provider CRUD、安全目錄、`resolveModel` binding／metadata／budget evidence、探索 memo 與測試；**P4b 第二部分已接線 production caller**：`local-session` 的 [model-runtime-host.mjs](../packages/local-session/src/model-runtime-host.mjs) 以 `createFileModelRuntime` 建立 Neo runtime，[legacy-model-bridge.mjs](../packages/local-session/src/legacy-model-bridge.mjs) 只延遲載入五個 legacy protocol adapter 並由 host 擁有 waiting／retry wrapper；`provider-runtime/file` 已退出 registry 並列入 retired id，legacy debt 為 5 項（五個協議 adapter，待 P5 移植）。`analyzeVideoAudio` 不在新介面，沿用既有 Neo `video-model.mjs`。桌面 portable worker 的 esbuild 會打包 `codex-subscription` 使用的純 JS `jose`，沒有新增 native external（`koffi` 與既有 external 維持不變）。

The [gateway builder](../scripts/gateway/build.mjs) followed 13 public entries to 27 IH components in `baseline/packages` for v0.2.0. On this branch Neo's `@ih-neo/http-transport`, `@ih-neo/image-validation`, `@ih-neo/fs-lock` and `@ih-neo/session-commit-log` have replaced direct http-transport, image-validation, fs-lock and session-commit-log calls, leaving 5 registered legacy entries for the gateway (the five protocol adapters after P4b part 2 removed legacy `provider-runtime/file`; P4b part 1 removed `settings`); the old protocol adapters' transitive transport and decoder through legacy `llm-seam` remain until P5. `local-session` statically imports `@ih-neo/session-commit-log`; the desktop hosts, settings targets and commit-log-journal callers consume the same Neo module, so the legacy `session-commit-log` entry has been removed from the registry. That directory also contains retained desktop presentation code and attribution. Neo's `@ih-neo/fs-lock` and `@ih-neo/private-files` each declare `koffi` 3.1.6 directly, with platform-specific optional native packages for the bindings; `private-files` imports koffi dynamically only in its Windows protection branch. P3 also delivers four standalone packages: `@ih-neo/private-files`, `@ih-neo/credential-refs` (depends only on the former), `@ih-neo/provider-config` (depends only on `private-files`; owns the `llm` slice of `settings.json`, CAS revisions, unknown-field preservation and the legacy tui fallback) and `@ih-neo/codex-subscription` (depends on `private-files`, `fs-lock`, `http-transport` and pinned `jose` 6.2.10; preserves `management.json` v1 unknown fields and untouched `redemptions`, and provides device login, refresh rotation, safe usage projection, sign-out revocation and a short-lived `authorize()` capability while intentionally omitting reset-card redemption and the legacy `models()` catalog mutation). P4a wires `@ih-neo/credential-refs` into local-session's catalog transport, provider-settings (dedicated-key removal), video transport and web credentials, and `@ih-neo/codex-subscription` (`createCodexManagement` transition alias) into coding subscriptions; the legacy `credentials` and `coding-plans` loads are gone and both entries were removed from the registry, reducing registered debt from 9 to 7. P4b part 1 then wires `@ih-neo/provider-config` into local-session: `provider-settings` uses `ProviderConfigStore` directly for observation, model edits, provider removal, rollback and legacy TUI fallback row removal, while `model`, `coding-subscriptions`, `video-model` and `web-credentials` only call static `resolveSettingsPath` (no disk read on import or resolution). The legacy `settings` entry is removed from the registry, reducing registered debt from 7 to 6, then P4b part 2 removed `provider-runtime/file` and reduced it to 5 (the five protocol adapters); `@ih-neo/private-files` now also participates in production persistence through provider-config, credential-refs and codex-subscription. New gateway builds follow the same five-entry registry (five legacy protocol adapters only). P4b part 2 wires local-session to Neo `@ih-neo/model-runtime` via `model-runtime-host.mjs` (shared per-host Neo Codex adapter closed with the host) and a narrow `legacy-model-bridge.mjs` that lazily loads only those five adapters and owns equivalent waiting/retry wrappers; provider CRUD, model edits/removal, defaults, discovery, modelDirectory and selectModel all use the Neo runtime, and `load( The portable worker esbuild bundles pure-JS `jose` used by codex-subscription; native externals stay unchanged (`koffi` and existing externals only). **P4b model-runtime core (2026-12-17):** a new standalone Neo package `@ih-neo/model-runtime` is delivered (packages 75, workspace manifests 77 including desktop and CLI). Its runtime dependencies are only `@ih-neo/provider-config`, `@ih-neo/credential-refs`, `@ih-neo/codex-subscription` and `@ih-neo/fs-lock`; it has no `@i-harness/*` dependency and receives its protocol registry, probes and client factory from the host. It owns provider CRUD through Neo CAS, safe directory projection, `resolveModel` binding/metadata/budget evidence, discovery memo and a file host adapter; `analyzeVideoAudio` is intentionally omitted in favor of Neo's existing `video-model.mjs`. **Production callers are wired in P4b part 2**: `local-session` uses `createFileModelRuntime` through `model-runtime-host.mjs`; `provider-runtime/file` is retired, debt is 5 (five protocol adapters pending P5), and only those adapters and their legacy `llm-seam`/`core-session`/`http-transport`/`image-validation`/`token-meter` transitive closure remain in the runtimeEntries graph. A separate [lockfile](../scripts/gateway/pnpm-lock.yaml) pins the gateway's dependencies and the Chokidar patch. No earlier I-Harness installation is required.

**P5 第一垂直切片（2026-12-17，獨立交付；debt 5 不變）：** 新增 `@ih-neo/model-wire` 與 `@ih-neo/model-openai-compatible`（Neo 套件數 75→77，workspace manifests 77→79）。前者提供無舊 `@i-harness/*` 依賴的共用 wire／prepared evidence／projection／注入 fetch 的 HTTP／SSE／error／route／waiting-retry helper，唯一 Neo 依賴 `image-validation`；後者移植舊 OpenAI-compatible Chat adapter 的 15 檔行為，只依賴 `model-wire`，要求 host 注入 fetch。兩者**尚未接入** gateway、local-session、model-runtime host 或 production caller，legacy debt registry 與 gateway 建置閉包本輪不變（仍為 5 個舊協議 adapter）；舊 gateway 建置與五個 legacy adapter 的 transitive 說明保留作目前 production 狀態。

P5 first vertical slice status (2026-12-17, independent delivery; debt remains 5): `@ih-neo/model-wire` and `@ih-neo/model-openai-compatible` are now standalone Neo packages (packages 75→77, workspace manifests 77→79). They are not wired into the gateway, local-session, model-runtime host, or production callers yet, and the legacy debt registry is unchanged at 5 protocol adapters. The gateway closure described above remains the current production build input.

公開樹只含上述所需的保留來源。過往開發文件裡的完整舊版盤點以當時的快照為準。舊版的測試和研究存檔保留在既有版本歷史。新測試使用自己建立的資料，另以[正規化模組摘要](../test/test-independence.test.mjs)檢查重複。

Some historical documents describe a larger development snapshot. The current source tree contains the selected components. The [test independence check](../test/test-independence.test.mjs) compares normalized digests without shipping the legacy tests.

[套件與公開入口](neo-package-roles.md) · [核准與隔離](sandbox-and-approval.md) · [Git 提案](git-proposals.md) · [第三方聲明](../THIRD_PARTY_NOTICES)

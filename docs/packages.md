# 獨立套件與掛載

Neo 在同一個倉庫開發各套件。每個 `packages/*` 目錄都有自己的公開入口、版本、依賴、測試與使用說明。源碼開發沿用本機 TypeScript；`pnpm pack` 會產生可由 Node 直接執行的 ESM 及 TypeScript 宣告，並把 `workspace:*` 轉為可安裝的版本。這批私有開發包使用 `0.1.0-dev.0`。[pnpm 的打包欄位](https://pnpm.io/10.x/package_json#publishconfig)

| 套件 | 提供的能力 |
|---|---|
| [workspace-runtime](../packages/workspace-runtime/README.md) | 工作區外 Linux 執行檔的內容釘選、ELF 身分及必要依賴的相容性判斷 |
| [web-documents](../packages/web-documents/README.md) | 從已授權的 UTF-8 回應擷取外部資料，保留原始與文字位置 |
| [output-retention](../packages/output-retention/README.md) | 以工作區及會話世代隔離輸出，提供雜湊、串流保存及 UTF-8 分頁 |
| [sandbox-policy](../packages/sandbox-policy/README.md) | 將核准的命令、工作區、執行環境及隔離限制與實際收據核對 |
| [process-input](../packages/process-input/README.md) | 綁定原工作輸入，處理逐筆確認、取消、EOF、重送及失效 |
| [code-retrieval](../packages/code-retrieval/README.md) | 離線索引與排序原始碼片段，保留檔案版本與位元組範圍 |
| [workspace-watch](../packages/workspace-watch/README.md) | 提供可釋放的檔案或目錄監看，偵測原子替換及通知遺失 |
| [session-diagnostics](../packages/session-diagnostics/README.md) | 以固定欄位產生可分享的本機會話狀態，不接觸檔案、憑證或網路。[使用方式](./session-diagnostics.md) |
| [tool-deadline](../packages/tool-deadline/README.md) | 個別已獲准的前景工具可宣告期限，觀察取消與 producer 返回。[桌面與接入契約](./foreground-tool-deadlines.md) |
| [tool-retry](../packages/tool-retry/README.md) | 對可重做且版本已核對的操作提供可取消的退避重試 |
| [token-meter](../packages/token-meter/README.md) | 核對協議提供的數值分項，依有來源的實報比較本筆偏差與可用的後續估算 |
| [contracts](../packages/contracts/README.md) | Neo 模型輸入、訊息角色、工具呼叫、圖片參照和公開結果 |
| [project-instructions](../packages/project-instructions/README.md) | 依目錄範圍和預算從注入的來源讀取工作區指引 |
| [session-relations](../packages/session-relations/README.md) | 將已驗證的來源、直接分支與唯讀審閱整理成可分頁的清單，不取得會話持有人權限 |
| [session-fork](../packages/session-fork/README.md) | 綁定已選歷史、原子出生、核對 writer 與遺失回覆後的承接 |
| [model-usage](../packages/model-usage/README.md) | 合併每次嘗試的用量、核對分母與快取命中率 |
| [package-host](../packages/package-host/README.md) | 相依服務掛載、取消、釋放及狀態事件 |
| [core](../packages/core/README.md) | 輸入入列、提交驅動的回合、取消與重播 |
| [commit-log-journal](../packages/commit-log-journal/README.md) | 將既有 commit-log 的讀取與寫入介面接到會話引擎 |
| [git-workspace](../packages/git-workspace/README.md) | Git 快照、提案與交付 |
| [history-context](../packages/history-context/README.md) | 上下文選取、歷史找回與[已保存工具結果的分頁和搜尋](./recorded-outputs.md) |
| [compaction](../packages/compaction/README.md) | 依模型容量決定壓縮門檻與近期保留量，在工具配對平衡的訊息邊界切分，裁減大型工具結果並核對可重用或增量的摘要紀錄 |
| [ih-text-model](../packages/ih-text-model/README.md) | 在 IH 協定 client 與 Neo 模型輸入之間轉換 |
| [workspace-tools](../packages/workspace-tools/README.md) | 工作區檔案讀取與搜尋 |
| [workspace-checks](../packages/workspace-checks/README.md) | E1/E3 實驗性、明確不隔離的普通工作區固定檢查執行器：操作者撰寫目錄、逐次人工核准、有界輸出與程序樹終止收據；零 runtime 依賴，Desktop 預設停用，只有顯式啟動設定 + 主程序原生逐次確認才啟用 |
| [proposal-verifier](../packages/proposal-verifier/README.md) | 在 Linux 或 WSL2 隔離提交內的測試、Node 指令與 sh 命令，核對環境、程序和輸出收據 |
| [test-catalog](../packages/test-catalog/README.md) | 從提交中的套件清單辨識可執行的測試指令與依賴輸入 |
| [test-artifacts](../packages/test-artifacts/README.md) | 將原始 Git 內容與已準備的依賴分別封存，保存版本和雜湊 |
| [local-session](../packages/local-session/README.md) | 組裝本機會話、所選模型和工具套件 |
| [computer-use](../packages/computer-use/README.md) | 實驗性 computer-use 政策核心：提供者登錄、同意簿記、政策與座標決策、注入 port 的 façade；不含原生 OS 驅動、工具、REPL、UI 或截圖管線 |
| [computer-use-host](../packages/computer-use-host/README.md) | 實驗性可注入主機邊界與受閘控 SessionTool 套件（fake-port tested only）：FIFO session、主機簽發 token、fail-closed 鎖定／同意／輸入閘門、五個工具中繼資料；無原生 OS 驅動、無 production 接線，工具未由實際 workspace／desktop 提供 |
| [computer-use-windows](../packages/computer-use-windows/README.md) | 實驗性 Windows native computer-use provider：預設嚴格唯讀（應用／視窗探索、動態鎖定探測、視窗 AX 快照與 PNG 截圖）；`allowInput:true` 才另有受閘控系統輸入，runtime 永不啟用；無啟動／啟用／貼上；僅明確 opt-in CLI ask 與 Desktop 工作區擴充經 runtime lazy 使用（不開啟 `allowInput`，接上 runtime 有界記憶體 `saveAttachment` sink 以支援 getScreenshot 經信任 publisher 發佈） |
| [computer-use-runtime](../packages/computer-use-runtime/README.md) | 實驗性唯讀 computer-use runtime 組裝：固定 `allowSystemInput:false`、lazy Windows 唯讀 provider + 有界記憶體截圖 sink、`nativeFactory` 接縫、per-application presenter 政策、`cua_observe` 七個唯讀 action（含 `getScreenshot` 經 `bindImagePublisher` 發佈為模型圖片）；未綁定或失敗 sanitized fail closed；CLI 每次會話授權、Desktop 預設關閉的工作區擴充與每工作區持久授權；無輸入工具 |
| [usage-pricing](../packages/usage-pricing/README.md) | 按明確價目、模型、會話和幣別核對可估算金額 |
| [session-todos](../packages/session-todos/README.md) | 有順序、版本及重送收據的會話待辦 |
| [project-skills](../packages/project-skills/README.md) | 從工作區或 Git 提案列出專案技能並開啟所選版本 |
| [typescript-check](../packages/typescript-check/README.md) | 檢查選定提交的型別、查找引用與預覽符號重新命名 |
| [workspace-memory](../packages/workspace-memory/README.md) | 明確新增、搜尋和條件更新工作區筆記 |
| [session-goal](../packages/session-goal/README.md) | 使用者設定的會話目標、狀態轉移及完成依據 |
| [tool-discovery](../packages/tool-discovery/README.md) | 在該回合可用的工具中查詢，於下一個模型步驟提供所選工具描述 |
| [ptc-protocol](../packages/ptc-protocol/README.md) | 主機仲介程式化工具呼叫的共用契約：版本化嚴格 JSON frames、具名工具 descriptor 與封閉預設 schema、guest SDK 原始碼產生器、逐呼叫授權與 drain／cancel／revoke 的純 broker，以及無執行的 replay 投影。本身不含 runtime、sandbox 或模型工具 |
| [ptc-quickjs](../packages/ptc-quickjs/README.md) | 以每次執行獨立的 Node worker thread 與 QuickJS-ng WebAssembly context 執行 guest 程式；工具呼叫只經 `@ih-neo/ptc-protocol` broker，含 wall／記憶體／協議限制及取消清理。屬 opt-in 能力限制 runtime，不是獨立 OS 安全邊界；無預設模型工具或 UI 接線 |

### Computer Use 政策核心（實驗性，僅邊界）

`@ih-neo/computer-use` 是從 DSH computer-use 設計取回並由 Neo 維護的 Node 政策核心，屬於衍生作品；DSH 的著作權與 MIT 授權全文原樣保留於 [LICENSE-DSH](../packages/computer-use/LICENSE-DSH)，取回的原始目錄沒有另附獨立 `LICENSE`。它是本倉庫的獨立套件，`@ih-neo/local-session` 直接相依並在公開入口靜態重新匯出 `createCua`、`createComputerUseRegistry`、`createConsentPort`、`ConsentStore`、座標與輸入政策等符號。這是 host 契約邊界，**不表示已具備桌面自動化**：匯入不會註冊 provider，也不會新增工具、REPL、核准 UI、設定頁或截圖管線；既有桌面／CLI 會話行為不變。

CLI 現在提供一個真正呼叫核心與主機邊界的狀態命令：`ih-neo computer-use status [--json]`（[apps/cli/src/computer-use.mjs](../apps/cli/src/computer-use.mjs)）。它透過 `local-session` 重新匯出的 `createComputerUseRegistry()` 建立全新的獨佔 provider 槽位（目前必定未註冊），呼叫 `normalizeInputGap()` 取得純決策預設值，並實際呼叫 `createComputerUseHost()`（無 provider）與 `createComputerUseToolPackage({ host })`，確認工具套件因缺少 provider／presenter 而不提供，最後 `await host.dispose()`。輸出固定包含 `hostAvailable: true`、`providerAvailable: false`、`presenterAvailable: false`、`toolPackageOffered: false`、`experimental: true`、`nativeProvider: false`、`registeredProvider: null`、`toolsEnabled: false`、`replEnabled: false`、`uiEnabled: false`、`automationAvailable: false` 與預設輸入間隔。命令不需要工作區、Gateway 或 runtime 環境，不註冊提供者、不建立 session、不載入 native provider、不執行任何 OS 呼叫；host 工廠與工具閘控確實被呼叫而保留在 CLI 輸出程式碼中。這只證明邊界可被呼叫與拒絕；此狀態命令本身仍沒有桌面自動化或 production 工具接線（本輪另加明確 opt-in 的唯讀 CLI ask 路徑，見下）。CLI 驗收見 [computer-use.test.mjs](../apps/cli/test/computer-use.test.mjs)。

目前**只有實驗性 Windows provider**（`@ih-neo/computer-use-windows`，見下）：預設嚴格唯讀，可探索應用／視窗、讀取視窗 AX 快照、擷取 PNG 截圖與動態探測鎖定狀態（`systemInput:false`、`keyboard:[]`、`appLevelAccessibility:false`）；`allowInput:true` 才額外提供受閘控、僅系統路徑的輸入、UIA 元素操作、show／activate 與 held-input 正常釋放（`toggleMouse`／`sendKeyEvent` 只在 provider 層；模型 `cua_control` 不暴露）。唯讀 runtime 永不傳 `allowInput`；只有獨立的受控 runtime／CLI ask `--computer-use control`／Desktop「電腦使用 · 受控操作」（需先啟用唯讀，獨立 grants-control、預設關閉）才會 lazy 建立 input-enabled provider。模型控制只經 `cua_control` 單一動作（activate／show／click／drag／mouseMove／scroll／typeText／pressKey／invoke／performAction／setValue／selectText），全部 `confirmEachCall`、無 always-allow；輸入固定系統路徑，另有每會話系統同意及以真實 `getInputActivity` 取樣的 quiet gate。唯讀與控制 runtime 都共用有界記憶體 screenshot sink→`publishToolImages`→`ToolOutput.images`；截圖在 vision 模型路由才是 pixels，純文字路由只收參照。**仍沒有完整原生 macOS provider、模型 REPL、launchApp、paste、Desktop 人工截圖縮圖預覽；production Desktop/CLI 控制流程由 fake native／clock 驗證；原生 provider 的真實自有 fixture foreground SendInput smoke 已明確實跑通過（包括 held toggleMouse／sendKeyEvent、活動取樣與清理），第三方應用及完整 Electron GUI 控制仍未實機驗證。** 直接使用核心 API 的呼叫者必須自行注入 `NativeCuaPort`、`CuaConsent`／核准介面、`ConsentStore` 持久化、政策，以及 `beforeInput` 輸入閘門與 `requestSystemInput` 首次系統輸入同意；後兩者在核心 API 是選填，未提供時預設放行。AX 快照只追蹤 app handle 層級的元素 ID、並行 `toggleMouse`／首次系統輸入未序列化、`sessionLocked: null` 不拒絕等已確認限制見 [套件 README](../packages/computer-use/README.md#安全與已知限制必讀)。`computer-use-host` 邊界以 fake port 驗證並補上上述主機責任；其 production 組裝由 `computer-use-runtime` 在明確 opt-in 的 CLI ask 與 Desktop 工作區擴充提供。驗收：[核心套件入口測試](../packages/computer-use/test/entrypoints.test.mjs)、[local-session 公開邊界測試](../packages/local-session/test/computer-use-public.test.mjs)、[host 測試](../packages/computer-use-host/test/host.test.mjs)、[Windows provider 測試](../packages/computer-use-windows/README.md)與 [runtime 測試](../packages/computer-use-runtime/test/runtime.test.mjs)。

### Computer Use host／tool 邊界與 Windows native provider（實驗性）

`@ih-neo/computer-use-host` 是新的獨立 TypeScript 套件，包裹政策核心並提供 `createComputerUseHost` 與 `createComputerUseToolPackage`。主機注入 `NativeCuaPort`（可含 `dispose()`）、operator presenter、`ConsentStore`、`inputGate`、預設 `false` 的 `allowSystemInput` 與 `maxClickHoldMs`；沒有 native 時 `providerAvailable: false` 且建立／狀態／能力回報零 native 呼叫。Host 補上核心缺少的主機責任：每 session 完整 facade FIFO 佇列（同意、觀察與動作不交錯）、只取消未開始工作、永遠提供 input gate（缺少／拋錯／未知結果皆 `INPUT_GAP_TIMEOUT`）、缺 application presenter 時 fail-closed、同意回答嚴格驗證且只記錄合法結果、防禦性 selector／scope 複本、`sessionLocked !== false` 一律鎖定並於每次操作重查、`typeText`／`paste`／`scroll` 依 DSH Windows 語意強制走系統輸入政策與核准、原生 dispatch 進入後拋錯或畸形結果一律 `TOOL_EXECUTION_OUTCOME_UNKNOWN`、session 專屬不透明 app／window token（上限 256）、關閉移除 session grants（不動 delegated root grants）、冪等 close 與只呼叫一次 `native.dispose()` 的 drain dispose。工具套件只有五個結構相容 `SessionTool` 中繼資料：`cua_observe`（read、無 confirm）、`cua_click`／`cua_type_text`／`cua_press_key`／`cua_scroll`（execute、`confirmEachCall:true`），全部 `requiresLiveAdmission:true`、無 `timeoutMs`、無 `requiredApprovalPolicy`；手動嚴格參數驗證，截圖只回 `{attachment,width,height}`，不內嵌像素或 `inline`，工具處理器永不拋出。`mount` 惰性建立 session map，`scope.onDispose` 只關自己的 session，不呼叫 host dispose；remount 不繼承。套件自身以 in-process fake `NativeCuaPort` 驗證（57 個測試／4 檔）；本身仍無原生驅動，production 由 `computer-use-runtime` 在明確 opt-in 的 CLI ask 與 Desktop 工作區擴充中注入唯讀 Windows provider 與 presenter，僅提供 `cua_observe`（含經 publisher 發佈的 `getScreenshot`），不提供輸入工具，CLI `computer-use status` 仍回報未啟用。 已知限制（例如 abort 不取消已開始工作、無 deadline、provider 非鎖定能力被視為靜態、native dispose 失敗後不可重試）詳見 [套件 README](../packages/computer-use-host/README.md#安全與已知限制必讀)。驗收：[host](../packages/computer-use-host/test/host.test.mjs)、[tools](../packages/computer-use-host/test/tools.test.mjs)、[mount](../packages/computer-use-host/test/mount.test.mjs)、[entrypoints](../packages/computer-use-host/test/entrypoints.test.mjs)。

同一輪另有獨立的 `@ih-neo/computer-use-windows`（`createWindowsNativeCuaPort`）：實驗性 Windows native provider，以有界 PowerShell worker 提供應用／視窗探索、視窗 AX 快照、PNG 截圖（PNG 位元組由主機附件 sink 接收，套件本身不寫檔）與動態鎖定探測；**預設嚴格唯讀**（`systemInput:false`、`keyboard:[]`、`appLevelAccessibility:false`），`allowInput:true` 才額外宣告受閘控、僅系統路徑的輸入，無啟動、啟用、前景切換、貼上或剪貼簿。factory 同步且首次操作才啟動 worker，非 Windows 操作以 `WINDOWS_ONLY` 拒絕；套件有自身 README／測試（fake worker、entrypoints、真實唯讀 smoke 與 opt-in 輸入測試，依 provider 回報略過）。Windows provider 只由 `computer-use-runtime` 在明確 opt-in 的 CLI ask `--computer-use read` 或 Desktop 工作區擴充（預設關閉）中 lazy 建立，固定唯讀、不開 `allowInput`，但會接上 runtime 有界記憶體 sink 以接收已驗證 PNG，再由 host 的 `publishToolImages` 信任 publisher 發佈；`local-session`、`computer-use-host` 自身不自動建立 provider，CLI `computer-use status` 仍只建立無 provider 的探測 host 並回報 `toolsEnabled:false`／`automationAvailable:false`；goal、ACP、未帶 flag 的 ask 與其他命令仍未接線。

### Computer Use 唯讀 runtime 與明確 opt-in 的 CLI ask（實驗性）

`@ih-neo/computer-use-runtime` 是獨立 TypeScript 套件，只透過三個公開入口相依：`@ih-neo/computer-use`、`@ih-neo/computer-use-host`、`@ih-neo/computer-use-windows`（另用 Node 內建 `node:async_hooks`／`node:crypto`）。`createReadOnlyComputerUseRuntime({ native?, nativeFactory?, presentApplicationAccess })` 同步建立：驗證選項（`native` 與 `nativeFactory` 互斥）、host 固定 `allowSystemInput:false`、沒有 `requestSystemInput`／input-gate 放行覆寫、selector 只轉成 sanitized `{name, executablePaths}` 交給 presenter，只有精確 `true` 對應核心 `allow`（`remember:false`）；`remember` 永遠 false，沒有 "Always allow"，不保存跨程序授權；`revoke()` 只刪 host 記憶體 session grants，`close()` 冪等、先清 publisher 與未發佈 capture，再 drain 並呼叫 native `dispose()` 恰好一次。省略 `native`／`nativeFactory` 時 lazy 建立 `createWindowsNativeCuaPort({ saveAttachment: runtimeSink })`：建構、mount 或直接 close 都不啟動 PowerShell，第一個 native 操作才建立 provider；固定唯讀不開 `allowInput`。`nativeFactory(saveAttachment)` 是延遲呼叫的測試／自訂唯讀 port 接縫，回傳的 native 必須在 `screenshot` 呼叫 sink 並回傳其 opaque id，否則 getScreenshot fail closed。runtime 的 `ScreenshotCapturePipeline` 只暫留記憶體（單張 ≤10 MiB、邊長 ≤8192、像素 ≤16,777,216、每 session 待發佈 ≤1、runtime 待發佈 ≤8 張／32 MiB、TTL 60 秒），sink 只接受 active `getScreenshot` async context，寫入隨機 opaque id `cua-shot-<hex>`，每次工具呼叫 `finally`、TTL 與 close 清除；provider 與 runtime 都不寫磁碟。`toolPackage` 只廣告 `cua_observe`（`effect:'read'`、`requiresLiveAdmission:true`、無 confirm／deadline／approval override），action enum 與 `READ_ONLY_OBSERVE_ACTIONS` 同為七個：`getCapabilities`、`listApps`、`findApps`、`getApp`、`listWindows`、`getAccessibilityTree`、`getScreenshot`。執行時非 `cua_observe`（含四個輸入工具）在 session／native 前回 `CUA_UNKNOWN_TOOL`；`getScreenshot` 在未 `bindImagePublisher(publisher)`、已 close 或無有效 session context 時於 host／native 前回 sanitized `CUA_SCREENSHOT_PUBLISH_UNAVAILABLE`／`CUA_INVALID_CONTEXT`。成功時 host 回 `{attachment,width,height}` JSON，runtime 只接受本次呼叫 sink 產生且 session 相符的 capture，呼叫 publisher 恰好一次（`(sessionId, [{mediaType:'image/png', bytes}], signal)`），重驗回傳恰好一個 `InputImage`（sha256 等於捕獲 PNG、mediaType png、bytes／寬高一致、欄位與 name 合法），成功回 `{content:<原始 JSON>, images:[frozen ref]}`；任何 publisher 失敗／畸形／native 錯誤／偽造 attachment 都轉 sanitized `CUA_SCREENSHOT_PUBLISH_FAILED` 或 host sanitized code，不附圖片、不洩漏 bytes／秘密／base64。JSON content 與 journal 只有 attachment id 與尺寸，沒有 PNG/base64；vision 模型路由下一步收到圖片，純文字路由只收 bounded 圖片參照。runtime 不暴露 host／native，沒有輸入、啟動、啟用、貼上、拖曳工具。

CLI 的明確 flag 路徑是 one-shot `ih-neo ask --workspace . --computer-use read "..."`（[apps/cli/src/cli.mjs](../apps/cli/src/cli.mjs)、[apps/cli/src/ask/computer-use.mjs](../apps/cli/src/ask/computer-use.mjs)）。flag 是唯一 CLI 開關；未帶 flag 時 `prepareAskComputerUse` 立即回傳 undefined，不檢查 TTY、不載入 runtime／host／core／Windows、不建立 provider、不傳任何 `toolPackages` 給 `localWorkspace`。只接受 `ask` 的 `read`；其他模式／命令／缺值在 workspace 工作前以 `INVALID_ARGUMENT` 加 CLI help 拒絕。`read` 要求 `stdin.isTTY === true` 且 `stderr.isTTY === true`，否則在 workspace 狀態、模型工作或提示前以 `COMPUTER_USE_TTY_REQUIRED` fail-closed。通過後建立 runtime，`prepareAskComputerUse` 回傳 `{mode, runtime, toolPackages, bindWorkspace(ws), close()}`；`cli.mjs` 在 `localWorkspace` 成功後、dispatch 前呼叫 `computerUse.bindWorkspace(ws)` 綁定 `ws.publishToolImages`，finally 一定 `await runtime.close()` 清除 publisher／capture 並 dispose native 恰好一次（原工作失敗時不讓清理錯誤覆蓋）。stderr 提示明載 `no input tools; screenshots may be sent to the model. Screen contents may be sensitive.`；終端應用同意提示先警告截圖可能送給模型與敏感內容，再列 sanitized 應用名稱與 executable paths；只提供 `[y/N]`，只有 `y`／`yes`（不分大小寫）允許本次 ask 會話；空白、其他文字、EOF、介面關閉、串流錯誤、Ctrl+C、question reject 或建立介面失敗一律拒絕。同一 ask 會話同一應用允許後重用記憶體 session grant；拒絕不記錄、下次再問；無 always-allow、無持久授權、無核准卡 UI；`--json`／`--stream-json` stdout 保持乾淨。`prepareAskComputerUse` 亦接受 `nativeFactory` 接縫供測試。

**Desktop 工作區擴充（預設關閉）：** `createDesktopHost` 為每個工作區建立 `createDesktopComputerUse({workspace, home, emit, native?, nativeFactory?, grantsPath?})`（[apps/desktop/src/computer-use.mjs](../apps/desktop/src/computer-use.mjs)，內部用 `createDesktopComputerUseRuntime`），把帶 `defaultEnabled:false`、label「電腦使用 · 唯讀觀察與截圖」與截圖警告 description 的過濾後 `toolPackage` 放進 `localWorkspace({toolPackages})`；`localWorkspace` 成功後立即 `computerUse.bindWorkspace(ws)` 綁定 `ws.publishToolImages` 為 publisher，關閉時 runtime `close()` 清除綁定與 capture。`workspaceExtensions` 尊重額外工具 `defaultEnabled:false` 與 `label`／`description`，既有「設定 → 工作區工具」預設未勾選、無新設定頁；CLI ask 套件標記 `workspaceExtension:false` 不受偏好過濾。啟用後下一次執行才提供 `cua_observe` 七個唯讀 action（含 `getScreenshot`）；沒有輸入或 execute 工具，模型未呼叫工具前不啟動 native。`getApp` 首次讀取新應用時 host 以 `computer-use/pending` 送往作用中 renderer；`ComputerUseConsent.jsx` 標題與內文明載唯讀觀察與截圖、截圖傳送給模型且可能含敏感畫面內容、仍不能點擊／輸入／啟動／切換應用，提供允許此次會話／一律允許／拒絕／一律拒絕／取消。`computer-use/answer` 只接受仍待決且 `requestId`／`sessionId` 相符的答案，受主程序 allowlist 與 active visit pinning 限制；提示可重播，主機關閉立即取消待決提示並 drain runtime。always allow／always deny 只寫入每工作區版本化 grant 檔 `<stateRoot>/computer-use/<workspace key>/grants.json`（同目錄暫存、fsync、原子 rename；嚴格驗證，損壞／未知版本忽略全部已保存決定並重問；保存成功才回 `remember:true`，失敗時 allow-always 降級本次會話、deny-always 降級當次拒絕）；授權僅含應用授權 id、顯示名稱與 AUMID／executable 屬性，不跨工作區共享；停用擴充會 `revoke()` 記憶體會話授權。goal、ACP、其他 CLI 命令與未帶 flag 的 ask 仍未接線；Windows provider 的 `sessionLocked` 必須精確為 false 才能開 session，鎖定或未知由 host 拒絕（`SESSION_LOCKED`），沒有 macOS provider。模型路由若支援圖片輸入會收到工具結果文字加 PNG；純文字路由只收 bounded 圖片參照。Desktop transcript 與 journal 不含 raw PNG／base64，但 Desktop 目前沒有人工工具截圖縮圖預覽（需跨 view／工具元件／媒體 RPC，尚未實作）。

驗收：`computer-use-runtime` **32 個 Vitest 測試／6 檔**（[runtime](../packages/computer-use-runtime/test/runtime.test.mjs)、[lazy native](../packages/computer-use-runtime/test/lazy-native.test.mjs)、[persistent Desktop runtime](../packages/computer-use-runtime/test/persistent-runtime.test.mjs)、[entrypoints／fresh Node](../packages/computer-use-runtime/test/entrypoints.test.mjs)、[screenshot 閉環](../packages/computer-use-runtime/test/screenshot.test.mjs)、[screenshot store 上限／TTL](../packages/computer-use-runtime/test/screenshots.test.mjs)），全部 in-process fake、注入 presenter 與 fake publisher，無 OS 呼叫；CLI [computer-use-ask.test.mjs](../apps/cli/test/computer-use-ask.test.mjs) 14 個測試（含 `bindWorkspace`、關閉清除，以及真實 `localWorkspace`＋`publishToolImages` 的截圖閉環：journal 保存 refs、image store 可載回原 PNG、模型 wire 收到原始文字＋PNG image）與 [computer-use.test.mjs](../apps/cli/test/computer-use.test.mjs) 3 個維持通過；Desktop [computer-use.test.mjs](../apps/desktop/test/computer-use.test.mjs) 5 個（含 bindWorkspace 與 screenshot publisher）、[computer-use-consent.test.jsx](../apps/desktop/test/computer-use-consent.test.jsx) 3 個、`settings-preferences-controls.test.jsx` 44 個通過。獨立 consumer 與型別示例已同步更新 `standalone-consumer.mjs` 與 `probe-independent-packages.mjs`（完整 `check:packages` 未重跑）。詳細安全限制見 [runtime README](../packages/computer-use-runtime/README.md#安全與已知限制必讀)。

### Computer Use 受控操作（第四輪，Desktop 受控 opt-in 與核准）

`@ih-neo/computer-use-runtime` 新增 `createDesktopControlledComputerUseRuntime({native?, nativeFactory?, grants, presentApplicationDecision, presentSystemInputDecision})`：host 以 `allowSystemInput:true`、quiet-input gate 與系統輸入 presenter 組裝，回傳 `{enabled:true, mode:'control', toolPackage, bindImagePublisher, getCapabilities, getGrantStatus, revoke, close}`；`grants` 可由呼叫者指定獨立檔案，系統決定只接受 `granted`／`denied`／`dismissed` 且絕不持久化。Desktop `computer-use-control` toolPackage 只含 `cua_observe`（唯讀、含截圖）與 `cua_control`（execute、`confirmEachCall:true`），metadata 為 `defaultEnabled:false`、`requires:['computer-use']`、`supersedes:['computer-use']`、`internal:{supersedes:'computer-use'}`；`cua_control` 封閉動作集合為 activate／show／click／drag／mouseMove／scroll／typeText／pressKey／invoke／performAction／setValue／selectText，無 launch／toggleMouse／sendKeyEvent／paste／useSystemInput。

`local-session` 的 `workspaceExtensions` 將額外套件的 `requires`、`defaultEnabled`、`supersedes`（接受 top-level 或 `internal.supersedes`）傳入目錄與視圖；`localWorkspace` 在啟用套件 supersede 另一個已啟用套件時只掛載前者，並移除僅屬目錄的 `requires` 連結以免 package-host 把被取代套件當成服務依賴。Desktop `createDesktopHost` 各自建立唯讀與控制服務（共用 `createComputerUseBroker`）、分別放入 `grants.json` 與 `grants-control.json`，把兩個 toolPackage 交給 `localWorkspace`，並綁定兩個 `ws.publishToolImages`；停用控制或唯讀時 `revoke()` 對應 runtime，關閉時兩個 runtime 都 drain／dispose（`computerUseControlNative`／`computerUseControlNativeFactory`／`computerUseControlGrantsPath` 為測試接縫）。`cua_control` 在 `full-access` 仍走人工逐次核准，不取得全機自動允許。

共用 broker 新增 `requestSystemDecision(request)->granted|denied|dismissed`，pending item 為 `kind:'application'|'system-input'`；應用提示保留 allow／allow-always／deny／deny-always／dismissed，控制應用提示帶 `mode:'control'`／`readOnly:false`，系統輸入只接受三種字面值。`ComputerUseConsent.jsx` 為系統提示顯示「允許模型在這段會話中控制滑鼠和鍵盤嗎？」及三個會話按鈕，控制應用提示顯示更強的截圖與控制警告；`ToolApproval.jsx` 為 `cua_control` 顯示動作、opaque 代碼、目標、文字／值／按鍵（截斷、轉義）與只限本次的允許／拒絕。`ExtensionSettings.jsx` 的控制項目說明需切換核準模式（例如 `ask-changes`）且每次仍會確認，唯讀觀察在 `scoped` 即可使用。驗收：[computer-use-control.test.mjs](../apps/desktop/test/computer-use-control.test.mjs) 7、[computer-use-tool-approval.test.jsx](../apps/desktop/test/computer-use-tool-approval.test.jsx) 3、[computer-use-consent.test.jsx](../apps/desktop/test/computer-use-consent.test.jsx) 8、[settings-preferences-controls.test.jsx](../apps/desktop/test/settings-preferences-controls.test.jsx) 45、[workspace-extensions.test.mjs](../packages/local-session/test/workspace-extensions.test.mjs) 3 通過；runtime／host／CLI 測試由各自套件覆蓋。

## 新功能的使用入口

在同一份 141 檔案的測試提案上，Windows Dev 和同源可攜版都定位到相同的 TS2322。一般提問在型別檢查結束前得到回答，檢閱新提交時會重新比對收據。另用 Neo 自己的提交核對兩個發行形態，皆檢查 47 個專案檔案，156 個實際讀入的相依檔案摘要一致。[實機、獨立安裝及測試來源紀錄](evidence/independent-features-2026-12-04.json)

設定的「用量統計」在每個模型及會話旁顯示可估算的費用。「編輯模型價目」可選擇供應商設定、協議、模型及幣別，填寫每百萬 token 的單價。歷史按目前價目回算。訂閱費與缺少費率的嘗試各有自己的狀態。CLI 的 `usage --json` 與 `usage --all-sessions --json` 讀取同一份價目和用量收據。[用量統計](prompt-cache.md)

從「工具」開啟待辦清單、專案技能、工作區筆記或會話目標。技能可指定專案相對目錄，本文依選定的來源版本讀取。筆記由使用者新增、修改與刪除。使用者可先儲存目標，再明確開始、暫停與恢復持續工作。重新開啟只顯示原狀態。[工作順序、核準及用量](goal-continuation.md)

模型預設以 `tool_search` 查找按需載入的功能，並用 `get_tool_details` 唯讀查看目前受權 deferred 工具的完整公開 schema；`search_tools` 是主機以 `toolDiscoveryProfile: 'mcp'` 選用的 profile alias，不會與 `tool_search` 同時廣告。舊 `find_tools` 僅作隱藏輸入相容，既有日誌原樣重播。原回合的權限決定可見工具，所選工具從下一個模型步驟起提供；schema 檢視不授權、不執行也不選取工具。每筆工具操作仍使用原始名稱、參數、核準與結果收據。新會話的可寫前景回合直接提供 `todo_write` 以提交完整待辦清單；舊會話與受限模式保留 `read_todos`、`update_todos` 的按需路徑。唯讀輸入可查工作區筆記、目標和技能。具有即時執行授權的提案另可啟動型別檢查。這是預設 host fallback，不是 provider-native tool search wire；另有一個預設關閉、明選的 G2 切片：只有 direct official OpenAI Responses 的 hosted server-executed `tool_search`（見 `docs/tool-discovery-invocation-standards.md`）；G2c 起 operator 以 settings `llm.providers.<id>.nativeToolSearch:{mode:"hosted",models:[...]}` 加 host 明選 `nativeToolSearch:{mode:"hosted"}`（`createDesktopHost`／`localWorkspace`／core SessionOptions）雙閘門啟用，預設仍關閉，未新增 UI toggle 或 CLI flag。R3 另加同形狀的 Anthropic server 明選 `mode:"anthropic-server-regex"|"anthropic-server-bm25"`，只限 official direct API-key route 及明列 models，request 送 versioned server tool／`defer_loading`、只保留 provider 回傳 native pairs 作 same-route replay，未做 live Anthropic；Anthropic PTC、client-executed OpenAI 以外的其他模式與並行 body 執行仍未新增或仍在原 opt-in 範圍。

```sh
pnpm neo todos --workspace . --session example --json
pnpm neo skills --workspace . --session example --directory src --json
pnpm neo typecheck --workspace . --session example --tsconfig tsconfig.json --json
```

型別檢查需要已有 Git 提案的會話。CLI 可用 `--revision` 選擇該提案已觀測的提交。Desktop 的 `start_typecheck` 回傳背景工作 ID，完成後可查看 TS 診斷、檔案行列、編譯器版本、實際執行緒退出碼及相依檔案摘要。「檢閱」把工作狀態及收據按鈕放在對應的 Git commit 旁。編譯器發現型別錯誤時，執行緒仍可能正常退出，工作狀態依據診斷判定。

## 已獨立驗收的協議與會話套件

下列套件有可直接安裝的 ESM、公開型別和獨立測試。MCP 和 LSP 現由「工具 → 本機服務」及 CLI 接入。子會話與歷史摘要已接到桌面的同名面板及 CLI 的 `model-work`。呼叫者選定模型，主機在派送前持久保存工作身分、資料範圍和路由。主會話可以繼續對話。[子會話與歷史摘要](desktop.md#子會話與歷史摘要)`c30595aa` 是先前 20 個已接入套件的驗收基線。[本機服務](desktop.md#本機服務)

| 套件 | 公開能力 | 主機負責 |
|---|---|---|
| [mcp-client](../packages/mcp-client/README.md) | MCP 服務發現、工具、資源分頁及 Streamable HTTP。遺失已派送的呼叫回覆會標示結果未知 | 選擇服務、傳輸、憑證、工具授權及關閉 |
| [language-service](../packages/language-service/README.md) | 初始化 LSP、版本化文件、定義、診斷、引用與呼叫階層 | 選擇受信任程序、授權實體路徑、接回編輯器 |
| [delegated-sessions](../packages/delegated-sessions/README.md) | 父會話下的唯讀任務、相同請求重送、單一子任務停止、等候資源釋放與事件重播 | 執行前持久保留任務身分、限制檔案範圍、執行模型及記錄費用 |

這些套件的案例與測試資料依各自的 Neo 公開介面編寫。獨立安裝驗收從每個套件自己的相依圖裝入本機 tarball，再以倉庫外的 Node 消費端執行及檢查宣告。[公開入口範例](../audit/standalone-consumer.mjs) · [獨立安裝程式](../audit/probe-independent-packages.mjs) · [24 個正式套件收據及來源檢查](evidence/protocol-packages-2026-12-04.json)

## 如何掛載

DSH 的 profile 列出功能套件與依賴項。原生工具註冊套件宣告需要 `tools`，agent loop 將註冊與清理綁在該次掛載的作用域。Neo 採用這兩個原則，由主機傳入選定的本機 factory。[DSH 最小 profile](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/sdk-minimal/cordis.patch.yml) · [DSH 工具依賴](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/tool-registry-native/src/index.ts#L11) · [DSH 清理作用域](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/agent-loop/src/index.ts#L331)

工具套件可提供 `id`、`requires`、公開工具描述與 `mount(scope)`。在 `localWorkspace(project, { home, runtime, toolPackages: [...] })` 選取它。核心依工具描述執行核準，真正用到該工具時才掛載服務。服務以 `scope.get(id)` 借用已宣告的依賴，以 `scope.onDispose(fn)` 登記自己建立的資源。每個執行中的會話有自己的掛載實體。關閉 execution 會排空該會話及套件。行程級別的共用 HTTP 傳輸由 worker 或 CLI 在行程收尾時釋放。[主機](../packages/package-host/src/index.ts) · [工具組裝](../packages/local-session/src/tool-profile.mjs)

## 協定與 Neo 格式

`@ih-neo/contracts` 定義 `ih-neo/model` v1。模型資料包括指令、依序排列的訊息與工具描述。視窗的 revision、大小及 checkpoint 留在本機診斷。取消訊號、用量通知及供應商續接物件各有自己的生命週期。傳輸層以 `modelInput(request)` 取得協定中立的資料。原本沒有版本標記的本機呼叫沿用 v1，明確提供未知版本時回 `MODEL_FORMAT_UNSUPPORTED`。

| 直接路由 | 公開協定套件 | 供應商的工具結果表示 |
|---|---|---|
| `chat` | `@ih-neo/model-openai-compatible`（舊 `llm-openai-compatible` 已退役） | 帶 `tool_call_id` 的 tool 訊息 |
| `responses` | `@ih-neo/model-openai-responses`（舊 `llm-openai` 已退役） | `function_call_output` |
| `messages` | `@ih-neo/model-anthropic`（舊 `llm-anthropic` 已退役） | `tool_result` |
| `gemini` | `@ih-neo/model-gemini`（舊 `llm-gemini` 已退役） | `functionResponse` |
| `bedrock` | `@ih-neo/model-bedrock`（舊 `llm-bedrock` 已退役） | ConverseStream 的 `toolResult` |

五條路由都從 Neo 的 `{role:'tool', callId, content}` 建立各自的表示，且五個 production protocol adapter 全部為 Neo 套件（legacy runtime debt 0、`runtimeEntries`／`protocolAdapters` 為空；P6 已移除 production、CLI、Desktop 與 portable 建置的 Gateway 依賴，`openRuntime` 不讀取任何目錄；舊 `llm-openai` 等僅保留在 baseline／舊 gateway fixture 作歷史對照，未刪除、無 production caller）。落盤使用 Neo 的 `tool/request`、`tool/result`、`turn/end` 等事實。新模型套件也可直接實作 `TextModel.generate` 與選用的 `prepare`，交給本機會話。既有 IH 的 SDK、ACP 屬於應用對外通訊，保留各自的接入審查。[共用格式](../packages/contracts/src/index.ts) · [直接路由選擇](../packages/local-session/src/model.mjs) · [換協定續聊](../apps/cli/test/protocol-interchange.test.mjs)

Gemini 可使用已設定的 profile，或指定 `IH_NEO_PROTOCOL=gemini`、模型及 API key。直接路由預設使用 Google Developer API，亦可指定 `IH_NEO_BASE_URL`。Bedrock 直接路由與 profile builder 均使用 Neo `@ih-neo/model-bedrock` 與真正的 AWS SDK（不是 host `systemFetch`／global fetch）：區域與憑證鏈沿用 AWS SDK，`runtimeOptions.endpoint` 或 `IH_NEO_BASE_URL` 可選擇明確的自訂端點；host-owned SDK client 在每次選定操作完成、abort／error、放棄或重建時 disposed。由 SDK 動態決定端點的直接路由對冷啟動的待送輸入回報原綁定無法核實。一般新輸入照常使用當前路由。Bedrock 的 SDK 命令大小屬於估計值。[Google generateContent](https://ai.google.dev/api/generate-content) · [AWS ConverseStream](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html)

## 開發驗收

日常修改跑受影響套件的 `build`、`test` 及對應介面的代表案例。改到封裝或公開 API 時，用 `pnpm check:packages` 產生本機 tarball，以 npm 在倉庫外逐包安裝並執行。測試只讓消費端宣告受測套件，所需的本機 tarball 以 npm overrides 指定，Node 關閉 TypeScript stripping。發行前再核對實際安裝版和 Dev。[獨立安裝驗收](../audit/probe-independent-packages.mjs)


## 2026-12-05 的六個套件

| 套件 | 對接責任 |
|---|---|
| [session-plan](../packages/session-plan/README.md) | 保留讀取舊計畫台帳的相容能力。內建計畫模式已退役。 |
| [automation-schedule](../packages/automation-schedule/README.md) | 單次與固定間隔時間、確定的發生身分及待核對交付。主機用一個可重設計時器及正常會話收據派送。 |
| [extension-catalog](../packages/extension-catalog/README.md) | 工作區可切換預裝的選用工具，新 execution 使用新的掛載快照。 |
| [extension-market](../packages/extension-market/README.md) | 讀取已固定版本的 Claude、Codex 與 DSH 目錄資料。桌面提供 Claude 與 Codex 官方來源及經逐份檢閱的技能文字匯入。 |
| [user-questions](../packages/user-questions/README.md) | 精確問題與答覆契約。主機處理明確送出、略過、取消和可設定的無人回應計時。 |
| [approval-policy](../packages/approval-policy/README.md) | 綁定工具範圍、審查者及核準證據。OS 實際授權仍由主機提供。 |

[`@ih-neo/repeat-tool-guard`](../packages/repeat-tool-guard/README.md) 是獨立的工具結果比較套件。主機將提醒附在既有工具活動，持續目標的停止條件另由執行脈絡決定。[行為與範圍](repeated-tool-results.md)

[`@ih-neo/cache-checkpoints`](../packages/cache-checkpoints/README.md) 為主機提供受保護的本機比對資料。套件沒有介面或執行期相依套件。模型用量套件負責比對選用的輸入，會話主機負責使用者選擇與原收據核對。需要跨程序比較時使用既有的[用量統計](prompt-cache.md#重開後比較輸入)。

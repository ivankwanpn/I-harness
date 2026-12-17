# 舊 IH 與 Neo 的套件對照

以 [v0.1.18 原始碼](https://github.com/ivankwanpn/I-harness/tree/e74619234fefd1af48e5943031042e8ce304f245/packages) 的 **81 個舊套件**逐項比對 [Neo 的 74 個獨立套件](neo-package-roles.md)。桌面與 CLI 另列為應用。下表按舊套件的主要職責計數，一個舊套件可能由多個新套件共同承接。

P3 已新增四個可獨立安裝的 Neo 套件：`@ih-neo/private-files`（原子私有檔案、Windows DACL）、`@ih-neo/credential-refs`（憑證 refs 契約）、`@ih-neo/provider-config`（`settings.json` 的 `llm` 設定切片、`_revision.llm` CAS、未知欄位／註解保留、legacy `tui.providers` fallback 與單列移除）與 `@ih-neo/codex-subscription`（安全 Codex 訂閱帳戶服務：保留 `management.json` v1 未知欄位／`redemptions`、裝置登入、refresh 輪替、安全用量、登出撤銷與短效 `authorize()`；依賴 Neo `private-files`／`fs-lock`／`http-transport` 與固定 `jose` 6.2.10；不移植 reset-card 兌換與舊 `models()` 目錄變更端點）。本批仍不切換 production caller，也不移除 legacy debt registry 條目；舊 gateway 的 `credentials`、`settings`、`coding-plans` 入口與其 transitive 舊相依仍在 9 項 debt 內，P4 才由 Neo `model-runtime` 接線。下表保留每個舊目錄的職責分類，並在相關列標示目前交付狀態。

| 對照狀態 | 數量 | 判定方式 |
|---|---:|---|
| 主要職責已由 Neo 承接 | 60 | 對應的主要工作已有新入口，範圍見下表。 |
| 直接使用既有套件的公開入口 | 12 | 主機選擇既有的套件公開入口。 |
| 由已選元件間接使用 | 2 | 由直接使用的套件載入。 |
| 只覆蓋部分舊版職責 | 1 | 離線檢索已可用，未接外部向量索引。 |
| 尚缺相應執行入口 | 1 | 原生 Windows 隔離還沒有執行後端。 |
| 僅有測試替身 | 1 | 使用新寫的本機協議對端與合成資料。 |
| 依產品決定不提供 | 4 | 保留已裁定的範圍，避免計入待開發清單。 |
| 合計 | 81 | 每個舊目錄只列一次。 |

[套件進度 HTML](package-decisions.html) 只保留 1 項尚未交付的原生 Windows 隔離，以及最近裁定不做的 3 項。另有先前已撤下的獨立計畫模式。離線程式碼檢索已符合目前需求，外部向量索引不列入待辦。舊 IH 會話匯入、Google 訂閱與自訂快捷鍵沒有加入本批。

這次核對的程式版本為 `3da5f3d8`。核對程式從 Git 原始碼樹讀取舊版標籤和 A 線提交 `6c627292`，核對目錄、檔案連結及執行期直接引用的入口。該檢查只核對範圍，實際行為請參閱 [Neo 套件用途及驗收位置](neo-package-roles.md) 和[核准與隔離](sandbox-and-approval.md)。

## 尚缺相應執行入口（1）

| 舊套件原始碼 | Neo 來源 | 判定 |
| --- | --- | --- |
| [`sandbox-windows-acl`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/sandbox-windows-acl/src/index.ts) | [`audit/check-mxc-host.mjs`](../audit/check-mxc-host.mjs) | Linux／WSL2 仍是專案的隔離後端。另有獨立的 Windows Sandbox 虛擬機預檢與 MXC 合成程序驗收。原生 Windows 專案執行尚未接入。 |

## 只覆蓋部分舊版職責（1）

| 舊套件原始碼 | Neo 來源 | 判定 |
| --- | --- | --- |
| [`code-retrieval`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/code-retrieval/src/index.ts) | [`packages/code-retrieval/src/index.mjs`](../packages/code-retrieval/src/index.mjs) | 已可從桌面、CLI 和模型離線檢索版本化原文片段。主機使用詞彙索引，尚未接入持久化向量索引或外部 embedding 服務。 |

## 直接使用既有套件的公開入口（12）

| 舊套件原始碼 | Neo 來源 | 判定 |
| --- | --- | --- |
| [`coding-plans`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/coding-plans/src/index.ts) | [`packages/local-session/src/coding-subscriptions.mjs`](../packages/local-session/src/coding-subscriptions.mjs)；P3 獨立套件 [`packages/codex-subscription`](../packages/codex-subscription/README.md) | 訂閱管理使用公開服務，每個提供商同時一個帳號，已接 OpenAI／Codex 的登入、額度與模型清單。Neo 已自有 `@ih-neo/codex-subscription`：以 `management.json` v1 相容格式、私有原子保存與 90 秒鎖提供安全狀態、裝置登入、refresh、用量、登出與短效 `authorize()`，不含 reset-card 兌換或舊 `models()` 目錄變更；P3 尚未切換 production caller，`coding-subscriptions.mjs` 仍經舊 gateway `coding-plans` 入口（legacy debt 9），P4 再由 Neo `model-runtime` 接線。沒有接入 Google 訂閱。 |
| [`credentials`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/credentials/src/index.ts) | [`packages/credential-refs`](../packages/credential-refs/README.md)；production caller 仍見 [`packages/local-session/src/catalog-transport.mjs`](../packages/local-session/src/catalog-transport.mjs) | Neo 已自有 `@ih-neo/credential-refs`：保留 env 優先於檔案、遮蔽拒寫、`describe` 不回值、原子私有文件與 Windows DACL，並可獨立安裝。P3 尚未切換 production caller，舊 gateway 的 `credentials` 入口仍列 legacy debt；模型目錄經舊公開入口解析連線，顯示資料不含憑證。 |
| [`http-transport`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/http-transport/src/index.ts) | [`packages/http-transport`](../packages/http-transport/README.md) | Neo 已自有 `@ih-neo/http-transport`，直接呼叫者全改用新套件；舊 gateway 協議 adapter 內部暫仍用其 transitive singleton，只在 host 關閉點清理，至 P5 移除。 |
| [`image-validation`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/image-validation/src/index.ts) | [`packages/image-validation`](../packages/image-validation/README.md) | Neo 已自有 `@ih-neo/image-validation`，local-session 的 `images.mjs` 直接改用新套件；舊 gateway 協議 adapter 經舊 llm-seam 內部仍暫用 transitive 舊解碼器，至 P5 移除。 |
| [`llm-anthropic`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/llm-anthropic/src/index.ts) | [`packages/local-session/src/runtime-modules.mjs`](../packages/local-session/src/runtime-modules.mjs) | Anthropic Messages 的 wire 實作沿用舊公開工廠。 |
| [`llm-bedrock`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/llm-bedrock/src/index.ts) | [`packages/local-session/src/runtime-modules.mjs`](../packages/local-session/src/runtime-modules.mjs) | Bedrock ConverseStream 的 wire 實作沿用舊公開工廠。 |
| [`llm-gemini`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/llm-gemini/src/index.ts) | [`packages/local-session/src/model.mjs`](../packages/local-session/src/model.mjs) | 一般 Gemini API 的 wire 實作沿用舊公開工廠，Neo 在自身轉接層處理呼叫身分。沒有 Google 訂閱接入。 |
| [`llm-openai`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/llm-openai/src/index.ts) | [`packages/ih-text-model/src/subscription-tools.ts`](../packages/ih-text-model/src/subscription-tools.ts) | Responses 透過公開工廠送出。訂閱工具保留原始回覆中的可選空欄位，執行前才將它們省略。已驗證的快取使用量來自供應商回傳的 token 數。 |
| [`llm-openai-compatible`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/llm-openai-compatible/src/index.ts) | [`packages/local-session/src/runtime-modules.mjs`](../packages/local-session/src/runtime-modules.mjs) | Chat Completions 的 wire 實作沿用舊公開工廠。 |
| [`provider-runtime`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/provider-runtime/src/file-runtime.ts) | [`packages/local-session/src/model.mjs`](../packages/local-session/src/model.mjs) | 具名連線從舊 provider-runtime/file 讀取設定、核對模型並建立連線。 |
| [`session-commit-log`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/session-commit-log/src/index.ts) | [`packages/session-commit-log/README.md`](../packages/session-commit-log/README.md) | Neo 已自有 `@ih-neo/session-commit-log`，保留 v15 格式、canonical digest、sidecar、文件 checkpoint 與 writer lease，entries 為 opaque JSON；套件與獨立 consumer 已可使用。local-session、commit-log-journal、桌面與 CLI 的 production caller 已改用 Neo 模組，舊元件不再由 Neo runtime 直接選取，也不再列入 legacy runtime debt。 |
| [`settings`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/settings/src/index.ts) | [`packages/provider-config`](../packages/provider-config/README.md)；production caller 仍見 [`packages/local-session/src/runtime-modules.mjs`](../packages/local-session/src/runtime-modules.mjs) | Neo 已自有 `@ih-neo/provider-config`：只接手 `settings.json` 的 `llm` provider／model 平面、`_revision.llm` CAS、路徑相容、未知欄位／註解保留與 legacy `tui.providers` 唯讀 fallback／單列移除，並可獨立安裝。尚未切換 production caller，舊 gateway 的 `settings` 入口仍列 legacy debt；onboarding、instructions、TUI 偏好、watcher、layered settings 等 legacy-only 功能不移植，由工作台既有 Neo 偏好與 P4 model-runtime 接線取代。 |

## 由已選元件間接使用（2）

| 舊套件原始碼 | Neo 來源 | 判定 |
| --- | --- | --- |
| [`llm-seam`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/llm-seam/src/index.ts) | [`packages/ih-text-model/src/index.ts`](../packages/ih-text-model/src/index.ts) | 核心使用 Neo 中立契約，舊協議工廠內部仍使用舊 llm-seam 的串流與請求實作。 |
| [`provider`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/provider/src/index.ts) | [`packages/local-session/src/model.mjs`](../packages/local-session/src/model.mjs) | 具名連線透過舊 provider-runtime/file 使用 provider registry。Neo 另有自己的直接路由。 |

## 主要職責已由 Neo 承接（60）

| 舊套件原始碼 | Neo 來源 | 判定 |
| --- | --- | --- |
| [`acp`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/acp/src/index.ts) | [`apps/cli/src/editor.mjs`](../apps/cli/src/editor.mjs) | CLI 的 acp 以標準輸入輸出服務編輯器，工作區和模型由啟動端選定。可在同一連線續聊和停止，重新連接不會恢復舊 ID。 |
| [`attachment`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/attachment/src/index.ts) | [`packages/local-session/src/images.mjs`](../packages/local-session/src/images.mjs) | 圖片附件的原始位元組、版本參照與草稿可儲存及核對。 |
| [`code-mode`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/code-mode/src/index.ts) | [`packages/local-session/src/read-plan.mjs`](../packages/local-session/src/read-plan.mjs) | 會話與 CLI 可提交唯讀工具步驟，引用前步結果。執行時逐步核對授權。未開放任意腳本執行。 |
| [`compaction`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/compaction/src/index.ts) | [`packages/compaction/src/index.ts`](../packages/compaction/src/index.ts) | 以 DSH 風格的訊息層壓縮重新實作：容量縮放的壓力與保留、工具配對切點、大型工具結果裁減、摘要序列化與可核對的模型摘要紀錄；舊的完整回合切點套件已停用。[套件說明](../packages/compaction/README.md) |
| [`context-engine`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/context-engine/src/index.ts) | [`packages/core/src/prepare-step.ts`](../packages/core/src/prepare-step.ts) | 新核心按會話事實組裝輸入，在實際容量與請求大小限制下選擇歷史。 |
| [`context-output`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/context-output/src/index.ts) | [`packages/history-context/src/recorded-output.ts`](../packages/history-context/src/recorded-output.ts) | 可從工具卡、CLI 或經授權的模型工具查回已保存的來源文字。大型結果在後續歷史保留摘錄及參照。舊分支若只保存當時模型看見的文字會單獨標示。程序原始串流另見 output-retention。 |
| [`core-agent`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/core-agent/src/index.ts) | [`packages/core/src/session.ts`](../packages/core/src/session.ts) | 主回合、工具往返、取消與事件喚醒已由 Neo 核心負責。 |
| [`core-plugin`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/core-plugin/src/index.ts) | [`packages/local-session/src/tool-profile.mjs`](../packages/local-session/src/tool-profile.mjs) | 內建與受信任套件共用掛載、取消、逆序卸載及能力選擇。驗證工具提示會跟隨真正交給模型的工具。未引入任意覆寫回合的事件鏈。 |
| [`core-session`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/core-session/src/index.ts) | [`packages/core/src/history.ts`](../packages/core/src/history.ts) | 會話輸入、回合、工具和狀態重播已具 Neo 自身的事實契約。 |
| [`core-tools`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/core-tools/src/index.ts) | [`packages/core/src/tools.ts`](../packages/core/src/tools.ts) | 具名工具、能力範圍、分派及結果契約均已接入。 |
| [`desktop`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/desktop/package.json) | [`apps/desktop/src/renderer.jsx`](../apps/desktop/src/renderer.jsx) | 桌面產品在 Neo 位於 apps/desktop，有實際 Dev 和可攜版入口。 |
| [`desktop-gateway`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/desktop-gateway/src/index.ts) | [`apps/desktop/src/host.mjs`](../apps/desktop/src/host.mjs) | 桌面到本地會話的 RPC 與通知由新 host 提供。各項工具功能另依所屬包計。 |
| [`diagnostics`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/diagnostics/src/index.ts) | [`packages/session-diagnostics/src/index.mjs`](../packages/session-diagnostics/src/index.mjs) | 桌面與 CLI 可產生同一個固定欄位的本機報告。可區別輸入框草稿、送出收據、排隊、工具結果待回報與已觀測等待。未核對的資料保持未知。報告不含會話正文、工具參數、路徑或識別碼，不會自動上傳。 |
| [`exec`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/exec/src/index.ts) | [`apps/desktop/src/local-command.mjs`](../apps/desktop/src/local-command.mjs) | 已確認完整存取權的會話可以使用目前系統帳號執行本機命令。提案的 Node 與隔離 Shell 另有背景工作、連續輸出及原提交的驗證收據。 |
| [`fs`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/fs/src/index.ts) | [`packages/private-files`](../packages/private-files/README.md)、[`packages/git-workspace/src/index.ts`](../packages/git-workspace/src/index.ts) | 原子私有寫入（同目錄獨占 mode-0600 暫存、`fsync`、有界 Windows rename 重試）、拒絕符號連結目的與 Windows 目前使用者受保護 DACL 已由 Neo `@ih-neo/private-files` 自有並可獨立使用，目前由 Neo `credential-refs`、`provider-config` 與 `codex-subscription` 呼叫；P3 未切換呼叫者，舊 `@i-harness/fs` 仍由舊 gateway runtime transitive 使用至 P4。工作區讀取、Git 提案修改及核准交付仍由既有 Neo 路徑承接。 |
| [`fs-lock`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/fs-lock/src/index.ts) | [`packages/fs-lock`](../packages/fs-lock/README.md) | Neo 已自有 `@ih-neo/fs-lock`，local-session 的連線設定、Coding Plan 同步與團隊租約直接改用新套件；Neo `session-commit-log` 的 writer／snapshot 租約也經公開入口使用新鎖。鎖路徑及 Windows LockFileEx／Linux flock 仲裁維持相容；舊 `@i-harness/session-commit-log` 已不再有 Neo production caller。 |
| [`fs-search`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/fs-search/src/index.ts) | [`packages/workspace-tools/src/content-search.ts`](../packages/workspace-tools/src/content-search.ts) | 檔名搜尋及檔案內容搜尋有 Neo 實作，公開工具可取得原檔位置及版本。 |
| [`fs-watch`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/fs-watch/src/index.ts) | [`packages/workspace-watch/src/index.mjs`](../packages/workspace-watch/src/index.mjs) | 已接右側目前開啟的實體工作區檔案與目錄。可依游標讀事件、釋放訂閱及處理原子存檔。固定 Git 原文不自動換版。 |
| [`goal`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/goal/src/index.ts) | [`packages/local-session/src/goal-runner.mjs`](../packages/local-session/src/goal-runner.mjs) | 會話目標、持續工作、暫停、用量及完成依據已接入。 |
| [`guard-approval`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/guard-approval/src/index.ts) | [`packages/core/src/session.ts`](../packages/core/src/session.ts) | 可在回合中切換核准模式。原生確認的完整存取權只限本視窗與會話。待核准、排隊與持續目標會核對更新後的模式，已進入執行的操作保留原收據。 |
| [`guard-repeat-tool`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/guard-repeat-tool/src/index.ts) | [`packages/repeat-tool-guard/src/index.ts`](../packages/repeat-tool-guard/src/index.ts) | 已接上獨立的重複工具結果防護。普通回合提醒，持續目標在已提醒仍連續取得相同唯讀結果時停止本回合，其他工作各自繼續。 |
| [`guard-retry`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/guard-retry/src/index.ts) | [`packages/tool-retry/src/index.mjs`](../packages/tool-retry/src/index.mjs) | 獨立退避與可重做性判定已接到讀檔開啟。只有原工作區、檔案及版本仍相同，才重試暫時性失敗。 |
| [`guard-timeout`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/guard-timeout/src/index.ts) | [`packages/tool-deadline/src/index.mjs`](../packages/tool-deadline/src/index.mjs) | 受信任工具套件可選用每次執行期限。期限屆滿回報 `TOOL_TIMEOUT` 工具結果並讓模型繼續；明確回報結果不確定的工具才保留待核對收據。桌面可調整尋找定義的工作區等候時間，背景工作沒有新增上限。 |
| [`harness-home`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/harness-home/src/index.ts) | [`packages/local-session/src/index.mjs`](../packages/local-session/src/index.mjs) | Neo 有自己的資料根目錄與 IH_NEO_HOME 選擇方式。 |
| [`hooks`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/hooks/src/index.ts) | [`packages/local-session/src/index.mjs`](../packages/local-session/src/index.mjs) | 嵌入主機可註冊經工作區授權的具名回呼。桌面在其他會話完成或待答時顯示提示。沒有任意專案腳本或修改核准的權限。 |
| [`instructions`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/instructions/src/index.ts) | [`packages/project-instructions/src/index.ts`](../packages/project-instructions/src/index.ts) | 根目錄與巢狀專案指引的發現、作用範圍和傳給模型的來源已重寫。 |
| [`interaction`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/interaction/src/index.ts) | [`packages/local-session/src/operator-questions.mjs`](../packages/local-session/src/operator-questions.mjs) | 提問、回答、略過與等待處理已接入。核準卡由相鄰核準套件負責。 |
| [`jobs`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/jobs/src/index.ts) | [`packages/local-session/src/jobs.mjs`](../packages/local-session/src/jobs.mjs) | 支援背景工作身分、狀態、停止及完成收據。跨主機任意收養不在此完成判定內。 |
| [`lsp`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/lsp/src/index.ts) | [`packages/local-session/src/workspace-calls.mjs`](../packages/local-session/src/workspace-calls.mjs) | 工作區支援定義、診斷、引用和雙向呼叫階層。多載選擇綁定原連線物件，Git 提案另有 TypeScript 改名預覽。 |
| [`mcp-client`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/mcp-client/src/index.ts) | [`packages/local-session/src/mcp-logins.mjs`](../packages/local-session/src/mcp-logins.mjs) | 本機 stdio 和 HTTPS Streamable HTTP 支援逐次核准與資源讀取。已註冊的公開客戶端可經瀏覽器登入，自願選用本次連線內的按需續期。未取得續期授權時重新登入。 |
| [`media`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/media/src/index.ts) | [`packages/local-session/src/video-model.mjs`](../packages/local-session/src/video-model.mjs) | 模型可按需接收影片片段的畫面和聲音。原片在回合結束後釋放，留存摘要、時間範圍和用量。以合成影片及本機協議對端驗證，實際可用性取決於模型和帳戶。 |
| [`memory`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/memory/src/index.ts) | [`packages/workspace-memory/src/index.ts`](../packages/workspace-memory/src/index.ts) | 明確建立的工作區筆記可儲存、查找及刪除，採用 Neo 儲存方式。 |
| [`output-retention`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/output-retention/src/index.ts) | [`packages/output-retention/src/index.mjs`](../packages/output-retention/src/index.mjs) | 獨立套件可串流接收位元組、落盤、核對、分頁與逐份移除。主機按工作區、會話世代和工作隔離輸出，封存份量與完整串流分別核對。 |
| [`plugin-registry`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/plugin-registry/src/index.ts) | [`packages/local-session/src/plugin-scripts.mjs`](../packages/local-session/src/plugin-scripts.mjs) | 外掛版本、內容摘要、提案來源和工作區授權都有紀錄，可撤銷。市集技能採文字匯入，執行腳本須另核准固定版本的離線提案。 |
| [`preset`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/preset/src/index.ts) | [`packages/local-session/src/session-presets.mjs`](../packages/local-session/src/session-presets.mjs) | CLI 可核對宣告式設定，將允許的模型、工具和指引套用到新會話。不能直接更改既有會話。 |
| [`rewind`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/rewind/src/index.ts) | [`packages/git-workspace/src/rewind.ts`](../packages/git-workspace/src/rewind.ts) | 能預覽提案退回任一合格祖先時的逐檔差異，核准後建立新的復原提交。保留原歷史和實體檔案。會話歷史由穩定切點另建分支。 |
| [`sandbox`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/sandbox/src/index.ts) | [`packages/proposal-verifier/src/shell-guest.py`](../packages/proposal-verifier/src/shell-guest.py) | 已隔離固定版本的測試與專案指令。Shell 的網路、唯讀工作目錄、標準輸入及資源上限在執行前核實，無法核對時拒絕。 |
| [`sandbox-local`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/sandbox-local/src/index.ts) | [`packages/local-session/src/isolated-shell.mjs`](../packages/local-session/src/isolated-shell.mjs) | 本機依平台選用 Linux 或 WSL2，依主機及工作持有控制通道。執行前檢查隔離環境，缺少必要能力會拒絕執行。 |
| [`sandbox-policy`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/sandbox-policy/src/index.ts) | [`packages/sandbox-policy/src/index.ts`](../packages/sandbox-policy/src/index.ts) | 核准摘要綁定命令原文、發行版、會話世代、提交、Node 及標準輸入。執行後核對獨立回報的程序與沙箱限制。 |
| [`sandbox-wsl`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/sandbox-wsl/src/index.ts) | [`packages/proposal-verifier/src/vitest-platform.mjs`](../packages/proposal-verifier/src/vitest-platform.mjs) | Windows 主機已可在指定 WSL2 環境啟動、供應輸入、停止及核對離線 Shell 工作，也支援 Node 與 Vitest。 |
| [`schedule`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/schedule/src/index.ts) | [`packages/automation-schedule/src/index.ts`](../packages/automation-schedule/src/index.ts) | 有單次與固定間隔排程、提醒或送出工作，以及交付收據。 |
| [`sdk`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/sdk/src/index.ts) | [`packages/sdk/src/index.ts`](../packages/sdk/src/index.ts) | 提供可單獨安裝的本機會話用戶端，編輯器橋接亦使用這個介面。未對外發布。 |
| [`session-executor`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/session-executor/src/index.ts) | [`packages/core/src/session.ts`](../packages/core/src/session.ts) | 事件驅動的輸入受理、模型步驟與工具結果提交由 Neo 核心獨立實作。 |
| [`session-persistence`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/session-persistence/src/index.ts) | [`packages/local-session/src/fork-sessions.mjs`](../packages/local-session/src/fork-sessions.mjs) | 單寫入者、冷復原及分支票據已接入。選取過期時釋放未承接的分支，關閉失敗可重試，已轉交的 writer 由原回合管理。 |
| [`session-persistence-jsonl`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/session-persistence-jsonl/src/index.ts) | [`packages/commit-log-journal/src/index.ts`](../packages/commit-log-journal/src/index.ts) | Neo 有格式 0 的 JSONL 會話讀寫與重播，底層共用 commit-log。不要求讀入舊 IH 會話。 |
| [`session-query`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/session-query/src/index.ts) | [`packages/session-relations/src/index.ts`](../packages/session-relations/src/index.ts) | 目前工作區已可從來源查回直接分支及唯讀委派審閱，按原會話世代和提交切點導覽，並核對送審版本。操作入口、資料來源與未核對狀態見 docs/session-relations.md。 |
| [`session-title`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/session-title/src/index.ts) | [`packages/local-session/src/session-titles.mjs`](../packages/local-session/src/session-titles.mjs) | 從第一則可用的提問產生本機短標題，支援手動修改及按需取得模型建議。套用前核對原會話與標題版本。 |
| [`shell`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/shell/src/index.ts) | [`packages/proposal-verifier/src/shell-command.mjs`](../packages/proposal-verifier/src/shell-command.mjs) | 模型可逐次要求在唯讀、離線的 Git 快照執行 Linux sh，使用指定 Node 與基本命令。沒有任意宿主 Shell 或隱式網路後備。 |
| [`skills`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/skills/src/index.ts) | [`packages/project-skills/src/index.ts`](../packages/project-skills/src/index.ts) | 具名技能可依專案目錄發現並按需取得內容。 |
| [`subagent`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/subagent/src/index.ts) | [`packages/local-session/src/team-work.mjs`](../packages/local-session/src/team-work.mjs) | 按角色選擇模型、分派相依任務、複核和交接。普通聊天只啟動核准的唯讀任務，編輯建議另走提案。角色模型異動交由主代理判斷，不會為子工作授予本機指令權限。 |
| [`telemetry`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/telemetry/src/index.ts) | [`apps/cli/src/telemetry.mjs`](../apps/cli/src/telemetry.mjs) | 可從 CLI 產生本機事件報表及摘要，無背景上傳。 |
| [`terminal`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/terminal/src/index.ts) | [`packages/local-session/src/shell-input.mjs`](../packages/local-session/src/shell-input.mjs) | 人工終端保持獨立。模型可在原主機向已核准的互動式背景工作逐筆送入文字或 EOF，支援重送去重、取消及輸出分頁。 |
| [`todo`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/todo/src/index.ts) | [`packages/session-todos/src/index.ts`](../packages/session-todos/src/index.ts) | 有會話待辦清單、模型更新及桌面顯示。 |
| [`token-meter`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/token-meter/src/index.ts) | [`packages/local-session/src/model-presentation.mjs`](../packages/local-session/src/model-presentation.mjs) | 分開呈現工作區指引、歷史和本回合輸入。相同前綴只表示可比較的內容。命中與未命中的 token 依供應商收據計算，金額依本機價目試算。 |
| [`tool-search`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/tool-search/src/index.ts) | [`packages/tool-discovery/src/index.ts`](../packages/tool-discovery/src/index.ts) | 模型依當回合權限查找可用工具，選定後才掛載。 |
| [`usage-stats`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/usage-stats/src/index.ts) | [`apps/desktop/src/UsageStatistics.jsx`](../apps/desktop/src/UsageStatistics.jsx) | 依提供商、協議、模型及會話統計命中、未命中、未知與輸出 token。跨模型使用可核對輸入加權，訂閱與 API 參考價分列。 |
| [`web`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/web/src/index.ts) | [`packages/local-session/src/search-provider.mjs`](../packages/local-session/src/search-provider.mjs) | 可在指定搜尋服務上預覽和確認搜尋，另保留指定官方文件讀取。未設定服務時不會自動代選。 |
| [`workflow`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/workflow/src/index.ts) | [`packages/local-session/src/workflows.mjs`](../packages/local-session/src/workflows.mjs) | CLI 載入定義並開始執行，可繼續、核對、重試或取消。開始時會送出首步並可能產生模型費用。每次操作至多派送一個步驟，重開後核對已受理的輸入。 |
| [`workspace`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/workspace/src/index.ts) | [`apps/desktop/src/project-navigation.mjs`](../apps/desktop/src/project-navigation.mjs) | 實體工作區、專案分組與會話歸屬已有 Neo 主機及桌面入口。 |
| [`workspace-runtime`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/workspace-runtime/src/index.ts) | [`apps/cli/src/runtime.mjs`](../apps/cli/src/runtime.mjs) | CLI 可預覽並確認安裝指定版本的 Linux Node 與 npm，核對發行資料及安裝收據。使用者明確選定目錄後才寫入。 |

## 依產品決定不提供（4）

| 舊套件原始碼 | Neo 來源 | 判定 |
| --- | --- | --- |
| [`plan-mode`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/plan-mode/src/index.ts) | [`packages/local-session/src/plan-mode.mjs`](../packages/local-session/src/plan-mode.mjs) | 獨立計畫模式已撤下。一般對話仍可規劃，舊計畫台帳只用於保存原有唯讀承諾。Coding Plan 訂閱、Goal 及待辦不受影響。 |
| [`runtime-context`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/runtime-context/src/index.ts) | [`packages/local-session/src/project-instructions.mjs`](../packages/local-session/src/project-instructions.mjs) | 已提供全域 AGENTS.md、專案目錄指引及來源檢視。維持不開放第三方任意改寫共同前綴的決定。 |
| [`sandbox-windows-psec`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/sandbox-windows-psec/package.json) | [`packages/windows-sandbox/src/index.ts`](../packages/windows-sandbox/src/index.ts) | 不移植舊版的實驗性 PSEC 執行後端。 |
| [`text-diff`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/text-diff/src/index.ts) | [`packages/git-workspace/src/index.ts`](../packages/git-workspace/src/index.ts) | 保留 Git 提案及每回合變更檢閱，暫不另提供任意文字比較函式庫。 |

## 僅有測試替身（1）

| 舊套件原始碼 | Neo 來源 | 判定 |
| --- | --- | --- |
| [`llm-mock`](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/llm-mock/src/index.ts) | [`audit/local-model-server.mjs`](../audit/local-model-server.mjs) | Neo 有自行撰寫的模型 fixture 和本機協議對端，尚無對等的可獨立安裝 mock client。 |

[原始盤點](evidence/legacy-package-map-2026-12-05.json) · [後續變更](evidence/legacy-package-updates.json) · [來源核對程式](../audit/check-legacy-package-map.mjs)

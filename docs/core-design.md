# 核心與套件的邊界

本地會話的開發階段統稱為[格式 0](session-format.md)。文件用名稱與日誌中的內部修訂號分開管理。

工具執行前會核對已授予的能力及該筆輸入的核準方式。Desktop 的專案分組由導覽目錄保存，會話綁定的實體工作區由本機 host 驗證。[專案、工作區與工具核準](projects-and-approvals.md)

## 重寫什麼

Neo 核心負責把一筆輸入推進到可觀測的結果。會話格式、模型通訊、UI、工具和作業系統權限各由套件處理。Desktop Dev 和 CLI 已共用模型、工具與 JSONL 接入。桌面顯示經過實際串流、重開及停止驗收。Desktop 與 CLI 已接入普通會話分支。Neo 的會話交付範圍是自身建立的紀錄。舊 IH 歷史由原 IH 管理。完整發行流程另行驗收。[會話分支](session-fork.md) [Desktop 接入](desktop.md) · [文字回合](event-turn.md) · [工具回合](coding-tools.md)

| 責任 | 新版的歸屬 | 舊 IH 可直接用來驗收的證據 |
|---|---|---|
| 使用者輸入、回合與取消 | 核心記錄 admission 與 turn 的關係。準備已消耗且沒有原子提交時保留原文並待確認。取消、未送出及已送出各有可觀測結果 | 舊工作台的 15 個輸入生命週期案例，實際 94 回合對話的 6 筆取消收據 |
| 會話與持有人 | 核心定義使用與取得所有權的操作。儲存套件原子寫入出生紀錄與可驗證的持有人，並提供提交收據。沒有可觀測持有人時，fork 當步失敗 | v0.1.16、v0.1.18 實際建立的子會話可讀及續聊。對同一連線的無證 fork、轉換、收養核對拒絕與檔案雜湊 |
| 模型與工具 | 核心向注入的介面發出一次請求，消費增量、結果、終止與錯誤。供應商格式、HTTP、MCP catalogue、工具程序及平台權限留在對應套件 | 已發布 v0.1.16 的 Gateway 及本機修正版都在受控提供端送出結尾前轉發了第一段公開文字 |
| 記錄與重播 | 核心持有狀態轉移規則，store 持有寫入與資源釋放。索引、畫面與診斷由原始收據投影。每個 session 的寫入與恢復均核對該實體 writer | JSONL 與 commit-log 以同一組操作成功續聊。全包仍有失敗，原生 writer 的檢查仍須保留 |
| 組裝與故障歸屬 | `apps/*` 決定這次啟用哪些實作、接線、關閉順序與使用者可見狀態。每個 adapter 釋放自己取得的資源。必要能力未就緒時回報具名失敗 | 第 99 回合於點擊後 2.86 秒記錄 `model_error`，196.11 秒才記錄 `model/connecting`。同一筆輸入最後只入列一次並提交回答 |

第 99 回合測量來自有其他測試在跑的 Windows 工作機。數字有助定位錯誤提示出現的階段。該輪 Dev 同時出現 `Owned dependency archive changed`。兩個錯誤之間的直接呼叫關係仍待用同一個 request ID 證明。後端已有固定檔案範圍的驗收；發生問題時應先查哪些觀察或寫入重疊。展示下載入的文字與「清除未送出紀錄」皆不取得 writer 權限。[原生範圍驗收](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/session-persistence-jsonl/test/owned-execution-read.test.ts) · [診斷分類](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/desktop/src/main/runtime-diagnostics.ts)

## 從 DSH 採用什麼

DSH 的 desktop host 讀取 profile 後呼叫 `runProfile`，由 bundle 配置列出實作。這讓各能力的接線集中在啟動端。此處引用 2026-12-02 從官方 GitHub 核對的預設分支快照。[Desktop 啟動入口](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/apps/desktop-host/src/index.ts#L55) · [最小 SDK 組合](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/sdk-minimal/cordis.patch.yml) · [版本明細](upstream-2026-12-02.md)

DSH 的 `AgentLoop` 聲明其服務依賴，將 factory 的註冊與清理綁在作用域。新版的 `tool-registry-native` 聲明需要 `tools`。Neo 沿用這個責任分配，以兩個具名 TypeScript 介面接入第一條路徑。[AgentLoop 的注入](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/agent-loop/src/index.ts#L290) · [原生工具註冊](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/tool-registry-native/src/index.ts#L11) · [啟動與釋放](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/apps/cli/src/profile-boot.ts#L281)

工作台參照 ZCode 的視窗與 preload。回合、steer 和 fork 的具名操作可對照 Codex app-server。Pi 同時提供主要迴圈、可替換的 stream function 與回合通知。OpenCode 的輸入準備產生具名 inbox item。Neo 採用獨立的命令與可觀測事件，排程由原會話的提交收據喚醒。[ZCode 視窗](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/DesktopWindowControls.tsx#L10) · [Codex 回合操作](https://github.com/openai/codex/blob/1df7f6d42bbd503a21da85e3af91d60e497921d3/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L181) · [Pi 的回合入口](https://github.com/earendil-works/pi/blob/cdb4803db021bb75fc143129985b9b0663e80d67/packages/agent/src/agent-loop.ts#L47) · [OpenCode 輸入準備](https://github.com/anomalyco/opencode/blob/a29a8102675217a409d779891014c3cf83bb6016/packages/core/src/session/prompt.ts#L34)

## 可執行的依賴方向

下圖的箭頭表示原始碼依賴。執行時，host 將選定的實作交給核心。Desktop 經公開協定觀察回合，因此替換模型或 store 時，時間線元件可以留在原處。

```mermaid
flowchart LR
  UI["Desktop／CLI"] --> W["公開的會話協定"]
  H["Host 組裝入口"] --> K["核心與其公開埠"]
  H --> M["模型 adapter"]
  H --> S["Store adapter"]
  M -. 實作所需介面 .-> K
  S -. 實作所需介面 .-> K
  H --> W
```

`packages/core` 持有回合狀態機。`packages/contracts` 提供已實作的 Neo 模型、訊息、工具及歷史契約。`git-workspace`、`workspace-tools`、`history-context`、`ih-text-model` 直接依賴這份小型契約。主機透過 `packages/package-host` 掛載相依服務，將已選能力交給核心。既有呼叫者仍可由 core 的原公開匯出取得同一份型別。[套件與模型格式](packages.md)

`pnpm check:boundaries` 檢查新 workspace 的 manifest 與正式 JS/TS 檔案。它會指出跨包相對路徑、直接匯入實作子路徑、未聲明的 workspace 依賴、執行時循環、核心接觸主機 I/O，以及核心透過動態載入挑選實作的位置。型別匯入同樣檢查層級。若只是分享資料格式，應從公開契約取得。這是靜態檢查，注入物件實際持有哪些權限、何時失效，需用下列操作驗收。[檢查器](../scripts/check-boundaries.mjs) · [正反案例](../test/check-boundaries.test.mjs)

## 出錯時怎麼找到負責的套件

送出命令時先產生請求身分；入列後記錄對應的 input ID，回合建立後再附 turn ID。只有開始呼叫提供端時才附 model request ID。每一階段交回所屬元件、操作、結果、原始錯誤碼，以及已提交的收據。UI 使用這些欄位決定該顯示「尚未開始」、「已取消」、「部分輸出中斷」或「已完成」。可公開的拒絕仍沿用協定的可見性規則，持有人秘密只經原授權通道傳遞。

例如，儲存套件讀取期間發現原 journal 已改變，應記在該讀取請求。之後成功完成的模型請求有自己的身分及結束事件。診斷以兩筆各自的證據說明結果，便能在儲存層或畫面訂閱層各自重現，不必先啟動整個 agent。這是 Neo 後續的運行驗收；本次已驗證的是舊 IH 的時序與套件匯入邊界。

## 接入第一批套件的驗收

全面接入前，先用 Neo 自己的公開入口驗收下列核心規則。目前 CLI 與 Desktop 已可送出、續聊、停止及重播；普通會話 fork、首份回覆遺失及持有人重連已由 Neo 的獨立套件與本機儲存接入。進一步的顯式持有人轉移、終止及受委派子代理各自有生命週期。第二種儲存實作需接受相同契約。舊包測試的結果只作相容風險線索，接入時重新編寫 Neo 的測試。[套件目錄與接入狀態](package-audit.md#接入前的目錄盤點)

已用兩個版本隨附的 commit-log 獨立測試 fork 所需的第一筆寫入。呼叫者先產生隨機證明，測試寫入程序把綁定操作與來源摘要的驗證值放在出生紀錄，提交後以代碼 77 退出。冷啟動的讀取程序在第一筆紀錄即可核對原證明；另一個證明比對失敗。競爭建立得到 `COMMIT_LOG_EXISTS`，整份紀錄的位元組保持相同。這項測量涵蓋儲存原語。Neo 現已從公開 fork 呼叫驗證 `ready`、重連、writer 衝突、來源持續執行和舊格式普通會話續聊。[工作台與底層驗收](session-fork.md) [新寫的跨程序探針](../audit/probe-fork-birth.mjs)

| 操作 | 必須觀測到的結果 |
|---|---|
| 用同一個核心、同一筆 prompt 先後接兩個模型實作 | 只改 host 配置或 adapter。兩邊都提交使用者原文和回合結果，每個模型只呼叫一次。第一段公開文字在提供端送出最後一段前抵達讀取端 |
| 兩個 store 輪流實作相同的 session 操作 | 歷史、續聊、取消、fork、遺失回覆後重連跑同一份驗收。存活 writer 交接後，舊持有人的清理只影響自己仍持有的資源 |
| 停用一個選用工具，或讓其初始化失敗 | 該能力及失敗原因可觀測。普通聊天和其他會話能完成。若該工具是此次操作的必要條件，操作會帶具名原因結束 |
| 取消正在等待工具的回合，並關閉 host | 訊號送達同一次請求。已獲得的資源各結算一次，釋放失敗保留原始原因。MCP 首輪 catalogue 停滯需要獨立案例 |
| 原版 Desktop、Dev 與本機包重開長對話 | 點擊、入列、準備、模型連接、首個公開增量、畫面顯示、持久提交能對應同一筆輸入。冷重開保留未送出列的清除選擇；新失敗另行顯示 |

第一條文字路徑已用同一核心依序接上 Chat 與 Anthropic，再從另一個程序重播。模型替換只改 host 注入的實作。接入下一項能力前，先用事件檢查點指出故障發生在哪個套件，再延伸需要的介面。[實際探針](../audit/probe-event-turn.mjs)

目前已驗證的實體持久後端是 JSONL commit-log。記憶體 journal 用來精確製造並行與失敗次序。第二種獨立的持久後端、長對話的顯示時序與完整組裝仍要分別驗收。Neo 升級自身格式時，以既有 Neo 會話核對重開與續聊。[舊套件審核](package-audit.md) · [首條路徑驗收](event-turn.md)

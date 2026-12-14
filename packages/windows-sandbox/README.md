# @ih-neo/windows-sandbox

Node 24+ ESM，僅用 Node 內建模組。提供 Microsoft Windows Sandbox 的本機先決條件診斷、唯讀快照的 `.wsb` 設定及單次主機收據核對。套件沒有執行工作負載、啟停 VM、變更 Windows 功能或調整 ACL 的入口。

## 診斷現有主機

```ts
import { probeWindowsSandbox } from '@ih-neo/windows-sandbox'

const report = await probeWindowsSandbox(AbortSignal.timeout(15_000))
if (report.platform === 'win32') {
  console.log(report.status, report.feature, report.client, report.cli)
}
```

`probeWindowsSandbox(signal?)` 每次重新檢查，不快取。非 Windows 直接回傳 `{ platform: 'other', status: 'unavailable' }`，不查工具。Windows 回傳凍結的 `WindowsSandboxDiagnostics`，不包含主機路徑、原始輸出或帳戶資料。

| 欄位 | 判讀 |
| --- | --- |
| `architecture`、`cliBuild` | 檢查 x64／Arm64 和 Windows 11 24H2 起的 CLI 組建下限 26100。只反映這兩項條件，無法據此推定版本授權或虛擬化狀態。 |
| `feature` | 系統 Windows PowerShell 以固定的唯讀 CIM 查詢讀取 `Containers-DisposableClientVM`。安裝狀態 1 至 4 分別為 `enabled`、`disabled`、`absent`、`unknown`，沒有資料列為 `not-reported`。工具不可用、啟動受拒、查詢失敗或超時分別為 `query-unavailable`、`query-denied`、`query-failed`、`query-timeout`。 |
| `client`、`cli` | 僅檢查 System32 的 `WindowsSandbox.exe`、`wsb.exe`，以及本機應用程式資料下的 `Microsoft\WindowsApps\wsb.exe` 別名。結果為 `present`、`missing` 或 `unknown`。未搜尋 PATH 或其他安裝目錄，未驗證檔案來源、可執行性或 CLI 版本。 |
| `status` | 有確定缺項即為 `unavailable`，無確定缺項但資料不全為 `unknown`，全部符合為 `prerequisites-present`。這只表示可交由主機進一步驗證，不能當作啟動授權或隔離證據。 |

僅在可信主機環境呼叫診斷。主機須確保 `SystemRoot` 與 `LOCALAPPDATA` 來自本機，禁止工作區或模型覆寫。診斷以絕對路徑啟動系統 PowerShell，停用個人設定檔及互動模式，不呼叫 Windows Sandbox，不列舉會話。查詢程序期限為 12 秒。取消會要求結束該次查詢，等候其管線關閉及進行中的檔案資訊查詢完成，再以 `AbortError` 拒絕。已取消的信號不啟動查詢。

## 準備設定及核對收據

```ts
import { createWindowsSandboxPlan } from '@ih-neo/windows-sandbox'

const plan = createWindowsSandboxPlan({
  scope: 'project-a', sessionId: 'review-1', birth: 'generation-3',
  hostFolder: 'D:\\Snapshots\\Example', snapshotSha256: 'a'.repeat(64),
})
const { configuration, summary } = plan

// 由主機獨立取得當次啟動 ID、終端收據和監督通道的觀測。
declare const sandboxId: string
declare const receipt: unknown
declare const evidence: unknown
const check = plan.verifyReceipt(sandboxId, receipt, evidence)
if (!check.verified) throw new Error(check.reason)
console.log(check.outcome)
```

`createWindowsSandboxPlan(request)` 可在任何平台離線使用，不讀取快照。僅接受上列五個自有、可列舉的資料欄位。作用域、會話和世代須為非空白識別字，不含控制字元或孤立代理碼元。`snapshotSha256` 為主機固定快照內容的 64 位小寫十六進位 SHA-256。`hostFolder` 須為本機磁碟機的完整目錄路徑，限 259 個 UTF-16 碼元，使用反斜線，不接受磁碟根目錄、空段、相對段、環境變數、裝置名稱或尾端空格與點。

- `configuration` 為本機使用的 XML。只把指定資料夾唯讀映射到 `C:\workspace`，停用網路、剪貼簿、麥克風、攝影機、印表機與 vGPU，要求 Protected Client，不含登入命令。XML 含原始路徑，請留在可信主機。
- `summary` 使用新的 `attemptId`，記錄會話範圍、快照、設定及要求的政策。`configSha256` 和 `policy.hostFolderSha256` 分別對設定及原始路徑的 UTF-8 位元組計算。`digest` 對其餘摘要欄位依原順序做 JSON 序列化後計算 SHA-256。摘要及巢狀資料皆凍結。雜湊不具簽章或保密作用。
- `plan.verifyReceipt(sandboxId, receipt, evidence)` 只比對這次計畫。主機從啟動事件取得非全零 GUID，兩份記錄的 ID 須逐字一致。契約接受 JSON 資料，不接受額外欄位、存取器或代理物件。

| 主機輸入 | 必要內容 |
| --- | --- |
| `WindowsSandboxReceipt` | 當次 `digest`、`sandboxId`、`started: true`、`stopped: true` 和 `outcome`，結果限 `completed`、`cancelled`、`failed`。 |
| `WindowsSandboxEvidence` | 獨立觀測的 `backend: 'windows-sandbox'`、`attemptId`、`sandboxId`、`configSha256`、`snapshotSha256`、`policy`、`stopped: true`。政策包含上述七項 `controls`、`mappedFolderCount: 1`、實際來源路徑雜湊、映射目的地、`readOnly: true` 及 `logonCommand: false`。 |

核對結果為 `{ verified: false, reason }`，原因為 `sandbox-id`、`receipt` 或 `evidence`，或為 `{ verified: true, outcome }`。後者只表示資料吻合，取消或失敗仍保留原結果。核對函式不保存消費紀錄，也無法驗證證據來源。

## 主機接入與限制

1. 主機核實 Windows 版本、虛擬化、資源、用戶端及 CLI 的來源與相容性。只交付已授權且內容固定的快照，核對實際磁碟、目錄身分、連結及讀取範圍。路徑格式檢查無法證明這些條件。
2. 每次開啟或重開都建立新計畫，重新核准並核實快照與設定。拒絕或啟動前取消即丟棄計畫。無法證實支援時停止，禁止退回普通程序或 ACL。
3. 主機負責啟動、記錄當次實例 ID、取消以及失敗時的清理。只停止自己建立且仍能確認身分的實例。必須確認已停止才可釋放快照。客體內重新開機不等同銷毀。未確認停止時保留待清理紀錄，重開不可沿用前次收據。
4. 主機須獨立驗證實際隔離及設定在整個會話內有效。單靠 CLI 列表、退出碼或設定原文不足以產生上述觀測。資料缺失時維持未驗證，不得從計畫複製補齊。此處沒有通用命令、程序樹、串流、資源上限或 Linux／WSL2 的執行收據。

## 依據與驗證範圍

[Microsoft 安裝條件](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-install/)與 [Win32_OptionalFeature](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-optionalfeature) 說明功能與安裝狀態。[Windows 版本](https://learn.microsoft.com/en-us/windows/release-health/windows11-release-information)、[Sandbox CLI](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-cli) 和 [設定格式](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-configure-using-wsb-file) 說明組建、實例 ID、停止與共享選項。

本地對照 DSH `741a7ae1` 的 `packages/sandbox/sandbox-windows-acl/README.zh.md`、Codex `1df7f6d4` 的 `codex-rs/mxc-sandbox/src/availability.rs` 和 Neo 的 `packages/sandbox-policy/README.md`。ACL 後端的寫入限制不足以證明讀取與網路隔離。此套件選擇 Windows Sandbox VM，未移植權限變更、MXC／PSEC 或舊執行路徑。

測試使用全新合成資料與模擬的系統查詢。實機啟停、隔離效果、清理及主機接線仍須另外驗收。

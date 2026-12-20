# 將 Neo 根會話放到永久工作區

適用於在臨時資料夾開始工作、之後要繼續使用的 Neo 原生 Git 提案會話。需要已結束回合的單一會話快照，以及當初的實體 Git 工作區。舊 IH 會話匯入與 fork 持有人的移轉不在此入口的範圍內。

**先核對資料格式。** 單會話搬移只接受未綁定狀態根的目標紀錄。若原目錄包含 `.ih-neo-state.json` 和已綁定的目標日誌，請保留整個原目錄。需要搬移該組日誌時，使用[離線日誌搬移](../packages/local-session/README.md#offline-bound-state-journal-migration-cli)的完整清單流程。這個操作不會搬移對話或 Git 工作區。請勿刪除身分檔或從日誌移除綁定欄位。

```powershell
ih-neo relocate --source-home C:/private/neo-snapshot --source-workspace C:/private/original-work --session review --workspace C:/Projects/Review --archive C:/private/review-original
ih-neo relocate verify --session review --workspace C:/Projects/Review --archive C:/private/review-original
```

新工作區和封存必須使用尚未存在的目錄。可用 `--home` 指定目標 Neo 資料目錄，預設為目前使用者的 `.ih-neo`。快照漏了附件時，可重複傳入 `--image FILE` 提供候選原圖。主機核對 SHA-256、長度、格式和尺寸才會採用。用量、訊息或圖片不會送到外部服務。

1. 主機核對來源會話身分、已提交的回合、附件及台帳。對話有待送或執行中輸入，或快照含其他會話、未支援的資源時，搬移會中止。請保留原工作區，不要將來源檔交給不受信任的人。
2. 封存保存每個原始檔的實際位元組和 SHA-256。新 Git 庫具有獨立物件庫。普通 HEAD、提案 base、tip 及其檔案沿用原提交。目的提案取得新實體庫的 binding，不能用舊 binding 寫入。
3. 新會話建立自己的根提交。原來每筆輸入、回答、工具事件與時間照原有順序重建，包含失敗回合。舊用量與顯示台帳保留原值。已保存的摘要必須先核對整份 completed-turn 投影，才可在新出生提交下使用；搬移不會請模型重新產生摘要。已結算的自動摘要及原授權可封存，額外付費的許可不會轉移。
4. 已完成的模型背景工作可以在新會話讀取，搬移收據列出新舊工作 ID。歷史工作不會再次執行。已完成的自主目標保留原生完成證據，原執行台帳可從封存 `index.html` 開啟。原台帳中的回合 ID、成本與工具證據仍指向原始出生提交，不會變成新工作區裡可恢復的執行權。
5. 所需資料齊備後才發佈新會話，並從磁碟重新核對。之後可繼續在新的 Neo 工作區送出訊息。`relocate verify` 可在新增回合後核對搬移當時的前綴，不必連回舊工作區或模型。

封存目錄的 `index.html` 可離線查看各類原始紀錄，`transfer.json` 包含 Git、會話及工作 ID 對照。失敗的暫存工作區可能留下獨立 Git 物件或來源封存。工具不會覆蓋已有的目的地或執行刪除來源的操作。

[實際長對話與桌面重開驗收](evidence/native-relocation-and-plan-retirement-2026-12-06.json)記錄了初次搬移、在新位置完成的一次模型回覆，以及重開後的唯讀核對。驗收檔不含私有對話原文、圖片或連線憑證。

## 桌面重開

Windows 可攜版自帶 Node、Neo worker 及其執行套件。可以用一般桌面捷徑直接指向該程式，指定 `--workspace`、`--session`、`--ih-profile` 與 `--model`。如要使用 Neo 專用的連線設定，再指定 `--provider-dir` 加上本機絕對路徑。這一項只傳給該視窗建立的主機程序，不修改全機環境。請在目前使用者的私人目錄保存供應商設定，勿將金鑰放在捷徑、專案或 Git 中。

設計對照了 [OpenCode 的 session transfer](https://github.com/anomalyco/opencode/blob/e065beb8e7ab93656d71a28367cf9b3b7cfd1581/packages/core/src/session/transfer.ts)和 [Pi 的 SessionManager](https://github.com/earendil-works/pi/blob/582e60be8406d439c71f6e1ee68c39b0740c4d04/packages/coding-agent/src/core/session-manager.ts)。Neo 的 Git 提案、獨立的模型工作與舊目標證據各有自己的身分；搬移後的新權限仍由正常主機流程檢查。

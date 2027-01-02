# Windows x64 可攜版

[v0.2.2 正式版](releases/v0.2.2.md) · [免安裝 ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.2/I-Harness-0.2.2-windows-x64-portable.zip) · [從乾淨原始碼建置](build.md)

Windows 執行檔未簽章。請先核對 ZIP 的 [SHA-256 校驗碼](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.2/SHA256SUMS.txt)與[發佈清單](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.2/release-manifest.json)，再完整解壓到新資料夾，執行 `I-Harness.exe`。從 v0.2.1 或 0.2.2 候選版升級時，請先完成執行中的工作並從系統匣結束程式，不要覆蓋原資料夾。

Neo 可攜版直接由原始碼與 `@ih-neo/*` 套件建置，不需要舊 IH Gateway 或 `IH_NEO_RUNTIME`。下方的本機對照包和歷史 SHA-256 保存開發階段的驗收資料。

## 本機開發與歷史驗收

Neo 可組裝成獨立資料夾，直接以 `I-Harness.exe` 開啟。這份本機對照包使用 Electron 的 `resources/app` 配置，把 Neo 的工作台、worker、CLI、Node 與已驗證的 Neo 套件放在同一個目錄，不包含 `resources/gateway`。[Electron 發行目錄](https://www.electronjs.org/docs/latest/tutorial/application-distribution)

陸續開發的 Neo 對話可[搬到永久工作區並核對原文](native-session-transfer.md)。

## 建立與啟動

在 Neo 根目錄選擇一個全新的輸出目錄。建置器不需要 Gateway 參數或已安裝的 IH，只使用目前簽出的 Neo 原始碼。預設會複製執行建置的 Node；`--node` 可明確選擇含原廠 LICENSE 的 Windows x64 Node 安裝。

```powershell
pnpm install --frozen-lockfile
pnpm local:portable --out "D:/IH Neo local"
& "D:/IH Neo local/I-Harness.exe" --workspace C:/projects/example --session review --ih-profile PROFILE_ID --model MODEL_ID
```

雙擊執行檔會直接進入工作台。可在開啟專案之前使用全部設定。從左側「專案」或「設定 → 專案與工作區」可建立多個專案、加入來源和切換主要資料夾。切換會話時保留原視窗。按左側欄的「開啟工作區」才會出現原生資料夾選擇器，取消後留在工作台。帶 `--workspace` 可直接進入該工作區。唯讀的會話、提案和歷史可離線查看。送出新提示詞時，供應商選擇沿用 CLI 的啟動參數與設定。要測另一份私有副本，可以分別指定 `IH_NEO_HOME` 與 `IH_NEO_DESKTOP_HOME`。側欄的「關於 I-Harness」會列出實際執行方式、Node、Electron 與該次來源是否含本機修改。

包內的 CLI 也可從其他工作目錄執行。以下兩個路徑均指向 portable 內的檔案。

```powershell
& "D:/IH Neo local/resources/node/node.exe" --no-experimental-sqlite "D:/IH Neo local/resources/app/cli.mjs" history --workspace C:/projects/example --session review --json
```

## 組裝與驗證

建置器在同層暫存目錄組裝，完成後才將它移到指定位置；既有目的目錄會明確拒絕。Neo 可攜版直接以 esbuild 打包五種 Neo 模型協議，並暫存 `node-pty`、`koffi`、`@primno/dpapi`、`yaml`、`vscode-languageserver-protocol` 與編譯後的 `@ih-neo/typescript-check`。Windows 電腦使用原生 provider 的 `worker.ps1` 會複製到每個參照它的 bundled ESM chunk 旁（`resources/app/src/worker.ps1`）並列入收據。打包後的 CLI 入口直接啟動隨包 Neo CLI engine，不設定 `IH_NEO_RUNTIME`。打包結束前先以隨包 Node 驗證版本、staged FFI 與 CLI help；不會建立或複製 `resources/gateway`。[建置器](../apps/desktop/scripts/portable.mjs)

`portable-receipt.json` 保留既有欄位格式，包含建置來源、Node 與 Electron 版本、`runtimeEntries: []`、`dependencies: []`、`runtimeBytes: 0`，以及每個 payload 檔案的大小和 SHA-256。來源提交取自最近變動程式或建置輸入的 commit，工作區若有尚未提交的來源差異也會標示。Electron、Node、Neo 與 renderer 套件的授權文件隨包保存。

可從 Neo 原始碼執行同源對照。探針會重新核對完整 payload、兩端實際載入的 renderer 資產、三種 HTTP 協定、離線重送、Git 提案及隔離的 Node 測試。Dev 與 portable 都不需要 Gateway；正式建置與一般測試不需要設定 `IH_AUDIT_GATEWAY`。舊的 legacy oracle 探針若仍讀取該變數，只作為選擇性的歷史封存對照。執行探針需要本機 Git 及[隔離測試前置條件](proposal-tests.md)。

```powershell
$env:IH_NEO_AUDIT_PORTABLE = 'D:/IH Neo local'
$env:IH_NEO_QUALIFY_NODE = 'C:/runtimes/node-linux/bin/node'
node scripts/test-env.mjs node --no-experimental-sqlite audit/probe-portable.mjs
```

這種目錄包適合本機驗證。現行 [Windows 安裝程式](../apps/desktop/installer/README.md)以同一份可攜版檔案建置，未附程式碼簽章或自動更新。安裝程式採用不受限制的原地 overlay 升級：任何既有、擁有者與位置符合的 I-Harness 安裝目錄（官方或重建版本、rc.1、rc.2、舊版、較新版、修改過的檔案或不同 layout／payload）都能直接覆蓋升級，不依賴舊版收據白名單；舊的 obsolete／未知／個人檔案保留，解除安裝只移除目前載荷。Git、已設定模型的憑證、WSL 發行版及選用的 Linux 測試執行檔均由使用者環境提供。

## 2026-12-14 本機預覽

`3da5f3d8` 的交付物為 Windows x64 解壓目錄。已有預覽設定時，從原來的預覽捷徑啟動，可沿用指定的訂閱設定及測試工作區。直接開啟可執行檔會依一般啟動選項選取工作區和設定。兩者都不會從先前會話自動恢復完整存取權。操作及撤回方法見[執行權限](sandbox-and-approval.md#完整存取權與執行中切換)。

| 核對項目 | 實測結果 |
| --- | --- |
| 程式檔案 | 3,112 個，549,671,783 bytes，另有 `portable-receipt.json` |
| 程式清單 SHA-256 | `47d18898042b0e9ccccea7841486efea713dd1144d0ee066109eda82bc62f502` |
| `portable-receipt.json` SHA-256 | `7a470510c6f1e87b312db9170bcb77684423e2f736c123f6c2d14a4378e8f37a` |
| 執行環境 | Electron 44.11.5、Node 24.22.3 |
| 測試 | Windows 385 個測試檔，4,475 項通過。另 4 項 POSIX 案例在 WSL 通過。 |
| 獨立套件 | 66 個套件各自在倉庫外安裝、執行和核對型別。 |
| 桌面操作 | Dev 和可攜版各 18 組情境。含三次啟動的快取比較，兩版共 40 筆驗收紀錄。 |

[桌面驗收](../audit/check-workbench-ui.mjs)使用隔離的測試資料和本機模型端點。原生授權對話框由測試程式回覆，同一回合先啟用、再撤回本機指令。兩版的問題卡、權限卡、允許選單、斜線命令均維持對話寬度和捲軸位置。另以本機端點核對[五種協議的工具呼叫與歷史前綴](../audit/check-tool-wire-prefix.mjs)，以及[編輯器連線](../audit/check-portable-editor.mjs)的重開和中止。

使用者自行登入後，另以可攜版隨附的桌面工作程序接續同一條唯讀會話，實測訂閱模型的工具參數、上下文和快取收據。該次測試未開啟個人桌面視窗或授予本機指令權限。實際命中數取決於服務端，詳見[提示快取與用量](prompt-cache.md)。

[本機驗收紀錄](evidence/windows-preview-2026-12-14.json)列出程式清單、套件雜湊、模擬端點結果及測試入口。自動摘要另驗證選取版本衝突、冷重開及原始收據。已登入帳號的用量和內容保留在本機，不在這份紀錄內。

以上雜湊識別本次本機組裝。舊 ZIP 仍對應上一個預覽版本。本次沒有建立正式安裝程式、更新發行或簽章。

### 本機預覽階段的倉庫接續規劃

桌面標題與執行檔已使用 **I-Harness**。本次在本機核對舊版 `v0.1.18` 和 Neo 的目錄及建置輸入。後續接續原 GitHub 倉庫時，建議從原倉庫目標分支建立獨立的整合提交，保留原有歷史、標籤和舊版下載。先在候選分支核對差異及試用結果，再安排切換預設入口。

| 項目 | 接續前要核對的事 |
| --- | --- |
| 原始碼與測試 | 兩邊的預設程式歷史起點不同。保留來源提交與[套件對照](legacy-package-inventory.md)。現有 `baseline/` 有封存的舊測試，Neo 的 [Vitest 設定](../vitest.config.mjs)將其排除。新驗收只執行 Neo 的測試。 |
| 建置輸入 | 歷史預覽的[本機建置器](../apps/desktop/scripts/portable.mjs)曾需要 Gateway；P6 已移除該前置條件，現在只使用 Neo 原始碼與隨包直接暫存的模組，`portable-receipt.json` 的 runtime 欄位為空。 |
| 持續整合 | 舊倉庫的 [Windows 驗證](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/.github/workflows/verify.yml)會執行舊指令。將其改接 Neo 的型別、套件邊界、獨立安裝、模型協議及桌面測試，另提供 Linux 測試環境。保留必要的來源標示和第三方說明。 |
| 程式與資料 | 顯示名稱可沿用。保留 Neo 的識別、`.ih-neo` 資料及訂閱設定位置，避免開啟原安裝版的會話庫或重建任何權限。不自動匯入舊 IH 會話。 |
| 安裝及回退 | 舊版有[獨立桌面安裝流程](https://github.com/ivankwanpn/I-harness/tree/e74619234fefd1af48e5943031042e8ce304f245/packages/desktop/installer)。切換前要測試全新安裝、升級、取消、解除安裝及回退，核對各自資料仍可開啟。沒有驗收前維持本機預覽。 |

這次只核對了本機檔案。沒有修改舊倉庫、預設分支、更新通道或公開下載。

## 2026-12-13 本機對照包

`df013b82` 的 Windows x64 對照包有 3,060 個程式檔和一份 `portable-receipt.json`。ZIP 包含整個目錄。請解壓到空資料夾，再執行其中的 `I-Harness.exe`。最長相對檔名為 142 個字元。選較短的目的路徑可留出解壓空間。使用相同的工作區、設定和資料目錄時，現有 Neo 會話可重開。啟動多個版本前先確認沒有其他視窗正在寫入同一會話。

| 核對項目 | 值 |
| --- | --- |
| 實際大小 | 220,264,276 bytes |
| ZIP SHA-256 | `3537d075bd223b3b1a4b6b08506b1e60a6d634c9e0e371f968b6e95a5f314e72` |
| 程式清單 SHA-256 | `2c1ed15075ebeb9273ec411121b1d0bd01ad2a3ec61f567dc691c953b3c6fece` |
| 執行環境 | Electron 44.11.5、Node 24.22.3 |

這些雜湊用來核對這一次的本機檔案。不同時間重新封裝時，壓縮檔的時間欄位可能會改變。這份對照包沒有正式安裝、更新或發行簽章。

## 用量與多供應商驗收

從 Neo 根目錄執行以下命令，第一個參數為已存在的本機驗收暫存目錄，後兩個分別為 Dev 使用的 Gateway 與同源可攜目錄。兩版各自開啟隔離的 Electron 設定檔，使用本機測試模型，將畫面和結果保存在驗收目錄。比較時以使用者操作後的狀態、收據和數字為準，逐一檢查不同視窗尺寸。每次執行會不同的欄位包括執行方式、程序 ID、測試連接埠與時間。

```powershell
node audit/check-workbench-ui.mjs "$env:IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT" "$env:IH_AUDIT_GATEWAY" "$env:IH_NEO_AUDIT_PORTABLE"
```

[同名模型測試](../audit/workbench-ui/usage-profiles-native.cjs)會建立五條 loopback 連線，核對每條連線的命中、未命中與總分母。驗收逐格核對兩張表的六個用量欄和合計，並確認切換篩選不會重送模型請求。[跨程序續接](../audit/workbench-ui/cache-continuity-native.cjs)分別開啟三個程序，最後只核對舊收據。這兩組工作台驗收以獨立的啟動清單和測試設定執行。同磁碟上的測試使用[硬連結](../audit/portable-probe.mjs)讀取程式檔，主程式的進入點和收據維持原樣。

## 工具結果分頁的 Windows 同源比對

2026-12-03 的分頁驗收使用 `0689a3a6`。Dev 和可攜版以 Chat、Responses、Messages 比對批次讀取、局部查回、整份原件回讀和第一時間交付整頁，各組實際請求本文與公開會話紀錄相同。兩個可見視窗均接回重載前的單一首段，按停止時原連線中止。Node 24.22.3 配現有安裝版與 v0.1.16 runtime，兩次全套件均為 22 檔、151 例通過。[該次比對與本機包 SHA-256](evidence/full-tool-results-2026-12-03.json)

來源 `1a49f45f` 已在兩個獨立 Windows 視窗驗收。Dev 與可攜版都能顯示哪一筆模型請求使用了工具結果摘錄。在回覆首段重新整理後仍只顯示一次，按停止會中止原連線。另以 CLI 的 Chat、Responses 與 Messages 三條路徑，逐位元組比對批次查閱、取回大型結果及接續讀檔的 11 筆請求。最終兩組 Neo 全套件均為 22 檔、148 例通過，分別使用本機安裝版與公開 v0.1.16 的 IH runtime。[同源證據與套件 SHA-256](evidence/result-pages-2026-12-03.json)

## 2026-12-03 長回合 Windows 實測

實際開啟 `I-Harness Dev` 和可攜版 `I-Harness`，側欄與「關於」都顯示 I-Harness。兩個版本均回報原始碼 `61137191`、Node 24.22.3 與 Electron 44.11.5。隨包執行的 worker 使用自己的 `resources/node/node.exe`。新專案的套件識別碼為 `ih-neo`，這次驗收使用獨立的兩份 Neo 會話副本。

| 操作 | Dev 與可攜版的實際結果 |
|---|---|
| 在已有 2,048 回合的會話中連續查閱 80 筆不同的原始需求 | 80 筆工具結果全數提交，第 81 筆模型請求交回文字。回答途中重載畫面，首段仍只顯示一次。 |
| 第二回合查閱 64 筆原文後按停止 | 原 HTTP 連線中止，會話提交一次 `turn/stopped`。兩回合全部 146 筆請求的本文在兩版逐筆相同。 |
| 用已設定的 DeepSeek 接續實際 UTF-8 改碼對話 | Dev 使用 12 次工具，可攜版使用 11 次。兩者均逐字引回第 41 筆使用者裁定，原對話和 Git 提案可再核對。 |

CLI 另以三種協定核對請求本文、工作區讀取及離線重送，並在隔離的 Git 提案修改程式、執行測試。Dev 與可攜版得到同一棵 Git 樹和相同的測試輸出。最終 Neo 測試套件含 22 個檔案，分別配已安裝及 v0.1.16 的 IH runtime 執行，兩組皆為 138 例通過。完整跑使用兩個 worker 和原測試期限。先前有一次預設平行度的 Git 案例超過五秒，該檔單獨執行八例通過。[同源比對、測試數字與 SHA-256](evidence/portable-2026-12-03.json)

# 執行專案原有的 Vitest 測試

在已建立的 Git 提案會話打開「工作台工具 → 背景工作」，展開「專案測試」。選擇套件目錄，讀取它在該提交宣告的測試指令。選取 Linux Node 並匯入相符的 Linux 依賴後，按「執行測試」。輸入下一則訊息、切換檔案或停止前景回合都不會重新執行測試。要中止測試，請停止該筆背景工作。

## 準備執行環境

- 原生環境使用 Linux、systemd 使用者範圍與 bubblewrap。Windows 使用 WSL2，預設發行版為 Ubuntu。可透過 `IH_NEO_WSL_DISTRO` 選擇另一個已配置的發行版。
- 從現有控制項選擇工作區外、你信任的 Linux Node。工作區設定保存其 SHA-256，實際執行前再核對。啟動參數 `--verify-node` 或 `IH_NEO_VERIFY_NODE` 也可指定執行檔。Windows 的 node.exe 無法充當 Linux 執行檔。
- 「匯入工作區依賴」使用目前工作區已安裝的 node_modules。「選擇依賴來源」可指定另一份已準備的 checkout 根目錄。來源中的套件清單、鎖檔與封存依賴設定必須符合原提交。目錄內應有相符的 Linux 原生模組，例如 Vite 所需的 esbuild 或 Rollup／Rolldown。若設定來自上層套件，該層解析到的依賴也要準備。
- 匯入收據記錄實際讀取的套件位元組、Vitest 版本、依賴輸入指紋與封存雜湊。它不證明 npm 來源的身分，也不代替套件管理器的完整性檢查。Neo 執行測試時不連線安裝缺少的東西。
- 測試快取可透過 `IH_NEO_TEST_CACHE_DIR` 放到專案外的另一個磁碟。這只改變此工作區的測試封存與暫存位置，已完成的工作收據仍能從原會話開啟。已存在的快取不會自動搬移，會話資料維持原位。WSL 仍會使用其 Linux 私有暫存空間。

### 檢查目前的 Linux Node

選擇執行檔只讀取檔案，並在同一份工作區設定保存位置和 SHA-256。「檢查執行環境」或 `ih-neo test runtime --check` 才會在 Linux 隔離環境探測版本、處理器、模組 ABI 和 libc。探測不掛載專案或依賴映像。主機只在當前設定和發行版保持相同時沿用顯示資料。實際執行會重新核對私有副本，並將觀察值寫進當次收據。

同一個工作可能因重連而再次送達。只有原會話世代、操作、測試選擇、發行版和 Node 摘要相符時才能重用。舊收據須記錄相同的執行檔摘要。開著面板時經 CLI 改選執行檔，舊面板不能用原確認送出新環境的工作。執行檔的位置未變而內容不同時，請重新選擇你信任的版本。

匯入同時記錄直接必需依賴的 `os`、`cpu`、`libc` 宣告與可確認的唯一原生入口。清單標出已知衝突及相關套件，執行前再核對封存檔。可選套件、JS 載入器旁的其他平台二進位檔、無法判定的檔頭和舊版無附加證據的快照，不足以證明不相容。兩種 Bun 鎖檔 `bun.lock` 與 `bun.lockb` 各自按原始 Git blob 參與指紋，即使同時有 npm 鎖檔也要比對。未見衝突仍須取得實際測試結果。

## 哪些指令可執行

測試方案從選定提交的 package.json 讀取。直接宣告的 `vitest run test`、設定檔、重複的 `--project` 與常見的位置篩選條件都能保留。適用的 `vitest` 預設入口會以單次、非互動模式執行。子套件可以明確選用同一個倉庫內的上層設定。具名腳本可以從同一個選單選取。指令若需要前置建置、額外生命週期腳本、shell 串接、監看或未支援的參數，會保留原指令並說明為何無法執行。

例如 [DSH 原始套件清單](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/package.json)的主測試要先建置原生元件。只跑其後的 Vitest 不能代表整條指令成功。[ZCode 的設計套件](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/design-plugin/package.json)直接宣告 `vitest run test`，而[其上層設定](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/vitest.config.ts)會從自己的位置載入 Vitest。兩個位置可以使用相同版本、不同 peer 解析的套件。

執行器固定啟動依賴快照中的 Vitest，以一個 worker 執行並輸出 JSON 報告。測試、設定與外掛只在私人副本中執行。可以寫入測試資料或 Vite 暫存，原 checkout 和 Git 提案不會因此變更。此環境提供 Node 和已匯入的依賴，不提供通用主機 shell、系統瀏覽器、使用者家目錄或外網。

## 讀取工作收據

測試工具按需載入。一般 Git 提案回合不用額外攜帶 Vitest 的整段用法。比對請求時需使用桌面主機本身，因為 CLI 的普通對話與桌面的背景工作掛載方式不同。相同請求內容不保證供應商的快取仍然存在。

| 觀察到的結果 | 工作台呈現 |
| --- | --- |
| 缺少對應提交的依賴、無法核對 runtime 或指令不支援 | 說明準備失敗的原因，尚未執行的工作不會有測試通過數。 |
| 程序退出且有可核對的框架報告 | 顯示實際收集、通過、失敗、略過、待辦等數字。回報的失敗檔若能對應提交內的 blob，可以點回當時原文。 |
| 程序退出非零，設定或框架未產生有效報告 | 保留非零退出與診斷。缺少報告時無法確認個案數。 |
| 沒有測試或全部略過 | 不會回報通過。 |
| 使用者中止、達到明確指定的時限或輸出超出收集預算 | 標示停止或未完整，程序清理與收據失聯另有狀態。 |

失敗訊息會標出是測試案例、測試檔或程序層級的回報。分類說明訊息從哪裡來，真正原因仍要結合原測試與執行環境判斷。框架報告與 stdout／stderr 分開收集。測試數是框架在隔離環境內的報告。原生監督程式另行記錄退出碼、管線結束、位元組雜湊和整個範圍是否已清理。[Vitest 的 JSON reporter](https://vitest.dev/guide/reporters.html#json-reporter)提供框架層資料。新 Vitest 工作預設沒有牆鐘時限，CLI 可以為單次工作指定 `--timeout-ms`。每個隔離範圍仍限制資源。來源與依賴分別支援最高 256 MiB 與 2 GiB 的未壓縮封存，記錄的框架報告與程序輸出也有獨立預算。

只改程式碼或測試時可以沿用同一份依賴。改變清單、鎖檔或相關輸入後，舊快照不會自動套用到新版本。工作收據綁住原會話、原操作、提交、實際 Linux runtime 與依賴。相同操作重連會取回原收據。工作完成後仍可重新開啟，無須再執行測試或呼叫模型。從快取移除依賴時，已受理且已取得副本的工作保留自己的內容，歷史收據不會刪除。

[驗收紀錄](evidence/isolated-project-tests-2026-12-06.json)包含 Neo 與 ZCode 原始套件實測、超過一分鐘的背景工作、快取移除後的原收據、三個 Vitest 版本與 Dev／可攜版對照。

## CLI 與 agent

```sh
ih-neo test init --session billing
ih-neo test list --session billing --package packages/billing --json
ih-neo test runtime --set /trusted/linux-node
ih-neo test runtime --check --json
ih-neo test prepare --session billing --revision COMMIT --package packages/billing --from PREPARED_CHECKOUT --json
ih-neo test run --session billing --revision COMMIT --package packages/billing --script test --dependencies IMAGE_SHA256 --operation-id audit-1 --json
ih-neo jobs --session billing --job-id JOB_ID --json
ih-neo test forget --session billing --revision COMMIT --package packages/billing --dependencies IMAGE_SHA256
```

`test init` 是明確建立 Git 提案的操作，不需要先送模型提示詞。既有一般會話不會被自動轉換。模型可透過 `list_project_tests` 查詢並用 `start_project_tests` 提交已準備好的測試。人員選取執行檔與匯入／移除依賴的操作不提供給模型。原來的 Node 內建測試、TypeScript 型別檢查仍使用各自的入口。

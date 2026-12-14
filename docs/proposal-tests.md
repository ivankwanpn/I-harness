# 在隔離環境驗證 Git 提案

開發者選取 Git 提案後，Desktop 的 `start_tests` 先提交背景工作，把工作 ID 交回當前回合。工作台依程序事件顯示進度與終止收據，執行期間仍可繼續對話。一次性 CLI 的 `verify_tests` 會等到取得終止收據才交還結果。兩種入口皆依完整 commit SHA 執行同一套 Node 原生測試。提案在選取和取檔之間已變更時，驗證器回報 `STALE_PROPOSAL`。[背景工作的所有權與重開語意](live-input.md)

## 啟用

在已有 IH 模型設定的 Windows 開發機上，可用以下方式啟動。將路徑換成這次要操作的工作區和受信任的 **Linux 版** Node 執行檔；這個檔案放在工作區外。新提案用 `--propose` 建立。若要驗證已有的提案，原會話也可只開啟讀取與驗證。

```powershell
pnpm neo:desktop --workspace C:/projects/example --session fix --propose --ih-profile PROFILE_ID --model MODEL_ID --verify-node C:/runtimes/node-linux/bin/node
pnpm neo ask --workspace C:/projects/example --session fix --propose --ih-profile PROFILE_ID --model MODEL_ID --verify-node C:/runtimes/node-linux/bin/node "請修正程式並在修改後的 revision 實際跑 Node 測試。"
```

受測環境是 Windows 上的 WSL2 Ubuntu、bubblewrap 0.9.0、使用者 systemd manager 與 cgroup v2。可用 `IH_NEO_WSL_DISTRO` 選擇已安裝的發行版。驗收使用 Node 24.22.3 的 x64 Linux 二進位；官方封存檔與實際執行檔的 SHA-256 均列在收據。套件也有原生 Linux 啟動路徑，這輪的物理驗收在 Windows → WSL2 上進行。[官方 Node 下載雜湊](https://nodejs.org/dist/v24.22.3/SHASUMS256.txt) · [本機驗收](evidence/verification-2026-12-03.json)

### Windows 無法啟動驗證時

Windows 先用所選發行版的 `wslpath` 轉換監督程式、Node 和必要的封存檔路徑。這個步驟失敗時，尚未派送專案指令。下列錯誤適用於 Node 測試、Vitest、專案腳本和隔離 Shell。

| 錯誤碼 | 可以確認的狀態 |
| --- | --- |
| `VERIFY_WSL_UNAVAILABLE` | 無法啟動轉換程序。 |
| `VERIFY_WSL_MAPPING_TIMEOUT` | 路徑轉換超過 12 秒。這項時間只管轉換程序，與使用者的專案命令執行多久無關。 |
| `VERIFY_WSL_MAPPING_EXIT` | 轉換程序以非零狀態退出，訊息保留退出碼。 |
| `VERIFY_WSL_MAPPING_OUTPUT` | 回傳值超出大小限制，或沒有得到單一絕對路徑。 |

取消時保留原取消原因。所有已啟動的轉換程序關閉後才會結算。診斷不轉傳指令列、使用者路徑或 WSL 錯誤輸出。[共同轉換](../packages/proposal-verifier/src/vitest-platform.mjs) · [失敗及取消驗收](../packages/proposal-verifier/test/vitest-adapter.test.mjs)

## 什麼可以當作通過的證據

Git adapter 依照指名的 commit 讀取完整 tree 與原始 blobs，逐筆驗證 Git 物件雜湊、相對路徑與檔案模式。監督程序在私有暫存目錄再驗一次 blob，將乾淨的樹以唯讀方式掛入執行環境。測試使用獨立的網路及 PID 命名空間、空白環境變數和暫存目錄。只有主機選定的 Node、測試 reporter、系統函式庫與該版程式進入環境。[Git 快照](../packages/git-workspace/src/index.ts) · [執行與結算](../packages/proposal-verifier/src/guest.py)

目前每個快照最多 4,096 個一般檔案、合計 32 MiB。遇到符號連結或 submodule 會明確拒絕整份快照。執行時核對自己的 cgroup，包含記憶體 768 MiB、零 swap、96 個 tasks 和 CPU 配額 150%。測試限時 60 秒，暫存檔案系統 64 MiB，每條輸出流的收集預算為 1 MiB。這個 recipe 執行 `node --test`，可載入提案中已提交的相依程式。套件安裝、任意 shell 命令與其他測試框架有各自的接入工作。

可引用的 `passed` 收據包含所選 revision、執行檔 SHA-256、run ID、自然退出碼、整個執行範圍已清空、原生測試統計，以及 stdout/stderr 的 EOF、位元組數及完整雜湊。文字預覽有上限。Node 可能把空白測試檔計為一個成功檔案，因此還要核對各檔實際註冊的測試數。過期版本、無已執行案例、輸出超額及失去原生收據都有具名結果。[結果判定](../packages/proposal-verifier/src/index.mjs)

停止請求若在驗證器完成結算前抵達，即使已觀察到退出碼 0，該次執行也會記錄停止。監督程序依該次 scope 的成員和 Linux pidfd 停止原工作，退出後等候兩條輸出流與剩餘程序。Desktop 將受理收據寫入原回合的 `tool/result`，將終止收據寫入背景工作的紀錄。同步 CLI 將終止收據寫入原有的 `tool/result`。兩者均可離線讀回已提交的收據。重開時若只有請求，會保留待確認狀態。

## 重跑驗收

真實 DeepSeek 會話先在舊提案驗證 8 例，再於同一個開發對話修改測試、提交新 revision 並呼叫工具。新提案 `97c7932a` 通過 10 例。逐檔檢查確認只在測試檔新增 51 行，原有八例和程式本體保持原樣。使用同一份十例測試驗證原始錯誤實作時，4 例通過、6 例失敗。離線重開工作台可讀回原收據並查看該提案的 diff。[兩次真實執行與獨立對照](evidence/verification-2026-12-03.json)

```powershell
$env:IH_AUDIT_GATEWAY = 'C:/Program Files/I-harness Desktop/resources/gateway'
$env:IH_NEO_QUALIFY_NODE = 'C:/runtimes/node-linux/bin/node'
node scripts/test-env.mjs npx vitest run --maxWorkers=1
```

物理測試會讀取實際 Git 物件，驗證唯讀掛載、獨立網路、私有暫存區、原檔和工作樹狀態。此外會製造測試失敗、空測試檔、輸出超額、按停止時已有退出碼、執行中有子程序，以及失去呼叫者的情況。[實體 guest 案例](../packages/proposal-verifier/test/guest.test.mjs) · [呼叫者中斷](../apps/cli/test/verification-interruption.test.mjs)

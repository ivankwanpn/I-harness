# 工具核準與執行範圍

此文件區分兩個責任。執行主機決定檔案、程序、網路及憑證實際可用的範圍。核準策略只處理已登記的工具在該範圍內的一筆請求。UI、模型輸出、旁問、計畫核准及問題逾時都不能自行擴大範圍。

一般工作區的代理指令及手動終端機直接在作業系統執行，沒有沙箱隔離。若是 Git 提案，可從盾牌的「會話權限」查看沙箱。提案的隔離指令與驗證工作使用下述路徑。Windows 透過 WSL2 執行，原生 Windows Sandbox 目前只提供 CLI 預檢，MXC 屬於獨立驗收。

## 執行提案中的指令

從「背景工作 → 隔離指令」輸入 Linux sh 命令，先預覽再按「確認在背景執行」。也可以在提案的 `.mjs` 檔案上直接執行 Node。兩者都使用原提交的唯讀副本。程式只能在私有暫存區寫入。此入口不會執行原主機的 PowerShell、讀取人工終端、安裝依賴或寫回工作目錄。

CLI 同樣先預覽。把回傳的完整摘要放在第二次要求的 `--confirm`。CLI 會等到命令結束，按 Ctrl+C 可停止這一筆工作。模型與桌面走背景工作，等待時仍能送出普通訊息。

```powershell
pnpm neo command --session main --revision COMMIT --shell "wc -l src/main.ts" --json
pnpm neo command --session main --revision COMMIT --shell "wc -l src/main.ts" --confirm DIGEST --operation-id inspect-lines
pnpm neo command output --session main --id JOB_ID --stream stdout --offset 0
```

執行前請先在[專案測試](project-tests.md)選擇 Linux Node。命令在 `/workspace` 啟動，預設沒有期限。除了 shell 內建操作和 Node，只提供 `cat`、`ls`、`wc`、`grep`、`sed`、`head`、`tail`、`sort`、`cut`、`tr`、`find` 和 `diff`。收據分開列出核准計畫與當次觀察到的主機、程序上限和隔離狀態。無法證明環境相符時不能交回成功結果。

| 操作 | 必須核對的事實 |
|---|---|
| 啟動 | 工作區與會話世代、提交、命令原文、執行檔 SHA-256、平台與發行版、是否開啟輸入、指定的期限與政策一致。客體回報的環境須獨立於原請求。 |
| 送入文字 | 只有已選擇互動輸入且仍在執行的同一程序能收取。每次最多 4096 個 UTF-8 位元組。模型要逐筆核准，重送相同要求只查回舊收據。未取得確認時不可猜測結果或自動重送。 |
| 結束輸入 | 只有明確的 EOF 能在工作執行中關閉輸入。停止工作時先收回寫入權，停止整個程序範圍，再釋放管線。 |
| 查看輸出 | 每條串流保留前 1 MiB。超出時繼續排空，記錄完整串流和已保存部分各自的長度及 SHA-256。清單不夾帶所有工作的文字。 |
| 判斷能否結案 | 必須是相同提交、原工作正常退出、退出碼為零、兩條串流均已結束且程序樹已排空。讀取已保存的片段不會使過期工作重新有效。 |

程序輸入和核准方式參考 [Codex 的輸入核對](https://github.com/openai/codex/blob/1df7f6d42bbd503a21da85e3af91d60e497921d3/codex-rs/core/src/unified_exec/process_manager.rs)、[DSH 的背景工作](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/shell/tool-bash/src/background.ts) 和 [OpenCode 的工作通知](https://github.com/anomalyco/opencode/blob/7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385/packages/core/src/tool/plugin/shell.ts)。[實機指令驗收](../apps/desktop/test/project-commands.test.mjs) · [互動輸入與停止](../apps/desktop/test/isolated-shell.test.mjs) · [失效與證據](../packages/local-session/test/command-boundaries.test.mjs)

## 查核過的參考設計

| 來源 | 可核對的行為 | Neo 的採用範圍 |
|---|---|---|
| Codex | `approvals_reviewer` 選擇由使用者或自動審查者處理符合條件的請求。更換審查者不改沙箱。[官方設定參考](https://developers.openai.com/codex/config-reference/#configtoml) · [官方核準與安全指南](https://developers.openai.com/codex/agent-approvals-security) | 先由受信任的宿主決定作用域，再核對精確的操作與審查結果。 |
| OpenCode | 核準請求的操作、資源及參數可供檢查。資源模式比對有平台差異。[操作策略](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/core/src/permission/policy.ts) · [權限卡](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/requests/session-permission-dock.tsx) | 卡片優先說明行為及目的地，完整參數保留。此版本針對完全相符的操作重用人工核準。 |
| ZCode | 使用者能看到核準原因、一次或較長範圍選項。計畫意圖與權限在輸入介面有獨立語意。[核準選項](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/PermissionDialog.tsx) · [模式控制](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/composer/V4ComposerModeControls.tsx#L46-L85) | 計畫核准不等於執行授權。記住的許可可以單獨撤回。 |
| DSH | 沙箱策略將會話模式、工作區及多個執行介面的限制分開。Windows ACL 後端用受限權杖和 ACL 限制子程序的寫入或刪除範圍。[沙箱策略](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079/packages/sandbox/sandbox-policy) · [Windows 後端](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079/packages/sandbox/sandbox-windows-acl) | 每個後端須能證明自己實際執行的能力。Neo 的 Git 提案和 WSL 隔離驗證各有明確作用域。 |

## Neo 的合約

- **要求核准**是新普通對話的預設模式。一般讀取及更新待辦、共享任務進度免問，改檔或執行指令前會先詢問。「允許一次」只涵蓋該次呼叫。支援重複核准的操作才提供「此會話持續允許相同操作」，限目前視窗和原會話，主機仍會核對參數、模型與來源。可在「會話權限」撤回。
- **代我核准**使用「設定 → 代理偏好」指定的代審模型。一般專案讀取、純計算的 `run_code` 入口、待辦和共享任務進度不呼叫代審模型。程式內的每個工具另行核對。可代審的操作包括獲授權的工作區文字檔建立與精確編輯、`run_command`、Team 主代理建立隊友、傳訊或請求中斷，以及 Git 提案的補丁和已核對的符號重新命名。代審不能提高子代理的角色權限。
- **完整存取權**由使用者在桌面主程序管理的確認框核對風險，並由主機逐筆核對。適用範圍及撤回方式見下節。
- **問題卡**只回傳資訊。手動略過和逾時未回答都有明確結果，與工具核准分開。計畫與排程也保留原會話權限。排程模型任務以固定模型路由、既有會話身分及唯讀工作範圍送出。

代審模型沒有工具。每次審查會送出主機能核實的相關使用者指示和已生效的引導，連同操作來源、授權範圍、預期影響和參數。Goal 續輪可使用可追溯的人類指示或使用者設定的目標。這些資料可能包含程式碼、指令或分工提示，審查可能計費。主機不附上整段對話，工具結果與隊友訊息不能充當授權。使用者文字合計上限為 4096 個 UTF-8 位元組，操作參數上限為 6500 個位元組，完整審查資料上限為 16 KiB。

代審可允許、拒絕或交給你決定。缺少可核實的指示、超出限制、偵測到疑似憑證、審查失效或無法驗證回覆時，會請你單次決定。電腦控制和 MCP 操作不交給代審模型。避免在指示或工具參數放入秘密，敏感資料檢查無法辨認所有格式。[主機核對](../apps/desktop/src/approval-reviewer.mjs) · [代審模型請求](../packages/local-session/src/model-work.mjs)

## 完整存取權與執行中切換

在盾牌選單選取「完整存取權」。確認框列出檔案、網路、指令及電腦控制的影響。點「了解更多」可核對起始資料夾、費用與撤回限制。按「啟用完整存取權」生效，按「取消」或 Esc 則維持原狀。授權限於原工作區的原會話，不會轉移給分支、側邊對話或排程。舊唯讀會話、受限角色或缺少可用本機執行器時，這個選項會停用。若工作區包含 Neo 的私人狀態或設定目錄，請改開較小的專案資料夾。[私人目錄限制](coding-tools.md)

**舊確認不會自動擴大。** `full-access-v2` 包含自動核准受管理指令與電腦控制，但不含主代理核准委派測試。`full-access-v3` 加入這項能力，先前版本的會話首次使用新範圍時須重新確認。

每個會話記住最近的模式選擇。盾牌顯示「完整存取權 · 待驗證」時，視窗尚未取得有效授權。桌面主程序可用系統加密保存新版確認。重開後首次需要完整存取權時，會核對設定檔、實體工作區、會話及其建立身分，通過後才在本視窗重新授權。紀錄遺失、損壞或無法解密時會再次詢問。切換到其他模式後會撤回本次授權並移除確認或寫入撤回標記。若兩者均無法保存，介面會提示你在重開前檢查儲存權限。[確認紀錄](../apps/desktop/src/access-consent.cjs)

| 情況 | 會發生什麼 |
| --- | --- |
| 普通訊息及 Goal | 主代理可使用本輪已授權的讀寫、指令或驗證工具。Goal 續輪另須核對目標版本與執行授權。模型請求可能產生費用。 |
| `run_command` 和 `run_local_command` | 完整存取權生效後，兩種指令均可在主機核對後自動執行，包括透過 `run_code` 發起的合格呼叫。指令以目前系統帳戶執行，可讀寫工作區外的檔案及使用網路。復原 Git 提案無法撤銷這些直接變更。`run_command` 只在前景執行。 |
| [Team 內建檢查](agent-teams.md) | 主代理可為測試或診斷隊友明確核准本次指派的單一內建檢查，免去這一次原生視窗確認。測試以目前帳號執行，沒有沙箱隔離。未核准的檢查和自訂清單仍逐次詢問。 |
| 隔離指令與提案 | 指定 Git 提交的 Linux 隔離驗證繼續遵守原有約束。模型的提案編輯工具只變更該提案。人工終端機的互動狀態不會提供給模型。 |
| Team | 已啟用 Team 時，主代理可依授權分工。隊友回報也可能喚醒主代理，按該輪授權繼續工作。隊友本身只能使用其角色獲准的工具，不繼承主代理的兩種指令。另行設定的檢查工具遵守各自的核准規則。 |
| 電腦使用 | 已啟用的 `cua_observe` 和 `cua_control` 可免逐次工具卡。唯讀與控制各自核對應用程式授權，首次使用系統輸入時另問本次會話是否允許控制滑鼠及鍵盤。[電腦使用](desktop.md) |
| 其他同意事項 | 本機指令權限不會授予新的訂閱、外掛登記、任意模型收件人或 MCP 工具許可。超出自動核准範圍的工具要求會被拒絕。使用者問題仍依問題卡及略過設定處理。 |
| 執行中切換 | 已發出的模型請求無須重送，下一次請求會更新工具清單。撤回完整存取權再授權，仍不能用舊指令的核准收據啟動程序。 |
| 排隊訊息和 Goal 下一輪 | 主機開始前會重新核對授權。有差異時保留原始入列紀錄，另記政策切換。先前的 Goal 不會因你後來選了完整存取權而自動提升權限。重新載入會話日誌本身不會恢復完整存取權。 |
| 撤回與中止 | 撤回完整存取權時，主機會要求停止原授權下仍受管理的背景本機指令。正在執行的前景指令可能繼續，逾期時不再轉入背景。按「停止目前回合」會要求取消前景指令，已轉入背景或直接在背景啟動的指令則需另用 `stop_local_command`。若無法確認全部子程序已停止，請先核對實際結果。 |

**切換時已有待核准項目。** 舊卡失效後，仍可執行的待決寫入或指令會要求新的人工決定。切換到完整存取權也不會讓這些舊請求自動通過。符合範圍的一般讀取可在完整存取權確認後直接繼續。舊會話內部仍可沿用 `ask-all` 或 `scoped`，兩者都不列於選單。從 `ask-all` 切到「要求核准」時，待決的一般讀取仍會換發新卡，後續一般讀取免問。若本輪曾用 `scoped`，核心在這一輪仍會停用要求逐次核對的工具。[切換測試](../apps/desktop/test/live-approval-policy.test.mjs) · [核心測試](../packages/core/test/live-approval.test.mjs)

`run_local_command` 在 Windows 使用非互動的 Windows PowerShell。指令上限 16 KiB，標準輸出和錯誤輸出各保留前 64 KiB。前景預設等待 120 秒，最長 600 秒。等候期滿時，若仍獲授權且有空位，可轉為背景工作並回傳 `status: 'running'`、`jobId` 和部分輸出。`run_in_background: true` 會直接在背景啟動並忽略 `timeoutMs`。每個桌面主機最多同時保留 24 個未結束的背景工作。沒有空位時，新背景指令會在啟動前被拒絕，前景指令逾期則要求停止。

可用 `check_local_command` 查看狀態和分頁輸出。原主機退出時會要求停止受管理的背景指令。支援日誌的桌面執行器會保存操作及程序識別資料，重開後可依可核實的紀錄唯讀查詢狀態或退出碼。重開不保證恢復程序，亦無法憑舊紀錄取回輸出或停止程序。若結果為 `unconfirmed`，請先核對實際變更再決定是否重試。[本機指令日誌](../apps/desktop/src/local-command-journal.mjs)

[Codex 0.177.4 的核准預設](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/utils/approval-presets/src/lib.rs)將詢問方式和執行範圍一起配置。[DSH 的預設組合](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/interaction/permission-presets/src/index.ts)也保留兩項設定。[ZCode 的服務](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/permission/service.ts)優先處理額外確認要求。Neo 分別由[桌面原生視窗](../apps/desktop/src/main.cjs)、[逐筆工具政策](../apps/desktop/src/window-approvals.mjs)、[實際執行器](../apps/desktop/src/local-command.mjs)及[回合核心](../packages/core/src/session.ts)負責。

[一般會話與佇列](../apps/desktop/test/live-approval-policy.test.mjs) · [Goal 雙向切換](../apps/desktop/test/goal-live-approval.test.mjs) · [桌面選單與主程序](../audit/workbench-ui/access-native.cjs)

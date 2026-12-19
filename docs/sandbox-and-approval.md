# 工具核準與執行範圍

此文件區分兩個責任。執行主機決定檔案、程序、網路及憑證實際可用的範圍。核準策略只處理已登記的工具在該範圍內的一筆請求。UI、模型輸出、旁問、計畫核准及問題逾時都不能自行擴大範圍。

從輸入框的盾牌選單開啟「會話權限 → 沙箱」。只有提案的隔離指令與驗證工作使用這條執行路徑。Windows 透過 WSL2 執行，原生 Windows Sandbox 目前只提供 CLI 預檢，MXC 屬於獨立驗收。手動終端機及完整存取權的本機指令直接在作業系統執行。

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

- **允許一次**只對應一筆待決的工具呼叫。下拉提供「此會話持續允許相同操作」。可重複許可只存在於目前視窗、原會話身分及支援的操作。保存的比對包含作用域、參數、模型與已知來源證明。換模型、變更傳送的檔案或新建會話時需要新決定。輸入框的「核准模式 → 會話權限」可以撤回，已受理的工作保留原收據。
- **代我核准**需要操作者在「設定 → 代理偏好 → 代審模型」中選定審查模型。對符合條件的工作區讀取或 Git 提案修改，主機只送出待審操作資料，另記實際模型、消耗及決定。原對話、憑證和任意權限升級不會交給審查模型。沒有原路由證明、敏感輸入、外部工具、額外人工同意事項或無法解析的回覆會轉由人決定。待審模型沒有工具。
- **完整存取權**由使用者在桌面主程序管理的確認框核對風險，並由主機逐筆核對。適用範圍及撤回方式見下節。
- **問題卡**只回傳資訊。手動略過和逾時未回答都有明確結果，與工具核準分開。計畫與排程也保留原會話權限。排程模型任務以固定模型路由、既有會話身分及唯讀工作範圍送出。

## 完整存取權與執行中切換

在輸入框的盾牌選單選取「完整存取權」。確認框列出檔案、終端機和網路的影響。點「了解更多」可核對起始目錄、費用與撤回限制。按「確認」啟用，按「取消」或 Esc 維持原狀。只對這個視窗的這一個會話生效。分支、其他視窗、排程和重新啟動的程式都無法取得同一份同意。若原會話有唯讀承諾、使用受限角色或主機沒有可用的本機執行器，這個選項會停用。

每個會話會記住最後選擇的核准模式：輸入框的盾牌與送出訊息都沿用桌面偏好中的選擇，若偏好沒有記錄則採用會話日誌最後一筆 `input/admitted` 或 `turn/approval-policy` 的模式。重新啟動後，非完整存取權的模式直接沿用；上次是完整存取權時，盾牌仍顯示完整存取權，但送出前會再次顯示原生確認框，確認後才用於這個視窗的新回合。撤回或取消確認不會把上一份同意帶到新視窗。

| 情況 | 會發生什麼 |
| --- | --- |
| 普通訊息及此會話持續執行的 Goal | 內建讀取、已開放的提案工具、已核對的驗證工作及本機指令，可由主機核對後執行。Goal 要另行核對這輪執行是否仍有效。模型請求可能產生費用。 |
| 本機指令 `run_local_command` | 在實體工作區以目前系統使用者身分執行，可讀寫該使用者能存取的檔案及使用網路。指令可改動工作區外的資料。復原提案無法撤回這些直接變更。 |
| 隔離指令與提案 | 指定 Git 提交的 Linux 隔離驗證繼續遵守原有約束。模型的提案編輯工具只變更該提案。人工終端機的互動狀態不會提供給模型。 |
| 角色分工 | 一般對話可用已設定的角色建立唯讀團隊。若本輪曾選「依已授權範圍執行」，本輪的逐次確認工具仍受限，請在新回合發起分工。Goal 的自動續輪、排程、影片與內部回報不會取得這個分工入口。 |
| 其他同意事項 | 本機指令權限不會授予新的訂閱、外掛登記、任意模型收件人或 MCP 工具許可。超出自動核准範圍的工具要求會被拒絕。使用者問題仍依問題卡及略過設定處理。 |
| 執行中切換 | 受理切換後，撤銷舊卡並重判尚未派送的操作。已發出的模型請求無須重送。下一次模型請求更新本機工具清單。撤銷後再授權也不會讓上一份授權下的遲到指令執行。從完整存取權切到其他模式或換成新的會話出生識別時，屬於舊會話出生識別的背景本機指令會立即收到停止要求，停止完成後才釋放背景容量；仍在等待前景期限的舊指令不再提升為背景工作，逾期時直接停止。 |
| 排隊訊息和 Goal 下一輪 | 同一視窗受理的使用者工作在開始前重新核對目前模式。如有差異，保留原始入列紀錄並新增政策切換紀錄。冷啟動不會重建全機授權。 |
| 撤回與中止 | 撤回授權只影響尚未派送的操作；正在執行的前景指令可能繼續。排隊訊息和 Goal 下一輪開始前會重新核對當時的權限。需要中止正在執行的回合時，另按停止；前景本機指令會終止程序樹並回報已取消結果。按停止不會停止已提升或直接從背景開始的本機指令，它們會保留到完成、以 `stop_local_command` 明確停止、所屬完整存取權被撤回或更換，或關閉視窗或主機為止。撤回或更換完整存取權時，主機會立即要求停止舊會話出生識別名下的背景指令，停止完成後才釋放背景容量；無法確認全部後代程序已停止時，仍在結果標明清理未確認，模型可先核對現況再繼續。 |

**切換時已有待核准項目。** 舊卡立即失效，主機用新模式核對同一操作。已在原生視窗確認完整存取權時，符合範圍的一般讀取可直接繼續。若從「要求核准」切到「寫入或執行前詢問」或「依已授權範圍執行」，正在等候的那筆一般讀取會換發新卡，仍須人工決定。後續一般讀取才按新模式直接執行。MCP 資源讀取等逐次確認工具另有規則。切到「依已授權範圍執行」後，這些待決操作會回報 `TOOL_APPROVAL_UNAVAILABLE`，不再發卡。[待決讀取測試](../apps/desktop/test/live-approval-policy.test.mjs#L304) · [逐次確認範圍測試](../packages/core/test/live-approval.test.mjs#L440)

本機指令在 Windows 使用非互動的 Windows PowerShell。每次指令上限 16 KiB，兩個輸出串流各保留前 64 KiB。前景呼叫的預設等待為 120 秒，最長 600 秒。等待期滿時指令不會被終止，而是保留為背景工作：工具結果帶 `status: 'running'`、`jobId` 與當時的部分輸出，模型可用 `check_local_command` 查看狀態或分頁讀取輸出、用 `stop_local_command` 停止，或用 `run_in_background: true` 直接從背景開始；直接從背景開始時忽略 `timeoutMs`（不檢核其值，也不建立前景期限）。背景工作只存在於目前桌面主機的記憶體中，隸屬原會話與出生識別；關閉視窗或主機時會終止，重開後無法從新的程序查回。撤回或更換完整存取權時，主機會立即要求停止舊會話出生識別名下的背景工作，停止完成後才釋放背景容量；仍在等待前景期限的舊指令不再提升為背景工作，逾期時直接停止。使用者按停止仍會終止前景指令並回報 `TOOL_CANCELLED`；已提升或直接從背景開始的指令不再受該回合停止影響，會繼續到完成、以 `stop_local_command` 明確停止、權限被撤回或更換，或關閉視窗或主機為止。停止要求送達時若 shell 已經退出但輸出管線尚未關閉，不再送出終止訊號，而是在有界時間內等待管線自然關閉並回報原始退出結果；管線逾期仍未關閉才標明清理未確認。兩種逾時與停止結果都不會要求操作者確認或結束回合。完成的指令有獨立退出碼。每個桌面主機最多同時保留 24 個未結束背景工作；已滿時新的背景啟動在執行前以 `LOCAL_COMMAND_BACKGROUND_LIMIT` 拒絕，前景等待屆期但無空位則停止該程序並回報逾時。只有隔離驗證的工作收據才能證明特定提交通過該項驗證。

[Codex 0.177.4 的核准預設](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/utils/approval-presets/src/lib.rs)將詢問方式和執行範圍一起配置。[DSH 的預設組合](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/interaction/permission-presets/src/index.ts)也保留兩項設定。[ZCode 的服務](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/permission/service.ts)優先處理額外確認要求。Neo 分別由[桌面原生視窗](../apps/desktop/src/main.cjs)、[逐筆工具政策](../apps/desktop/src/window-approvals.mjs)、[實際執行器](../apps/desktop/src/local-command.mjs)及[回合核心](../packages/core/src/session.ts)負責。

[一般會話與佇列](../apps/desktop/test/live-approval-policy.test.mjs) · [Goal 雙向切換](../apps/desktop/test/goal-live-approval.test.mjs) · [桌面選單與主程序](../audit/workbench-ui/access-native.cjs)

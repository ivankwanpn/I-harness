# 工作區工具回合與 CLI

Neo 的第一個 coding 任務可以透過終端送進去。模型可要求 `read_file`，核心先提交完整的工具請求，才交給 host 授權的工作區讀取工具。工具結果提交後才帶回模型。相同 input ID 與原文的重送會取得原收據。[核心](../packages/core/src/session.ts) · [工作區工具](../packages/workspace-tools/src/index.ts) · [CLI](../apps/cli/src/cli.mjs)

## 在檔案中查看呼叫關係

在工作區的語言服務啟動後，選取檔案中的符號。服務有宣告 `callHierarchyProvider` 時，右側檔案區會顯示「誰呼叫它」和「它呼叫誰」。可以檢閱多載選項並開啟符號或實際呼叫位置。呼叫位置永遠屬於呼叫者的檔案。主機把 UTF-16 座標轉成該版本的 UTF-8 位元組範圍，保留原連線回傳的節點，不把私有資料交給模型。連線替換或檔案變更後需要重新查詢。Git 提案的檢閱和工作區的語言服務分開處理。

## 在會話中使用 MCP

在「設定 → 擴充管理」新增本機 stdio 程式或指定的 HTTPS 端點。儲存設定不會啟動程式。從會話內的 MCP 工具選擇啟動，權杖只供這次連線使用。自訂路徑只保存來源與網址摘要，重新連線時請提供相同網址。請確認所選伺服器可以接收你將送出的內容。

點「瀏覽資源」時會讀取完整清單。點選資源才會讀取內容，重新整理、切換連線或收到清單更新通知都會讓舊選擇失效。手動預覽不寫入模型對話。模型透過 `list_mcp_resources` 與 `read_mcp_resource` 取得清單與文字前需要核准。二進位回覆只顯示型別、大小和雜湊。不會把服務回傳的 URI 當成本機路徑或自動開啟網址。[傳輸及授權邊界](../packages/mcp-client/README.md) · [連線驗收](../apps/desktop/test/local-services.test.mjs)

## 引用官方文件

模型可以按需發現 `read_official_docs`。核准前可看到完整的來源網址。主機只接受[列出的文件網站與路徑](../packages/local-session/src/official-docs.mjs)，使用單次 HTTPS GET，不帶帳戶、專案內容、查詢參數或搜尋字詞，也不自動轉址。頁面僅作為外部資料。文件上限為 2 MiB，每頁最多 8 KiB，繼續讀取須帶原文 SHA-256。HTML 的來源範圍包含所引用區塊，文字範圍用於精確核對擷取文字。純文字和 Markdown 的位元組位置另計 UTF-8 BOM。[解析契約](../packages/web-documents/README.md)

## 執行

本機開發使用 Node 24.22.3、pnpm 10.34.5。安裝依賴後，在 Neo 根目錄執行以下命令。`IH_NEO_BASE_URL` 和 `IH_NEO_MODEL` 指向使用者選擇的模型服務，應在該終端環境中設定。供應端需要憑證時從 `IH_NEO_API_KEY` 讀取。CLI 接受 `chat`、`responses`、`messages`、`gemini` 和 `bedrock`。Gemini 可使用預設的 Developer API 端點，Bedrock 可由 AWS SDK 取得區域、端點及憑證。[直接路由與 Neo 格式](packages.md#協定與-neo-格式)Windows 預設會尋找已安裝 IH 的公開 Gateway 元件；`IH_NEO_RUNTIME` 可明確選取解壓後的 `resources/gateway`。本階段尚需這份執行元件。

```powershell
pnpm install --frozen-lockfile
$env:IH_NEO_PROTOCOL = 'responses'
pnpm neo ask --workspace . --session review "請讀取 packages/core/src/ports.ts，說明工具如何交回結果。"
pnpm neo history --workspace . --session review
pnpm neo history --workspace . --session review --events --json
```

`ask` 也接受標準輸入，指定 `--input-id` 可在回覆遺失後核對原請求。`--json` 輸出可供程式使用的結果。一般終端會逐段顯示回答，工具名稱寫到 stderr。狀態預設存放在使用者目錄的 `.ih-neo`，可用 `IH_NEO_HOME` 選擇另一個位置。會話按工作區隔開，開啟時核對綁定的目錄身分。讀歷史與明確承認中斷都可以離線執行。

```powershell
pnpm neo acknowledge --workspace . --session review --input-id INPUT_ID --start START_REVISION
```

承認中斷需要持有原 writer，並匹配確切的 input ID 與開始 revision。這項命令只寫入本機承認收據，其他排隊輸入留給之後的執行 host。

若回覆遺失，可用原本的 `--input-id` 與完整原文再次執行 `ask`。對已結算的輸入，CLI 從已驗證的 JSONL 前綴取回原結果與退出碼，可以在模型離線、另一程序持有 writer 時執行。即使尾端有半行尚未提交，查收據也會保留該半行及其他排隊訊息。同一 ID 換了原文會收到 `INPUT_ID_CONFLICT`。尚未確認的已開始回合沿用原處理方式。

## 受管理的本機指令（`@ih-neo/managed-command`）

`localWorkspace(directory, { managedCommands: true })` 可啟用受管理的命令，預設關閉。傳入非布林值會回報 `INVALID_MANAGED_COMMANDS`。停用時 `workspaceCommandTools()` 回傳空的凍結陣列。啟用且輸出位置有效時，每次呼叫回傳新的凍結陣列，內含同一個 `run_command` 實例。這項工具與 `workspaceChatTools()` 分開，使用 `effect: 'execute'`、`confirmEachCall: true` 和 `requiresLiveAdmission: true`。每次呼叫都需主機核准，決定可來自人工、合格代審或已驗證的完整存取權。

桌面主機明確啟用這項能力，只向本輪獲准寫入普通工作區的主代理提供指令。除了使用者輸入，符合條件的 Goal 自動回合及隊友回報喚醒的主代理也可取得。唯讀輸入、隊友角色代理、提案、預設角色和沒有本輪授權的回退路徑不會取得 `run_command`。預設「要求核准」每次詢問，拒絕不會啟動程序。即使透過 `run_code` 呼叫，外層核准也不涵蓋內層指令。

**工作區與私人資料目錄必須分開才能執行代理指令。** 若工作區包含 Neo 狀態目錄、`managed-command-output` 或供應商設定目錄，一般檔案工具會排除私人路徑。主機回報 `COMMAND_OUTPUT_LOCATION_INVALID`，停用 `run_command`、`run_local_command` 和完整存取權，也停用 `read_git_changes`、整個儲存庫的 Git 檢閱、提案與建立工作樹等功能。直接選取私人目錄或其子目錄作工作區通常會被拒絕，狀態目錄 `worktrees` 下有 `.git` 檔案的個別工作樹及其子目錄可例外開啟。請改開較小的專案資料夾。[私人路徑測試](../packages/local-session/test/workspace-private-paths.test.mjs)

[`managed-command-host.test.mjs`](../apps/desktop/test/managed-command-host.test.mjs) 核對預設模式的逐次核准、拒絕不啟動和完整存取權的連續自動執行。[核准卡測試](../apps/desktop/test/managed-command-approval.test.jsx)核對指令原文、目錄、逾時、警告與單次決定。[工作區工具測試](../packages/local-session/test/managed-commands.test.mjs)核對預設關閉、選項驗證、輸出位置和工具清單。[執行器與輸出保留](../packages/managed-command/README.md) · [桌面說明](desktop.md#受管理的本機指令run_command) · [核准及沙箱次序](projects-and-approvals.md#沙箱與核準的執行次序)

兩種命令皆以主機身分執行，並非沙箱。`run_command`（`environmentMode: managed-minimal`）使用受管理的精簡環境，Windows 不傳入 APPDATA 或 LOCALAPPDATA，並在啟動 PowerShell 前設定 `PSModuleAnalysisCachePath=NUL`，避免背景模組快取落在工作區。每個輸出流回傳末尾 32 KiB，逾時嘗試終止。`run_local_command`（`local-user`）在 Windows 保留可用的 APPDATA，回傳開頭 64 KiB；支援背景工作時，等待逾時可取得 jobId。兩者的 CLI 登入狀態可能不同；不要根據單一環境的結果斷言使用者需要重新登入，亦不要輸出憑證。

## 減少單純讀取與測試的往返

普通工作區可用 `read_files({paths:["src/a.ts","src/b.ts"]})` 依序取得 1–6 個檔案的第一頁，同批重複路徑只讀一次。重複的成功項目只回傳 `{path, duplicateOf}`，請用 `files[item.duplicateOf]` 取得首次結果（索引由 0 起算）。例如 `[a, a, b, b]` 成功時，第二與第四項各指向 0、2。重複失敗仍逐項保留 `errorCode` 和 `guidance`，建議不會自動執行。逐項查看 `nextOffset`；若尚未讀完，用 `read_file` 傳入該檔的 path、version 及 offset。單頁上限 2 KiB，整批結果 JSON 上限 7 KiB，請勿假定已讀完。提案與預設角色不因此獲得普通工作區讀權。

桌面主代理在有完整存取權、允許執行的一般工作區使用者回合，可直接呼叫 `run_workspace_check({path:"test/unit.test.js"})`，或改用已辨識的 `checkId`（二擇一）。僅限內建 Node 或 Vitest 項目。這是以本機帳戶執行的非沙箱測試，不接受模型指定命令、參數或工作目錄。先讀相關檔案以保留版號，核對實際回執、退出碼和輸出，不能由退出碼猜測通過數。唯讀、子代理、其他授權模式及自訂清單仍依既有流程。

`run_workspace_check` 的原始收據將已讀且可核對的 `observedFileVersions`（舊欄位 `checkedFiles`）與 `testEntryPoints` 分開。後者只列可由命令確認的明確 Node 測試入口；沒有啟動時為空陣列，框架自行探索或無法核對時為 `null`。讀過的檔案不等於測試依賴。沒有量測覆蓋率時 `coverage` 為 `null`，並非零覆蓋率。

遇到 `guidance` 時請依錯誤修正或停止，不要直接重試相同請求。詳見[設計取捨與離線工作負載](agent-efficiency.md)。

## 依檔名探索工作區

`find_files` 和桌面的 `@` 選單使用同一個檔名索引。空查詢或結尾的 `/` 會列出直接子項，其餘查詢依相對路徑和檔名比對。每頁預設傳回 30 項，`nextCursor` 可配合同一查詢讀取後續頁面。游標包含來源和名稱清單的指紋。清單或查詢已改時，重新從第一頁開始。

一般 Git 工作區採用 Git 的追蹤與忽略規則，並核對實際仍存在的普通檔案。未受忽略的未追蹤檔也可找到。巢狀實體 Git 倉庫各自套用其索引與忽略規則。`nestedRepositories` 會列出發現的路徑和是否已納入索引（最多 32 個）；不循連結或 .git 指標檔，不會因內層索引失敗而退回未過濾的檔案系統。非 Git 目錄可用原生檔案系統瀏覽，略過版本控制資料、相依套件目錄及目錄連結。獨立提案直接列出該 commit 的 Git tree。畫面只取得當頁路徑，關閉選單會釋放這次索引。無法列出的路徑有獨立計數。[工作區搜尋](../packages/workspace-tools/src/file-search.ts) · [Git 來源](../packages/git-workspace/src/index.ts)

本機 Codex 參考專案的 10,694 個檔案，掃描與建立索引合計 899 毫秒。同一份索引五次查詢的中位數為 3.79 毫秒。另以 24,000 個 Git 檔名驗證串流列舉，超過 4 MiB 仍可取得最後一項。[資料、版本與測量範圍](evidence/file-mentions-2026-12-03.json)

## 用原始碼內容找定義與引用

不知道檔名時，可用 `search_text` 搜尋函式名稱、錯誤文字或一段程式碼。預設逐行區分大小寫，以純文字比對。可選 `caseSensitive: false`、`regex: true` 或以相對路徑 `glob` 限定範圍。路徑樣式支援 `*`、`?`、跨目錄的 `**`。例如 `{"pattern":"quoteFreight","glob":"**/*.ts"}` 會回傳每個符合行的第一個命中。行號和 Unicode 碼點欄號從 1 起算，UTF-8 位元組位置從 0 起算。

把命中的 `path`、`version` 和提案的 `revision` 交給 `read_file` 核對原文。讀取位置填入命中的 `offset` 會從第一個符合字元開始。填入 `lineOffset` 可從該行開頭閱讀。一般會話讀取當時的工作區檔案，每個檔案個別核對身分與版本。獨立提案搜尋其 commit 的普通 blob，草稿提案則使用搜尋開始時的 HEAD。重新開啟已變動的命中會得到版本錯誤。[檔案來源驗收](../packages/local-session/test/source-search.test.mjs)

每頁預設 30 個命中，最多 100 個。掃描完一個檔案後，達到 2,048 個檔案或 64 MiB 也會交回一頁。只要 `nextCursor` 有值，即使當頁零筆，仍可帶回相同查詢繼續。游標核對符合的檔名清單、工作區身分或提案版本，以及接續讀取中的檔案版本。工作區在掃描期間可以被編輯，重新搜尋才能看見先前讀過的檔案有何更新。

回覆中的 `skipped` 記錄二進位、非 UTF-8、無法讀取與讀取期間變動的檔案。純文字比對可跨區塊搜尋任意長度的行。正規表示式會略過超過 2 MiB 的單行，並在 `skipped.longLines` 計數。搜尋在獨立 worker 執行，停止時會關閉讀取中的檔案或 Git 程序。參考項目的 grep 工具也獨立提供內容搜尋。Neo 使用 RE2JS 比對同一套行內正規表示式。[Pi grep](https://github.com/earendil-works/pi/blob/4d05188c914807810c2126cd58a78ddb654245db/packages/coding-agent/src/core/tools/grep.ts) · [OpenCode grep](https://github.com/anomalyco/opencode/blob/8c7e44fa7dc6fccac26990e585127377c47393e9/packages/core/src/tool/plugin/grep.ts) · [DSH grep](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/fs/tool-fs-search/src/grep.ts) · [RE2JS](https://github.com/le0pard/re2js)

在 2,560 個小型 TypeScript 檔案的本機對照中，命中都在最後兩個檔案。工作區和提案的第一頁皆為零筆，第二頁各找到相同兩個位置。實際工程會話另核對了提案內的 emoji 測試行，Dev 與可攜版都可依原始 blob 和 commit 重讀。[驗收條件、資料規模與實測結果](evidence/source-search-2026-12-04.json)

## 長對話的最近事件

模型輸入與畫面分頁各使用自己的預算。模型在大會話中保留原提問、近期工作與相關紀錄，並可依原 revision 查回未帶入的工具證據。[歷史視窗與查閱工具](context-window.md)

`history --events --limit 24 --json` 會回傳最後 24 筆已提交事件，頁內依時間正序。帶回 `nextBefore` 作為下一次的 `--before` 可繼續向前翻。游標綁定邊界紀錄的 SHA-256。即使有新回合追加，較早的頁面仍能銜接；若底層歷史已換成不同前綴，讀取會回報 `STALE_HISTORY_CURSOR`。每頁可選 1 至 256 筆。

持續開啟的讀取端可用 `openTextEventHistory` 核實前綴一次，隨即關閉磁碟讀取 handle，之後翻頁只存取該快照。每次重開 CLI 仍會驗證整份 journal。在 2,048 回合、6,144 筆事件的合成對話中，完整事件輸出 3,548,355 bytes，最近 24 筆輸出 14,031 bytes。三次新程序的中位時間分別為 446 ms 與 436 ms。同一程序建立快照後，逐頁核對全部 revision 共 256 頁，沒有再次讀檔。這項量測未包含桌面繪製。[可重跑的探針](../audit/probe-history-pages.mjs) · [環境與數據](evidence/history-pages-2026-12-03.json)

## 使用已設定的 IH 供應商

### 傳送圖片

CLI 的 `ask` 接受可重複的 `--image FILE`。保存在 IH 的模型列應宣告圖片輸入。直接設定 `IH_NEO_BASE_URL` 的開發者，可為已確認支援圖片的路由設定 `IH_NEO_IMAGE_INPUT=1`。實際發出的請求大小包含圖片，`--request-bytes` 仍可在發送前攔下超過預算的請求。

### DeepSeek 的三個協議

下表使用 `deepseek-flash`。設定頁填入基礎網址，adapter 會產生完整 POST 路徑。官方文件列出的入口與打包 IH adapter 使用的地址已分別實測。[DeepSeek 官方端點表](https://api-docs.deepseek.com/guides/build_a_chatbot/) · [Responses 圖片格式](https://api-docs.deepseek.com/guides/responses_api/) · [Messages 圖片格式](https://api-docs.deepseek.com/guides/anthropic_api/)

| IH 協議 | 設定的基礎網址 | 官方文件的 POST 路徑 | Neo 實際 POST 路徑 |
|---|---|---|---|
| `openai-completions` | `https://api.deepseek.com` | `/chat/completions` | `/v1/chat/completions` |
| `openai-responses` | `https://api.deepseek.com` | `/responses` | `/v1/responses` |
| `anthropic-messages` | `https://api.deepseek.com/anthropic` | `/anthropic/v1/messages` | `/anthropic/v1/messages` |

2026-12-03 逐條向官方端點送出文字與只在像素中顯示隨機辨識碼的 PNG，六次都取得 HTTP 200，答案逐字符合。另用三張新卡從 Neo 的三個 adapter 發送，並在最終可攜版使用相同三張卡對照。兩種執行方式都取得完成收據，實際目的地、圖片位元組雜湊和各卡的回答一致。[端點、盲測結果與原生收據](evidence/deepseek-image-input-2026-12-03.json)

### 指定 IH 供應商

若已在 IH 設定模型，可明確選擇原本的供應商與模型。以下的名稱須替換為自己的設定值。

```powershell
pnpm neo ask --workspace . --session review-fix --propose --ih-profile PROFILE_ID --model MODEL_ID "請檢查並修正這個工作區的程式。"
pnpm neo diff --workspace . --session review-fix
```

IH 的 provider runtime 負責解析該筆設定與憑證。Neo 核對回傳的供應商及模型身分，解析失敗便停止送出。每一段模型回覆遵守設定與命令列兩者較小的輸出上限。整個回合另有工具次數上限。歷史和 diff 可直接從本機讀取。

真實的 DeepSeek Responses 模型透過這條路徑讀取合成 Git 倉庫、修正 UTF-8 預覽、加入測試並自行讀回。驗收端逐檔審閱提案後，在獨立目錄執行相同的測試與位元組檢查。原始版本有 555 組輸出與獨立預期不符，提案通過全部 861 組。[真實模型驗收收據](evidence/live-provider-2026-12-03.json)

## 事件與故障

`ask --stream-json` 逐行輸出 NDJSON。每筆屬於同一個 session 與 input。接續模型時，`model/activity` 與公開的 `assistant/chunk` 都附上 `step`，其值是派工所依據的已提交 revision。`requesting` 表示 host 已開始呼叫 adapter。`receiving`、`reasoning`、`quiet` 和重試階段來自該次提供端的事件。相鄰重複的階段只通知一次。工具通知包含呼叫身分和錯誤碼；完整結果可由工作區的歷史讀回。一般終端把階段寫到 stderr，回答留在 stdout。

冷重開只重播已提交的事實。一次請求的公開文字可在 `turn/end` 前到達，提供端稍後也可能宣告截斷。CLI 在儲存與串流資源關閉後才輸出最終 `result`。讀取端須一併檢查退出碼，開啟失敗或清理失敗會回報診斷。這個流程使用原來的通知與提交，不增加定時查詢及 JSONL 寫入。

同一個真實 DeepSeek 會話中，1,536 token 上限的一次續問在 1.03 秒已可見推理狀態，之後以 `MODEL_TRUNCATED` 結束。以新 input 和 4,096 上限再次送出，觀測到 1.12 秒的推理狀態、1.72 秒的工具收據、8.97 秒的首段公開文字，以及 12.07 秒的完成收據。這兩次是獨立程序從 stdout 量得的單次觀測。[實測與三種協定的驗收](evidence/live-progress-2026-12-03.json)

| 已確認的事件 | 可以啟動的工作 |
|---|---|
| `turn/start` | 執行該次領取的第一段模型請求 |
| `tool/request` | 完整模型協定終止後，一筆提交所有工具呼叫與文字；由原領取者執行第一個呼叫 |
| `tool/result` | 按同一批次的呼叫順序執行下一個，或帶回已提交的全部結果給模型 |
| `turn/end` | 回報完成，允許下一個已入列的回合開始 |

每筆結果都綁定 input ID、turn start revision、工具請求 revision 和原 call ID。重複的 journal 通知只投影一次。遺失工具請求或結果的寫入收據時，該會話停止派工並保留儲存錯因；重啟以實體紀錄重播，不自動重做來源工具或重新送下一筆模型請求。中斷回合的已提交工具紀錄仍可用事件游標查看，只有完整結束的回合才進入下一個使用者輸入的模型上下文。

CLI 與桌面預設讓同一回合持續執行工具，直到模型完成、使用者停止或執行失敗。Ctrl+C 和桌面的停止按鈕會將 AbortSignal 傳到原本的工具或模型請求。已完成的工具結果會寫入會話，重開即可查閱。工具明確拒絕時，模型會收到結構化錯誤。工具本身拋出故障時，主機會報告 `tool` 階段與原始 cause。

需要限制一次自動化作業時，可明確傳入 `--max-tool-calls N`。剛好用完額度後，模型可用已提交的結果給出文字答覆。超過剩餘額度的整批呼叫會以 `TOOL_CALL_LIMIT` 拒絕，該批執行數為零。模型提供端的私有續接資料由原 adapter 保存在同一個活的回合。

## 資料與讀取邊界

Git 提案中的 `apply_patch` 可以把建立、修改、搬移和刪除組成一筆提交。工具收據包含每個來源及目的檔的版本，供後續讀取與檢閱。回覆遺失時，CLI 可用原工具請求的身分核對 Git 結果。[跨檔提交與中斷恢復](git-proposals.md#一次提交多個檔案) · [Dev、可攜版及真實模型驗收](evidence/atomic-patch-2026-12-04.json)

[格式 0](session-format.md) 從開發修訂 2 開始保存工具請求及結果。目前新建工具會話使用修訂 3；修訂 1 的文字會話仍可從原入口讀寫。套件會在寫入工具事實前核對標頭，沒有原地格式升級。[儲存邊界](../packages/commit-log-journal/src/index.ts)

`read_file` 讀取授權工作區內的普通 UTF-8 檔案。預設每頁 16 KiB，上限 64 KiB；輸出包含原文、位元組位置與版本。讀下一頁時可傳回 `nextOffset` 與 `version`。讀取跨越 UTF-8 字元時保留下一頁的完整字元。相對路徑、實際目標、開啟的檔案身分及讀取前後版本均經核對。連向工作區外的目錄、檔案變更與非文字資料有各自的拒絕碼。

實體驗收透過三種已發布的 provider adapter 連到本機受控 HTTP 服務，在全新的工作區讀取隨機內容。CLI 的另一個程序核對事件及重播。重送原輸入後模型呼叫數與 journal 位元組都維持相同。另一次驗收讓第一筆讀取回報 `FILE_NOT_FOUND`，第二筆成功。提交第二個結果後實際中止 CLI，冷啟動仍見原結果，需要承認中斷才以新輸入繼續。這項驗收使用實際工具與儲存，模型端為可重現的協定對端。[CLI 整合驗收](../apps/cli/test/coding-session.test.mjs) · [工具回合故障驗收](../packages/core/test/tool-turn.test.mjs) · [本機測試收據](evidence/coding-tools-2026-12-03.json)

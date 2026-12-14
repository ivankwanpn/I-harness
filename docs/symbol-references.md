# 查找符號引用

在工作台右側開啟程式碼檔案，選取識別字，再按「查找引用」。查詢放進現有背景工作，會話可以繼續收訊息。同一次操作重連後可以從工作收據讀回。頁面列出檔名、行、欄和當時的原文，點擊可以打開該版本並標出命中位置。如果工作區已改檔，仍可看查詢時保存的片段，再自行決定是否開啟目前版本。

| 你正在看什麼 | 查詢使用的來源 | 可以回答的問題 |
| --- | --- | --- |
| 工作區的檔案 | 已由使用者啟動、明確支援 references 的本機語言服務 | 這個服務目前能辨識哪些引用。可在既有的語言服務面板選檔、指定位置，以及要求包含宣告。 |
| Git 提案中的 TypeScript／JavaScript | 該提交內選定的 tsconfig 和檔案，使用套件鎖定的 TypeScript 5.9.3 | 在已分析的專案中，哪些位置引用選定的符號。未提交的工作區變更不會混入。 |
| 先前的查詢 | 原工作和結果分頁的原生收據 | 當時查到哪個檔案版本、哪段位元組。翻頁與重開都不需要再次啟動語言服務或呼叫模型。 |

符號引用可能是匯入、取值、型別或呼叫。它無法單獨證明某條執行路徑跑過，或某個測試通過。查無引用只涵蓋該分析來源可見的範圍。由匯出宣告啟動查詢與由區域別名啟動，服務可能回報不同範圍。缺少設定、缺少模組、取消或未支援的專案圖，都有個別結果，畫面不能把它們算成零筆命中。

要將選定符號改名或用文字尋找相關片段，可參閱[檢索與重新命名](semantic-rename-and-code-retrieval.md)。

## 來源、生命週期與相容範圍

### 核對查詢範圍

展開結果的「分析範圍」可看見原提交使用的設定檔和來源檔數。點設定名稱會開啟當時的 Git blob。從模型回合或目標證據打開原文片段，也能看見當時選用的分析範圍。來源總數按原檔去重，各專案的檔數可能重疊。只彙整子專案的設定另標為「彙整設定」。數量對應 project references 相依圖中的專案，透過 extends 共用的基礎設定不另計為專案。沒有記錄範圍的舊收據照常開啟，工作台不會用現在的設定補算舊數字。

從「更換查詢範圍」選擇另一份設定，會在同一提交、同一符號位置重查，另存一份結果。原工作收據保持不變。單純打開範圍、翻頁或開啟設定不會啟動編譯器或模型。缺少根目錄設定時，工作台會尋找祖先目錄中的標準設定。若找不到明確選擇，可從提交內的候選設定選取，也能輸入自訂路徑。

例如 DSH 的 [HarnessError 宣告](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/util/error/src/index.ts#L13)只在 error 套件的設定內查詢，含宣告共有一處。改從 [atomic-write 的設定](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/util/atomic-write/tsconfig.json)查，還會找到匯入處與 [FileLockError 的繼承處](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/util/atomic-write/src/index.ts#L220)。這兩份設定只納入 src。在只檢出這兩個套件的工作區裡，官方 TypeScript 語言服務還找到測試目錄中的四處引用。這次未統計整個 DSH 倉庫。

CLI 的 `references --list-projects` 可列出原提交中可選的設定。`references --job-id ID --scope` 可以離線查看實際的設定清單。`references --from-job ID --tsconfig FILE` 沿用原提交、檔案版本、位置與宣告選項。模型讀取一頁符號結果時只收到範圍摘要，明確指定 `read_references` 的 `view: "projects"` 才讀取設定分頁。

[本機驗收紀錄](evidence/project-reference-graphs-2026-12-06.json)列出官方語言服務的對照位置、Dev 與可攜版操作、來源相同的舊收據回放，以及大型相依圖的量測。

### 分析與儲存

- 讀取工具不啟動本機服務。模型使用工作區 LSP 需帶上既有實例的識別。Git 提案工具沒有工作區分析的後備路徑。
- LSP 用一基 UTF-16 行欄作為使用者位置。收到跨檔結果後，主機先同步目標檔案，再就已開啟的版本確認結果，並核對各目標的版本。如果確認回覆新增了未固定的目標、來源改變或位置不合法，該次查詢失敗。
- Windows 實測中，剛啟動的 TypeScript Language Server 6.1.0 會在專案仍載入時採用僅見已開啟檔案的語法伺服器。Neo 在辨識出官方啟動入口且沒有使用者覆寫時，採用其公開選項 `tsserver.useSyntaxServer = "never"`。其他 LSP 與使用者已指定的選項維持原樣。自訂啟動包裝程式可以在原有服務設定填入這個選項。[上游設定文件](https://github.com/typescript-language-server/typescript-language-server/blob/master/docs/configuration.md#tsserver-options)
- Git 提案以工作執行緒在鎖定版本中分析。編譯器移除的開頭 BOM 會還原到原始檔案位置，CRLF 和補充平面字元分開計算。多個 tsconfig 的 project references 圖按每份設定分開分析，再依編譯器確認的符號位置合併結果。相依圖有循環、原始綁定不明、輸出無法映回原檔時，整次查詢會明確失敗。套件不執行專案程式碼或編譯器外掛。
- 每份結果以原會話、原操作與實際來源綁定。每頁最多 16 筆，保存原檔位置與有限長度原文，可翻頁看完整結果。開啟工作區尚未建立會話時的查詢，不會建立會話或取得執行權，之後同名會話也不能讀取這份工作。停止前景回合或切換頁面不會重跑查詢。
- 模型工具為 `find_references` 和 `read_references`。完成的結果頁可列入該回合來源，並依位置引用原文。只有工作識別碼或「正在執行」的回覆不含可引用的原文。CLI 的 `ih-neo references --help` 列出工作區、提案與離線分頁三種操作。

[DSH 的引用操作與座標說明](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/lsp/tool-lsp/src/index.ts)把語意查詢做成工具。[LSP 引用規格](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_references)定義了請求位置與是否包含宣告。Neo 的檔案選取、提案版本與原文收據由工作台主機組裝，四個提供能力的套件都沒有新增獨立頁面。

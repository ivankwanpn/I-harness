# 工具探索與程式化呼叫：公開命名與協議對照

> 查證日期：2026-12-18。這是 host 設計對照，不是把某一家供應商的 wire 名稱當成跨供應商規範。

## 結論

1. 工具探索有公開模式名稱，但沒有一個跨供應商的單一萬用 `tool_search` 協議。MCP 協議固定的是 `tools/list` 與 `tools/call`；漸進式發現是 host 指引。
2. Anthropic、OpenAI 的原生 tool search 是供應商 wire contract；Neo adapter 未真正發出該結構前，不可只改名稱宣稱 native 相容。
3. Host fallback 的模型 meta-tool 建議以 `tool_search` 為主，提供 optional profile alias `search_tools`；schema 檢視用 `get_tool_details`。這兩個是 MCP 官方指南的慣例或 OpenAI／Anthropic 公開詞彙，不宣稱強制規範。
4. 原生多工具呼叫已是各家 tool-calling 協議的一部分；不需要發明 `batch_tools`。Neo 接受 batch，但目前 core 逐個執行。真正並行需要 concurrency-safe metadata 與 scheduler，不可只設 provider `parallel_tool_calls`。
5. Anthropic 官方稱 **Programmatic Tool Calling**；MCP 官方指引稱 **Programmatic Tool Calling / Code Mode**；DSH 稱 PTC，模型入口是 `run_code`。Neo 現有 `code_mode` 是封閉、順序、唯讀 JSON dataflow，不是這個模式，不應以同名冒充。

## 公開名稱矩陣

| 層次 | 公開名稱 | 類型 | 對 Neo 的意義 |
| --- | --- | --- | --- |
| MCP 協議 | `tools/list`、`tools/call` | 規範 primitive | Transport／server discovery 與呼叫介面，不是模型 tool-search function |
| MCP 官方指引 | Progressive Tool Discovery；例子 `search_tools`、`get_tool_details` | 非規範、官方建議 | Host fallback 可用名稱；分開 metadata 搜尋與完整 schema inspect |
| Anthropic wire | `tool_search_tool_regex_20251119`、`tool_search_tool_bm25_20251119`；`defer_loading: true`；`tool_reference` | 供應商版本化 server tool | 只能在真正支援對應 protocol 的 adapter 使用 |
| OpenAI Responses | `type: "tool_search"`；function／namespace `defer_loading: true`；`tool_search_call`、`tool_search_output.tools` | 供應商 tool type／stream items | Hosted 或 client-executed 兩模式要分清 |
| Codex | `tool_search` 與 dynamic tool `deferLoading` | 官方產品實作命名 | 可作 host fallback 主名稱的業界辨識依據 |
| OpenAI／Anthropic batch | `parallel_tool_calls`／`disable_parallel_tool_use` | Provider 請求欄位 | 控制模型生成多 calls；不保證 host 有並行 body 執行 |
| Anthropic PTC | Programmatic Tool Calling；`code_execution_20260120+`；`allowed_callers` | 供應商程式化呼叫協議 | Native adapter 需驗證版本、caller allowlist 及 sandbox receipts |
| MCP 官方指引 | Programmatic Tool Calling / Code Mode | 架構模式 | Host 生成 typed SDK，sandbox 經 broker 發正常授權的 tools/call |
| DSH | PTC；模型入口 `run_code`；程式呼叫 SDK `tools.*`；`maxParallelSubCalls` | DSH runtime 命名 | 可沿用 `run_code`；並行需 exclusive barriers、ordered commit、per-run cap |
| Neo 現況 | `find_tools`；`deferred`；`code_mode` JSON steps | Neo 自有／過渡名稱 | `find_tools` 可保留 legacy alias；順序唯讀 plan 不應繼續冒充完整 Code Mode |

## D2 命名及相容方向

- Canonical host fallback：`tool_search`（metadata 搜尋、只回名稱／描述或評分理由）。輸入可接受精確名稱及關鍵詞；未命中要如實回空，不載入或執行任何 deferred handler。
- Optional profile aliases：`search_tools`（MCP 官方例子）接受同一參數契約；舊 `find_tools` 只作 legacy input alias，不再與新名稱同時廣告，避免模型見到重複能力。
- `get_tool_details`：取得一個目前受權工具的完整 schema 及 deferred 狀態，不代表呼叫或預先核准。Never allow arbitrary registry dump. Discovery 是 filtered read-only catalog。
- Metadata 推薦 `defer_loading` 表達何時注入模型 context；內部 queue 解讀為 activation，不由模型自行授予工具。已選新工具最早已於下一 model request 使用，不假稱同一 response 可使用。
- 原有 saved tool calls／歷史顯示不能因改名缺失；維持舊 wire alias 讀取，明確測試 history replay。
- Provider native tool search 是獨立 adapter 工作；未符合 wire 時 fallback 名稱不能冒充 native。

## D3 安全並行方向

- 保留並驗證 native batch 的 call IDs、provider 次序、逐結果配對、最後結果才 commit batch policy。
- 只有明確 proven concurrency-safe 的工具 body 才可 overlap；effect 為 read 單獨不足。未知／分類失敗／寫入／confirmEachCall 都是 exclusive barrier。
- 數量有上限；開始前依賴、授權與配額檢查；排程提交與結果仍按模型次序。
- Abort 後不可再開始新 calls；已開始 body 必須有取消／完成／unknown receipts；不可把取消未執行結果偽造成功。
- 需用 barrier-controlled fake tools 同時證明 overlap、exclusive 不 overlap、order、cancel、approval、repeat policy 與 crash/history replay。

## D4 真正 PTC／Code Mode 邊界

- 不是把 JSON plan 改成 eval。需要隔離 worker 與 typed SDK；sandbox 不可直接 network 或取得 credentials，只能透過 host broker。
- 每次 brokered call 仍經正常授權；核准 script 不是 blanket approve 所有 nested calls。Categorical grant 可以減少提示，但 broker 仍逐個核對。
- 限制時間、memory、輸出／結果大小、子呼叫數、並行數；錯誤轉為可 catch 的 typed throw，最後必須回報已發生的 partial side effects。
- Bounded rolling pool；只有 proven safe bodies 可重疊，writes／敏感核准 exclusive，ordered commit，head-of-line model result。
- 需要真實模型請求工具清單、fake adapter 併發證明、structured/image results、cancel、limits、replay 和信任邊界測試。

## 官方來源

- MCP Client Best Practices（Progressive Tool Discovery、Programmatic Tool Calling / Code Mode）：https://modelcontextprotocol.io/docs/2026-07-28/develop/clients/client-best-practices.md
- MCP Server Tools（tools/list、tools/call）：https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Anthropic Tool search tool：https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- Anthropic Programmatic tool calling：https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling
- Anthropic Tool reference（版本化工具名稱）：https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference.md
- OpenAI Tool search：https://developers.openai.com/api/docs/guides/tools-tool-search
- OpenAI Agents SDK hosted tool search：https://openai.github.io/openai-agents-python/tools/
- AWS Bedrock Claude 文件（Anthropic tool search 的託管命名對照）：https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-tool-use.html
- DSH 0.3.0-rc.3 installed bundled PTC docs／source：`dsh-tool-registry-ptc` README 與 scheduler；`dsh-tools` batch policy。屬本地安裝參考，不是網路公開標準。

## 已知限制

本文完成的是規範對照，不代表 D2–D4 已完成。截至此次提交，Neo 仍未實作 provider-native tool search wire、core safe parallel batch body execution 或真正 PTC runtime。
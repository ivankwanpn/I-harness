# @ih-neo/provider-config

Neo 自有的 `settings.json` 供應商設定切片。它只擁有舊設定文件裏的 `llm` 平面（`llm.providers`、`llm.defaultModel`、`llm.videoAudio`）、對應的 `_revision.llm` 計數、唯讀的舊 `tui.providers` provider fallback，以及該 fallback 的單列移除。不擁有 onboarding、instructions、TUI 偏好、其他 legacy 設定預設值、憑證檔、OAuth 帳號或 UI。

文件格式與 `~/.i-harness/settings.json`（或 `$IH_CONFIG_DIR/settings.json`）相容：不搬移、不自動遷移、不改寫無關欄位。設定永不放金鑰；`apiKeyEnv` 與 `oauthAccountId` 只是參照名稱，本套件不讀 `credentials.json`、不解析祕密，也不把任何憑證值放進快照。

**P4b 第一部分接線狀態（2026-12-17）：** `@ih-neo/local-session` 已靜態匯入本套件。`provider-settings.mjs` 以 `ProviderConfigStore` 直接讀取 `load()`／`readObserved()`（canonical mutation base 用 `snapshot.canonicalLlm`、effective 檢視用 `snapshot.llm`、`snapshot.revision` 作為 CAS 基準，並以 `readObserved().stamp` 核對鎖前後檔案未變），模型編輯以 `mutateLlm` 一次提交欄位與 default rename，供應商移除以 `mutateLlm` 提交 unset、失敗時以 `setLlm` 只在檔案未被他人變更時回復自身寫入，成功後以 `dropLegacyTuiProvider` 清除 legacy TUI fallback 列，並把 `ProviderConfigConflictError`／`ProviderConfigValidationError` 映射回 local-session 的公開錯誤碼。`model.mjs`、`coding-subscriptions.mjs`、`video-model.mjs`、`web-credentials.mjs` 只靜態呼叫 `resolveSettingsPath()`，不在匯入或解析時讀取磁碟。舊 `settings` gateway 入口已從 legacy debt registry 移除；P4b 第二部分再由 `@ih-neo/model-runtime` 的 `createFileModelRuntime` 承接 production provider runtime，`provider-runtime/file` 也已退出 registry（P5 Responses production 接線後 debt 0：所有 legacy protocol adapters 已退役）。`provider-config` 現在是 Neo model-runtime 的 settings store，local-session 不再請求舊 `provider-runtime/file`，`runtimeEntries`／`protocolAdapters` 為空、debt 0，production 不再載入舊 `provider-runtime/file`／`settings` 或任何 legacy adapter；依 baseline 重算的歷史閉包仍列 6 個舊元件，但僅為 archived 原始碼／舊 gateway fixture，未刪除、無 production caller，待 dormant P6 清理。驗收見 [`test/`](test/) 與 local-session 的 `provider-config-wiring`／`legacy-runtime-retired` 測試。

## 安裝、建置與入口

工作區直接從 `src/index.ts` 載入，可由 Node 24 型別剝除模式執行。`prepack` 執行 `tsc -p tsconfig.build.json`；發佈入口是 `dist/index.js` 與 `dist/index.d.ts`，`files` 只含 `dist`。版本慣例為 `private: true`、`0.1.0-dev.0`、ESM、`engines.node >= 24`。

唯一執行時依賴是工作區 Neo 套件 `@ih-neo/private-files`（發佈時由 pnpm 改寫成版本範圍），用於同目錄獨占暫存、`fsync` 後原子 rename 與既有模式保留。沒有 `@i-harness/*` 或舊 settings runtime。

```powershell
pnpm --filter @ih-neo/provider-config build
pnpm --filter @ih-neo/provider-config test
```

## 公開介面

```ts
import {
  ProviderConfigConflictError,
  ProviderConfigReadError,
  ProviderConfigValidationError,
  ProviderConfigStore,
  createProviderConfig,
  createProviderConfigStore,
  resolveSettingsPath,
  normalizeLlm,
  normalizeLlmWithLegacy,
  INPUT_MODALITIES,
  MAX_TOKENS_FIELDS,
  PROVIDER_PROTOCOLS,
  REASONING_EFFORTS,
  type ProviderConfig,
  type ProviderConfigLlm,
  type ProviderConfigLlmInput,
  type ProviderConfigOp,
  type ProviderConfigSnapshot,
  type ProviderConfigObservation,
  type ProviderConfigSourceStamp,
  type ProviderConfigStoreOptions,
  type ProviderModel,
} from '@ih-neo/provider-config'

const store = createProviderConfig({ path: `${configHome}/settings.json` })
const observed = await store.readObserved()
if (observed.kind === 'loaded') {
  const current = observed.snapshot
  current.llm            // effective normalized view (canonical + legacy tui fallback)
  current.canonicalLlm   // normalized canonical raw.llm only (mutation base)
  current.revision       // persisted _revision.llm (0 when absent)
  observed.stamp         // { kind: 'present', sha256 } or { kind: 'missing' }
}

const updated = await store.mutateLlm(
  [
    { op: 'set', path: ['providers', 'gateway', 'displayName'], value: 'Gateway' },
    { op: 'set', path: ['defaultModel'], value: { provider: 'gateway', model: 'demo' } },
  ],
  { expectedRevision: observed.snapshot.revision },
)

const replaced = await store.setLlm(
  {
    providers: {
      gateway: {
        displayName: 'Gateway',
        protocol: 'openai-completions',
        baseURL: 'https://gateway.example.test/v1',
        apiKeyEnv: 'GATEWAY_API_KEY',
        models: [{ id: 'demo', contextWindow: 65536 }],
      },
    },
    defaultModel: { provider: 'gateway', model: 'demo' },
  },
  { expectedRevision: updated.revision },
)

await store.dropLegacyTuiProvider('old-provider', { expectedRevision: replaced.revision })
```

### `resolveSettingsPath(options?)`

與舊 `SettingsStore`／`resolveHarnessHome` 相同的優先順序，全部在呼叫當下解析：

1. `options.path` 有值時 `path.resolve(options.path)`（即使同時有 `configDir`）。
2. 否則設定目錄取 `options.configDir ?? env.IH_CONFIG_DIR ?? join(options.homeDir ?? os.homedir(), '.i-harness')`，回傳 `resolve(join(configDir, 'settings.json'))`。
3. `options.env` 可注入環境映射（預設 `process.env`）；一旦注入，就不會再讀 `process.env.IH_CONFIG_DIR`。`homeDir` 可注入測試用家目錄；缺省用 `os.homedir()`。
4. 與舊 `??` 鏈一致：顯式空字串（`configDir: ''` 或 `IH_CONFIG_DIR: ''`）會被保留，解析成目前工作目錄下的 `settings.json`，不會 fallback 到家目錄。此套件不回傳 `cwd` 選項；如需指定工作目錄，請傳絕對 `path` 或 `configDir`。

路徑解析與讀取都不建立、搬移或遷移檔案。

### `createProviderConfig(options?)` / `createProviderConfigStore(options?)` / `ProviderConfigStore`

`options` 接受 `path`、`configDir`、`env`、`homeDir` 與可選 `writeDocument(destination, text)`。`writeDocument` 預設 `@ih-neo/private-files.writeFileAtomic`；提供它是為了嵌入與失敗注入測試，實作必須原子發佈完整文字或在失敗時不改動目的檔。`createProviderConfig` 與 `createProviderConfigStore` 都回傳 `ProviderConfigStore`；也可直接 `new ProviderConfigStore(options)`。

Store 是無狀態的交易式讀寫介面，所有寫入在共享的「逐正規化檔案路徑」佇列中序列化；同一程序內多個 store 實例指向同一檔案（含 Windows 大小寫別名、父目錄 symlink／junction 的既有路徑正規化）會排隊，不會互相覆蓋。跨程序互斥仍由呼叫端的 `@ih-neo/fs-lock` 租約負責（與舊 provider-settings 相同）。

#### 讀取

- `load(): Promise<ProviderConfigSnapshot>`：寬容讀取，對應舊 `SettingsStore.load()`。檔案缺失、無法讀取或內容損壞時回傳正規化預設值（`providers: {}`、`defaultModel: { provider: "", model: "" }`、`revision: 0`），不拋錯、不寫檔。`stamp` 仍是來源位元組的觀測：可讀但 JSON 損壞時為 `{ kind: 'present', sha256 }`（hash 原始位元組）；讀取失敗為 `{ kind: 'unreadable', code }`；缺失為 `{ kind: 'missing' }`。
- `readObserved(): Promise<ProviderConfigObservation>`：嚴格觀測讀取，對應舊 `loadObserved()`。缺失回 `{ kind: 'missing', snapshot, stamp: { kind: 'missing' } }`；有效文件回 `{ kind: 'loaded', snapshot, stamp: { kind: 'present', sha256 } }`。無法讀取、JSON 損壞或根不是物件時拋 `ProviderConfigReadError`（`code: 'provider-config-read'`，訊息沿用 `invalid settings: cannot read document`／`invalid settings: expected a valid document object`）。只驗證根是 JSON 物件，不驗證不屬於本套件的其他 legacy 區段。
- 讀取從不寫檔，也不建立目錄。

`ProviderConfigSnapshot`：

| 欄位 | 意義 | 舊 settings 對應 |
| --- | --- | --- |
| `llm` | 有效正規化檢視：canonical `raw.llm` 加唯讀 legacy `tui.providers` fallback 與 `activeProviderId` 預設 provider fallback | `normalizeSettings(raw).llm`、`store.get().llm`、`describeSection('llm', store).value` |
| `canonicalLlm` | 只正規化 canonical `raw.llm`，不含 tui fallback | `getSectionMutationBase('llm')`、`normalizeLlm(raw.llm, defaults)` |
| `revision` | 文件 `_revision.llm` 的有效非負整數，否則 0 | `getSectionRevision('llm')` |
| `stamp` | 讀取到的文件位元組來源戳記 | `loadObserved().stamp`／`readSourceStamp` |

#### 寫入

- `setLlm(input, { expectedRevision?, expectedStamp? }?)`：替換已知 `llm` 平面，對應舊 `store.set({ llm }, guard)`。輸入先像舊 `normalizeLlm` 一樣正規化（套用別名、降級無效欄位）；非物件輸入拋 `ProviderConfigValidationError`。**每次成功都將 `_revision.llm` 加一**，即使已知內容不變（與舊 `set` 相同）。回傳新快照。
- `mutateLlm(ops, { expectedRevision?, expectedStamp? }?)`：以 legacy 相容的 `set`／`unset` 路徑操作修改 `llm`，對應舊 `mutateSection('llm', ops, store, expectedRevision)`。守衛先檢查，之後才做 schema／路徑驗證（過期用戶端得到 conflict，不是 validation）。驗證失敗拋 `ProviderConfigValidationError`。操作後內容不變時不寫檔、不增 revision。回傳新快照。
- `dropLegacyTuiProvider(id, { expectedRevision?, expectedStamp? }?)`：移除舊 `tui.providers.providers[id]` 單列，詳見下節。回傳新快照。
- `snapshot()`：`load()` 的別名。

守衛 `expectedRevision` 是呼叫者上次看到的 `_revision.llm`。在共享佇列內重讀檔案後若與目前 `_revision.llm` 不同，拋 `ProviderConfigConflictError`（`name: 'ProviderConfigConflictError'`、`code: 'settings-section-conflict'`、`expected`、`actual`）。可選 `expectedStamp` 進一步要求目前文件位元組戳記等於先前觀測（涵蓋不遞增 revision 的外部編輯）；不符時同樣拋 conflict（`expected` 用 `expectedRevision ?? actual`）。`expectedRevision` 必須是非負整數、`expectedStamp` 必須是合法戳記，否則 validation error。守衛在寫入前檢查；ops/輸入本身錯誤不會改檔或改 revision。

寫入流程：在佇列內嚴格讀取並記下原始位元組 hash → 檢查守衛 → 驗證／建構新內容 → 發佈前重讀檔案比對原始位元組 hash（外部變更時拋 conflict；若外部內容已損壞則拋讀取錯誤，不覆蓋）→ 以 `@ih-neo/private-files.writeFileAtomic` 原子發佈。與舊 `writeSettingsDocument` 一樣，這個發佈前重讀不是檔案系統 CAS，最後一刻的外部 rename 仍可能勝出；需要跨程序安全的呼叫端應在 `fs-lock` 租約內呼叫，並利用 `readObserved()` 的戳記做目錄與設定檔交接前後比對。

新文件的內容是 `JSON.stringify(doc, null, 2)`（無尾端換行）。既有文件寫入走註解保留路徑：結尾的空白行屬於錨定在文件末尾的保留行，因此原檔以換行結尾時輸出仍以換行結尾（多個結尾空白行／註解行亦保留），原檔沒有結尾換行時也不會新增。既有檔案由 `private-files` 保留原模式位元；新檔在 POSIX 為 `0600`。設定不是祕密，因此不安裝 Windows 受保護 DACL（只做原子寫入）。若呼叫端注入 `writeDocument` 且它拒絕，舊檔與 revision 不變，佇列仍可繼續後續交易。

### 錯誤

| 類別 | `code` | 何時 |
| --- | --- | --- |
| `ProviderConfigConflictError` | `settings-section-conflict` | `expectedRevision` 或 `expectedStamp` 過期；寫入前偵測到外部編輯。含 `expected`、`actual`。 |
| `ProviderConfigValidationError` | `settings-section-validation` | 無效 ops／路徑／值、非物件 `setLlm` 輸入、無效守衛參數、空 provider id。 |
| `ProviderConfigReadError` | `provider-config-read` | 嚴格讀取或 mutation 遇到無法讀取／非 JSON 物件／損壞文件。訊息沿用舊 `invalid settings: ...`。 |

## 文件格式與未知欄位保留

支援完整行註解（`//`、`#`、`/* ... */`、`*`、`*/`）與空行的寬容讀取，與舊 `parseDocumentTolerant` 相同；不支援值內或同行註解（舊實作同樣 fail-closed）。寫入時比照舊 `patchJsonDocumentKeepingComments` 的錨定策略：文件結構行仍是 canonical pretty-2 佈局時，把每條註解（含重複相同內容的註解行）放回原錨定結構行之前；行數改變時保留開頭／對應仍相同結構行／其餘與尾端註解；佈局非 canonical 時降級為開頭註解、canonical JSON、內部與尾端註解。任何寫入都不丟棄註解行。與舊 `set` 直接 `JSON.stringify` 不同，本套件所有寫入都走這條保留註解的路徑。

**保留策略**（比舊 `set` 更嚴格，不破壞未知資料）：

- 保留所有未知頂層欄位；不刪舊退役鍵（舊 `save` 會刪 `theme`、`busyEnter`、`transcriptMode`）、不寫 `_instructionsMigration`、不補其他 legacy 預設區段。
- 保留 `llm` 根層未知欄位、`providers` 裏每個已知 provider 的未知欄位、未知 `defaultModel`／`videoAudio` 子欄位、合法 model 列的未知欄位，以及只有未知欄位的 provider 條目（正規化檢視不顯示，但寫入時保留）。
- `mutateLlm` 先在「正規化已知值 + 原始未知欄位」的水合基底上套用 ops，因此行內編輯、甚至以 ops 改 model id，都會保留該 provider／model 的未知欄位。套用 ops 後再做 schema 對帳：只保留有效的已知 provider 欄位與 model 列，髒的已知值（例如無效 `promptCache`、空字串必填欄位、未設定 `id` 的 model 列）會被清除；未知 provider 欄位保留，只有未知欄位的合法 provider 保留，有效 model 列上的未知欄位保留；被判定無效的 model 列整列移除（其上的未知欄位亦隨列移除），不再有有效資料的 provider 條目移除。`videoAudio` 的未知子欄位在有效或無效已知 `provider`／`model` 情況下都保留；只有當清理後連未知子欄位也不存在時才移除整個 `videoAudio`。
- `setLlm` 替換已知 `llm`：輸入中的已知 provider 取代同名舊 provider 的已知欄位，並合併舊 raw 與輸入的未知欄位（輸入未知欄位也保留）；輸入未包含的舊**已知** provider 會被移除；磁碟上只有未知欄位的 provider 保留，但會先剝除其中無效的已知欄位（例如只有未知欄位加無效 `promptCache` 的 provider 寫回後只剩未知欄位；只有無效已知欄位而無未知欄位的 provider 條目移除）；model 列以 `id` 配對保留新舊未知欄位（同名 id 的舊 model 未知欄位保留；改名且不在輸入中的 model 無法配對，未知欄位不保證跟隨）。`videoAudio` 輸入未提供時移除已知 `provider`／`model`，但保留 raw 或輸入中的未知 `videoAudio` 子欄位；有合法已知值時合併未知子欄位與新的已知值。
- 正規化檢視只含已知 schema 欄位；原始未知欄位不會出現在快照或公開 API 的資料值中。
- `_revision`：讀取只保留非負整數區段計數；寫入時保留其他合法區段計數（例如 `onboarding`、`instructions`），只遞增 `llm`；無效計數條目會被清理（同舊 `loadRevisionMeta`／`save`）。

## 正規化與 legacy 別名

欄位集合與舊 `SettingsLlm`／`SettingsProviderConfig`／`SettingsModel` 相同：`apiKeyEnv`、`oauthAccountId`、`oauthProvider`（只接受 `openai-codex`）、`baseURL`、`modelsURL`、`displayName`、`catalog`、`protocol`、`models`（`id` 必填；`name`、`contextWindow`、`inputTokenLimit`、`outputTokenLimit`、`maxTokens`、model 層 `protocol`、`inputModalities`）、`headers`、`inputModalities`、`maxTokensField`、`usageInStream`、`promptCache`，以及 `defaultModel` 與 `videoAudio`。

- 封閉協議集合：`openai-completions`、`openai-responses`、`anthropic-messages`、`gemini`、`bedrock`。
- `baseURL` 去除結尾恰好一段 `/v1` 或 `/v1/`（`stripBaseURLSuffix`，cc-switch 規則）；canonical provider 的無效舊協議值（例如 `openai-compatible`）在正規化時降級成 absent；舊 tui 列的協議別名 `openai-compatible → openai-completions`、`anthropic → anthropic-messages` 只在 tui fallback 映射。
- model 字串列會升級成 `{ id }`；非物件／空 id／數字等無效列在正規化檢視中略過（寫入時這些無效列被清理）。`inputModalities` 只留 `text`／`image` 並去重，空集合降級 absent。
- `promptCache` 只在有合法 `mode`（`off`／`automatic`）且 `retention` 為 absent／`5m`／`1h` 時保留；`mutateLlm` 寫入時另檢查嵌套編輯後仍具必填 `mode`。`usageInStream: false` 是有效宣告，不可用 truthiness 丟棄。`headers` 只保留非空名稱與非空字串值。
- `defaultModel.reasoningEffort` 讀取時把 legacy `"none"` 映射成 `"off"`；正規化保留其他字串以便舊檔往返（與舊 normalize 相同）。`mutateLlm` 的 schema 只接受封閉集合 `off`／`low`／`medium`／`high`／`xhigh`／`max`，並要求非空字串欄位。`setLlm` 像舊 `set` 一樣先正規化而非 schema 驗證 enum。
- provider 無任何已知有效欄位時不進正規化檢視；`defaultModel` 預設 `{ provider: '', model: '' }`（不填入任何模型預設）；`videoAudio` 需要非空 provider 與 model。
- `nativeToolSearch`／`nativeProgrammatic` 是 legacy 落盤鍵，但本套件不再擁有供應商 mode／model 詞彙：只驗證並深拷貝成 deeply-frozen 的 plain JSON object（拒絕 null、array、class instance、accessor、cycle、非有限數字、undefined／function／symbol／bigint 等），原樣 pass through（含未知 mode、models 內容與未知子欄位）；mode／models／route 資格由各 protocol adapter 建構或解析時驗證，無效設定在 adapter 失敗關閉，不會靜默退回 ordinary wire。未設定時欄位維持 absent。`mutateLlm` 對這兩個鍵只接受整個 opaque plain JSON object 的 `set`／`unset`，不再枚舉巢狀 schema。

## Legacy `tui.providers` fallback

舊文件的 pin 形狀是 `tui.providers = { providers: { [id]: legacyRow }, activeProviderId }`。有效 `llm` 檢視合併規則與舊 `normalizeLlmWithLegacy` 一致：

1. 每個 legacy row 必須是物件且 `baseUrl` 為非空字串；只映射 `baseUrl → baseURL`（去結尾 `/v1`）、`name → displayName`、`apiKeyRef → apiKeyEnv`、`modelsUrl → modelsURL`、`protocol`（支援上述別名）。其他 legacy 列欄位不投影，但原樣留在磁碟。
2. 同名 canonical provider 的已知欄位覆蓋 legacy 對應欄位，未覆蓋的 legacy 欄位保留。
3. 若 canonical `defaultModel.provider` 非空，它是有效 provider；否則有效 provider 用 `activeProviderId`。`canonicalLlm` 永遠不套用此 fallback。

`dropLegacyTuiProvider(id, options?)`：

- 先檢查 `_revision.llm`／戳記守衛；id 必須為非空字串。若 pin／rows 不存在或沒有該 id，是 no-op：不寫檔、不增 revision（守衛仍會先拒絕過期值）。
- 找到列時只刪除 `tui.providers.providers[id]`。若仍有其他列（包含無法映射的列），pin、其他列、列內未知欄位、未知 pin 欄位與其他 `tui` 分支全部保留；若 `activeProviderId === id` 則設成 `""`（與舊實作相同）。canonical `llm` 完全不動。
- 若刪除後 rows 為空且 pin 沒有其他未知欄位，則刪除整個 `tui.providers`（與舊實作相同）；其他 `tui` 欄位保留。若 pin 還有未知欄位，本套件會刪除 `providers` 子映射但保留 pin 的未知欄位（以及必要時把 `activeProviderId` 清成 `""`）；缺 rows 映射即關閉 legacy fallback，不遺失未知資料。
- **與舊差異**：舊 `dropLegacyTuiProvider` 不改任何 revision；Neo 把它視為影響有效 `llm` 的 CAS 可觀測變更，成功刪除一列時將 `_revision.llm` 加一，讓後續 `expectedRevision` 能偵測變更。回傳更新後快照。
- 被移除列的未知欄位隨該列一起消失（那是明確要求刪除的 provider）；其他列的未知欄位不受影響。不回寫、不重格式化無關的 `tui` 偏好。

## 不支援的 legacy-only 部分

- 不移植 onboarding、instructions、contextSubsystems、sandbox/execution、plugins、agents、compaction、TUI prefs 的 schema、正規化、預設值或遷移；不驗證 `instructions` 區段；不寫 `_instructionsMigration`；不執行舊退役鍵清理。
- 不提供 `reset()`、`updateSettings()`、`migrateInstructions`、layered store／workspace／project layer、`watchSettings`、telemetry、fs-watch、`parseDocumentTolerant` 的註解修補泛用 API 之外的舊診斷功能。
- 不解析或搬移其他設定檔，不讀寫 `credentials.json`、coding-plan 管理檔、`.neo-codex-context.json`，不接觸網路，不解析金鑰／OAuth token，也不提供 provider 目錄、HTTP 目錄查詢或模型路由。
- 不做跨程序鎖；呼叫端需要時自行以 `@ih-neo/fs-lock` 租約包住多次操作與目錄交接。
- 不支援非完整行註解（值字串內或行尾註解）；舊容忍解析器相同。

## 驗證

- [`test/read-and-normalize.test.mjs`](test/read-and-normalize.test.mjs)：路徑解析優先順序與 `IH_CONFIG_DIR`、缺失檔預設與不建檔、凍結 legacy oracle 的完整有效／canonical 檢視、讀取不寫入／不洩漏憑證參照、註解讀取、損壞與不可讀語意、正規化別名。
- [`test/mutations.test.mjs`](test/mutations.test.mjs)：`setLlm` 建檔格式與模式、CAS 過期與守衛優先於驗證、無效 ops 不寫入、`mutateLlm` 與凍結 legacy `mutateSection` 檢視一致、未知欄位與註解往返（含重複註解）、`setLlm` 替換保留未知欄位、兩實例並行佇列與守衛競爭、外部編輯戳記／revision 衝突、寫入失敗保留舊檔且佇列可續用、拒絕覆寫損壞／不可讀文件；另回歸涵蓋 `videoAudio` 未知子欄位（有效／無效已知值、mutate／set）、寫入時清理無效已知 provider 欄位與無 `id` model 列同時保留合法未知欄位、以及新檔無尾端換行／既有檔尾端換行保留。
- [`test/legacy-tui.test.mjs`](test/legacy-tui.test.mjs)：legacy `tui.providers` fallback 投影與協議別名、`activeProviderId` 預設、同名 canonical 合併、單列 CAS 移除與未知欄位保留（含空 rows、未知 pin 欄位、無未知 pin 欄位的舊刪除行為）、no-op 與缺失檔。
- [`test/native-tool-search.test.mjs`](test/native-tool-search.test.mjs)：legacy native 落盤鍵的 opaque plain frozen JSON 形狀驗證、正規化 pass-through、`setLlm`／`mutateLlm` 原子拒絕非物件與未知詞彙放行。
- [`test/entrypoints.test.mjs`](test/entrypoints.test.mjs)：純 Node 24 直接匯入原始 TypeScript，以及建置後 `dist` 入口與宣告。

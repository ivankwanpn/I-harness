# @ih-neo/plugin-registry

這個 Node 24 ESM 套件計算完整外掛的內容摘要，並用純 JSON 資料記錄工作區內使用者選定的第三方外掛版本與核准範圍。只用 Node 內建模組。所有操作都在記憶體中完成，沒有網路、檔案讀寫、設定、安裝、載入或掛載入口。

## 主機提供的資料

主機確認操作者、工作區與外掛實際來源，核對完整內容，並依自己的能力政策建立 `PluginRelease`。只傳入純資料，欄位如下。

| 欄位 | 約定 |
| --- | --- |
| `sourceId`、`pluginId` | 主機指派的穩定、區分大小寫的組合鍵，同一外掛的不同來源分開核准。ID 用英數字開頭，可含 `._:/-`，最多 256 個字元。外掛 ID 前可另帶 `@`。請勿放入憑證。 |
| `sourceRevision` | 固定來源快照。接受 `git:` 加 40 或 64 位十六進位完整提交，或 `sha256:` 加 64 位十六進位快照摘要。 |
| `version` | 主機已解析的確切版本，英數字開頭，可含 `._+-`。按原字串比對，不解析版本範圍或判斷升降版。 |
| `contentSha256` | 涵蓋完整外掛內容的 64 位十六進位 SHA-256。目錄清單、宣告檔與個別技能文字的摘要不足以代表整個外掛。 |
| `capabilities` | 主機確認這個版本可供選取的能力 ID 清單。每個 ID 以英文字母開頭，可含英數字與 `._:/-`，區分大小寫、不可重複、無萬用字元。 |

`workspaceId` 由主機獨立取得，須為非空、無首尾空白的識別字。**主機必須從受完整性保護的原始權限紀錄取得該工作區的最新狀態，不得接受未經驗證的客戶端狀態。** 登錄與查詢時只檢查中繼資料的結構、摘要格式與紀錄間的一致性。即使全部通過，也無法證明來源真實、操作者身分或核准確實發生。市場資料、外掛自述和技能匯入紀錄均不構成授權。

## 釘選完整外掛內容

`pluginContentSha256(files: readonly { path: string; bytes: Uint8Array }[]): string` 同步回傳 64 位小寫十六進位 SHA-256，直接填入 `PluginRelease.contentSha256`。檔案不寫入登錄狀態，既有 `PluginRelease`、`PluginGrant` 與查詢方式維持不變。

主機須核對來源與檔案邊界，從同一份穩定快照提供**完整、自足**的一般檔案集，包含宣告檔、程式碼、資源和相依檔案。主機負責排除連結、特殊檔案、越界參照及未納入快照的相依內容。無法核實完整性時應停止核准或使用。函式無法偵測漏交的檔案，也不解析宣告或篩除任何檔案。查詢前應重新核對實際快照並計算摘要，確保後續使用同一份內容。

- `files` 是非空陣列。每項只能有 `path` 與 `bytes` 兩個自有、可列舉的資料欄位，拒絕存取器、Symbol 鍵和不可列舉欄位。`bytes` 可為空、含任意二進位資料或為 `Buffer`，只計入該檢視範圍內的位元組。
- `path` 是以 `/` 分隔的相對檔名。主機從原始路徑位元組解碼時須嚴格檢查 UTF-8。函式拒絕未配對代理碼元、空段、`.`、`..`、首尾空白、尾點、控制或雙向控制字元、反斜線、磁碟機、Windows 禁用字元和保留裝置名。
- 逐層用 Unicode NFKC 檢查路徑段，再以不依地區的大小寫轉換比對名稱。拒絕重複檔案、同名檔案與目錄，以及大小寫或正規化碰撞，包含 `lib/a` 與 `LIB/b`。無效輸入會拋出代碼為 `invalid-content` 的 `PluginRegistryError`。

摘要保留路徑的原始拼法，依完整路徑的 UTF-8 位元組升冪排序，不改動輸入。先寫入 UTF-8 領域標記 `ih-neo/plugin-content/v1` 和一個零位元組，再寫入檔案數。依序為每個檔案寫入路徑位元組數、路徑位元組、內容位元組數及完整內容。所有數量和長度都用 64 位元無號大端序整數。

## 從公開入口使用

```js
import {
  changePluginRegistry, createPluginRegistry, getPluginGrant, inspectPluginRegistry,
  pluginContentSha256,
} from '@ih-neo/plugin-registry'

// 範例使用合成資料。正式主機會重新核實來源與位元組。
const workspaceId = 'workspace-a'
const manifest = { path: 'plugin.json', bytes: Buffer.from('{"entry":"lib/main.js"}') }
const payload = { path: 'lib/main.js', bytes: Buffer.from('export default 1') }
const release = {
  pluginId: 'formatter',
  sourceId: 'host:tools/formatter',
  sourceRevision: 'git:' + 'a'.repeat(40),
  version: '1.0.0',
  contentSha256: pluginContentSha256([manifest, payload]),
  capabilities: ['files.read', 'files.write'],
}
const initial = createPluginRegistry(workspaceId)
const added = changePluginRegistry(initial, {
  workspaceId, expectedRevision: initial.revision, action: 'add', release,
})
const view = inspectPluginRegistry(added.state, workspaceId)
const expected = view.entries[0].release

// 使用者檢視該版本並明確選取讀取能力後，保留畫面所見的 revision 和 release。
const accepted = changePluginRegistry(view, {
  workspaceId, expectedRevision: view.revision, action: 'approve',
  expected, capabilities: ['files.read'],
})
const grant = getPluginGrant(accepted.state, workspaceId, release)
// grant.capabilities 為 ['files.read']。grant.release 保留完整來源和所有可選能力。

// 宣告、來源與版本相同，只有程式碼不同。舊核准已無法用於新內容。
const changed = { ...payload, bytes: Buffer.from('export default 2') }
const next = { ...release, contentSha256: pluginContentSha256([manifest, changed]) }
getPluginGrant(accepted.state, workspaceId, next) // null
const preview = changePluginRegistry(accepted.state, {
  workspaceId, expectedRevision: accepted.state.revision, action: 'update',
  expected, release: next,
})
// preview.diff.contentChanged 為 true，revokedCapabilities 為 ['files.read']。
// preview.state 的該項回到 pending。accepted.state 仍是原先的快照。
```

## 狀態與操作

`createPluginRegistry(workspaceId)` 建立 `version: 1`、`revision: 0` 的空狀態。`inspectPluginRegistry(state, workspaceId)` 可核對主機還原的 JSON，取得凍結的狀態和 `entries`。`getPluginGrant(state, workspaceId, release)` 只在完整版本與目前核准紀錄相符時回傳 `{ workspaceId, release, capabilities }`。項目不存在、版本不同、待核對或停用時回傳 `null`。主機應以重新核實的版本查詢，只採用 `grant.capabilities` 作為已選範圍。

還原時會加總每個現存項目最少需要的操作次數。`pending` 至少要一次 `add`，`approved` 和 `disabled` 都要再有一次對應操作。三種狀態各一項時，`revision` 至少為 5。空清單的修訂號只能是初始的 0 或移除後的 2 以上。修訂號不足時會拋出 `invalid-registry`。更新、再次核准、重複停用或移除都可能讓修訂號高於下限。

`changePluginRegistry(state, operation)` 回傳 `{ state, diff }`。每個操作都帶有 `action`、`workspaceId` 和畫面當時的 `expectedRevision`，另帶下表所列的欄位。既有項目的 `expected` 是使用者所見的完整 `PluginRelease`。

| action | 其他欄位 | 可觀察結果 |
| --- | --- | --- |
| `add` | `release` | 新項目為 `pending`，沒有授權。相同組合鍵不可重複加入。 |
| `approve` | `expected`、`capabilities` | 以明確選取的非空子集取代舊範圍，設為 `approved`。停用後也必須重新核准。 |
| `update` | `expected`、`release` | 禁止替換組合鍵。來源快照、版本、完整摘要或可選能力集合任一變動，一律清空舊授權並回到 `pending`，包含仍可選的能力。 |
| `disable` | `expected` | 清除授權，保留版本資料並標為 `disabled`。 |
| `remove` | `expected` | 從狀態移除該項及其授權。再次加入須重新審核。 |

`diff.previous` 與 `diff.current` 保留變更前後項目。兩者皆存在時，`sourceRevisionChanged`、`versionChanged` 和 `contentChanged` 標示差異。`addedCapabilities` 與 `removedCapabilities` 比較可選集合，`revokedCapabilities` 列出本次失效的核准能力。摘要轉為小寫，能力 ID 依字串排序。相同版本資料的 `update` 保留核准與修訂號，其他成功操作各推進一次修訂號。

主機可先預覽提案，使用者確認後以相同操作核對最新狀態，僅在工作區與儲存的修訂號仍相符時原子提交。失敗會拋出 `PluginRegistryError`，不更動輸入。遇到 `workspace-mismatch`、`stale-revision` 或 `stale-release` 時重新讀取並顯示給操作者，勿自動更換預期值後重送。主機負責保存必要的歷史、撤回先前給出的存取權限，並防止使用過期快照。

## 分工與參考實作

`@ih-neo/extension-market` 負責市場與技能文字，`@ih-neo/extension-catalog` 管理內建可信功能，`@ih-neo/package-host` 掛載主機提供的可信程式碼。這裡計算摘要並記錄決定。核准紀錄及布林旗標均無法證明程式碼可以執行。若主機日後支援第三方執行，須另行驗證實際內容並提供隔離機制，無隔離時不可掛載。

| 固定參考版本 | 採用與取捨 |
| --- | --- |
| DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90`，`packages/boot/plugin-manager/src/build-approval.ts:90–92` | `approveBuilds` 重新比對待核准項目。這裡比對整份版本及工作區修訂號，不處理建置腳本。 |
| Pi `8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2`，`packages/coding-agent/src/core/package-manager.ts:1932` | `getPackageIdentity` 分開來源身分與版本。Neo 由主機提供穩定 ID，沒有來源解析、全域繼承或下載。 |
| OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385`，`packages/core/src/permission/saved.ts:22,58–81` | `PermissionSaved` 依專案記錄動作與資源。這裡每次讀寫都要求工作區，持久化交由主機。 |
| ZCode `82a618d43999f50b22115cfba5d602ec2c6b9e8b`，`apps/zcode-cli/packages/adapters/src/plugins/live-inventory.ts:300–313` | `readEnabledPlugins` 在宣告摘要變動後撤下舊信任。這裡請主機核實完整外掛內容，另比對能力集合。 |
| Codex `1df7f6d42bbd503a21da85e3af91d60e497921d3`，`codex-rs/hooks/src/engine/plugin_fingerprint.rs`、`plugin_trust.rs` | `plugin_content_hash` 為路徑與內容加上長度，依序雜湊並重新比對信任。Neo 另計檔案數，由主機供應完整檔案集，不走訪目錄或略過產物。 |

## 開發

Node 24 以上，在套件目錄用 `pnpm test --no-cache --minWorkers=1 --maxWorkers=1` 執行合成測試。開發入口為 `src/index.ts`。`pnpm build` 產生 ESM 和型別宣告，`pnpm pack` 透過 `publishConfig` 將公開入口指向 `dist/index.js` 和 `dist/index.d.ts`。

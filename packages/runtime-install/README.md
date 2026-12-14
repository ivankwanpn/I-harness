# @ih-neo/runtime-install

在 Node.js 24 以上，依使用者指定的完整版本核對 Linux x64 或 arm64 官方壓縮檔，安置 Node 和同包 npm。ESM 入口為 `@ih-neo/runtime-install`，內附的 gzip 回呼使用 `tar` 串流解析封包。套件不掃描系統、不執行命令、不寫入 PATH、偏好或工作區預設值。

## 接入

```ts
import {
  createNodeInstaller,
  unpackNodeTarGzip,
  type NodeInstallHost,
  type NodeInstallPlan,
  type NodeInstallation,
} from '@ih-neo/runtime-install'

declare const signal: AbortSignal
declare const inspect: NodeInstallHost['inspect']
declare function askForVersion(plan: NodeInstallPlan): Promise<string | null>
declare function saveReceipt(result: NodeInstallation): Promise<void>

const installer = createNodeInstaller({ fetchOfficial: fetch, unpack: unpackNodeTarGzip, inspect })
const plan = await installer.prepare({
  version: '24.24.0',
  arch: 'x64',
  format: 'tar.gz',
  source: { kind: 'official' },
  directory: '/opt/managed/node-24.24.0',
}, signal)

const confirmedVersion = await askForVersion(plan)
if (confirmedVersion !== null) {
  const result = await plan.install(confirmedVersion, signal)
  await saveReceipt(result)
}
```

1. 主機在使用者要求時呼叫 `prepare(request, signal)`。指定既有可信父目錄下、工作區外、尚不存在的絕對路徑。版本可帶 `v`，不接受範圍、預發行版、別名或自訂 URL。使用 `unpackNodeTarGzip` 時須明確指定 `format: 'tar.gz'`。預設格式 `tar.xz` 需由主機另行注入相應的 `unpack`。若使用者已選定本機壓縮檔，改用 `source: { kind: 'local', file: absoluteFile }`，格式須與選定的發行物一致。
2. 顯示唯讀計畫的 `directory`、`source`、`release.version`、`arch`、`npmVersion`、`url` 和 `sha256`。最後五項都在 `release` 內。主機取得使用者明確核對的版本後才呼叫 `plan.install(confirmedVersion, signal)`。必須是完整數字版本，例如 `24.24.0`。每個計畫只允許一次相符的確認。拒絕時直接丟棄計畫。
3. 主機把成功回傳的 `NodeInstallation` 保存在受信任的儲存區。重開時把 JSON 還原的結果傳給 `await installer.reopen(saved, signal)`。此操作只讀檔案並呼叫 `inspect`，重新核對路徑、架構、Node SHA-256 及整棵 npm 檔案樹摘要。收據是主機保存的釘選依據，不能從不受信任的目錄載入。選為工作區預設值需由主機另行處理。

## 來源和主機責任

- `fetchOfficial(url, { signal, redirect: 'error' })` 可直接傳入 Node 的 `fetch`。準備時僅讀取 [官方版本索引](https://nodejs.org/dist/index.json) 及該版本的 `https://nodejs.org/dist/v<version>/SHASUMS256.txt`。依 [官方發行檔名與 SHA-256 清單](https://nodejs.org/en/blog/release/v24.24.0) 精確比對 `node-v<version>-linux-<arch>.<format>`。只接受 HTTP 200、無重新導向且回應 URL 相符的來源。可信離線快取可按相同 URL 回傳自行建立的 `Response`。主機須驗證快取來源。套件不驗證 OpenPGP 簽章。
- 兩種來源都要求上述中繼資料。確認後，官方來源才會請求同版本目錄內的壓縮檔。本機來源只讀指定的一般檔案，絕不回退到網路下載。索引、清單、壓縮檔上限依序為 2 MiB、64 KiB、128 MiB。壓縮檔會讀入記憶體，通過 SHA-256 核對後才建立目標目錄。
- `unpack({ archive, release, directory }, signal)` 收到核對過的 `Uint8Array` 和本次新建的目錄。主機負責受限解包、解壓大小與磁碟配額，拒絕路徑穿越、重複項目、連結、裝置檔及越界寫入。只取 [官方檔案配置](https://github.com/nodejs/node/blob/main/tools/install.py) 中的 `<release.root>/bin/node` 至 `bin/node`，以及 `<release.root>/lib/node_modules/npm/` 整棵目錄至 `npm/`，保留其內部依賴。Linux 上保留 Node 的執行權限。不要解開頂層的 npm 捷徑。套件會檢查檔案種類、npm 套件名稱、版本、CLI 入口與 `lib/cli.js`，核對 npm 樹時限 20,000 個項目及 128 MiB 檔案總量。
- `inspect(file, signal, expectedSha256?)` 可直接使用 `@ih-neo/workspace-runtime` 的 `createRuntimeInspector(workspace).inspect`。獨立使用時也可注入遵守相同契約的檢查器，實測工作區外的 Linux ELF 和內容摘要。回傳的 `result.node` 包含 `file`、`sha256`、`platform`、`arch`、`machine`。主機可用此 Node 路徑搭配 `result.npm.cli` 作為第一個參數呼叫隨附的 npm。
- 需要實際執行驗證時，主機明確注入 `probe(candidate, signal)`，在隔離環境核對載入位元組並回傳 `{ runtimeSha256, platform, arch, version, npmVersion }`，版本皆不帶 `v`。只在新安裝時呼叫，核對後再重讀檔案。未注入時只驗證靜態檔案，不能保證能在特定 Linux 或 WSL 環境執行。

## gzip 回呼的限制

請透過 `createNodeInstaller` 使用 `unpackNodeTarGzip`。安裝器負責核對官方 SHA-256 及排他建立目錄。回呼只讀取傳入的同一份位元組，確認目錄為空且沒有經過連結，逐檔以 `wx` 建立。僅略過指向官方相對路徑的 `bin/npm`、`bin/npx` 和 `bin/corepack` 符號連結，拒絕其他連結及特殊檔案。

整個解壓串流含未選取的內容上限為 512 MiB，最多 40,000 個項目。路徑含發行根目錄最多 64 層、1,024 個 UTF-8 位元組，每段最多 255 個位元組。拒絕 Windows 保留名稱及大小寫相撞的項目。`bin/node` 上限為 256 MiB。npm 樹的 20,000 項上限包含隱含的父目錄，檔案合計最多 128 MiB。取消或解析失敗時，回呼等候進行中的寫入與檔案關閉完成，再交由安裝器清理。

## 取消與修復

主機控制逾時與 `AbortSignal`，各回呼應響應取消並在返回前停止所有寫入。套件等待回呼結束後才清理，取消通常拋出 `signal.reason`。錯誤可讀取 `NodeInstallError.code` 和 `publicMessage`。

| 情況 | 處理 |
| --- | --- |
| `INVALID_RELEASE`、`CHECKSUM_MISMATCH` | 檢查指定版本、官方資料與本機檔案。尚未建立安裝目錄。 |
| `DESTINATION_EXISTS`、`INVALID_INSTALLATION` | 既有目錄即使為空也不覆寫。已有收據可先重開。若已損壞，保留原檔，另選新目錄重新準備及確認。 |
| `UNPACK_FAILED`、`PROBE_FAILED`、取消或檢查失敗 | 只清理本次排他建立且身分仍相符的安裝目錄。主機須確保父目錄受信任、安裝期間無其他寫入者。 |
| `CLEANUP_FAILED` 或程序中斷 | 可能留下未完成的目錄。由主機提示使用者檢查並另選位置，不自動刪除舊資料。 |

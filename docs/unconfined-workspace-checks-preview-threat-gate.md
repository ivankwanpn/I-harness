# Unconfined workspace checks — preview threat gate（GA2 decision）

日期：2026-12-18。狀態：**operator-only preview，唔係 GA-grade OS sandbox**。Production Desktop 預設永久停用；GA 不會預設廣告或啟用 `run_workspace_check`／`testExecute`。

## 決策

NEO 不在這輪把 unconfined runner 改名為 sandbox。Windows Job Object／AppContainer 或等價 OS confinement 未實作、未驗證，所以走 goal 明文替代：把功能清楚限制在 operator-gated preview，保留 honest risk gate。任何要求隔離執行不受信任 code 的 production use case，必須等真正 OS confinement 或另行 operator risk acceptance；不能把此 pilot 當安全測試沙盒。

## 威脅模型

Operator-authored fixed check 係任意 host-user code，不是只跑 tests：

- 可讀寫／刪除當前用戶有權存取的 workspace 內外檔案。
- 可使用網絡、安裝軟件、啟動後代、變更 registry／排程／系統設定。
- 可讀父程序繼承／OS 自動加入的環境資料；runner 只建立 minimal allowlist，不保證 Windows Node 自動加入的 `USERPROFILE`、`USERNAME`、`PATH` 等不存在。
- 沒有 filesystem／network／registry／process namespace isolation，不抵抗惡意 repo 的 prompt injection／測試 code。
- Windows timeout/cancel 用 `taskkill /T /F`，root 已退出而留下分離後代可能追蹤不到；`closeObserved:false` 係 truthful warning，不是 containment 保證。

## 操作者 gate

1. **預設拒絕**：未提供 `workspaceChecks` 或 roles／catalog 空時，frames／tools／capability 完全冇變，零 process、零 main prompt。
2. **Startup-only operator config**：只可由絕對 JSON file 經 `--workspace-checks`／`IH_NEO_DESKTOP_WORKSPACE_CHECKS_FILE` 或直接 host API 注入；renderer／model／child 不可加 checks／roles／capabilities。
3. **明示 acknowledgement**：JSON 必須含 `"acknowledgeUnconfinedPreview": true`。缺少／false／其他值會被 main 與 host 拒絕，無工具、無流程啟動。這個 acknowledgement 是 operator 書面知悉「會以 host user unconfined 執行」，不是每 call consent 替代。
4. **Least privilege roles**：只准明列 child roles（例如 `test_engineer`）；root 不自動取得 runner；reviewer／implementer 無 testExecute 不外露 tool。
5. **Fresh per-call consent**：每次 invocation 都經 core approval + dedicated main native confirmation，精確 binding 到 owner／visit／session birth／requestId／normalized argv／cwd／timeout／UNCONFINED warning；full-access 不可繞過；Deny 默認；冇 always-allow／cache／env bypass。**打不開 dialog 不等於核准**：stale／wrong binding／replayed／cancel／timeout 都拒絕。
6. **Fixed argv, no shell**：模型只能傳 enum checkId；`shell:false`、canonical workspace cwd、fixed operator argv、bounded output/timeout、minimal env。未知 field／command args 在 approval 前拒絕。
7. **Truthful receipts**：`unconfined:true`、UNCONFINED warning、exit／duration／closeObserved／truncation／error／denied 全部如實；唔把 exit0 當語意上所有測試正確。

## PTC／寫入邊界

- Desktop PTC **預設只讀**：human-only durable opt-in、QuickJS guest、只准 audited read adapters；guest 冇 filesystem／network／process／host imports。Operator startup env `IH_NEO_DESKTOP_PTC_WRITE_TOOLS` 可明選 F2 builtins；仍逐次經 normal Desktop approval card，nested approval non-repeatable／no grant／no blanket。
- QuickJS WASM 提供 engine capability isolation，**不是抵抗 engine exploit 的 OS sandbox**。
- `ptc.writeTools` 只 trusted create/edit builtins；Desktop operator env 只係 capability allowlist，唔係寫入授權，每個 nested write 仍逐次 normal core approval／Desktop approval card；outer `run_code` approval 永不 blanket。
- Durable `ptc-runs` evidence journal 不含 raw script／argv；replay 零 handler。Relocation allowlists／retention 仍屬未完成 gap，不可當現有 GA 功能。

## 已驗證證據

- `packages/workspace-checks/test`：fixed runner、cancel/timeout、digest、truncation、deny/fresh consent、no sibling process guarantee limitations。
- Desktop fake native E2E：explicit config 才啟用；full-access 下每次 fresh dialog；第二次要求新 confirmation；deny／wrong／replayed zero spawn；true terminal receipt。
- 真 packaged GUI：Windows 真正 `#32770 Confirm UNCONFINED workspace check`；Deny→denied receipt no spawn；獨立第二次 Allow once→真實 packaged node.exe exit0／104ms／stdout；full-access 冇 bypass。
- GA risk acknowledgement negative tests：missing／false／string 全部拒絕；真 live Team5–7 用 explicit ack config 才啟用 operator checks，所有 confirmation errors0。

## GA 判定

- Unconfined workspace checks：**operator-gated preview only；不算 GA OS-confined execution 功能**。要提升成一般 GA 功能，唯一 exit 是真正 OS confinement 實作／安全評估。
- PTC Desktop：預設 read-only；guarded nested writes 只由 operator startup env 明選，每次正常 approval card，不改預設、不加專用 UI。
- 實作真正 OS sandbox 前，此 threat gate 同 fresh consent／acknowledgement tests 必須保留；不得以 docs、label 或 full-access 暗示已隔離。

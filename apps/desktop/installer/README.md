# Windows x64 安裝與移除 · Windows setup and removal

[v0.2.1-neo-rc.3 預先發佈版 · Prerelease](https://github.com/ivankwanpn/I-harness/releases/tag/v0.2.1-neo-rc.3) · [安裝程式 · Setup](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.3/I-Harness-Setup-0.2.1-neo-rc.3.exe) · [免安裝版 · Portable ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.3/I-Harness-0.2.1-neo-rc.3-windows-x64-portable.zip) · [SHA256SUMS.txt](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.3/SHA256SUMS.txt) · [English](#english)

## 核對下載檔 · Verify your download

`v0.2.1-neo-rc.3` 是 Windows x64 的預先發佈候選版，尚未合併 `main`。Windows 執行檔**未簽章**，請從發佈頁下載安裝程式或 ZIP 與對應的 `SHA256SUMS.txt`。在下載資料夾開啟 PowerShell，執行對應指令，確認 SHA-256 相符後再安裝或解壓。舊的 `v0.2.1-neo-rc.1` 與 `v0.2.1-neo-rc.2` 標籤、資產與說明保持原樣；rc.3 將取代 rc.2，但不覆寫或重新發佈它。

`v0.2.1-neo-rc.3` is an unsigned Windows x64 prerelease candidate, not yet merged into `main`. Download Setup or the ZIP together with its `SHA256SUMS.txt`; compare the SHA-256 value before installing or extracting. The older `v0.2.1-neo-rc.1` and `v0.2.1-neo-rc.2` tags, assets and notes remain untouched; rc.3 supersedes rc.2 without overwriting or republishing it.

```powershell
Get-FileHash -Algorithm SHA256 .\I-Harness-Setup-0.2.1-neo-rc.3.exe
Get-FileHash -Algorithm SHA256 .\I-Harness-0.2.1-neo-rc.3-windows-x64-portable.zip
```

## 安裝與更新

1. **已有安裝版的官方 v0.2.0、rc.1 或 rc.2**　先關閉 I-Harness 和使用其檔案的程式。執行 `I-Harness-Setup-0.2.1-neo-rc.3.exe` 即可原地升級，**無須先解除安裝**。安裝程式核對安裝標記的版本、佈局與載荷，只接受完整原始收據已固定於 `upgradeBaselines` 的已知版本（見下表）；它也核對所有不再沿用之舊檔的雜湊，然後才安裝新檔、移除退役舊檔與變空的舊目錄。會話、設定與安裝目錄內其他個人檔案會保留。rc.1 → rc.3、rc.2 → rc.3 與官方 v0.2.0 → rc.3 都支援；rc.2 與 rc.3 共用相同檔案清單時，會走同佈局但載荷已變更的升級路徑。rc.2 的標籤、下載資產與發行說明保持不變；rc.2 仍可使用，但已被 rc.3 取代。
2. **未知、第三方或私人重建的同版本變體**　沒有完整固定收據的安裝一律 fail-closed 拒絕，包括被修改的檔案、來源不明、以相同版本私人重建的變體，或較新的不相容安裝。請保留個人檔案，先使用原本的安裝程式或解除安裝程式處理。版本 0.1.x 仍分開安裝。未來每次新的官方或預先發佈版發佈時，都會把其乾淨最終收據加入固定清單，之後的版本即可從它原地升級。
3. 選擇 **繁體中文、简体中文或 English**。程式會安裝到目前使用者的 `%LOCALAPPDATA%\Programs\I-Harness`，通常無須系統管理員權限。完成後安裝標記、解除安裝程式與 Windows 登記項目都記錄 `0.2.1-neo-rc.3`。
4. 從開始功能表開啟 I-Harness 即可進入工作台。可先從左下角「設定」連接模型，再按「專案 → 建立」加入多個資料夾，或按「開啟工作區」選一個資料夾。

**免安裝版**　將 ZIP **完整解壓到新資料夾**，請勿覆蓋舊目錄。將 `resources` 留在執行檔旁，執行 `I-Harness.exe`。免安裝版不會升級既有的安裝版。

**語言**　首次使用時，安裝版沿用安裝時所選的語言，免安裝版預設繁體中文。在「設定 → 外觀與主題」手動選擇的語言優先，重裝後仍然有效。

**安裝受阻或中斷時**　若檔案被占用，請關閉相關程式後重試。目錄、捷徑或新檔名衝突時，安裝會停止並保留原狀。原地升級中斷時，再次執行**同一個** rc.3 安裝程式即可接續；在升級完成前，新的解除安裝程式會拒絕把中斷狀態視為完整安裝。

## 原地升級基準表 · In-place upgrade baselines

安裝程式版本嚴格較新的候選版才能讀取較舊的固定基準；候選版較舊或同版本時自動略過該基準。每個基準的新增、退役、雜湊與待移除目錄只從其固定收據與最終候選可攜版推導，絕不從已安裝檔案建立白名單。同一語意版本但不在固定收據內的私人重建變體會 fail-closed 拒絕。

A candidate must be strictly newer by semantic version (including prerelease ordering) to use a pinned baseline; older or equal candidates skip it. Added, retired, hashed and removed-directory inputs come only from that pinned receipt and the final candidate portable, never from installed files. Private rebuilt variants of a pinned version fail closed.

| 版本 · Version | 原始收據 · Raw receipt | Raw SHA-256 | 來源提交 · Source commit | Payload SHA-256 | Layout SHA-256 | 檔案數 · Files |
| --- | --- | --- | --- | --- | --- | --- |
| `0.2.0`（官方 · official） | `official-v0.2.0-receipt.json` | `b3cab3a9f103a5d9dffdd2a780b298d8a7b751d46a17b38ad1379901ac4246fe` | `a6101b8074ef345172c6dc4f3c893859db0e06ec` | `996da5856e54ff7b9849101273fa5b2a0ad8e3f9d5aa308158af15bff81a5288` | `628c1905944940d13df1681200068454fee9aaa112724611b376e02778782b3a` | 3087 + 收據 |
| `0.2.1-neo-rc.1` | `baselines/v0.2.1-neo-rc.1-receipt.json` | `f7c3775b6d08b39e04e64d0ce0cfb9f08010c5b5629cae3c62e6680c9dd48426` | `653ae8d85129ac0fcf8882bac759133617432ce8` | `b4a8a5ab94c1264bb8581b291dd5a5d6e969225edbaef0f297f50563700eec9e` | `6f9101c4bf11b8630e15790370fec7c3024aff13ac3c147828f075746cf4c984` | 936 + 收據 |
| `0.2.1-neo-rc.2` | `baselines/v0.2.1-neo-rc.2-receipt.json` | `32ab25454143932b625ad00553be10b5e04db56f4204aabc9ebb35c02800ea23` | `ab26ddbbcb50ff2244646ecc468e9b4bf2de92f4` | `396c2678cd94108b4317cae5627a5e3e9b37fc1106241d063fbfe00515cce356` | `8ab3d3816d693212067fef3bd8d2034a5a4005456485ee73f284c921a5d36a5c` | 940 + 收據 |

## 下一次發佈的維護 · Maintenance for the next release

每次要發佈新的官方版或預先發佈版（例如下一個 `0.2.1-neo-rc.4`）時，先建置並驗收該版的最終乾淨可攜版，再在提交／發佈前完成以下步驟：

1. 把該版最終乾淨可攜版的 `portable-receipt.json` **原樣位元組**複製到 `apps/desktop/installer/baselines/v<version>-receipt.json`；不要重新格式化或修改收據。
2. 在 `apps/desktop/scripts/build-installer.mjs` 的 `upgradeBaselines` 新增固定項目：`version`、`sourceCommit`、`layout`、`payload`、`receiptSha256`（原始收據 SHA-256）、`payloadFiles`（收據內檔案數，不含收據本身）與 `receiptFile`。保留所有舊項目，不可修改、取代或移除已發佈版本的收據。
3. 在 `audit/check-installer.mjs` 的獨立 `pinnedBaselines` 加入相同版本、來源提交、收據雜湊、layout、payload、總檔案數與 payload 檔案數。
4. 在 `apps/desktop/test/release-upgrade.test.mjs` 更新目前版本、固定清單與涵蓋範圍測試，並執行單元測試。
5. 以 `audit/check-installer.mjs` 對最終乾淨候選可攜版逐一傳入**每一個**固定舊版可攜目錄（`--previous` 可重複），完成跨版本升級驗收後才封裝與上傳。舊版本的發行說明、標籤與資產保持不變。

Windows-only readers can follow the same checklist: byte-copy the clean final `portable-receipt.json` into `apps/desktop/installer/baselines/v<version>-receipt.json`; append the pin (`version`, `sourceCommit`, `layout`, `payload`, `receiptSha256`, `payloadFiles`, `receiptFile`) to `upgradeBaselines` without editing or removing any old pin; mirror the independent metadata in `audit/check-installer.mjs`; update the release-upgrade tests; and run `audit/check-installer.mjs` with one `--previous` per pinned previous portable before packaging or uploading. Old release notes, tags and assets stay unchanged.

## 移除與資料保留

關閉 I-Harness，從 Windows「已安裝的應用程式」移除，或執行安裝目錄下的 `Uninstall.exe`。解除安裝只會移除目前版本登記的程式檔、捷徑及登錄項目。它會核對版本、佈局、載荷與所有登記檔案；其他檔案會保留，非空目錄可能留下一份安裝標記，之後可再安裝同一候選版。

專案檔案、對話和設定會保留。對話與桌面偏好預設存放在 `~/.ih-neo`，供應商設定預設沿用 `~/.i-harness`。如需分開管理，請在啟動前指定 `IH_NEO_HOME`、`IH_NEO_DESKTOP_HOME` 或 `IH_CONFIG_DIR`。v0.1.x 與本版分開安裝，舊版對話仍須用舊版開啟。

[發行說明與系統需求](../../../docs/releases/v0.2.1-neo-rc.3.md) · [從原始碼建置](../../../docs/build.md)

---

## English

### Install or update

1. **Official v0.2.0, rc.1 or rc.2 installed with Setup.** Close I-Harness and any program using its files, then run `I-Harness-Setup-0.2.1-neo-rc.3.exe`. **No uninstall is needed.** Setup matches the installation marker's version, layout and payload and admits only known builds whose complete raw receipts are pinned in `upgradeBaselines` (see the table above). It hash-checks every old file the candidate no longer ships, installs the new files, and only then removes retired files and directories that became empty. Chats, settings and other personal files in the installation folder are preserved. rc.1 → rc.3, rc.2 → rc.3 and official v0.2.0 → rc.3 are supported; when rc.2 and rc.3 share a file list, Setup takes the same-layout changed-payload path. rc.2's tag, assets and release notes remain unchanged; rc.2 remains usable but is superseded by rc.3.
2. **Unknown, third-party or private rebuilt variants.** Installations without a complete pinned receipt are refused fail-closed, including modified files, unknown sources, privately rebuilt same-version variants or newer incompatible installs. Keep personal files and use the original installer/uninstaller for those cases. Version 0.1.x stays a separate installation. Every future official or prerelease publication adds its clean final receipt to the pinned list, after which later releases can upgrade from it in place.
3. Choose **English, Traditional Chinese or Simplified Chinese**. Setup installs for the current user at `%LOCALAPPDATA%\Programs\I-Harness`; administrator rights are usually unnecessary. The installation marker, uninstaller and Windows registration record `0.2.1-neo-rc.3`.
4. Launch I-Harness from the Start menu. You can connect a model in **Settings** before choosing a folder. Choose **Projects → Create** for multiple folders or **Open workspace** for one.

For the **portable ZIP**, extract the entire archive into a **new folder**. Keep `resources` beside `I-Harness.exe` and run the executable. The ZIP does not upgrade an installed copy.

A new profile uses the setup language or, for the ZIP, Traditional Chinese. Your selection under **Settings → Appearance and theme** takes priority, even after reinstalling.

**If a file is in use**, close the program using it and retry. Setup stops on folder, shortcut or filename conflicts without changing the installation. If an in-place upgrade is interrupted, run the **same** rc.3 installer again to resume. Until it finishes, the new uninstaller refuses to treat the interrupted state as a complete installation.

### Uninstall and keep your data

Close I-Harness, then remove it from Windows **Installed apps** or run `Uninstall.exe` in the installation folder. The uninstaller removes only the program files, shortcut and registry entry registered by the current build. It checks the version, layout, payload and every registered file. It keeps unlisted files and may leave an installation marker in a nonempty folder, allowing the same candidate to be installed again later.

Your projects, chats and settings remain in place. Chats and desktop preferences default to `~/.ih-neo`. Provider settings default to `~/.i-harness`. Set `IH_NEO_HOME`, `IH_NEO_DESKTOP_HOME` or `IH_CONFIG_DIR` before launch to keep them separate. Version 0.1.x stays installed separately. Use it to open legacy chats.

[Release notes and requirements](../../../docs/releases/v0.2.1-neo-rc.3.md#english) · [Build from source](../../../docs/build.md)

## 隔離驗收 · Isolated setup check

建置免安裝版後，可用以下指令建立測試用安裝程式。請在倉庫與免安裝目錄以外選一個新目錄，使用較短的絕對路徑。測試版只在該目錄建立捷徑，略過 Windows 登記，請勿發佈。驗證候選版升級時，請對**每個**固定舊版各傳入一次 `--previous` 指向其免安裝目錄；腳本會獨立核對每個來源的收據、來源提交、layout、payload 與完整檔案清單，再測試備份還原、雜湊、鎖定、衝突、中斷、接續與解除安裝。rc.3 驗收需涵蓋官方 v0.2.0、rc.1 與 rc.2 三個來源。

After building the portable edition, choose a fresh, short, absolute path outside the repository and the portable directory. This test installer creates a shortcut only inside that directory and skips Windows registration. Do not distribute it. For a candidate upgrade check, repeat `--previous` once for every pinned previous portable; the check independently validates each source's receipt, source commit, layout, payload and complete file inventory, then exercises preservation, hashes, locks, collisions, interruption, resume and uninstall. rc.3 acceptance covers all three sources: official v0.2.0, rc.1 and rc.2.

```powershell
node audit/check-installer.mjs .tmp/desktop --out "$env:TEMP\ih-setup-check"
node audit/check-installer.mjs <clean-rc3-portable> --previous <official-v0.2.0-extracted\I-Harness> --previous <.tmp\release-v0.2.1-neo-rc.1\final\extracted\I-Harness> --previous <.tmp\release-v0.2.1-neo-rc.2\final\extracted\I-Harness> --out <fresh-qa-folder>
```

The script checks files against the receipt, runs the bundled CLI, and checks fresh installs in all three languages, file locks and unrelated-file preservation. The release assets can be packaged from a clean, already-built portable with `node apps/desktop/scripts/release.mjs --portable <clean-portable> --out <fresh-assets-folder> --notes docs/releases/v0.2.1-neo-rc.3.md`.

電腦使用封裝驗收可執行 `node audit/check-portable-computer-use.mjs <clean-portable> --worker-handshake`，核對 bundled `worker.ps1`、收據項目、emitted chunk／renderer 的電腦使用與核准程式碼、external 清單、可攜版 CLI，以及從解壓目錄載入的唯讀 Windows worker 握手。For the computer-use packaging check, run `node audit/check-portable-computer-use.mjs <clean-portable> --worker-handshake` to verify the bundled `worker.ps1`, its receipt entry, emitted chunk/renderer computer-use and approval code, externals, the portable CLI, and a read-only Windows worker handshake loaded from the extracted portable.

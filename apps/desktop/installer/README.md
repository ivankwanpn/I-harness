# Windows x64 安裝與移除 · Windows setup and removal

[v0.2.1-neo-rc.2 預先發佈版 · Prerelease](https://github.com/ivankwanpn/I-harness/releases/tag/v0.2.1-neo-rc.2) · [安裝程式 · Setup](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.2/I-Harness-Setup-0.2.1-neo-rc.2.exe) · [免安裝版 · Portable ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.2/I-Harness-0.2.1-neo-rc.2-windows-x64-portable.zip) · [SHA256SUMS.txt](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.2/SHA256SUMS.txt) · [English](#english)

## 核對下載檔 · Verify your download

`v0.2.1-neo-rc.2` 是 Windows x64 的預先發佈候選版，尚未合併 `main`。Windows 執行檔**未簽章**，請從發佈頁下載安裝程式或 ZIP 與對應的 `SHA256SUMS.txt`。在下載資料夾開啟 PowerShell，執行對應指令，確認 SHA-256 相符後再安裝或解壓。舊的 `v0.2.1-neo-rc.1` 標籤、資產與說明保持原樣，不是本版的原地升級來源。

`v0.2.1-neo-rc.2` is an unsigned Windows x64 prerelease candidate, not yet merged into `main`. Download Setup or the ZIP together with its `SHA256SUMS.txt`; compare the SHA-256 value before installing or extracting. The older `v0.2.1-neo-rc.1` tag, assets and notes remain separate and unchanged; it is not an in-place upgrade source for this release.

```powershell
Get-FileHash -Algorithm SHA256 .\I-Harness-Setup-0.2.1-neo-rc.2.exe
Get-FileHash -Algorithm SHA256 .\I-Harness-0.2.1-neo-rc.2-windows-x64-portable.zip
```

## 安裝與更新

1. **已有官方 v0.2.0 安裝版**　先關閉 I-Harness 和使用其檔案的程式。執行 `I-Harness-Setup-0.2.1-neo-rc.2.exe` 即可原地升級，無須先解除安裝。安裝程式只接受官方下載的 v0.2.0（完整檔案收據指紋固定於 `apps/desktop/scripts/build-installer.mjs`）：它會先核對每個不再沿用的官方檔案雜湊，再安裝新檔案，最後才移除舊檔與變空的舊目錄。會話、設定與安裝目錄內其他個人檔案會保留。其他同版本但重新建置的變體、被修改的檔案、來源不明或較新的安裝會遭拒絕；請保留個人檔案，先使用原本的安裝程式處理。**已安裝 `v0.2.1-neo-rc.1` 或其他舊預先發佈版者不在原地升級範圍**：請關閉 I-Harness，從 Windows「已安裝的應用程式」或其 `Uninstall.exe` 移除舊版，再執行 rc.2 安裝程式全新安裝；或將 rc.2 免安裝 ZIP 解壓到新資料夾使用。舊版標籤與下載資產保持不變。
2. 選擇 **繁體中文、简体中文或 English**。程式會安裝到目前使用者的 `%LOCALAPPDATA%\Programs\I-Harness`，通常無須系統管理員權限。完成後安裝標記、解除安裝程式與 Windows 登記項目都記錄 `0.2.1-neo-rc.2`。
3. 從開始功能表開啟 I-Harness 即可進入工作台。可先從左下角「設定」連接模型，再按「專案 → 建立」加入多個資料夾，或按「開啟工作區」選一個資料夾。

**免安裝版**　將 ZIP **完整解壓到新資料夾**，請勿覆蓋舊目錄。將 `resources` 留在執行檔旁，執行 `I-Harness.exe`。免安裝版不會升級既有的安裝版。

**語言**　首次使用時，安裝版沿用安裝時所選的語言，免安裝版預設繁體中文。在「設定 → 外觀與主題」手動選擇的語言優先，重裝後仍然有效。

**安裝受阻或中斷時**　若檔案被占用，請關閉相關程式後重試。目錄、捷徑或新檔名衝突時，安裝會停止並保留原狀。原地升級中斷時，再次執行**同一個**候選版安裝程式即可接續；在升級完成前，新的解除安裝程式會拒絕把中斷狀態視為完整安裝。

## 移除與資料保留

關閉 I-Harness，從 Windows「已安裝的應用程式」移除，或執行安裝目錄下的 `Uninstall.exe`。解除安裝只會移除目前版本登記的程式檔、捷徑及登錄項目。它會核對版本、佈局、載荷與所有登記檔案；其他檔案會保留，非空目錄可能留下一份安裝標記，之後可再安裝同一候選版。

專案檔案、對話和設定會保留。對話與桌面偏好預設存放在 `~/.ih-neo`，供應商設定預設沿用 `~/.i-harness`。如需分開管理，請在啟動前指定 `IH_NEO_HOME`、`IH_NEO_DESKTOP_HOME` 或 `IH_CONFIG_DIR`。v0.1.x 與本版分開安裝，舊版對話仍須用舊版開啟。

[發行說明與系統需求](../../../docs/releases/v0.2.1-neo-rc.2.md) · [從原始碼建置](../../../docs/build.md)

---

## English

### Install or update

1. **Official v0.2.0 installed with Setup.** Close I-Harness and any program using its files, then run `I-Harness-Setup-0.2.1-neo-rc.2.exe`. No uninstall is needed. Setup admits only the officially downloaded v0.2.0 installation (its complete receipt fingerprint is pinned in `apps/desktop/scripts/build-installer.mjs`). It hash-checks every official file the candidate no longer ships, installs the new files, and only then removes the retired files and directories that became empty. Chats, settings and other personal files in the installation folder are preserved. Other same-version rebuilt variants, modified files, unknown sources and newer installations are refused; keep personal files and use the original installer for those cases. **An installed `v0.2.1-neo-rc.1` or other earlier prerelease is outside the in-place upgrade scope:** close I-Harness, remove the older version from Windows Installed apps or its `Uninstall.exe`, then run rc.2 Setup as a fresh install, or extract the rc.2 portable ZIP into a new folder. Older tags and downloaded assets remain unchanged.
2. Choose **English, Traditional Chinese or Simplified Chinese**. Setup installs for the current user at `%LOCALAPPDATA%\Programs\I-Harness`; administrator rights are usually unnecessary. The installation marker, uninstaller and Windows registration record `0.2.1-neo-rc.2`.
3. Launch I-Harness from the Start menu. You can connect a model in **Settings** before choosing a folder. Choose **Projects → Create** for multiple folders or **Open workspace** for one.

For the **portable ZIP**, extract the entire archive into a **new folder**. Keep `resources` beside `I-Harness.exe` and run the executable. The ZIP does not upgrade an installed copy.

A new profile uses the setup language or, for the ZIP, Traditional Chinese. Your selection under **Settings → Appearance and theme** takes priority, even after reinstalling.

**If a file is in use**, close the program using it and retry. Setup stops on folder, shortcut or filename conflicts without changing the installation. If an in-place upgrade is interrupted, run the **same** candidate installer again to resume. Until it finishes, the new uninstaller refuses to treat the interrupted state as a complete installation.

### Uninstall and keep your data

Close I-Harness, then remove it from Windows **Installed apps** or run `Uninstall.exe` in the installation folder. The uninstaller removes only the program files, shortcut and registry entry registered by the current build. It checks the version, layout, payload and every registered file. It keeps unlisted files and may leave an installation marker in a nonempty folder, allowing the same candidate to be installed again later.

Your projects, chats and settings remain in place. Chats and desktop preferences default to `~/.ih-neo`. Provider settings default to `~/.i-harness`. Set `IH_NEO_HOME`, `IH_NEO_DESKTOP_HOME` or `IH_CONFIG_DIR` before launch to keep them separate. Version 0.1.x stays installed separately. Use it to open legacy chats.

[Release notes and requirements](../../../docs/releases/v0.2.1-neo-rc.2.md#english) · [Build from source](../../../docs/build.md)

## 隔離驗收 · Isolated setup check

建置免安裝版後，可用以下指令建立測試用安裝程式。請在倉庫與免安裝目錄以外選一個新目錄，使用較短的絕對路徑。測試版只在該目錄建立捷徑，略過 Windows 登記，請勿發佈。若使用 `--previous` 驗證候選版升級，請傳入由官方 v0.2.0 ZIP 解壓的免安裝目錄；腳本會核對它的收據與完整檔案清單，再測試備份還原、雜湊、鎖定、衝突、中斷、接續與解除安裝。

After building the portable edition, choose a fresh, short, absolute path outside the repository and the portable directory. This test installer creates a shortcut only inside that directory and skips Windows registration. Do not distribute it. For a candidate upgrade check, pass the folder extracted from the official v0.2.0 ZIP with `--previous`; the check validates its receipt and complete file inventory, then exercises preservation, hashes, locks, collisions, interruption, resume and uninstall.

```powershell
node audit/check-installer.mjs .tmp/desktop --out "$env:TEMP\ih-setup-check"
node audit/check-installer.mjs <clean-portable> --previous <official-v0.2.0-extracted\I-Harness> --out <fresh-qa-folder>
```

The script checks files against the receipt, runs the bundled CLI, and checks fresh installs in all three languages, file locks and unrelated-file preservation. The release assets can be packaged from a clean, already-built portable with `node apps/desktop/scripts/release.mjs --portable <clean-portable> --out <fresh-assets-folder> --notes docs/releases/v0.2.1-neo-rc.2.md`.

電腦使用封裝驗收可執行 `node audit/check-portable-computer-use.mjs <clean-portable> --worker-handshake`，核對 bundled `worker.ps1`、收據項目、emitted chunk／renderer 的電腦使用與核准程式碼、external 清單、可攜版 CLI，以及從解壓目錄載入的唯讀 Windows worker 握手。For the computer-use packaging check, run `node audit/check-portable-computer-use.mjs <clean-portable> --worker-handshake` to verify the bundled `worker.ps1`, its receipt entry, emitted chunk/renderer computer-use and approval code, externals, the portable CLI, and a read-only Windows worker handshake loaded from the extracted portable.

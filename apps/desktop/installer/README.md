# Windows x64 安裝與移除 · Windows setup and removal

[v0.2.0 發佈頁 · Downloads](https://github.com/ivankwanpn/I-harness/releases/tag/v0.2.0) · [安裝程式 · Setup](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/I-Harness-Setup-0.2.0.exe) · [免安裝版 · Portable ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/I-Harness-0.2.0-windows-x64-portable.zip) · [SHA256SUMS.txt](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/SHA256SUMS.txt) · [English](#english)

## 核對下載檔 · Verify your download

v0.2.0 已更新，檔名不變。Windows 執行檔未簽章。請從發佈頁重新下載安裝程式或 ZIP，並下載最新的 `SHA256SUMS.txt`。在下載資料夾開啟 PowerShell，執行對應指令。確認 SHA-256 與清單中同名檔案的值相符後再安裝或解壓。

The updated v0.2.0 files have the same names. The Windows executables are unsigned. Download Setup or the ZIP again, along with the latest `SHA256SUMS.txt`. Run the matching command in PowerShell from your downloads folder. Verify the hash for that filename before installing or extracting.

```powershell
Get-FileHash -Algorithm SHA256 .\I-Harness-Setup-0.2.0.exe
Get-FileHash -Algorithm SHA256 .\I-Harness-0.2.0-windows-x64-portable.zip
```

## 安裝與更新

1. **已有 0.2.0**　安裝器允許清單內的先前 0.2.0 建置可原地升級，無須先解除安裝（清單以 `apps/desktop/scripts/build-installer.mjs` 為準）。請關閉 I-Harness 和使用其檔案的程式。
2. 執行新下載的 `I-Harness-Setup-0.2.0.exe`，選擇繁體中文、简体中文或 English。程式會安裝到目前使用者的 `%LOCALAPPDATA%\Programs\I-Harness`，通常無須系統管理員權限。
3. 從開始功能表開啟 I-Harness 即可進入工作台。可先從左下角「設定」連接模型，再按「專案 → 建立」加入多個資料夾，或按「開啟工作區」選一個資料夾。

**免安裝版**　將 ZIP 完整解壓到新資料夾，請勿覆蓋舊目錄。將 `resources` 留在執行檔旁，執行 `I-Harness.exe`。

**語言**　首次使用時，安裝版沿用安裝時所選的語言，免安裝版預設繁體中文。在「設定 → 外觀與主題」手動選擇的語言優先，重裝後仍然有效。

**安裝受阻時**　若檔案被占用，請關閉相關程式後重試。目錄、捷徑或新檔名衝突時，安裝會停止。請保留個人檔案。若已有其他不相容的安裝，請先用原版的解除安裝程式移除。

## 移除與資料保留

關閉 I-Harness，從 Windows「已安裝的應用程式」移除，或執行安裝目錄下的 `Uninstall.exe`。解除安裝會移除登記的程式檔、捷徑及登錄項目。其他檔案會保留，非空目錄可能留下一份安裝標記。

專案檔案、對話和設定會保留。對話與桌面偏好預設存放在 `~/.ih-neo`，供應商設定預設沿用 `~/.i-harness`。如需分開管理連線，請在啟動前指定 `IH_CONFIG_DIR`。0.1.x 與本版分開安裝，舊版對話仍須用舊版開啟。

[發行說明與系統需求](../../../docs/releases/v0.2.0.md) · [從原始碼建置](../../../docs/build.md)

---

## English

### Install or update

1. **Update in place** from earlier 0.2.0 builds admitted by the installer allowlist (see `apps/desktop/scripts/build-installer.mjs`). Close I-Harness and any programs using its files. No uninstall is needed.
2. After verifying the download, run `I-Harness-Setup-0.2.0.exe` and choose English, Traditional Chinese or Simplified Chinese. Setup installs to `%LOCALAPPDATA%\Programs\I-Harness` for the current user. You usually do not need administrator rights.
3. Launch I-Harness from the Start menu to open the workbench. You can connect a model in **Settings** before choosing a folder. Choose **Projects → Create** for multiple folders or **Open workspace** for one.

For the **portable ZIP**, extract the entire archive into a new folder. Keep `resources` beside `I-Harness.exe` and run the executable.

A new profile uses the setup language or, for the ZIP, Traditional Chinese. Your selection under **Settings → Appearance and theme** takes priority, even after reinstalling.

**If a file is in use**, close the program using it and retry. Setup stops on folder, shortcut or filename conflicts. Keep personal files in place. For other incompatible installations, use the original uninstaller first.

### Uninstall and keep your data

Close I-Harness, then remove it from Windows **Installed apps** or run `Uninstall.exe` in the installation folder. The uninstaller removes registered program files, the shortcut and the registry entry. It keeps unlisted files and may leave an installation marker in a nonempty folder.

Your projects, chats and settings remain in place. Chats and desktop preferences default to `~/.ih-neo`. Provider settings default to `~/.i-harness`. Set `IH_CONFIG_DIR` before launch to keep connections separate. Version 0.1.x stays installed separately. Use it to open legacy chats.

[Release notes and requirements](../../../docs/releases/v0.2.0.md#english) · [Build from source](../../../docs/build.md)

## 隔離驗收 · Isolated setup check

建置免安裝版後，可用以下指令建立測試用安裝程式。請在倉庫與免安裝目錄以外選一個新目錄，使用較短的絕對路徑。測試版只在該目錄建立捷徑，略過 Windows 登記，請勿發佈。

After building the portable edition, choose a fresh, short, absolute path outside the repository and the portable directory. This test installer creates a shortcut only inside that directory and skips Windows registration. Do not distribute it.

```powershell
node audit/check-installer.mjs .tmp/desktop --out "$env:TEMP\ih-setup-check"
```

腳本會依收據核對程式檔、啟動隨附的 CLI，並檢查三種安裝語言、檔案鎖定及無關檔案保留。要同時驗證四條升級路徑，請加上四次 `--previous <舊版免安裝目錄>`，分別指定 0.2.0 初版、啟動修正版、多來源工作台版與直接編輯工作區版。

The script checks files against the receipt, runs the bundled CLI and checks all three languages, file locks and unrelated files. To check all four upgrade paths in one run, pass `--previous <portable-directory>` four times, once per previous build (original, startup fix, multi-folder workbench and direct workspace editing).

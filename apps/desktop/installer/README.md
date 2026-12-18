# Windows x64 安裝與移除 · Windows setup and removal

[v0.2.1-neo-rc.4 預先發佈版 · Prerelease](https://github.com/ivankwanpn/I-harness/releases/tag/v0.2.1-neo-rc.4) · [安裝程式 · Setup](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.4/I-Harness-Setup-0.2.1-neo-rc.4.exe) · [免安裝版 · Portable ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.4/I-Harness-0.2.1-neo-rc.4-windows-x64-portable.zip) · [SHA256SUMS.txt](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1-neo-rc.4/SHA256SUMS.txt) · [English](#english)

## 核對下載檔 · Verify your download

`v0.2.1-neo-rc.4` 是 Windows x64 的預先發佈候選版，尚未合併 `main`。Windows 執行檔**未簽章**，請從發佈頁下載安裝程式或 ZIP 與對應的 `SHA256SUMS.txt`。在下載資料夾開啟 PowerShell，執行對應指令，確認 SHA-256 相符後再安裝或解壓。舊的 `v0.2.1-neo-rc.1`、`v0.2.1-neo-rc.2`、`v0.2.1-neo-rc.3` 標籤、資產、說明與雜湊保持原樣；rc.4 是新的候選版，不替換或修改舊版。

`v0.2.1-neo-rc.4` is an unsigned Windows x64 prerelease candidate, not yet merged into `main`. Download Setup or the ZIP together with its `SHA256SUMS.txt`; compare the SHA-256 value before installing or extracting. The older `v0.2.1-neo-rc.1`, `v0.2.1-neo-rc.2` and `v0.2.1-neo-rc.3` tags, assets, notes and checksums remain untouched; rc.4 is a new candidate and does not replace or modify older releases.

```powershell
Get-FileHash -Algorithm SHA256 .\I-Harness-Setup-0.2.1-neo-rc.4.exe
Get-FileHash -Algorithm SHA256 .\I-Harness-0.2.1-neo-rc.4-windows-x64-portable.zip
```

## 安裝與更新

1. **任何既有、受此安裝程式管理的 I-Harness 安裝目錄**　直接執行 `I-Harness-Setup-0.2.1-neo-rc.4.exe` 即可在原本的安裝位置原地覆蓋升級，**無須先手動關閉自己的 I-Harness，也無須先解除安裝**，亦不要求舊版是特定官方版本或預先發佈版。升級開始前，安裝程式會透過僅內嵌於 Setup 的 PowerShell 5.1 helper，只選取 `ExecutablePath` 嚴格位於本次安裝目錄之下的自有程序（例如 `I-Harness.exe` 與 `resources\node\node.exe`）：先對自有主視窗送出 `CloseMainWindow()` 優雅關閉，寬限時間過後才對仍經路徑重新驗證的自有 PID 強制結束；仍有程序存活、存取被拒或 helper 失敗時以 BusyError 拒絕，不會誤報成功。其他 I-Harness 安裝、可攜版、DSH 或無關程序永遠不會被選取或終止。只要安裝標記的擁有者（Owner）與安裝位置（Location）符合，任何舊版本、較新版本、降版、同版重裝、官方、rc.1、rc.2、rc.3、rc.4、其他重建版本、被修改的檔案或不同佈局／載荷都會被接受；專案是開源的，升級不再依賴固定的舊版收據白名單。只有在原本曾執行自有程序且完整安裝成功後，才會自動重新啟動自己的 `I-Harness.exe`；原先未執行或安裝失敗時不會重新啟動。
2. **通用覆蓋（overlay）如何運作**　安裝程式先檢查目前版本的完整載荷路徑（型別、符號連結與檔案鎖），再以這個版本的新檔案直接覆蓋同名路徑，寫入新的安裝標記、解除安裝程式、捷徑與登錄項目。它**不會刪除或修改任何不屬於目前載荷的檔案**：舊版淘汰的檔案（obsolete）、未知檔案、舊目錄與個人檔案都會原樣保留。舊檔案留著不會影響新版本運作；新版本只讀取自己目前的載荷。
3. **仍會拒絕的情況**　外來的擁有者／安裝位置標記、非空的非 I-Harness 目錄、指向其他目標的捷徑、被占用或鎖定的目標檔案、重解析點／不安全的檔案類型，以及與目前載荷同名衝突的個人檔案（特別是解除安裝後保留的 `State=Preserved` 目錄）仍會被拒絕，且不會修改既有檔案。這些保護與版本白名單無關。
4. **中斷與接續**　升級開始時安裝標記會標為 `State=Updating`，完成全部載荷、捷徑與登錄更新後才清除。中斷時再次執行**同一個** rc.4 安裝程式即可在既有擁有者目錄上安全接續覆蓋；完成前的新解除安裝程式會拒絕把中斷狀態視為完整安裝。
5. 選擇 **繁體中文、简体中文或 English**。程式會安裝到目前使用者的 `%LOCALAPPDATA%\Programs\I-Harness`，通常無須系統管理員權限。完成後安裝標記、解除安裝程式與 Windows 登記項目都記錄 `0.2.1-neo-rc.4`。

**免安裝版**　將 ZIP **完整解壓到新資料夾**，請勿覆蓋舊目錄。將 `resources` 留在執行檔旁，執行 `I-Harness.exe`。免安裝版不會升級既有的安裝版。

**語言**　首次使用時，安裝版沿用安裝時所選的語言，免安裝版預設繁體中文。在「設定 → 外觀與主題」手動選擇的語言優先，重裝後仍然有效。

**安裝受阻或中斷時**　本次安裝目錄內的自有 I-Harness 會由安裝程式自動安全關閉；若檔案仍被其他程式占用，請關閉該程式後重試。目錄、捷徑或新檔名衝突時，安裝會停止並保留原狀。

## 移除與資料保留

關閉 I-Harness，從 Windows「已安裝的應用程式」移除，或執行安裝目錄下的 `Uninstall.exe`。解除安裝只會移除**目前版本（目前載荷）登記的程式檔**、解除安裝程式、捷徑及登錄項目；先前升級留下的 obsolete／未知檔案與個人檔案都不會被刪除，空目錄也只會在不含其他檔案時移除。若安裝目錄仍有任何殘留檔案，會保留一份 `State=Preserved` 的非授權安裝標記；之後可在原位置重新安裝目前候選版，個人檔案會保留，但同名載荷路徑衝突會安全拒絕。

專案檔案、對話和設定會保留。對話與桌面偏好預設存放在 `~/.ih-neo`，供應商設定預設沿用 `~/.i-harness`。如需分開管理，請在啟動前指定 `IH_NEO_HOME`、`IH_NEO_DESKTOP_HOME` 或 `IH_CONFIG_DIR`。版本 0.1.x 與本版分開安裝，舊版對話仍須用舊版開啟。

[發行說明與系統需求](../../../docs/releases/v0.2.1-neo-rc.4.md) · [從原始碼建置](../../../docs/build.md)

---

## English

### Install or update

1. **Any existing I-Harness installation owned by this installer directory.** Run `I-Harness-Setup-0.2.1-neo-rc.4.exe` to overlay-upgrade in the existing install location. **You do not need to close your own I-Harness manually, and no uninstall is needed**; the old version does not have to be a particular official or prerelease build. Before upgrading, a PowerShell 5.1 helper embedded only in Setup selects only processes whose `ExecutablePath` is strictly inside this install directory (for example the owned `I-Harness.exe` and `resources\node\node.exe`): owned main windows are asked to close gracefully with `CloseMainWindow()`, and only processes still present after the grace timeout are force-terminated after re-verifying their executable path immediately before termination. If any owned process remains, access is denied, or the helper fails, Setup refuses with BusyError instead of reporting false success. Other I-Harness installations, portable copies, DSH or unrelated processes are never selected or terminated. As long as the installation marker's Owner and Location match, any older or newer version, downgrade, same-version reinstall, official build, rc.1, rc.2, rc.3, rc.4, other rebuilt variant, modified files, or different layout/payload is accepted. The project is open source; upgrading no longer depends on a pinned old-version receipt allowlist. Setup relaunches its own `I-Harness.exe` automatically only after a completely successful install when the owned app had been running; it does not relaunch when nothing was running or the install failed.
2. **How the generic overlay works.** Setup first checks every current-payload path for unsafe types, reparse points and live locks, then overwrites those paths with this build's new files and writes the new marker, uninstaller, shortcut and registration. It **never deletes or modifies files outside this build's current payload**: obsolete files retired by old versions, unknown files, old directories and personal files remain untouched. Leaving old files behind is harmless; the new version reads only its own current payload.
3. **What is still refused.** Foreign owner/location markers, non-empty directories that are not an I-Harness installation, shortcuts pointing elsewhere, locked target files, reparse points or unsafe file types, and personal-file collisions on a current-payload path (especially after uninstall in a `State=Preserved` folder) are refused without changing existing files. These protections are independent of any version allowlist.
4. **Interruption and resume.** Setup marks the installation `State=Updating` while it writes the new payload and clears that state only after every payload file, the shortcut and registration are complete. If interrupted, run the **same** rc.4 installer again: the overlay safely resumes in the owned directory. Until it finishes, the new uninstaller refuses to treat the interrupted state as a complete installation.
5. Choose **English, Traditional Chinese or Simplified Chinese**. Setup installs for the current user at `%LOCALAPPDATA%\Programs\I-Harness`; administrator rights are usually unnecessary. The installation marker, uninstaller and Windows registration record `0.2.1-neo-rc.4`.

For the **portable ZIP**, extract the entire archive into a **new folder**. Keep `resources` beside `I-Harness.exe` and run the executable. The ZIP does not upgrade an installed copy.

A new profile uses the setup language or, for the ZIP, Traditional Chinese. Your selection under **Settings → Appearance and theme** takes priority, even after reinstalling.

**If a file is in use**, Setup automatically closes the owned I-Harness inside this install directory; if another program still holds a file, close that program and retry. Setup stops on folder, shortcut or filename conflicts without changing the installation.

### Uninstall and keep your data

Close I-Harness, then remove it from Windows **Installed apps** or run `Uninstall.exe` in the installation folder. The uninstaller removes only the **current build's registered payload files**, the uninstaller, shortcut and registry entry. Obsolete or unknown files left by earlier overlays and personal files are never deleted, and a directory is removed only when nothing else remains. If any files remain, a non-authorizing `State=Preserved` marker is kept; the current candidate can later be installed again in place while preserving personal files, with safe refusal on any colliding current-payload path.

Your projects, chats and settings remain in place. Chats and desktop preferences default to `~/.ih-neo`. Provider settings default to `~/.i-harness`. Set `IH_NEO_HOME`, `IH_NEO_DESKTOP_HOME` or `IH_CONFIG_DIR` before launch to keep them separate. Version 0.1.x stays installed separately. Use it to open legacy chats.

[Release notes and requirements](../../../docs/releases/v0.2.1-neo-rc.4.md#english) · [Build from source](../../../docs/build.md)

## 隔離驗收 · Isolated setup check

建置免安裝版後，可用以下指令建立測試用安裝程式。請在倉庫與免安裝目錄以外選一個新目錄，使用較短的絕對路徑。測試版只在該目錄建立捷徑，略過 Windows 登記，請勿發佈。驗證通用覆蓋升級時，可對**每個**想測的舊版或任意 owned 目錄各傳入一次 `--previous`；腳本不依賴固定舊版白名單，會核對來源收據清單與檔案，再測試目前載荷完整覆蓋、obsolete／個人檔案保留、鎖定、外來擁有者／位置／捷徑、保留目錄碰撞、重裝、解除安裝與中斷接續。

After building the portable edition, choose a fresh, short, absolute path outside the repository and the portable directory. This test installer creates a shortcut only inside that directory and skips Windows registration. Do not distribute it. For overlay QA, repeat `--previous` for each published or arbitrary owned installation you want to exercise; the check does not rely on a pinned old-version allowlist. It validates each source receipt/file set, then asserts a complete current-payload overlay, preserved obsolete/personal files, locks, foreign owner/location/shortcut refusals, Preserved-folder collisions, reinstall, uninstall and interrupted resume. The script also generates built-in synthetic unknown/tampered and newer interrupted owned fixtures automatically.

```powershell
node audit/check-installer.mjs .tmp/desktop --out "$env:TEMP\ih-setup-check"
node audit/check-installer.mjs <clean-rc4-portable> --previous <official-v0.2.0-extracted\I-Harness> --previous <.tmp\release-v0.2.1-neo-rc.1\final\extracted\I-Harness> --previous <.tmp\release-v0.2.1-neo-rc.2\final\extracted\I-Harness> --previous <.tmp\release-v0.2.1-neo-rc.3\final\extracted\I-Harness> --out <fresh-qa-folder>
```

The script checks files against the candidate receipt, runs the bundled CLI, and checks fresh installs in all three languages, file locks, preserved user/settings files and overlay leftovers. The release assets can be packaged from a clean, already-built portable with `node apps/desktop/scripts/release.mjs --portable <clean-portable> --out <fresh-assets-folder> --notes docs/releases/v0.2.1-neo-rc.4.md`.

電腦使用封裝驗收可執行 `node audit/check-portable-computer-use.mjs <clean-portable> --worker-handshake`，核對 bundled `worker.ps1`、收據項目、emitted chunk／renderer 的電腦使用與核准程式碼、external 清單、可攜版 CLI，以及從解壓目錄載入的唯讀 Windows worker 握手。For the computer-use packaging check, run `node audit/check-portable-computer-use.mjs <clean-portable> --worker-handshake` to verify the bundled `worker.ps1`, its receipt entry, emitted chunk/renderer computer-use and approval code, externals, the portable CLI, and a read-only Windows worker handshake loaded from the extracted portable.

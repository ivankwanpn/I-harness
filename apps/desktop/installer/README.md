# Windows x64 安裝與移除 · Windows Setup

[正式版下載 · Downloads](https://github.com/ivankwanpn/I-harness/releases/latest) · [從原始碼建置 · Build instructions](../../../docs/build.md)

## 安裝

1. 執行 `I-Harness-Setup-0.2.0.exe`。首先選擇 **繁體中文、简体中文或 English**。安裝精靈及首次使用的工作台都會採用所選語言。
2. 安裝程式將應用放入目前使用者的 `%LOCALAPPDATA%\Programs\I-Harness`，在開始功能表建立 I-Harness 捷徑，並在 Windows 的「已安裝的應用程式」登記。一般安裝無須系統管理員權限。
3. 啟動 I-Harness，選擇專案資料夾。可隨時在「設定 → 外觀與主題」切換語言，手動選擇優先於安裝時的預設值。

新版和 0.1.x 分開安裝。舊會話仍需舊版開啟。免安裝 ZIP 請另行解壓，不要覆蓋安裝目錄。發佈檔未簽署，請從本專案官方發佈頁下載並與 `SHA256SUMS.txt` 核對。

## 重裝與移除

先關閉使用中的工作台和相關程序。可以使用同版安裝程式重新安裝。目標目錄、檔案清單或捷徑不符合安裝紀錄時，安裝程式會停止。若檔案清單變更，請先用原版本的解除安裝程式移除它。

從 Windows「已安裝的應用程式」移除 I-Harness，或執行安裝目錄下的 `Uninstall.exe`。解除安裝只處理登記的程式及捷徑。未列入發行清單的其他檔案會保留，非空目錄可能留下一份標記，供下次安裝避開既有檔案。工作區、會話、偏好及供應商設定不在安裝目錄內。

## Installation and removal

Choose your language at the start of Setup. The installer adds I-Harness to your Start menu and Windows Installed apps for the current user. A new desktop profile uses the selected language. A language previously selected under **Settings → Appearance and theme** takes precedence.

Close running copies before reinstalling or removing the app. Use Windows Installed apps or `Uninstall.exe`. Setup refuses an unrelated location or shortcut. For a different payload layout, uninstall the existing copy first. Unlisted files are kept, along with a marker if the directory is not empty. Legacy versions, project files, conversations and connection settings are kept separate.

## 隔離驗收 · Isolated setup check

After [building a portable](../../../docs/build.md), the following command builds a dedicated test installer. Supply a fresh, short, absolute path outside the repository and the portable. The test build only writes a shortcut inside that directory and omits Windows registration.

```powershell
node audit/check-installer.mjs .tmp/desktop --out "$env:TEMP\ih-setup-check"
```

The check compares every payload file with its receipt, starts the bundled CLI, exercises three installer languages, and verifies that locks and unrelated files are respected. Do not distribute the test installer.

; The builder supplies validated files and a list of directories. Never remove a tree recursively.
Unicode true
RequestExecutionLevel user
ManifestDPIAware true
AllowRootDirInstall false
CRCCheck force
SetCompressor /SOLID lzma
SetCompressorDictSize 32

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"
!include "x64.nsh"
!include "Win\COM.nsh"

!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\I-Harness.Neo"
!define MARK ".ih-neo-install.ini"
!ifdef TEST_ROOT
  !define OWNER "I-Harness.Test.${TEST_TOKEN}"
  !define ROOT "${TEST_ROOT}\I-Harness"
  !define MENU "${TEST_ROOT}\shortcuts"
!else
  !define OWNER "I-Harness.Neo.User.v1"
  !define ROOT "$LOCALAPPDATA\Programs\I-Harness"
  !define MENU "$SMPROGRAMS"
!endif
!define LINK "${MENU}\I-Harness.lnk"

Name "I-Harness ${APP_VERSION}"
BrandingText "I-Harness"
OutFile "${OUTPUT_EXE}"
InstallDir "${ROOT}"
VIProductVersion "${APP_VERSION_QUAD}"
VIAddVersionKey "ProductName" "I-Harness"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "FileDescription" "I-Harness Setup (Windows x64)"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 inkik"
ShowInstDetails nevershow
ShowUninstDetails nevershow

!insertmacro MUI_RESERVEFILE_LANGDLL
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TEXT "$(Welcome)"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "TradChinese"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString Welcome ${LANG_ENGLISH} "Install I-Harness for your Windows account and add it to the Start menu.$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\nClose I-Harness before continuing. Earlier I-harness Desktop installations and saved conversations are left in place."
LangString Welcome ${LANG_TRADCHINESE} "為目前的 Windows 使用者安裝 I-Harness，並加入開始功能表。$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\n請先關閉 I-Harness。舊版 I-harness Desktop 和已儲存的會話會保留在原處。"
LangString Welcome ${LANG_SIMPCHINESE} "为当前 Windows 用户安装 I-Harness，并添加到开始菜单。$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\n请先关闭 I-Harness。旧版 I-harness Desktop 和已保存的会话将保留在原处。"
LangString LocationError ${LANG_ENGLISH} "Setup requires Windows x64 and the default user directory. Check the path length, file types and access to $INSTDIR."
LangString LocationError ${LANG_TRADCHINESE} "請在 Windows x64 使用預設使用者目錄。請核對路徑長度、檔案類型及存取權限。$\r$\n$INSTDIR"
LangString LocationError ${LANG_SIMPCHINESE} "请在 Windows x64 使用默认用户目录。请检查路径长度、文件类型和访问权限。$\r$\n$INSTDIR"
LangString OwnerError ${LANG_ENGLISH} "A different installation, folder or shortcut is in the way. Keep personal files and use the existing application's own uninstaller before trying again."
LangString OwnerError ${LANG_TRADCHINESE} "發現不同的安裝、目錄或捷徑。請先保留個人檔案，使用既有程式的解除安裝功能後再試。"
LangString OwnerError ${LANG_SIMPCHINESE} "发现不同的安装、目录或快捷方式。请先保留个人文件，使用现有应用的卸载功能后重试。"
LangString BusyError ${LANG_ENGLISH} "Close I-Harness and any other setup or application using its files, then try again."
LangString BusyError ${LANG_TRADCHINESE} "請關閉 I-Harness、其他安裝程式及正在使用相關檔案的程式，再試一次。"
LangString BusyError ${LANG_SIMPCHINESE} "请关闭 I-Harness、其他安装程序和正在使用相关文件的应用，然后重试。"
LangString WriteError ${LANG_ENGLISH} "The operation could not finish. Check free space and file access. Retry with the same installer."
LangString WriteError ${LANG_TRADCHINESE} "操作未完成。請檢查可用空間和檔案權限，再用同一個安裝程式重試。"
LangString WriteError ${LANG_SIMPCHINESE} "操作未完成。请检查可用空间和文件权限，再用同一个安装程序重试。"

Var SetupLock
Var Prior
Var NextMarker
!ifdef CHECK_RETIRED
Var Updating
Var FromLayout
Var FromPayload
Var StagedFile
!endif
!macro Fail label code
  IfSilent +2
    MessageBox MB_ICONSTOP|MB_OK "$(${label})"
  SetErrorLevel ${code}
  Quit
!macroend

!macro CheckError
  ${If} ${Errors}
    !insertmacro Fail WriteError 5
  ${EndIf}
!macroend


Var UIChoice
!macro ApplyLanguage
  ${If} $UIChoice == "zh-Hant"
    StrCpy $LANGUAGE ${LANG_TRADCHINESE}
  ${ElseIf} $UIChoice == "zh-Hans"
    StrCpy $LANGUAGE ${LANG_SIMPCHINESE}
  ${ElseIf} $UIChoice == "en"
    StrCpy $LANGUAGE ${LANG_ENGLISH}
  ${EndIf}
!macroend

Function ChooseLanguage
  ReadINIStr $UIChoice "$INSTDIR\${MARK}" "Install" "Language"
  !insertmacro ApplyLanguage
  ${If} ${Silent}
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "/LANG=" $1
    ${IfNot} ${Errors}
      StrCpy $UIChoice $1
      ${If} $UIChoice != "zh-Hant"
      ${AndIf} $UIChoice != "zh-Hans"
      ${AndIf} $UIChoice != "en"
        SetErrorLevel 6
        Quit
      ${EndIf}
      !insertmacro ApplyLanguage
    ${EndIf}
  ${Else}
    LangDLL::LangDialog "I-Harness" "選擇語言 · 选择语言 · Select a language" A "English" "${LANG_ENGLISH}" "简体中文" "${LANG_SIMPCHINESE}" "繁體中文" "${LANG_TRADCHINESE}" ""
    Pop $LANGUAGE
    ${If} $LANGUAGE == "cancel"
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}
  ${If} $LANGUAGE = ${LANG_TRADCHINESE}
    StrCpy $UIChoice "zh-Hant"
  ${ElseIf} $LANGUAGE = ${LANG_SIMPCHINESE}
    StrCpy $UIChoice "zh-Hans"
  ${Else}
    StrCpy $UIChoice "en"
  ${EndIf}
FunctionEnd

Function un.ChooseLanguage
  ReadINIStr $UIChoice "$INSTDIR\${MARK}" "Install" "Language"
  !insertmacro ApplyLanguage
FunctionEnd

; Build the complete Unicode marker beside its destination. A failed write must
; not truncate the last usable ownership record or strand a partial upgrade.
Function WriteMarker
  ClearErrors
  GetTempFileName $NextMarker "$INSTDIR"
  !insertmacro CheckError
  FileOpen $0 "$NextMarker" w
  !insertmacro CheckError
  FileWriteWord $0 0xfeff
  FileClose $0
  !insertmacro CheckError
  WriteINIStr "$NextMarker" "Install" "Language" "$UIChoice"
  WriteINIStr "$NextMarker" "Install" "Owner" "${OWNER}"
  WriteINIStr "$NextMarker" "Install" "Location" "$INSTDIR"
  WriteINIStr "$NextMarker" "Install" "Version" "${APP_VERSION}"
  WriteINIStr "$NextMarker" "Install" "Layout" "${LAYOUT_ID}"
  WriteINIStr "$NextMarker" "Install" "Payload" "${PAYLOAD_ID}"
!ifdef CHECK_RETIRED
  ${If} $Updating != 0
    WriteINIStr "$NextMarker" "Install" "State" "Updating"
    WriteINIStr "$NextMarker" "Install" "FromLayout" "$FromLayout"
    WriteINIStr "$NextMarker" "Install" "FromPayload" "$FromPayload"
  ${EndIf}
!endif
  !insertmacro CheckError
  ; Verify the completed file before replacing the marker with write-through.
  ReadINIStr $0 "$NextMarker" "Install" "Payload"
  ${If} $0 != "${PAYLOAD_ID}"
    Delete "$NextMarker"
    !insertmacro Fail WriteError 5
  ${EndIf}
  System::Call 'kernel32::MoveFileExW(w "$NextMarker", w "$INSTDIR\${MARK}", i 9)i.r0'
  ${If} $0 == 0
    Delete "$NextMarker"
    !insertmacro Fail WriteError 5
  ${EndIf}
FunctionEnd

!macro Common prefix callback
Function ${prefix}CheckDirectory
  Pop $5
  System::Call 'kernel32::GetFileAttributesW(w r5)i.r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 != 2
    ${AndIf} $1 != 3
      !insertmacro Fail LocationError 2
    ${EndIf}
    Return
  ${EndIf}
  IntOp $0 $0 & 0x410
  ${If} $0 <> 16
    !insertmacro Fail LocationError 2
  ${EndIf}
FunctionEnd

Function ${prefix}CheckParents
  Pop $6
  inspect:
    Push "$6"
    Call ${prefix}CheckDirectory
    ${GetParent} "$6" $7
    StrCmp $7 "" checked
    StrCmp $7 $6 checked
    StrCpy $6 $7
    Goto inspect
  checked:
FunctionEnd

Function ${prefix}CheckFile
  Pop $5
  System::Call 'kernel32::GetFileAttributesW(w r5)i.r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 != 2
    ${AndIf} $1 != 3
      !insertmacro Fail LocationError 2
    ${EndIf}
    Return
  ${EndIf}
  IntOp $0 $0 & 0x410
  ${If} $0 != 0
    !insertmacro Fail LocationError 2
  ${EndIf}
  ${If} $Prior != 1
    !insertmacro Fail OwnerError 3
  ${EndIf}
  ; Refuse an active executable, locked payload or unwritable destination before changing files.
  System::Call 'kernel32::CreateFileW(w r5, i 0x40010000, i 7, p 0, i 3, i 0x80, p 0)p.r1'
  ${If} $1 == -1
    !insertmacro Fail BusyError 4
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r1)'
FunctionEnd


; A shortcut may be replaced after installation. Inspect it offline without resolving or launching it.
Function ${prefix}CheckShortcut
  Push "${LINK}"
  Call ${prefix}CheckFile
  IfFileExists "${LINK}" 0 done
  StrCpy $1 0
  StrCpy $2 1
  StrCpy $3 ""
  StrCpy $4 1
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("${LINK}",0).r2'
      ${If} $2 = 0
        ${IShellLink::GetPath} $0 '(.r3,${NSIS_MAX_STRLEN},0,4).r4'
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}
  ${If} $2 <> 0
  ${OrIf} $4 <> 0
  ${OrIf} $3 != "$INSTDIR\I-Harness.exe"
    !insertmacro Fail OwnerError 3
  ${EndIf}
  done:
FunctionEnd

Function ${prefix}CheckLocation
  SetShellVarContext current
  ${IfNot} ${RunningX64}
    !insertmacro Fail LocationError 2
  ${EndIf}
  SetRegView 64
  ${If} $INSTDIR != "${ROOT}"
    !insertmacro Fail LocationError 2
  ${EndIf}
  StrLen $0 $INSTDIR
  ${If} $0 > ${MAX_ROOT}
    !insertmacro Fail LocationError 2
  ${EndIf}
  Push "$INSTDIR"
  Call ${prefix}CheckParents
  Push "${MENU}"
  Call ${prefix}CheckParents
!ifdef TEST_ROOT
  ReadINIStr $0 "${TEST_ROOT}\.ih-setup-test-owner.ini" "Test" "Token"
  ${If} $0 != "${TEST_TOKEN}"
    !insertmacro Fail OwnerError 3
  ${EndIf}
!else
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} $0 != $INSTDIR
    !insertmacro Fail OwnerError 3
  ${EndIf}
!endif
FunctionEnd

Function ${callback}
  Call ${prefix}CheckLocation
  Call ${prefix}ChooseLanguage
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${OWNER}.Install")p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    !insertmacro Fail BusyError 4
  ${EndIf}
  StrCpy $SetupLock $0
FunctionEnd

Function ${prefix}CheckOwnership
  StrCpy $Prior 1
  Push "$INSTDIR\${MARK}"
  Call ${prefix}CheckFile
  ReadINIStr $0 "$INSTDIR\${MARK}" "Install" "Owner"
  ReadINIStr $1 "$INSTDIR\${MARK}" "Install" "Location"
  ReadINIStr $2 "$INSTDIR\${MARK}" "Install" "Layout"
  ${If} $0 != "${OWNER}"
  ${OrIf} $1 != $INSTDIR
    !insertmacro Fail OwnerError 3
  ${EndIf}
  ReadINIStr $3 "$INSTDIR\${MARK}" "Install" "State"
!ifdef CHECK_RETIRED
  ; Never interpret an incomplete upgrade marker as a clean reinstall.
  ${If} $3 != "Updating"
    ReadINIStr $4 "$INSTDIR\${MARK}" "Install" "FromLayout"
    ReadINIStr $5 "$INSTDIR\${MARK}" "Install" "FromPayload"
    ${If} $4 != ""
    ${OrIf} $5 != ""
      !insertmacro Fail OwnerError 3
    ${EndIf}
  ${EndIf}
!endif
  ${If} $3 == "Preserved"
    ; User-owned files remained after uninstall. Refuse all future payload collisions.
    StrCpy $Prior 0
  ${ElseIf} $2 != "${LAYOUT_ID}"
!ifdef CHECK_RETIRED
!if "${prefix}" == ""
    ; The generated preflight accepts only pinned layout, payload and version
    ; pairs. Upgraded candidates may come from a numerically older release.
    ReadINIStr $4 "$INSTDIR\${MARK}" "Install" "Payload"
    ReadINIStr $5 "$INSTDIR\${MARK}" "Install" "Version"
    ${If} $3 != ""
      !insertmacro Fail OwnerError 3
    ${EndIf}
!include "${CHECK_PRIOR}"
    StrCpy $FromLayout $2
    StrCpy $FromPayload $4
    StrCpy $Updating 1
!else
    !insertmacro Fail OwnerError 3
!endif
!else
    !insertmacro Fail OwnerError 3
!endif
!ifdef CHECK_RETIRED
  ${Else}
    ReadINIStr $4 "$INSTDIR\${MARK}" "Install" "Payload"
    ReadINIStr $5 "$INSTDIR\${MARK}" "Install" "Version"
!if "${prefix}" == ""
    ${If} $4 == "${PAYLOAD_ID}"
    ${AndIf} $5 == "${APP_VERSION}"
      ${If} $3 == "Updating"
!ifdef CHECK_RETIRED
        ReadINIStr $FromLayout "$INSTDIR\${MARK}" "Install" "FromLayout"
        ReadINIStr $FromPayload "$INSTDIR\${MARK}" "Install" "FromPayload"
        StrCpy $Updating 2
!else
        !insertmacro Fail OwnerError 3
!endif
      ${ElseIf} $3 != ""
        !insertmacro Fail OwnerError 3
      ${EndIf}
!ifdef CHECK_SAME_LAYOUT
    ${ElseIf} $3 == ""
!include "${CHECK_SAME_LAYOUT}"
      StrCpy $FromLayout $2
      StrCpy $FromPayload $4
      StrCpy $Updating 1
!endif
    ${Else}
      !insertmacro Fail OwnerError 3
    ${EndIf}
!else
    ${If} $4 != "${PAYLOAD_ID}"
    ${OrIf} $5 != "${APP_VERSION}"
    ${OrIf} $3 != ""
      !insertmacro Fail OwnerError 3
    ${EndIf}
!endif
!endif
  ${EndIf}
FunctionEnd
!macroend

!insertmacro Common "" ".onInit"
!insertmacro Common "un." "un.onInit"

!ifdef CHECK_RETIRED
; Hash and optionally retire through the same open file. Deny writers and
; replacement until CloseHandle. No later lookup by filename can delete a
; different file if the old module was absent or the upgrade was interrupted.
!macro CheckBundle file hash action
  Push "${action}"
  Push "${hash}"
  Push "${file}"
  Call CheckBundle
!macroend

Function CheckBundle
  ; CheckFile checks the path type and lock state and leaves the path in $5.
  Call CheckFile
  Pop $7
  Pop $8
  ${IfNot} ${FileExists} "$5"
    ; Only retired paths are optional. A module we chose to keep must exist.
    ${If} $8 == "require"
      !insertmacro Fail WriteError 5
    ${EndIf}
    ; Official v0.2.0 files absent from the candidate must all be present and
    ; hash-checked on a clean upgrade. A resumed upgrade may find files already
    ; removed by an earlier cleanup pass.
    ${If} $8 == "verify"
    ${OrIf} $8 == "remove"
      ${If} $Updating == 1
        !insertmacro Fail OwnerError 3
      ${EndIf}
    ${EndIf}
    Return
  ${EndIf}

  ; GENERIC_READ | DELETE, FILE_SHARE_READ, OPEN_EXISTING, OPEN_REPARSE_POINT.
  System::Call 'kernel32::CreateFileW(w r5, i 0x80010000, i 1, p 0, i 3, i 0x200080, p 0)p.r6'
  ${If} $6 == -1
    !insertmacro Fail BusyError 4
  ${EndIf}
  ; Pinned retired files and newly added modules are bounded by HASH_LIMIT.
  ; Read one extra byte to reject overlong files without allocating based on
  ; untrusted input. The fixed buffer covers the official v0.2.0 gateway DLLs
  ; and the candidate's largest worker chunk.
  System::Alloc ${HASH_LIMIT_PLUS_ONE}
  Pop $1
  System::Alloc 32
  Pop $2
  StrCpy $9 ""
  ${If} $1 != 0
  ${AndIf} $2 != 0
    System::Call 'kernel32::ReadFile(p r6, p r1, i ${HASH_LIMIT_PLUS_ONE}, *i .r3, p 0)i.r0'
    ${If} $0 != 0
    ${AndIf} $3 <= ${HASH_LIMIT}
      System::Call 'bcrypt::BCryptOpenAlgorithmProvider(*p .r4, w "SHA256", p 0, i 0)i.r0'
      ${If} $0 == 0
        System::Call 'bcrypt::BCryptHash(p r4, p 0, i 0, p r1, i r3, p r2, i 32)i.r0'
        System::Call 'bcrypt::BCryptCloseAlgorithmProvider(p r4, i 0)'
        ${If} $0 == 0
          System::Call 'crypt32::CryptBinaryToStringW(p r2, i 32, i 0x4000000c, w .r9, *i 65)i.r0'
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  System::Free $2
  System::Free $1
  ${If} $9 != $7
    System::Call 'kernel32::CloseHandle(p r6)'
    !insertmacro Fail OwnerError 3
  ${EndIf}
  ${If} $8 == "retire"
  ${OrIf} $8 == "remove"
    ; FileDispositionInfo marks this handle for removal on close.
    System::Call 'kernel32::SetFileInformationByHandle(p r6, i 4, *i 1, i 1)i.r0'
    ${If} $0 == 0
      System::Call 'kernel32::CloseHandle(p r6)'
      !insertmacro Fail WriteError 5
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r6)'
FunctionEnd

; For a path not owned by the source installation, on retry an
; already extracted file must match the exact bytes from this installer.
!macro CheckAddition localFile leaf sourceFile hash
  ${If} $Updating == 1
    StrCpy $Prior 0
    Push "$INSTDIR\${localFile}"
    Call CheckFile
    StrCpy $Prior 1
  ${EndIf}
  InitPluginsDir
  ClearErrors
  ; Stage by content digest, never by basename: different new directories
  ; can contain files with the same leaf name (for example README.md).
  File "/oname=$PLUGINSDIR\update-${hash}" "${sourceFile}"
  !insertmacro CheckError
  ${If} $Updating == 2
  ${AndIf} ${FileExists} "$INSTDIR\${localFile}"
    !insertmacro CheckBundle "$INSTDIR\${localFile}" "${hash}" "require"
  ${EndIf}
!macroend

; Publish new paths with a same-directory move without replacement. A failed
; copy cannot leave a partial module, or overwrite a file added after preflight.
!macro InstallAddition leaf hash
  ${If} ${FileExists} "$OUTDIR\${leaf}"
    ${If} $Updating != 2
      !insertmacro Fail OwnerError 3
    ${EndIf}
    !insertmacro CheckBundle "$OUTDIR\${leaf}" "${hash}" "require"
  ${Else}
    ClearErrors
    GetTempFileName $StagedFile "$OUTDIR"
    !insertmacro CheckError
    System::Call 'kernel32::CopyFileW(w "$PLUGINSDIR\update-${hash}", w "$StagedFile", i 0)i.r0'
    ${If} $0 != 0
      System::Call 'kernel32::MoveFileExW(w "$StagedFile", w "$OUTDIR\${leaf}", i 8)i.r0'
    ${EndIf}
    ${If} $0 == 0
      Delete "$StagedFile"
      !insertmacro Fail WriteError 5
    ${EndIf}
  ${EndIf}
!macroend
!endif

Section "I-Harness" Main
  Call CheckLocation
  StrCpy $Prior 0
!ifdef CHECK_RETIRED
  StrCpy $Updating 0
  StrCpy $FromLayout ""
!endif
  ${DirState} "$INSTDIR" $0
  ${If} $0 == 1
    Call CheckOwnership
    ReadINIStr $1 "$INSTDIR\${MARK}" "Install" "Version"
    ${If} $1 == ""
      !insertmacro Fail OwnerError 3
    ${EndIf}
    ; Compare only the numeric core. The display version can carry a
    ; prerelease suffix such as -neo-rc.1 that VersionCompare cannot parse.
    StrCpy $9 ""
    StrCpy $8 0
    main_version_core_loop:
      StrCpy $7 $1 1 $8
      StrCmp $7 "" main_version_core_checked
      StrCmp $7 "-" main_version_core_checked
      StrCpy $9 $9$7
      IntOp $8 $8 + 1
      Goto main_version_core_loop
    main_version_core_checked:
    ${VersionCompare} "$9" "${APP_VERSION_CORE}" $2
    ${If} $2 == 1
      !insertmacro Fail OwnerError 3
    ${EndIf}
  ${EndIf}
  Call CheckShortcut
  Push "$INSTDIR\Uninstall.exe"
  Call CheckFile
  !include "${CHECK_INSTALL}"
!ifdef CHECK_RETIRED
  ${If} $Updating != 0
    !include "${CHECK_RETIRED}"
    !include "${CHECK_ADDITIONS}"
  ${EndIf}
!endif
  ClearErrors
  SetOutPath "$INSTDIR"
  !insertmacro CheckError
  Call WriteMarker
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  !insertmacro CheckError
!ifdef TEST_ROOT
  ; Test-only interruption point, never present in the shipped installer.
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/STOPBEFOREPAYLOAD" $1
  ${IfNot} ${Errors}
    !insertmacro Fail WriteError 5
  ${EndIf}
  ClearErrors
!endif
  !include "${INSTALL_FILES}"
  SetOutPath "$INSTDIR"
  CreateDirectory "${MENU}"
  CreateShortCut "${LINK}" "$INSTDIR\I-Harness.exe"
!ifndef TEST_ROOT
  WriteRegStr HKCU "${KEY}" "DisplayName" "I-Harness"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${KEY}" "Publisher" "I-Harness contributors"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" '"$INSTDIR\I-Harness.exe",0'
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegStr HKCU "${KEY}" "URLInfoAbout" "https://github.com/ivankwanpn/I-harness"
  WriteRegDWORD HKCU "${KEY}" "EstimatedSize" ${SIZE_KIB}
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
!endif
  !insertmacro CheckError
!ifdef CHECK_RETIRED
  ${If} $Updating != 0
    ; Retire only the matched layout's files after the new installation succeeds.
    !include "${DELETE_RETIRED}"
!ifdef DELETE_RETIRED_DIRECTORIES
    !include "${DELETE_RETIRED_DIRECTORIES}"
!endif
    StrCpy $Updating 0
    Call WriteMarker
  ${EndIf}
!endif
  SetErrorLevel 0
SectionEnd

Section "Uninstall"
  Call un.CheckLocation
  Call un.CheckOwnership
  ReadINIStr $0 "$INSTDIR\${MARK}" "Install" "Payload"
  ReadINIStr $1 "$INSTDIR\${MARK}" "Install" "Version"
  ${If} $Prior != 1
  ${OrIf} $0 != "${PAYLOAD_ID}"
  ${OrIf} $1 != "${APP_VERSION}"
    !insertmacro Fail OwnerError 3
  ${EndIf}
  Call un.CheckShortcut
  Push "$INSTDIR\Uninstall.exe"
  Call un.CheckFile
  !include "${CHECK_UNINSTALL}"
  ClearErrors
  !include "${DELETE_FILES}"
  Delete "${LINK}"
  !insertmacro CheckError
!ifndef TEST_ROOT
  DeleteRegKey HKCU "${KEY}"
!endif
  ClearErrors
  Delete "$INSTDIR\Uninstall.exe"
  !insertmacro CheckError
  !include "${DELETE_DIRECTORIES}"
  ; Never remove a folder recursively. Keep only a non-authorizing marker
  ; beside any user files so a future install can leave those files in place.
  ClearErrors
  FindFirst $1 $0 "$INSTDIR\*.*"
  inspect_remaining:
    IfErrors no_extras
    StrCmp $0 "." skip
    StrCmp $0 ".." skip
    StrCmp $0 "${MARK}" skip
    FindClose $1
    ClearErrors
    WriteINIStr "$INSTDIR\${MARK}" "Install" "State" "Preserved"
    !insertmacro CheckError
    Goto removed
  skip:
    FindNext $1 $0
    Goto inspect_remaining
  no_extras:
    FindClose $1
    ClearErrors
    Delete "$INSTDIR\${MARK}"
    !insertmacro CheckError
    RMDir "$INSTDIR"
  removed:
  SetErrorLevel 0
SectionEnd

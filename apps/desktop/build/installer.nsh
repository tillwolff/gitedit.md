; Custom NSIS include for the Windows installer (electron-builder.yml `nsis.include`).
;
; 1. Keep the user's shortcuts and taskbar pin when a new version is installed over an old one.
;
; Installing over an existing version runs the old uninstaller first. It keeps the Start menu and desktop shortcuts only
; when it is passed --keep-shortcuts. electron-builder passes that flag only for an `--updated` run once
; `allowToChangeInstallationDirectory` is set. The app's own updater (D-35) runs the installer with `--updated`, but an
; installer downloaded from the website and run by hand has no flag. So every such update deleted the shortcuts, which also unpinned the app from the taskbar
; and the Start menu (WinShell::UninstShortcut, WinShell::UninstAppUserModelId), and recreated them, including a desktop
; shortcut the user had deleted.
;
; This hook runs right after the directory page (assistedInstaller.nsh), so the page stays; after it, electron-builder
; reads the define only in `setIsTryToKeepShortcuts` (include/installUtil.nsh). Shortcuts are kept only when the app
; already exists in the chosen folder (KeepShortcuts registry value plus that check), so they are still created on a
; first install and recreated when the user picks another folder (the page starts at the existing install's folder).
!macro customPageAfterChangeDir
  !ifdef allowToChangeInstallationDirectory
    !undef allowToChangeInstallationDirectory
  !endif
!macroend

; 2. Close the installer as soon as the user presses Finish with "Run GitEdit.md" checked, and start the app after that.
;
; electron-builder's finish page (assistedInstaller.nsh) starts the app from the Finish button with
; StdUtils.ExecShellAsUser, which has Explorer start it so that it never runs elevated after an install for all users.
; That call returns only after Windows has started the app, and even then not at once: about 1.2 s with the app already
; on screen when it was started before (measured; a plain Exec returns at once), longer right after an install, when
; Windows has not yet checked the new, unsigned program. All that time the installer's last page stays on screen and
; does not respond, which looks like the installer hangs. This is the same
; page with the same call, preceded by HideWindow, as electron-builder's own silent and one-click installs do
; (installSection.nsh `doStartApp`): the installer disappears on Finish and exits once the app has started.
; The function is inlined like electron-builder's: its `StartApp` macro declares a variable, and the install section
; already inserts that macro once.
!macro customFinishPage
  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartApp
      HideWindow
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !endif

  ; 2b. The privacy policy, shown during installation as SignPath Foundation's terms require of signed software that
  ; sends data to a system the user did not choose (signpath.org/terms section 3): the update check (D-35). The page keeps
  ; its translated text and adds one English sentence (the app is in English) and a link. MUI opens the link with
  ; ExecShell, which after an install for all users would start the browser as administrator; the show function points
  ; the link at a function that opens it through Explorer as the signed-in user, like StartApp. Both functions follow
  ; the page, which declares the link's variable.
  !define MUI_FINISHPAGE_TEXT "$(MUI_TEXT_FINISH_INFO_TEXT)$\r$\n$\r$\n$(^Name) checks gitedit.md for new versions. You can turn this off in Settings › Updates."
  !define MUI_FINISHPAGE_TEXT_LARGE
  !define MUI_FINISHPAGE_LINK "Privacy policy"
  !define MUI_FINISHPAGE_LINK_LOCATION "https://gitedit.md/privacy"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW FinishPageShow
  !insertmacro MUI_PAGE_FINISH

  Function OpenPrivacyPolicy
    ${StdUtils.ExecShellAsUser} $0 "https://gitedit.md/privacy" "open" ""
  FunctionEnd

  Function FinishPageShow
    ${NSD_OnClick} $mui.FinishPage.Link OpenPrivacyPolicy
  FunctionEnd
!macroend

; 3. Remove the AI runtimes GitEdit.md downloaded when it is uninstalled (D-42).
;
; GitHub Copilot and Codex are downloaded on first sign-in into %LOCALAPPDATA%\<package name>\ai\runtimes (out of the
; roaming profile), with Copilot's cache in ...\ai\cache: up to about 500 MB that electron-builder's uninstaller does
; not know of (it removes app data under %APPDATA% only, and only when asked to). They can be downloaded again, so they
; go on every uninstall, also when the app data stays, but not when a new version is installed over this one
; (`isUpdated`): that version keeps using them. Only the uninstalling user's folder is reached: for an install for all
; users, that is the account that approves the uninstall; other accounts keep theirs. APP_PACKAGE_NAME is the package
; name with a backslash (`@gitedit\desktop`, the beta's `@gitedit\desktop-beta`), as Electron names the app's folders.
; The emptied parent folders go too, the `@gitedit` scope folder only when the other channel left nothing in it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    !ifdef APP_PACKAGE_NAME
      ${if} $installMode == "all"
        SetShellVarContext current
      ${endif}
      RMDir /r "$LOCALAPPDATA\${APP_PACKAGE_NAME}\ai\runtimes"
      RMDir /r "$LOCALAPPDATA\${APP_PACKAGE_NAME}\ai\cache"
      RMDir "$LOCALAPPDATA\${APP_PACKAGE_NAME}\ai"
      RMDir "$LOCALAPPDATA\${APP_PACKAGE_NAME}"
      RMDir "$LOCALAPPDATA\@gitedit"
      ${if} $installMode == "all"
        SetShellVarContext all
      ${endif}
    !endif
  ${endif}
!macroend

; 4. Give the shortcuts the app icon that suits Windows' mode (D-51).
;
; The app icon is a black page, which almost disappears on a dark taskbar, and Windows shows a shortcut's icon the same
; in either mode. So when the taskbar is dark (SystemUsesLightTheme = 0, Windows' own mode, not the app mode), the
; shortcuts electron-builder just created or kept (installer.nsh addStartMenuLink / addDesktopLink, both run before this
; hook) are made again, the same way, with the inverted page from resources\icons (electron-builder.yml extraResources);
; when it is light, with the icon in the executable, which also undoes a dark icon from an earlier install. A shortcut
; the user deleted stays deleted. The running app keeps them in line when the mode changes later (src/main/window-icon.ts).
!macro geShortcutIcon LINK ICON
  ${if} ${FileExists} "${LINK}"
    CreateShortCut "${LINK}" "$appExe" "" "${ICON}" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
  ${endif}
!macroend

!macro customInstall
  Var /GLOBAL geShortcutIconFile
  !if "${APP_ID}" == "md.gitedit.desktop.beta"
    !define GE_DARK_ICON "$INSTDIR\resources\icons\beta\dark\icon.ico"
  !else
    !define GE_DARK_ICON "$INSTDIR\resources\icons\dark\icon.ico"
  !endif
  StrCpy $geShortcutIconFile "$appExe"
  ClearErrors
  ReadRegDWORD $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" "SystemUsesLightTheme"
  ${ifNot} ${Errors}
  ${andIf} $0 == 0
  ${andIf} ${FileExists} "${GE_DARK_ICON}"
    StrCpy $geShortcutIconFile "${GE_DARK_ICON}"
  ${endif}
  ClearErrors
  !insertmacro geShortcutIcon "$newStartMenuLink" "$geShortcutIconFile"
  !insertmacro geShortcutIcon "$newDesktopLink" "$geShortcutIconFile"
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  !undef GE_DARK_ICON
!macroend

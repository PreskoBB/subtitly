; Subtitly: additions to electron-builder's one-click, per-user NSIS installer (nsis.include in electron-builder.yml).
;
; 1. The install folder is %LOCALAPPDATA%\Programs\Subtitly. Versions 0.1.x went to ...\Programs\@subtitlyapp (named
;    after the npm package). An update over such an install moves it: the installer picks the new folder, the old
;    uninstaller removes the old one (and its Start menu entry), and the keys that point at the program below are
;    rewritten. Settings, key and history live in %APPDATA%\Subtitly and are not touched.
; 2. Whatever the app wrote that starts it (the right-click entry on video files, "start with Windows") is re-pointed at
;    the program in its new place on every install, and removed on a real uninstall (not on an update).
; 3. The old updater cache (%LOCALAPPDATA%\@subtitlyapp-updater, a copy of the 0.1 installer) is removed.

!macro customInit
  ; ${GetFileName} / ${GetParent} come from FileFunc.nsh, which electron-builder includes
  ${GetFileName} "$INSTDIR" $R8
  ${if} $R8 == "@subtitlyapp"
    ${GetParent} "$INSTDIR" $R9
    StrCpy $INSTDIR "$R9\Subtitly"
  ${endif}
!macroend

!macro subtitlyRepointVerb EXT
  ReadRegStr $R0 HKCU "Software\Classes\SystemFileAssociations\${EXT}\shell\Subtitly\command" ""
  ${if} $R0 != ""
    WriteRegStr HKCU "Software\Classes\SystemFileAssociations\${EXT}\shell\Subtitly\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --make-subtitles "%1"'
    WriteRegStr HKCU "Software\Classes\SystemFileAssociations\${EXT}\shell\Subtitly" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${endif}
!macroend

!macro customInstall
  ; start with Windows: only when the person had it on
  ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Subtitly"
  ${if} $R0 != ""
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Subtitly" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --background'
  ${endif}
  ; the right-click entry, for the same video types the app registers (helper/src/setup.ts VIDEO_EXTENSIONS)
  !insertmacro subtitlyRepointVerb ".mp4"
  !insertmacro subtitlyRepointVerb ".mkv"
  !insertmacro subtitlyRepointVerb ".avi"
  !insertmacro subtitlyRepointVerb ".mov"
  !insertmacro subtitlyRepointVerb ".m4v"
  !insertmacro subtitlyRepointVerb ".webm"
  !insertmacro subtitlyRepointVerb ".wmv"
  !insertmacro subtitlyRepointVerb ".ts"
  ; the 0.1 updater cache: a 150 MB copy of the old installer nobody needs any more
  ${if} ${FileExists} "$LOCALAPPDATA\@subtitlyapp-updater\*.*"
    RMDir /r "$LOCALAPPDATA\@subtitlyapp-updater"
  ${endif}
!macroend

!macro customUnInstall
  ; a real uninstall (not the old version's removal during an update): take away what would point at nothing
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Subtitly"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.mp4\shell\Subtitly"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.mkv\shell\Subtitly"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.avi\shell\Subtitly"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.mov\shell\Subtitly"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.m4v\shell\Subtitly"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.webm\shell\Subtitly"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.wmv\shell\Subtitly"
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.ts\shell\Subtitly"
  ${endif}
!macroend

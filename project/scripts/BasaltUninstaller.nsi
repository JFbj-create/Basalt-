Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
Name "Basalt"
BrandingText "Basalt 0.2.46"
OutFile "${GENERATOR_OUT}"
RequestExecutionLevel user
SilentInstall silent
SetCompressor /SOLID lzma
Icon "${APP_ICON}"
UninstallIcon "${APP_ICON}"
!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
Var KeepData
Var UninstallSummary
!define MUI_ABORTWARNING
!define MUI_UNABORTWARNING
!define MUI_UNCONFIRMPAGE_TEXT_TOP "$UninstallSummary"
!define MUI_UNFINISHPAGE_TITLE "Basalt 已卸载"
!define MUI_UNFINISHPAGE_TEXT "软件及本次选择清理的数据已移除。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH
!insertmacro MUI_LANGUAGE "SimpChinese"

Section
  SetOutPath "${UNINSTALLER_DIR}"
  WriteUninstaller "${UNINSTALLER_DIR}\uninstall.exe"
SectionEnd

Function un.onInit
  StrCpy $KeepData ""
  ClearErrors
  ${GetOptions} $CMDLINE "/KEEPDATA" $0
  ${IfNot} ${Errors}
    StrCpy $KeepData "--keep-data"
  ${EndIf}
  StrCpy $UninstallSummary "将移除 Basalt、安装目录中的组件，以及当前用户的聊天记录、设置和缓存（AppData\Roaming\BasaltLauncher 等）。这些个人数据删除后无法恢复。安装目录之外的独立模型库和系统共享工具不在清理范围内。"
  ${If} $KeepData != ""
    StrCpy $UninstallSummary "正在为安装新版本移除旧版 Basalt。此次更新会保留当前用户的聊天记录、设置和缓存。安装目录中的软件组件将移除并重新安装。"
  ${EndIf}
FunctionEnd

Section "Uninstall"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=BasaltMaintenance.exe "${MAINTENANCE_EXE}"
  File /oname=BasaltMaintenance.exe.config "${MAINTENANCE_EXE}.config"
  DetailPrint "正在关闭 Basalt 并清理软件文件…"
  ClearErrors
  ExecWait '"$PLUGINSDIR\BasaltMaintenance.exe" --remove --root "$INSTDIR" $KeepData' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    SetErrorLevel 1
    IfSilent +2
    MessageBox MB_OK|MB_ICONSTOP "卸载未完成，请关闭占用文件的程序后重试。详细原因：$TEMP\Basalt-uninstall-error.log"
    Abort "卸载未完成，请关闭占用文件的程序后重试。"
  ${EndIf}
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  SetErrorLevel 0
SectionEnd

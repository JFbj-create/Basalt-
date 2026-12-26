param(
  [string]$OutputFile='',
  [string]$BasaltRuntimeDirectory='',
  [string]$BasaltPythonDirectory='',
  [string]$CandidateDeploymentFile='',
  [string]$LauncherExecutable='',
  [string]$FrontendBuildLog='',
  [string]$OnlineComponentsFile='',
  [string]$CoreInstaller='',
  [string]$CoreSnapshotFile='',
  [switch]$StageOnly
)
$ErrorActionPreference='Stop'
$taskProject=Join-Path $PSScriptRoot 'project'
. (Join-Path $taskProject 'scripts\Build-Environment.ps1')
$taskBuild=Join-Path $PSScriptRoot 'installer-build'
$taskState=Enter-BasaltBuildEnvironment $taskBuild
try {
  if(!$OutputFile){$OutputFile=Join-Path (Split-Path $PSScriptRoot -Parent) 'Basalt-0.2.45-windows-x64-setup.exe'}
  [void](Assert-BasaltBuildPath $OutputFile)
  if(!$BasaltRuntimeDirectory){$BasaltRuntimeDirectory=Join-Path $taskProject 'engines\basalt'}
  if(!$CandidateDeploymentFile){$CandidateDeploymentFile=Join-Path $PSScriptRoot 'dynamic-kv-native-deployment.json'}
  if(!$LauncherExecutable){$LauncherExecutable=Join-Path $taskProject 'desktop\src-tauri\target\release\strata-desktop.exe'}
  $taskPython=Join-Path $PSScriptRoot 'build-python\python.exe'
  if(!(Test-Path -LiteralPath $taskPython)){throw 'Prepare the pinned build interpreter below F:\balast\work\build-python first.'}
  $taskResources=Join-Path $PSScriptRoot 'compact-resources'
  if(!$StageOnly) {
    if(!$FrontendBuildLog){throw 'Final packaging waits for the main frontend/service build. Supply its successful -FrontendBuildLog.'}
    & $taskPython (Join-Path $taskProject 'scripts\package-host-repair.py') --resources $taskResources --frontend-build-log $FrontendBuildLog --check-only
    if($LASTEXITCODE -ne 0){throw 'Main build is not ready. No final repair was generated.'}
  }
  if($CoreInstaller){
    if($StageOnly){throw 'Use -StageOnly to prepare a new snapshot, or -CoreInstaller to reuse a completed core.'}
    $taskCore=Assert-BasaltBuildPath $CoreInstaller
  } else {
    $taskCore=Join-Path $taskBuild $(if($StageOnly){'core-preview.exe'}else{'core-setup.exe'})
    & (Join-Path $taskProject 'scripts\Build-CompactCore.ps1') -OutputFile $taskCore -PayloadDirectory $taskProject -BasaltRuntimeDirectory $BasaltRuntimeDirectory -BasaltPythonDirectory $BasaltPythonDirectory -CandidateDeploymentFile $CandidateDeploymentFile -LauncherExecutable $LauncherExecutable -BuildDirectory $taskBuild -StageOnly:$StageOnly
  }
  if($StageOnly){return}
  & $taskPython (Join-Path $taskProject 'scripts\package-host-repair.py') --resources $taskResources --frontend-build-log $FrontendBuildLog
  if($LASTEXITCODE -ne 0){throw 'Final host repair packaging failed.'}
  & (Join-Path $taskProject 'scripts\Build-CompactInstaller.ps1') -CoreInstaller $taskCore -CoreSnapshotFile $CoreSnapshotFile -ResourcesDirectory $taskResources -PythonExecutable $taskPython -OutputFile $OutputFile -FrontendBuildLog $FrontendBuildLog -OnlineComponentsFile $OnlineComponentsFile -BuildDirectory $taskBuild
} finally {Exit-BasaltBuildEnvironment $taskState}

param(
  [Parameter(Mandatory=$true)][string]$PayloadDirectory,
  [Parameter(Mandatory=$true)][string]$OutputFile,
  [string]$NsisExecutable='',
  [string]$BasaltRuntimeDirectory='',
  [string]$BasaltPythonDirectory='',
  [string]$CandidateDeploymentFile='',
  [string]$LauncherExecutable='',
  [string]$BuildDirectory='F:\balast\work\installer-build',
  [string]$ReportFile='',
  [switch]$StageOnly,
  [switch]$KeepStage
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Build-Environment.ps1')
$repo=Split-Path $PSScriptRoot -Parent
$payload=Assert-BasaltBuildPath $PayloadDirectory
$out=Assert-BasaltBuildPath $OutputFile
$buildRoot=Assert-BasaltBuildPath $BuildDirectory
if(!$ReportFile){$ReportFile=$out+'.composition.json'}
$ReportFile=Assert-BasaltBuildPath $ReportFile
if(!$BasaltRuntimeDirectory){$BasaltRuntimeDirectory=Join-Path $payload 'engines\basalt'}
if(!$LauncherExecutable){$LauncherExecutable=Join-Path $payload 'BasaltLauncher.exe'}
if(!(Test-Path -LiteralPath $LauncherExecutable -PathType Leaf)){throw 'Specify the prepared F:\balast launcher with -LauncherExecutable.'}
[void](Assert-BasaltBuildPath $LauncherExecutable)
foreach($required in @('bin\basalt.exe','bin\cublas64_13.dll','bin\cublasLt64_13.dll','serve','tools','data','docs','.venv\Scripts\python.exe','.venv\Lib\site-packages','LICENSE','THIRD_PARTY_LICENSES','pyproject.toml','uv.lock')) {
  if(!(Test-Path -LiteralPath (Join-Path $BasaltRuntimeDirectory $required))){throw "Incomplete Basalt runtime: $required"}
}
if(!$BasaltPythonDirectory){
  $portable=Join-Path $BasaltRuntimeDirectory 'python'
  if(Test-Path -LiteralPath (Join-Path $portable 'python.exe')){$BasaltPythonDirectory=$portable}
  else {
    $cfg=Get-Content -LiteralPath (Join-Path $BasaltRuntimeDirectory '.venv\pyvenv.cfg') -Raw
    if($cfg -notmatch '(?m)^home\s*=\s*(.+)$'){throw 'Basalt venv has no Python home.'}
    $BasaltPythonDirectory=$Matches[1].Trim()
  }
}
if(!(Test-Path -LiteralPath (Join-Path $BasaltPythonDirectory 'python.exe'))){throw 'Basalt private base Python is missing.'}
if(!$NsisExecutable){$NsisExecutable=Join-Path $env:LOCALAPPDATA 'tauri\NSIS\Bin\makensis.exe'}
if(!$StageOnly -and !(Test-Path -LiteralPath $NsisExecutable -PathType Leaf)){throw 'NSIS compiler not found.'}
$state=Enter-BasaltBuildEnvironment $buildRoot
$stage=Join-Path $buildRoot ('core-stage-'+[guid]::NewGuid().ToString('N'))
$report=[ordered]@{schema=1;status='staging';final=$false;stage=$stage;output=$out;basaltSource=$BasaltRuntimeDirectory;pythonSource=$BasaltPythonDirectory;candidate=$null;components=@();rawBytes=0;maxInstallerBytes=900000000}
try {
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  $dependencyFiles=''
  foreach($directory in @('node','harness','engines\strata','engines\llama.cpp','engines\swiftfetch')) {
    $source=Join-Path $payload $directory
    if(!(Test-Path -LiteralPath $source -PathType Container)){throw "Missing core dependency: $source"}
    # These immutable F: bundles are already prepared. NSIS reads them directly.
    $dependencyFiles+="  SetOutPath `"`$INSTDIR\$directory`"`r`n"
    $dependencyFiles+="  File /r /x __pycache__ /x .pytest_cache /x .mypy_cache /x .ruff_cache /x .git /x *.pyc /x *.pyo /x *.pdb /x *.obj `"$source\*`"`r`n"
  }
  Copy-BasaltBuildTree (Join-Path $payload 'engines\converters') (Join-Path $stage 'engines\converters')
  # Refresh literal directories. Do not copy development host/src or node_modules.
  foreach($directory in @('host\dist','host\server')) {
    Copy-BasaltBuildTree (Join-Path $repo $directory) (Join-Path $stage $directory)
  }
  Copy-Item -LiteralPath (Join-Path $repo 'host\package.json') -Destination (Join-Path $stage 'host\package.json') -Force
  Copy-BasaltBuildTree $BasaltRuntimeDirectory (Join-Path $stage 'engines\basalt')
  Copy-BasaltBuildTree $BasaltPythonDirectory (Join-Path $stage 'engines\basalt\python')
  # uv's Windows venv launcher embeds the original interpreter path. The
  # matching CPython launchers honor pyvenv.cfg after installation elsewhere.
  $launcherRoot=Join-Path $stage 'engines\basalt\python\Lib\venv\scripts\nt'
  foreach($pair in @(@('venvlauncher.exe','python.exe'),@('venvwlauncher.exe','pythonw.exe'))) {
    $portableLauncher=Join-Path $launcherRoot $pair[0]
    if(!(Test-Path -LiteralPath $portableLauncher -PathType Leaf)){throw "Missing relocatable Python launcher: $portableLauncher"}
    Copy-Item -LiteralPath $portableLauncher -Destination (Join-Path $stage ('engines\basalt\.venv\Scripts\'+$pair[1])) -Force
  }
  $venvCfg=Join-Path $stage 'engines\basalt\.venv\pyvenv.cfg'
  $cfg=Get-Content -LiteralPath $venvCfg -Raw
  $cfg=[regex]::Replace($cfg,'(?m)^home\s*=.*$',('home = '+(Join-Path $stage 'engines\basalt\python')))
  [IO.File]::WriteAllText($venvCfg,$cfg,[Text.UTF8Encoding]::new($false))
  if($CandidateDeploymentFile) {
    $receipt=& (Join-Path $PSScriptRoot 'Prepare-CoreRuntime.ps1') -RuntimeDirectory (Join-Path $stage 'engines\basalt') -CandidateDeploymentFile $CandidateDeploymentFile | ConvertFrom-Json
    $report.candidate=@{file='engines/basalt/bin/basalt.exe';sha256=$receipt.sha256;upstreamFile='engines/basalt/bin/basalt-upstream.exe';upstreamSha256=$receipt.upstreamSha256;originalPreserved=$true;cudaArchitectures=$receipt.cudaArchitectures;hardware=$receipt.hardware;upstreamDocumentedHardware=$receipt.upstreamDocumentedHardware}
  }
  Copy-Item -LiteralPath $LauncherExecutable -Destination (Join-Path $stage 'BasaltLauncher.exe') -Force
  $license=Join-Path $payload 'LICENSE-Strata.txt'
  if(!(Test-Path -LiteralPath $license)){$license=Join-Path $repo 'LICENSE'}
  Copy-Item -LiteralPath $license -Destination (Join-Path $stage 'LICENSE-Strata.txt') -Force
  Copy-Item -LiteralPath (Join-Path $repo 'desktop\src-tauri\icons\icon.ico') -Destination (Join-Path $stage 'Basalt-0.2.45.ico') -Force
  foreach($name in @('LICENSE','THIRD-PARTY-NOTICES.md','SOURCE-NOTES.md')) {
    if(Test-Path -LiteralPath (Join-Path $repo $name)){Copy-Item -LiteralPath (Join-Path $repo $name) -Destination (Join-Path $stage $name) -Force}
  }
  # Preserve supplied metadata verbatim, including commit fields and selection.
  foreach($name in @('installed-components.json','manifest.json')) {
    $source=Join-Path $payload ('engines\'+$name)
    if(Test-Path -LiteralPath $source){Copy-Item -LiteralPath $source -Destination (Join-Path $stage ('engines\'+$name)) -Force}
  }
  $measurement=& 'F:\balast\work\build-python\python.exe' -B (Join-Path $PSScriptRoot 'measure-core.py') --stage $stage --payload $payload
  if($LASTEXITCODE -ne 0){throw 'Core measurement failed.'}
  $measurement=$measurement | ConvertFrom-Json
  $report.components=$measurement.components
  $report.rawBytes=[long]$measurement.rawBytes
  $report.originalSha256=if($report.candidate){$report.candidate.upstreamSha256}else{(Get-FileHash -LiteralPath (Join-Path $stage 'engines\basalt\bin\basalt.exe') -Algorithm SHA256).Hash.ToLowerInvariant()}
  $report.status='staged'
  $script=Join-Path $stage 'core-installer.nsi'
  $text=@"
Unicode true
ManifestDPIAware true
RequestExecutionLevel user
Name "Basalt"
OutFile "$out"
InstallDir "`$LOCALAPPDATA\Basalt"
Icon "$repo\desktop\src-tauri\icons\icon.ico"
UninstallIcon "$repo\desktop\src-tauri\icons\icon.ico"
SetCompressor /SOLID lzma
SetCompressorDictSize 64
SetDatablockOptimize on
ShowInstDetails nevershow
Section "Basalt core"
$dependencyFiles
  SetOutPath "`$INSTDIR"
  File /r /x core-installer.nsi "$stage\*"
  ClearErrors
  FileOpen `$0 "`$INSTDIR\engines\basalt\.venv\pyvenv.cfg" w
  IfErrors 0 +2
    Abort "Cannot relocate the Basalt private Python environment."
  FileWrite `$0 "home = `$INSTDIR\engines\basalt\python`$\r`$\n"
  FileWrite `$0 "include-system-site-packages = false`$\r`$\nprompt = basalt`$\r`$\n"
  FileClose `$0
  WriteUninstaller "`$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\Basalt\Basalt" "" "`$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt" "DisplayName" "Basalt"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt" "UninstallString" '"`$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt" "InstallLocation" "`$INSTDIR"
  CreateDirectory "`$SMPROGRAMS\Basalt"
  CreateShortcut "`$SMPROGRAMS\Basalt\Basalt.lnk" "`$INSTDIR\BasaltLauncher.exe" "" "`$INSTDIR\Basalt-0.2.45.ico" 0
SectionEnd
Section "Uninstall"
  Delete "`$SMPROGRAMS\Basalt\Basalt.lnk"
  RMDir "`$SMPROGRAMS\Basalt"
  Delete "`$INSTDIR\BasaltLauncher.exe"
  Delete "`$INSTDIR\Basalt-0.2.45.ico"
  Delete "`$INSTDIR\LICENSE-Strata.txt"
  Delete "`$INSTDIR\LICENSE"
  Delete "`$INSTDIR\THIRD-PARTY-NOTICES.md"
  Delete "`$INSTDIR\SOURCE-NOTES.md"
  Delete "`$INSTDIR\uninstall.exe"
  RMDir /r "`$INSTDIR\host"
  RMDir /r "`$INSTDIR\node"
  RMDir /r "`$INSTDIR\harness"
  RMDir /r "`$INSTDIR\engines\basalt"
  RMDir /r "`$INSTDIR\engines\strata"
  RMDir /r "`$INSTDIR\engines\llama.cpp"
  RMDir /r "`$INSTDIR\engines\swiftfetch"
  RMDir /r "`$INSTDIR\engines\converters"
  Delete "`$INSTDIR\engines\installed-components.json"
  Delete "`$INSTDIR\engines\manifest.json"
  RMDir "`$INSTDIR\engines"
  RMDir "`$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt"
  DeleteRegKey HKCU "Software\Basalt\Basalt"
SectionEnd
"@
  [IO.File]::WriteAllText($script,$text,[Text.UTF8Encoding]::new($false))
  New-Item -ItemType Directory -Path (Split-Path $out) -Force | Out-Null
  if(!$StageOnly){
    & $NsisExecutable -INPUTCHARSET UTF8 -OUTPUTCHARSET UTF8 -V3 $script
    if($LASTEXITCODE -ne 0){throw 'Minimal core NSIS build failed.'}
    $report.installerBytes=(Get-Item -LiteralPath $out).Length
    if($report.installerBytes -ge 900000000){throw 'Core leaves no room within the 900 MB installer limit.'}
    $report.status='built'
    $report.sha256=(Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText($ReportFile,($report | ConvertTo-Json -Depth 8),[Text.UTF8Encoding]::new($false))
    & 'F:\balast\work\build-python\python.exe' -I -B (Join-Path $PSScriptRoot 'prepare-core-overlay.py') snapshot --core $out --composition $ReportFile --output ($out+'.snapshot.json') | Write-Host
    if($LASTEXITCODE -ne 0){throw 'Core snapshot provenance verification failed.'}
  }
  Write-Output ($report | ConvertTo-Json -Depth 8)
} finally {
  New-Item -ItemType Directory -Path (Split-Path $ReportFile) -Force | Out-Null
  [IO.File]::WriteAllText($ReportFile,($report | ConvertTo-Json -Depth 8),[Text.UTF8Encoding]::new($false))
  try {if(!$StageOnly -and !$KeepStage){Remove-BasaltBuildDirectory $stage $buildRoot}}
  finally {Exit-BasaltBuildEnvironment $state}
}

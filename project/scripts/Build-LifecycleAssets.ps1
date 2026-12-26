param(
  [Parameter(Mandatory=$true)][string]$OutputDirectory,
  [string]$NsisCompiler=(Join-Path $env:LOCALAPPDATA 'tauri\NSIS\makensis.exe')
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Build-Environment.ps1')
$taskLifecycleRoot=Assert-BasaltBuildPath $OutputDirectory
$taskLifecycleProject=Split-Path $PSScriptRoot -Parent
if(!(Test-Path -LiteralPath $NsisCompiler -PathType Leaf)){throw 'NSIS compiler not found. Supply -NsisCompiler.'}
$taskLifecycleStage=Join-Path $taskLifecycleRoot ('lifecycle-'+[guid]::NewGuid().ToString('N'))
$taskLifecyclePayload=Join-Path $taskLifecycleStage 'payload'
$taskLifecycleTools=Join-Path $taskLifecyclePayload 'tools\lifecycle'
New-Item -ItemType Directory -Path $taskLifecycleTools -Force | Out-Null
try {
  $taskLifecycleCsc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  $taskLifecycleWorker=Join-Path $taskLifecycleTools 'BasaltMaintenance.exe'
  & $taskLifecycleCsc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /define:BASALT_MAINTENANCE /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll /reference:System.Management.dll "/win32icon:$(Join-Path $taskLifecycleProject 'desktop\src-tauri\icons\icon.ico')" "/out:$taskLifecycleWorker" (Join-Path $PSScriptRoot 'BasaltLifecycle.cs')
  if($LASTEXITCODE -ne 0){throw 'Maintenance worker compilation failed.'}
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'BasaltMaintenance.exe.config') -Destination ($taskLifecycleWorker+'.config')
  $taskLifecycleGenerator=Join-Path $taskLifecycleStage 'write-uninstaller.exe'
  & $NsisCompiler /INPUTCHARSET UTF8 /V2 "/DGENERATOR_OUT=$taskLifecycleGenerator" "/DUNINSTALLER_DIR=$taskLifecyclePayload" "/DMAINTENANCE_EXE=$taskLifecycleWorker" "/DAPP_ICON=$(Join-Path $taskLifecycleProject 'desktop\src-tauri\icons\icon.ico')" (Join-Path $PSScriptRoot 'BasaltUninstaller.nsi')
  if($LASTEXITCODE -ne 0){throw 'Uninstaller compilation failed.'}
  $taskLifecycleProcess=Start-Process -FilePath $taskLifecycleGenerator -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
  if($taskLifecycleProcess.ExitCode -ne 0 -or !(Test-Path -LiteralPath (Join-Path $taskLifecyclePayload 'uninstall.exe'))){throw 'Uninstaller generation failed.'}
  Copy-Item -LiteralPath (Join-Path (Split-Path $NsisCompiler) 'COPYING') -Destination (Join-Path $taskLifecycleTools 'NSIS-COPYING.txt')
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $taskLifecycleArchive=Join-Path $taskLifecycleRoot 'application-lifecycle.zip'
  if(Test-Path -LiteralPath $taskLifecycleArchive){Remove-Item -LiteralPath $taskLifecycleArchive -Force}
  [IO.Compression.ZipFile]::CreateFromDirectory($taskLifecyclePayload,$taskLifecycleArchive,[IO.Compression.CompressionLevel]::Optimal,$false)
  $taskLifecycleAsset=@{id='application-lifecycle';name='application-lifecycle.zip';embedded='application-lifecycle.zip';sha256=(Get-FileHash -LiteralPath $taskLifecycleArchive -Algorithm SHA256).Hash.ToLowerInvariant();size=(Get-Item -LiteralPath $taskLifecycleArchive).Length;target='';requires='BasaltLauncher.exe'}
  $taskLifecycleManifestFile=Join-Path $taskLifecycleRoot 'compact-components.json'
  $taskLifecycleManifest=Get-Content -LiteralPath $taskLifecycleManifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $taskLifecycleManifest.requiredAssets=@($taskLifecycleManifest.requiredAssets | Where-Object {$_.id -ne 'application-lifecycle'})+@($taskLifecycleAsset)
  [IO.File]::WriteAllText($taskLifecycleManifestFile,($taskLifecycleManifest | ConvertTo-Json -Depth 30),[Text.UTF8Encoding]::new($false))
  $taskLifecycleAsset | ConvertTo-Json -Compress
} finally {
  Remove-BasaltBuildDirectory $taskLifecycleStage $taskLifecycleRoot
}

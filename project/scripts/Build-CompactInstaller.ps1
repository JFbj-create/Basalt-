param(
  [Parameter(Mandatory=$true)][string]$CoreInstaller,
  [Parameter(Mandatory=$true)][string]$ResourcesDirectory,
  [Parameter(Mandatory=$true)][string]$PythonExecutable,
  [Parameter(Mandatory=$true)][string]$OutputFile,
  [Parameter(Mandatory=$true)][string]$FrontendBuildLog,
  [string]$AssetDirectory='',
  [string]$ManifestFile='',
  [string]$OnlineComponentsFile='',
  [string]$CoreSnapshotFile='',
  [string]$LauncherExecutable='',
  [string]$BackupDirectory='F:\balast\backups',
  [string]$BuildDirectory='F:\balast\work\installer-build'
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Build-Environment.ps1')
$taskProject=Split-Path $PSScriptRoot -Parent
$taskResources=Assert-BasaltBuildPath $ResourcesDirectory
$taskOutput=Assert-BasaltBuildPath $OutputFile
$taskCore=Assert-BasaltBuildPath $CoreInstaller
$BackupDirectory=Assert-BasaltBuildPath $BackupDirectory
[void](Assert-BasaltBuildPath $PythonExecutable)
if(!$ManifestFile){$ManifestFile=Join-Path $taskResources 'compact-components.json'}
if(!$CoreSnapshotFile){$CoreSnapshotFile=$taskCore+'.snapshot.json'}
if(!$LauncherExecutable){$LauncherExecutable=Join-Path $taskProject 'desktop\src-tauri\target\release\strata-desktop.exe'}
[void](Assert-BasaltBuildPath $LauncherExecutable)
foreach($file in @($taskCore,$PythonExecutable,$ManifestFile,$FrontendBuildLog,$CoreSnapshotFile,$LauncherExecutable)) {
  if(!(Test-Path -LiteralPath $file -PathType Leaf)){throw "Missing prepared build input: $file"}
}
$taskReleaseVersion=[string](Get-Content -LiteralPath (Join-Path $taskProject 'host\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$taskInstallerInputs=@{}
foreach($name in @('CompactInstaller.cs','CompactInstaller.manifest','BasaltLifecycle.cs','BasaltMaintenance.exe.config','BasaltUninstaller.nsi','Build-LifecycleAssets.ps1','InstallerOperations.cs','ToolInventory.psm1','Get-ToolInventory.ps1','Install-SelectedComponents.ps1','Test-Lifecycle.ps1','Test-CompactInstallerRuntime.ps1','test-compact-installer-runtime.py')) {
  $taskInstallerInputs[$name]=(Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $name) -Algorithm SHA256).Hash
}
if(@($taskReleaseVersion,($taskReleaseVersion+'.0')) -notcontains [Diagnostics.FileVersionInfo]::GetVersionInfo($LauncherExecutable).FileVersion){throw 'Desktop launcher version differs from the release. Rebuild the desktop launcher before packaging.'}
$taskState=Enter-BasaltBuildEnvironment $BuildDirectory
$taskStage=Join-Path $BuildDirectory ('resources-'+[guid]::NewGuid().ToString('N'))
try {
  & $PythonExecutable (Join-Path $PSScriptRoot 'package-host-repair.py') --resources $taskResources --frontend-build-log $FrontendBuildLog --check-only --verify-existing
  if($LASTEXITCODE -ne 0){throw 'Final host build / repair verification failed.'}
  New-Item -ItemType Directory -Path $taskStage -Force | Out-Null
  # Work on a private resource snapshot; the reusable core remains unchanged.
  foreach($asset in (Get-Content -LiteralPath $ManifestFile -Raw -Encoding UTF8 | ConvertFrom-Json).requiredAssets) {
    Copy-Item -LiteralPath (Join-Path $taskResources $asset.embedded) -Destination (Join-Path $taskStage $asset.embedded) -Force
  }
  Copy-Item -LiteralPath $ManifestFile -Destination (Join-Path $taskStage 'compact-components.json') -Force
  & $PythonExecutable -I -B (Join-Path $PSScriptRoot 'prepare-core-overlay.py') overlay --core $taskCore --snapshot $CoreSnapshotFile --resources $taskStage --frontend-build-log $FrontendBuildLog --launcher $LauncherExecutable --output ($taskOutput+'.composition.json')
  if($LASTEXITCODE -ne 0){throw 'Core snapshot / final overlay verification failed.'}
  & (Join-Path $PSScriptRoot 'Build-LifecycleAssets.ps1') -OutputDirectory $taskStage
  $taskManifest=Get-Content -LiteralPath (Join-Path $taskStage 'compact-components.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  # Overrides contain pinned full component definitions supplied by the release owner.
  # Never guess a URL for a private repack. Only two exact offline choices below
  # were authorized by the release owner.
  if($OnlineComponentsFile){
    $taskOnline=Get-Content -LiteralPath $OnlineComponentsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach($component in @($taskOnline.components)) {
      if(!@($taskManifest.components | Where-Object {$_.id -eq $component.id}).Count){throw "Unknown online component override: $($component.id)"}
      $taskManifest.components=@($taskManifest.components | ForEach-Object {if($_.id -eq $component.id){$component}else{$_}})
    }
  }
  $taskOffline=Get-Content -LiteralPath (Join-Path $taskProject 'offline-assets-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  # Release-owner-approved offline choices; none are installed by default or
  # copied into core. No other optional embedded payload is permitted.
  $taskOfflineChoices=@{
    python=@{id='python';name='python-3.11.9-private.zip';sha256='ec19f9baa3c9b47a1d6b009adf9578ad8057bfee598b955477765a5b7c5e2c55';size=13176841}
    powerinfer=@{id='powerinfer-windows';name='powerinfer-windows.zip';sha256='df26b38aa02a0e160a1f24bcb1017ddb93d7b0fb61760d81d071d1f5485b14dc';size=887754}
  }
  $taskMissing=@()
  foreach($component in $taskManifest.components) {
    $component | Add-Member -NotePropertyName bundled -NotePropertyValue $false -Force
    $component | Add-Member -NotePropertyName defaultSelected -NotePropertyValue $false -Force
    if($taskOfflineChoices.ContainsKey([string]$component.id)) {
      $allowed=$taskOfflineChoices[[string]$component.id]
      $assets=@($component.assets)
      if($assets.Count -ne 1 -or $assets[0].id -ne $allowed.id -or $assets[0].name -ne $allowed.name -or $assets[0].embedded -ne $allowed.name -or $assets[0].sha256 -ne $allowed.sha256 -or [long]$assets[0].size -ne $allowed.size){throw "Offline optional asset is outside the exact whitelist: $($component.id)"}
      $component.bundled=$true
      $component.name=if($component.id -eq 'python'){'Python 3.11 / pip（离线可选）'}else{'PowerInfer 推理引擎（离线可选）'}
      $component.description='随安装器携带的离线可选资源，默认不勾选；仅在手动选中后解压安装，已有兼容版本则复用。'
      $component | Add-Member -NotePropertyName downloadBytes -NotePropertyValue 0 -Force
      continue
    }
    foreach($asset in $component.assets) {
      if($asset.PSObject.Properties['embedded']) {
        if(!$asset.PSObject.Properties['url']) {
          $pinned=$taskOffline.assets | Where-Object {$_.id -eq $asset.id -and $_.sha256 -eq $asset.sha256 -and $_.size -eq $asset.size} | Select-Object -First 1
          if($pinned){$asset | Add-Member -NotePropertyName url -NotePropertyValue $pinned.url}
        }
        $asset.PSObject.Properties.Remove('embedded')
      }
      if(!$asset.PSObject.Properties['url'] -or $asset.url -notmatch '^https://(github\.com|static\.rust-lang\.org|developer\.download\.nvidia\.com|download\.visualstudio\.microsoft\.com)/' -or $asset.sha256 -notmatch '^[a-fA-F0-9]{64}$'){$taskMissing+=($component.id+'/'+$asset.id)}
    }
    if(@($component.assets).Count){$component | Add-Member -NotePropertyName downloadBytes -NotePropertyValue ([long]($component.assets | Measure-Object size -Sum).Sum) -Force}
  }
  if($taskMissing.Count){throw ('Pinned online definitions required in -OnlineComponentsFile: '+($taskMissing -join ', '))}
  $taskManifest.networkPolicy='仅预装 Basalt/Strata/llama 三核心；Python/pip 与 PowerInfer 为默认不勾选的离线可选资源，其余组件选中后联网获取。'
  $taskManifest.maxInstallerBytes=900000000
  [IO.File]::WriteAllText((Join-Path $taskStage 'compact-components.json'),($taskManifest | ConvertTo-Json -Depth 30),[Text.UTF8Encoding]::new($false))
  foreach($name in @('ToolInventory.psm1','Get-ToolInventory.ps1','Install-SelectedComponents.ps1')) {
    # Windows PowerShell 5.1 treats BOM-less files as the local ANSI encoding.
    # Normalize at the packaging boundary, including modules, regardless of the
    # source checkout's encoding or the PowerShell version running this build.
    $taskScriptText=[IO.File]::ReadAllText((Join-Path $PSScriptRoot $name),[Text.Encoding]::UTF8)
    [IO.File]::WriteAllText((Join-Path $taskStage $name),$taskScriptText,[Text.UTF8Encoding]::new($true))
  }
  # Remove only frozen core files absent from the final complete host snapshot.
  # This is needed for old Vite filenames and server modules removed since core.
  $taskInstallScript=Join-Path $taskStage 'Install-SelectedComponents.ps1'
  $taskInstallText=Get-Content -LiteralPath $taskInstallScript -Raw -Encoding UTF8
  $taskOverlayMarker="  if(`$taskManifest.PSObject.Properties['requiredAssets']) {"
  if(([regex]::Matches($taskInstallText,[regex]::Escape($taskOverlayMarker))).Count -ne 1){throw 'Revalidate the required overlay hook in the selected-components installer.'}
  $taskRemovalHook=@'
  foreach($taskObsolete in @($taskManifest.coreHostRemovals)) {
    if($taskObsolete -notmatch '^host/(server|dist)/'){throw 'Invalid core host cleanup entry.'}
    $taskObsoletePath=Under-Root $taskObsolete
    if(Test-Path -LiteralPath $taskObsoletePath -PathType Leaf){Remove-Item -LiteralPath $taskObsoletePath -Force}
  }
  # Correct the preview NSIS UninstallString quoting after core installation.
  $taskUninstallKey='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt'
  if((Test-Path -LiteralPath $taskUninstallKey) -and (Test-Path -LiteralPath (Join-Path $taskRoot 'uninstall.exe'))) {
    $taskRegisteredRoot=(Get-ItemProperty -LiteralPath $taskUninstallKey).InstallLocation
    if($taskRegisteredRoot -eq $taskRoot){Set-ItemProperty -LiteralPath $taskUninstallKey -Name UninstallString -Value ('"'+(Join-Path $taskRoot 'uninstall.exe')+'"')}
  }
'@
  $taskInstallText=$taskInstallText.Replace($taskOverlayMarker,$taskRemovalHook+"`r`n"+$taskOverlayMarker)
  [IO.File]::WriteAllText($taskInstallScript,$taskInstallText,[Text.UTF8Encoding]::new($true))
  $taskEmbeddedAssets=@($taskManifest.requiredAssets)+@($taskManifest.components | ForEach-Object {$_.assets} | Where-Object {$_.PSObject.Properties['embedded']})
  foreach($asset in $taskEmbeddedAssets) {
    $name=[string]$asset.embedded
    if(!$name -or $name -ne [IO.Path]::GetFileName($name)){throw "Invalid required resource: $name"}
    $source=Join-Path $taskStage $name
    if(!(Test-Path -LiteralPath $source)){$source=Join-Path $taskResources $name}
    if(!(Test-Path -LiteralPath $source) -and $AssetDirectory){$source=Join-Path $AssetDirectory $name}
    if(!(Test-Path -LiteralPath $source -PathType Leaf) -or (Get-Item -LiteralPath $source).Length -ne $asset.size -or (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $asset.sha256){throw "Invalid resource size or SHA-256: $name"}
    if([IO.Path]::GetFullPath($source) -ne [IO.Path]::GetFullPath((Join-Path $taskStage $name))){Copy-Item -LiteralPath $source -Destination (Join-Path $taskStage $name) -Force}
  }
  New-Item -ItemType Directory -Path (Split-Path $taskOutput) -Force | Out-Null
  $taskStub=Join-Path $taskStage 'installer.stub.exe'
  $taskCsc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  & $taskCsc /nologo /codepage:65001 /target:library /optimize+ /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll "/out:$(Join-Path $taskStage 'InstallerOperations.dll')" (Join-Path $PSScriptRoot 'InstallerOperations.cs')
  if($LASTEXITCODE -ne 0){throw 'Installer operations library compilation failed.'}
  & $taskCsc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:System.Management.dll "/win32manifest:$(Join-Path $PSScriptRoot 'CompactInstaller.manifest')" "/win32icon:$(Join-Path $taskProject 'desktop\src-tauri\icons\icon.ico')" "/out:$taskStub" (Join-Path $PSScriptRoot 'CompactInstaller.cs') (Join-Path $PSScriptRoot 'BasaltLifecycle.cs')
  if($LASTEXITCODE -ne 0){throw 'Compact installer UI compilation failed.'}
  $taskPending=Join-Path (Split-Path $taskOutput) (([IO.Path]::GetFileNameWithoutExtension($taskOutput))+'.build-'+[guid]::NewGuid().ToString('N')+'.exe')
  & $PythonExecutable (Join-Path $PSScriptRoot 'package-compact.py') --stub $taskStub --core $taskCore --resources $taskStage --output $taskPending
  if($LASTEXITCODE -ne 0){throw 'Compact single-EXE packaging failed.'}
  & $PythonExecutable -I -B (Join-Path $PSScriptRoot 'test-compact-installer-runtime.py') --installer $taskPending --output-directory (Join-Path $BuildDirectory ('verification\runtime-'+[guid]::NewGuid().ToString('N'))) --report (Join-Path $BuildDirectory 'verification\installer-runtime-regression.json')
  if($LASTEXITCODE -ne 0){throw 'Packaged Windows PowerShell runtime regression failed; existing installer was preserved.'}
  $taskProfileState=@{APPDATA=$env:APPDATA;LOCALAPPDATA=$env:LOCALAPPDATA}
  try {
    $env:APPDATA=Join-Path $BuildDirectory 'verification\profile\Roaming'
    $env:LOCALAPPDATA=Join-Path $BuildDirectory 'verification\profile\Local'
    New-Item -ItemType Directory -Path $env:APPDATA,$env:LOCALAPPDATA -Force | Out-Null
    $taskVerify=Start-Process -FilePath $taskPending -ArgumentList '--verify-only' -WindowStyle Hidden -Wait -PassThru
    if($taskVerify.ExitCode -ne 0){throw 'Final installer self-verification failed; existing installer was preserved.'}
  } finally {foreach($name in $taskProfileState.Keys){[Environment]::SetEnvironmentVariable($name,$taskProfileState[$name],'Process')}}
  & $PythonExecutable -I -B (Join-Path $PSScriptRoot 'package-host-repair.py') --resources $taskResources --frontend-build-log $FrontendBuildLog --check-only --verify-existing
  if($LASTEXITCODE -ne 0){throw 'Host changed before publishing; existing installer was preserved.'}
  foreach($name in $taskInstallerInputs.Keys) {
    if((Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $name) -Algorithm SHA256).Hash -ne $taskInstallerInputs[$name]){throw ('Installer source changed during packaging; rebuild required: '+$name)}
  }
  $taskFinalHash=(Get-FileHash -LiteralPath $taskPending -Algorithm SHA256).Hash.ToLowerInvariant()
  $taskBackup=''
  if(Test-Path -LiteralPath $taskOutput) {
    New-Item -ItemType Directory -Path $BackupDirectory -Force | Out-Null
    $taskBackup=Join-Path $BackupDirectory (([IO.Path]::GetFileNameWithoutExtension($taskOutput))+'.before-'+(Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)+'.exe')
    Copy-Item -LiteralPath $taskOutput -Destination $taskBackup
    if((Get-FileHash -LiteralPath $taskOutput -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $taskBackup -Algorithm SHA256).Hash){throw 'Old installer backup verification failed.'}
    # PowerShell can marshal a null string argument as an empty path for
    # File.Replace. os.replace uses the same-volume atomic Windows operation.
    & $PythonExecutable -I -B -c 'import os,sys; os.replace(sys.argv[1],sys.argv[2])' $taskPending $taskOutput
    if($LASTEXITCODE -ne 0){throw 'Atomic installer replacement failed; verified build remains available.'}
  } else {[IO.File]::Move($taskPending,$taskOutput)}
  $taskDelivery=@{file=$taskOutput;bytes=(Get-Item -LiteralPath $taskOutput).Length;sha256=$taskFinalHash;coreSnapshot=$CoreSnapshotFile;backup=$taskBackup;verified=$true}
  [IO.File]::WriteAllText(($taskOutput+'.receipt.json'),($taskDelivery|ConvertTo-Json -Depth 5),[Text.UTF8Encoding]::new($false))
  Write-Output "Built $taskOutput"
} finally {
  try {Remove-BasaltBuildDirectory $taskStage $BuildDirectory}
  finally {Exit-BasaltBuildEnvironment $taskState}
}

param(
  [Parameter(Mandatory=$true)][string]$OutputFile,
  [string]$GeneratedDirectory='',
  [string]$NsisExecutable='',
  [string]$PayloadDirectory='',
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
if($GeneratedDirectory){throw 'Generated Tauri NSIS embeds a stale resource list. Use -PayloadDirectory and -LauncherExecutable for the three-engine core.'}
if(!$PayloadDirectory){$PayloadDirectory=Split-Path $PSScriptRoot -Parent}
$arguments=@{PayloadDirectory=$PayloadDirectory;OutputFile=$OutputFile;NsisExecutable=$NsisExecutable;BasaltRuntimeDirectory=$BasaltRuntimeDirectory;BasaltPythonDirectory=$BasaltPythonDirectory;CandidateDeploymentFile=$CandidateDeploymentFile;LauncherExecutable=$LauncherExecutable;BuildDirectory=$BuildDirectory;ReportFile=$ReportFile;StageOnly=$StageOnly;KeepStage=$KeepStage}
& (Join-Path $PSScriptRoot 'Build-MinimalCore.ps1') @arguments

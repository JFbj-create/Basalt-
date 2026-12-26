param(
  [Parameter(Mandatory=$true)][string]$PayloadDirectory,
  [Parameter(Mandatory=$true)][string]$ClientInstaller,
  [Parameter(Mandatory=$true)][string]$PythonExecutable,
  [Parameter(Mandatory=$true)][string]$OutputDirectory
)
$ErrorActionPreference='Stop'
$taskProject=Split-Path $PSScriptRoot -Parent
$taskOutput=[IO.Path]::GetFullPath($OutputDirectory)
$taskPayload=[IO.Path]::GetFullPath($PayloadDirectory)
New-Item -ItemType Directory -Path $taskOutput -Force | Out-Null
$taskName='Basalt-0.2.46-windows-x64-setup'
$taskData=Join-Path $taskOutput ($taskName+'.payload.bin')
& $PythonExecutable (Join-Path $PSScriptRoot 'package-offline.py') --payload $taskPayload --client ([IO.Path]::GetFullPath($ClientInstaller)) --output $taskData
if($LASTEXITCODE -ne 0){throw 'ZIP64 offline payload creation failed.'}
$taskHash=(Get-FileHash -LiteralPath $taskData -Algorithm SHA256).Hash.ToLowerInvariant()
$taskDigest=Join-Path $taskOutput 'payload.sha256'
[IO.File]::WriteAllText($taskDigest,$taskHash,[Text.UTF8Encoding]::new($false))
$taskCompiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $taskCompiler /nologo /target:winexe /platform:x64 /optimize+ /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll "/win32manifest:$(Join-Path $PSScriptRoot 'FullInstaller.manifest')" "/resource:$taskDigest,Basalt.Payload.sha256" "/out:$(Join-Path $taskOutput ($taskName+'.exe'))" (Join-Path $PSScriptRoot 'FullInstaller.cs')
if($LASTEXITCODE -ne 0){throw 'Offline installer bootstrapper compilation failed.'}
Write-Output "Built $taskOutput\$taskName.exe and its pinned ZIP64 payload."

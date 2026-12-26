param([Parameter(Mandatory=$true)][string]$SourceDirectory,[Parameter(Mandatory=$true)][string]$InstallRoot)
$ErrorActionPreference='Stop'
$taskSource=[IO.Path]::GetFullPath($SourceDirectory)
if(!(Test-Path -LiteralPath (Join-Path $taskSource 'CMakePresets.json'))){throw '缺少 Amperite CMake 预设。'}
$taskVsWhere=Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if(!(Test-Path -LiteralPath $taskVsWhere)){throw '需要先安装 MSVC Build Tools 2022。'}
$taskVs=& $taskVsWhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if(!$taskVs){throw '未找到 MSVC x64 编译工具。'}
$taskDev=Join-Path $taskVs 'Common7\Tools\VsDevCmd.bat'
$taskEnv=& cmd.exe /d /c "`"$taskDev`" -arch=x64 -host_arch=x64 >nul && set"
if($LASTEXITCODE -ne 0){throw '无法初始化 MSVC 编译环境。'}
foreach($taskLine in $taskEnv){if($taskLine -match '^([^=]+)=(.*)$'){[Environment]::SetEnvironmentVariable($matches[1],$matches[2],'Process')}}
$taskCmakeRoot=Join-Path $taskVs 'Common7\IDE\CommonExtensions\Microsoft\CMake'
$env:PATH=(Join-Path $taskCmakeRoot 'CMake\bin')+';'+(Join-Path $taskCmakeRoot 'Ninja')+';'+$env:PATH
$taskCuda=Get-ChildItem -LiteralPath (Join-Path $InstallRoot 'tools\cuda') -Directory -ErrorAction SilentlyContinue | Where-Object {Test-Path -LiteralPath (Join-Path $_.FullName 'bin\nvcc.exe')} | Sort-Object Name -Descending | Select-Object -First 1
if($taskCuda){$env:CUDA_PATH=$taskCuda.FullName;$env:PATH=(Join-Path $taskCuda.FullName 'bin')+';'+$env:PATH}
Push-Location -LiteralPath $taskSource
try {
  & cmake.exe --preset amperite
  if($LASTEXITCODE -ne 0){throw 'Amperite 配置失败，请检查 CUDA 13 与编译工具。'}
  & cmake.exe --build --preset amperite --parallel 2
  if($LASTEXITCODE -ne 0){throw 'Amperite 编译失败。'}
} finally {Pop-Location}

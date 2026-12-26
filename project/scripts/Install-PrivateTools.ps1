param([Parameter(Mandatory=$true)][string]$InstallRoot, [switch]$ValidateOnly)
$ErrorActionPreference='Stop'
$taskRoot=[IO.Path]::GetFullPath($InstallRoot)
$taskTools=Join-Path $taskRoot 'tools'
$taskReport=[ordered]@{version='0.2.45';root=$taskRoot;startedAt=(Get-Date).ToUniversalTime().ToString('o');tools=@();success=$false;rebootRequired=$false}
$taskLog=Join-Path $taskTools 'installation-report.json'
function Invoke-BasaltCheck([string]$Name,[string]$Program,[string[]]$ToolArgs) {
  if(!(Test-Path -LiteralPath $Program)){throw "Missing bundled tool: $Program"}
  $taskOutput=& $Program @ToolArgs 2>&1
  if($LASTEXITCODE -ne 0){throw "$Name verification failed: $taskOutput"}
  $script:taskReport.tools+=@{name=$Name;path=$Program;verified=$true;version=($taskOutput | Select-Object -First 6) -join "`n"}
}
try {
  # Basalt's separate 3.15 server environment travels with its engine; relocate
  # its venv before invoking any engine. The general agent tools use Python 3.11.
  $taskBasaltPython=Join-Path $taskRoot 'engines\basalt\python'
  $taskBasaltVenv=Join-Path $taskRoot 'engines\basalt\.venv'
  if((Test-Path -LiteralPath (Join-Path $taskBasaltPython 'python.exe')) -and (Test-Path -LiteralPath $taskBasaltVenv)) {
    [IO.File]::WriteAllText((Join-Path $taskBasaltVenv 'pyvenv.cfg'),"home = $taskBasaltPython`nimplementation = CPython`nversion_info = 3.15`ninclude-system-site-packages = false`nprompt = basalt`n",[Text.UTF8Encoding]::new($false))
    Invoke-BasaltCheck 'Basalt private Python' (Join-Path $taskBasaltVenv 'Scripts\python.exe') @('-c','import sys, numpy, jinja2, regex, yaml, PIL, pypdf, psutil; print(sys.version)')
  }
  Invoke-BasaltCheck 'Python 3.11' (Join-Path $taskTools 'python\3.11\python.exe') @('--version')
  Invoke-BasaltCheck 'pip' (Join-Path $taskTools 'python\3.11\python.exe') @('-m','pip','--version')
  Invoke-BasaltCheck 'PowerShell 7.6.6' (Join-Path $taskTools 'powershell\7.6.6\pwsh.exe') @('-NoProfile','-NonInteractive','-Command','$PSVersionTable.PSVersion.ToString()')
  Invoke-BasaltCheck 'Sculta' (Join-Path $taskTools 'sculta\sculta.exe') @('--version')
  Invoke-BasaltCheck 'Rust' (Join-Path $taskTools 'rust\toolchain\bin\rustc.exe') @('--version')
  Invoke-BasaltCheck 'Cargo' (Join-Path $taskTools 'rust\toolchain\bin\cargo.exe') @('--version')
  foreach($taskCuda in @('13.5.1','12.8.1')) { Invoke-BasaltCheck "CUDA $taskCuda" (Join-Path $taskTools "cuda\$taskCuda\bin\nvcc.exe") @('--version') }
  foreach($taskVS in @(@{name='MSVC Build Tools';folder='msvc-buildtools';layout='BuildTools';setup='vs_BuildTools.exe';workload='Microsoft.VisualStudio.Workload.VCTools'},@{name='Visual Studio Community';folder='visual-studio-community';layout='Community';setup='vs_community.exe';workload='Microsoft.VisualStudio.Workload.NativeDesktop'})) {
    $taskDestination=Join-Path $taskTools $taskVS.folder
    $taskLayout=Join-Path $taskTools ('offline\VisualStudio\'+$taskVS.layout)
    $taskBootstrapper=Join-Path $taskLayout $taskVS.setup
    if(!(Test-Path -LiteralPath $taskBootstrapper)){throw "Missing complete Visual Studio offline layout: $taskLayout"}
    if(!$ValidateOnly) {
      $taskIdentity=[Security.Principal.WindowsIdentity]::GetCurrent()
      if(!([Security.Principal.WindowsPrincipal]$taskIdentity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Visual Studio silent offline installation requires administrator rights.'}
      $taskSetup=Start-Process -FilePath $taskBootstrapper -ArgumentList @('--quiet','--wait','--norestart','--noWeb','--installPath',('"'+$taskDestination+'"'),'--add',$taskVS.workload,'--includeRecommended','--locale','zh-CN') -WorkingDirectory $taskLayout -PassThru -Wait -WindowStyle Hidden
      if($taskSetup.ExitCode -notin @(0,3010)){throw "$($taskVS.name) installer failed with exit code $($taskSetup.ExitCode)."}
      if($taskSetup.ExitCode -eq 3010){$taskReport.rebootRequired=$true}
      if(!(Test-Path -LiteralPath (Join-Path $taskDestination 'Common7\Tools\VsDevCmd.bat'))){throw "$($taskVS.name) did not install to the requested app directory."}
    }
    $taskReport.tools+=@{name=$taskVS.name;path=$taskDestination;offlineLayout=$taskLayout;verified=(!$ValidateOnly);state= $(if($ValidateOnly){'offline-layout-present'}else{'installed'})}
  }
  $taskReport.success=$true
} catch { $taskReport.error=$_.Exception.Message; throw }
finally { $taskReport.completedAt=(Get-Date).ToUniversalTime().ToString('o'); $taskReport | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $taskLog -Encoding utf8 }
